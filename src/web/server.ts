import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { Session } from '../core/session.js';
import { ConfigStore, DEFAULT_CONTEXT_COMPRESSION, normalizeProviderDef, suggestProviderId } from '../core/config.js';
import type { ProviderDef, McpServerDef } from '../core/config.js';
import { createProviderFromDef } from '../core/llm/index.js';
import { SkillRegistry } from '../core/skills/loader.js';
import { installSkill, removeSkill, searchRemote } from '../core/skills/installer.js';
import { ConversationStore, autoTitle, refsToContext } from '../core/conversations.js';
import { sanitizeHistory } from '../core/history.js';
import type { Conversation, ConvToolCall, ConvRef } from '../core/conversations.js';
import { INSTALL_DIR, ensureDir, globalDir, skillInstallDir } from '../core/paths.js';
import { writeEnvVar } from '../core/env.js';
import { kbStoreFor, buildKbContext } from '../core/kb/store.js';
import { setOcrOptions } from '../core/kb/ocr.js';
import type { KbHit } from '../core/kb/types.js';
import type { Agent } from '../core/agent.js';

export interface WebServerOptions {
  port?: number;
  host?: string;
  cwd?: string;
  open?: boolean;
  /** 是否在进程内接管 SIGINT/SIGTERM（CLI 用 true，桌面壳自己管理生命周期） */
  handleSignals?: boolean;
  /** MCP 连接策略：'wait' 等全部连上再启动，'background' 先起界面后连（桌面默认），false 不连 */
  mcp?: 'wait' | 'background' | false;
  /** 状态日志回调（桌面版写进控制台/日志文件） */
  onStatus?: (line: string) => void;
}

export interface WebHandle {
  url: string;
  port: number;
  cwd: string;
  close: () => Promise<void>;
}

function locateUI(): string {
  const candidates = [
    path.join(INSTALL_DIR, 'web', 'public', 'index.html'),
    path.join(INSTALL_DIR, 'src', 'web', 'public', 'index.html'),
    path.join(INSTALL_DIR, 'dist', 'web', 'public', 'index.html'),
  ];
  for (const c of candidates) if (fs.existsSync(c)) return c;
  throw new Error(`找不到 Web 界面文件：${candidates.join(' / ')}`);
}

function json(res: http.ServerResponse, data: unknown, status = 200): void {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

/** /v1/models 会混入 embedding / 语音 / 绘图等非聊天模型，拉取时过滤掉 */
const NON_CHAT_MODEL_RE =
  /embedding|rerank|re-rank|bge|jina|gme|clip|tts|text-to-speech|speech|audio|whisper|asr|image|flux|kolors|stable-diffusion|sd3|video|wqy|ocr/i;

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

/** 带大小上限的读体（导入文档时用，避免一次性吃进超大请求） */
function readBodyLimited(req: http.IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > maxBytes) {
        reject(new Error(`请求体超过 ${Math.round(maxBytes / 1024 / 1024)}MB 上限`));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/** 把表单提交或粘贴进来的 JSON 统一规范成一条可落盘的 MCP 定义 */
function normalizeMcpDef(raw: unknown): { ok: true; def: McpServerDef } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'MCP 配置必须是 JSON 对象' };
  }
  const r = raw as Record<string, unknown>;
  const nameRaw = String(r.name ?? '').trim();
  let id = String(r.id ?? '').trim().toLowerCase();
  if (!id) {
    id = (nameRaw || '').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  }
  if (!/^[a-z0-9][a-z0-9._-]{0,39}$/.test(id)) {
    return { ok: false, error: '标识只能用小写字母、数字、点、下划线、连字符，长度 1-40' };
  }
  const t = String(r.transport ?? r.type ?? '').toLowerCase();
  const transport: 'stdio' | 'http' | 'sse' =
    t === 'sse' ? 'sse'
      : t === 'http' || t === 'streamable-http' ? 'http'
        : t === 'stdio' ? 'stdio'
          : String(r.url ?? '').trim() ? 'http' : 'stdio';
  const command = String(r.command ?? '').trim();
  const url = String(r.url ?? '').trim();
  if (transport === 'stdio' && !command) return { ok: false, error: `「${id}」缺少启动命令 command` };
  if (transport !== 'stdio' && !url) return { ok: false, error: `「${id}」缺少服务 URL` };
  const args = Array.isArray(r.args)
    ? r.args.map((x) => String(x)).filter((x) => x.trim())
    : String(r.args ?? '').split(/\s+/).filter(Boolean);
  const strMap = (v: unknown): Record<string, string> =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, String(x ?? '')]))
      : {};
  const env = strMap(r.env);
  const headers = strMap(r.headers);
  return {
    ok: true,
    def: {
      id,
      name: nameRaw || id,
      category: String(r.category ?? '自定义').trim() || '自定义',
      enabled: r.enabled !== false,
      transport,
      needsKey: Boolean(r.needsKey),
      keyEnv: String(r.keyEnv ?? '').trim() || undefined,
      note: String(r.note ?? '').trim() || undefined,
      requires: String(r.requires ?? '').trim() || undefined,
      homepage: String(r.homepage ?? '').trim() || undefined,
      custom: true,
      ...(transport === 'stdio' ? { command, args } : { url }),
      ...(Object.keys(env).length ? { env } : {}),
      ...(Object.keys(headers).length ? { headers } : {}),
    },
  };
}

export async function startWebServer(opts: WebServerOptions = {}): Promise<WebHandle> {
  const cwd = path.resolve(opts.cwd ?? process.cwd());
  ensureDir(globalDir());
  const store = new ConfigStore(cwd);
  const skills = new SkillRegistry(cwd);
  const convStore = new ConversationStore();
  const uiFile = locateUI();
  const log = opts.onStatus ?? ((line: string) => console.log(`  ${line}`));

  // 先建会话（不连 MCP），让界面能立刻打开；MCP 随后在后台连接
  const session = await Session.create({ cwd, store, connectMcp: false });

  /** 每个会话一个 Agent（各自持有上下文），共享 MCP / Skill / 配置 */
  const agents = new Map<string, Agent>();
  const agentFor = (id: string): Agent => {
    let a = agents.get(id);
    if (!a) {
      a = session.spawnAgent();
      agents.set(id, a);
    }
    return a;
  };
  let currentConvId: string | null = null;

  const port = opts.port ?? store.app.web.port ?? 8787;
  const host = opts.host ?? store.app.web.host ?? '127.0.0.1';

  const send = (res: http.ServerResponse, event: Record<string, unknown>): void => {
    res.write(`data: ${JSON.stringify(event)}\n\n`);
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://${host}:${port}`);
    const route = url.pathname;

    try {
      if (req.method === 'GET' && (route === '/' || route === '/index.html')) {
        const html = fs.readFileSync(uiFile, 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(html);
        return;
      }

      if (req.method === 'GET' && route === '/api/state') {
        const mcpLive = session.mcp.status();
        // 连接失败的 server 不会进入 status()，用启动时的 mcpStatus 补齐，界面才看得到失败原因
        const mcpMerged = [...mcpLive, ...session.mcpStatus.filter((s) => !mcpLive.some((l) => l.id === s.id))];
        json(res, {
          cwd,
          globalDir: globalDir(),
          active: store.models.active,
          providers: store.models.providers.map((p) => ({
            id: p.id,
            name: p.name,
            region: p.region,
            protocol: p.protocol,
            baseURL: p.baseURL,
            hasKey: Boolean(store.resolveApiKey(p)),
            apiKeyEnv: p.apiKeyEnv,
            docURL: p.docURL,
            note: p.note,
            custom: Boolean(p.custom),
            defaultModel: p.defaultModel,
            models: p.models.map((m) => ({ id: m.id, label: m.label, context: m.context, tools: m.tools })),
          })),
          mcp: mcpMerged,
          mcpAll: store.mcp.servers.map((s) => ({
            id: s.id,
            name: s.name,
            category: s.category,
            enabled: s.enabled !== false,
            transport: s.transport ?? 'stdio',
            command: s.command,
            args: s.args ?? [],
            url: s.url,
            env: s.env ?? {},
            headers: s.headers ?? {},
            needsKey: Boolean(s.needsKey),
            keyEnv: s.keyEnv,
            hasKey: s.keyEnv ? Boolean(process.env[s.keyEnv]) : true,
            note: s.note,
            homepage: s.homepage,
            custom: Boolean(s.custom),
            tools: (mcpLive.find((x) => x.id === s.id)?.tools ?? []) as string[],
          })),
          skills: skills.list().map((s) => ({
            name: s.name,
            description: s.description,
            scope: s.scope,
          })),
          kb: {
            list: kbStoreFor(cwd).list().map((m) => ({
              id: m.id,
              name: m.name,
              description: m.description,
              enabled: m.enabled,
              docCount: m.docCount,
              chunkCount: m.chunkCount,
              chars: m.chars,
              updatedAt: m.updatedAt,
            })),
            stats: kbStoreFor(cwd).stats(),
            config: store.app.kb,
          },
          config: store.app,
        });
        return;
      }

      // ---------- 会话（历史对话 + 上下文持久化） ----------
      // 导出任务包：不带 ids 导出全部，带 ids 只导出指定会话（逗号分隔）
      if (req.method === 'GET' && route === '/api/conversations/export') {
        const idsRaw = url.searchParams.get('ids') ?? '';
        const ids = idsRaw ? idsRaw.split(',').map((x) => x.trim()).filter(Boolean) : undefined;
        const bundle = convStore.exportBundle(ids);
        const body = JSON.stringify(bundle, null, 2);
        const d = new Date(bundle.exportedAt);
        const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}-${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}`;
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': Buffer.byteLength(body),
          'Content-Disposition': `attachment; filename="simplework-tasks-${stamp}.json"; filename*=UTF-8''simplework-tasks-${stamp}.json`,
          'Cache-Control': 'no-store',
        });
        res.end(body);
        return;
      }

      // 导入任务包：body 直接是导出的 JSON，或 { bundle: ... }；conflict 用 query 指定
      if (req.method === 'POST' && route === '/api/conversations/import') {
        let raw: string;
        try {
          raw = await readBodyLimited(req, 120 * 1024 * 1024);
        } catch (e) {
          return json(res, { ok: false, error: (e as Error).message }, 413);
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw || '{}');
        } catch {
          return json(res, { ok: false, error: '不是有效的 JSON 文件' }, 400);
        }
        const obj = parsed as Record<string, unknown>;
        const bundle = obj && obj.bundle ? obj.bundle : obj;
        const mode = url.searchParams.get('conflict') ?? 'new';
        const conflict = mode === 'overwrite' || mode === 'skip' ? mode : 'new';
        const r = convStore.importBundle(bundle, conflict);
        if (!r.ok) {
          return json(res, { ...r, error: '文件格式不对：不是 SimpleWork 任务包，或版本不兼容' }, 400);
        }
        agents.clear();
        currentConvId = null;
        return json(res, { ...r, conversations: convStore.list() });
      }

      if (req.method === 'GET' && route === '/api/conversations') {
        return json(res, {
          conversations: convStore.list(),
          currentId: currentConvId,
          dir: convStore.dir,
        });
      }

      if (req.method === 'GET' && route === '/api/search') {
        const q = url.searchParams.get('q') ?? '';
        const scope = url.searchParams.get('scope') === 'current' ? 'current' : 'all';
        const hits = convStore.search(q, {
          conversationId: scope === 'current' ? (currentConvId ?? undefined) : undefined,
        });
        return json(res, {
          q,
          scope,
          hits: hits.map((h) => ({
            id: h.id,
            title: h.title,
            updatedAt: h.updatedAt,
            total: h.total,
            matches: h.matches.map((m) => ({
              role: m.role,
              ts: m.ts,
              index: m.index,
              snippet: (m.truncatedStart ? '…' : '') + m.snippet + (m.truncatedEnd ? '…' : ''),
            })),
          })),
        });
      }

      if (req.method === 'POST' && route === '/api/conversations') {
        const { title, provider, model } = JSON.parse((await readBody(req)) || '{}') as {
          title?: string;
          provider?: string;
          model?: string;
        };
        const conv = convStore.create(title ?? '新对话', provider, model);
        currentConvId = conv.id;
        return json(res, { ok: true, conversation: conv });
      }

      if (route.startsWith('/api/conversations/')) {
        const id = route.slice('/api/conversations/'.length).split('/')[0];
        if (req.method === 'GET') {
          const conv = convStore.get(id);
          if (!conv) return json(res, { error: '会话不存在' }, 404);
          currentConvId = id;
          return json(res, { conversation: conv });
        }
        if (req.method === 'DELETE') {
          convStore.remove(id);
          agents.delete(id);
          if (currentConvId === id) currentConvId = null;
          return json(res, { ok: true });
        }
        if (req.method === 'POST') {
          const body = JSON.parse((await readBody(req)) || '{}') as {
            title?: string;
            action?: string;
          };
          if (body.action === 'clear') {
            convStore.clear(id);
            const a = agents.get(id);
            if (a) a.clear();
            return json(res, { ok: true });
          }
          if (body.action === 'compress') {
            const c = convStore.get(id);
            if (!c) return json(res, { error: '会话不存在' }, 404);
            const a = agentFor(id);
            a.restoreContext(c.summary, c.compressedCount, c.compressedAt);
            a.history = c.history.slice();
            let info: { status: string; before: number; after: number; removed: number; summaryChars: number; reason?: string } | undefined;
            try {
              const r = await a.compressNow({
                onCompress: (i) => {
                  info = i;
                },
              });
              if (r.ok) {
                c.history = a.history.slice();
                c.summary = a.summary;
                c.compressedCount = a.compressedCount;
                c.compressedAt = a.compressedAt;
                convStore.save(c);
              }
              return json(res, {
                ok: r.ok,
                error: r.error,
                info,
                summaryChars: a.summary.length,
                compressedCount: a.compressedCount,
                historyCount: a.history.length,
              });
            } catch (e) {
              return json(res, { ok: false, error: (e as Error).message }, 400);
            }
          }
          const newTitle = (body.title ?? '').trim();
          if (!newTitle) return json(res, { ok: false, error: '标题不能为空' }, 400);
          if (!convStore.rename(id, newTitle)) return json(res, { ok: false, error: '会话不存在' }, 404);
          return json(res, { ok: true, title: newTitle });
        }
      }

      if (req.method === 'POST' && route === '/api/chat') {
        const raw = await readBody(req);
        const { message, provider, model, conversationId, refs: refRequests } = JSON.parse(raw || '{}') as {
          message?: string;
          provider?: string;
          model?: string;
          conversationId?: string;
          refs?: Array<{ conversationId: string; kind: string; index?: number; toolIndex?: number }>;
        };
        if (!message) return json(res, { error: '缺少 message' }, 400);
        if (provider && !model) {
          return json(
            res,
            { error: '当前供应商还没有真实模型，请先在「模型」面板点「拉取模型」，或添加自定义模型' },
            400,
          );
        }

        // 定位会话：显式指定 > 当前 > 新建
        let conv: Conversation | null = conversationId
          ? convStore.get(conversationId)
          : currentConvId
            ? convStore.get(currentConvId)
            : null;
        if (!conv) conv = convStore.create();
        currentConvId = conv.id;

        const agent = agentFor(conv.id);
        // 恢复该会话的历史上下文（含已压缩摘要，跨重启不丢）
        agent.restoreContext(conv.summary, conv.compressedCount, conv.compressedAt);
        agent.history = conv.history.slice();
        if (provider) {
          agent.setModel(provider, model);
          conv.provider = provider;
          conv.model = model ?? undefined;
        }
        // 跨对话引用：服务端二次解析（只认 ID + 位置，内容从磁盘重读）
        const refs: ConvRef[] = Array.isArray(refRequests)
          ? convStore.resolveRefs(refRequests)
          : [];
        const contextBlock = refsToContext(refs);

        // 本地知识库：按当前提问自动检索（可在「📚 知识库」面板关闭），命中片段作为参考资料随提问注入
        let kbHits: KbHit[] = [];
        let kbError = '';
        const kbCfg = store.app.kb;
        if (kbCfg?.enabled !== false && kbCfg?.autoSearch !== false) {
          try {
            kbHits = kbStoreFor(cwd).search(message, {
              topK: kbCfg?.topK ?? 5,
              maxChars: kbCfg?.maxChars ?? 4000,
            });
          } catch (e) {
            kbError = `知识库检索失败：${(e as Error).message}`;
          }
        }
        const kbBlock = buildKbContext(kbHits, kbCfg?.maxChars ?? 4000);
        const prompt = [message, contextBlock, kbBlock].filter(Boolean).join('\n\n');

        if (conv.messages.length === 0 && !conv.titleLocked) conv.title = autoTitle(message);
        conv.messages.push({
          role: 'user',
          text: message,
          ts: Date.now(),
          refs: refs.length ? refs : undefined,
          kb: kbHits.length ? kbHits.map((h) => ({
            kbId: h.kbId,
            kbName: h.kbName,
            docName: h.docName,
            heading: h.heading,
            ordinal: h.ordinal,
            score: h.score,
            snippet: h.snippet,
          })) : undefined,
        });
        convStore.save(conv); // 先落盘：即使中途崩溃也不丢用户输入

        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        send(res, { type: 'conversation', id: conv.id, title: conv.title });
        if (refs.length) send(res, { type: 'refs', refs });
        if (kbHits.length) {
          send(res, {
            type: 'kb',
            hits: kbHits.map((h) => ({
              kbId: h.kbId,
              kbName: h.kbName,
              docName: h.docName,
              heading: h.heading,
              ordinal: h.ordinal,
              score: h.score,
              snippet: h.snippet,
            })),
          });
        }
        if (kbError) send(res, { type: 'error', message: kbError });

        // 前端关掉页面 / 点停止 → 中止本轮，并把已有内容存下来
        const ac = new AbortController();
        let clientGone = false;
        res.on('close', () => {
          if (!res.writableEnded) {
            clientGone = true;
            ac.abort();
          }
        });

        const tools: ConvToolCall[] = [];
        let pending: { name: string; args: string } | null = null;
        let finalText = '';
        let lastError = '';

        try {
          finalText = await agent.run(prompt, {
            signal: ac.signal,
            onText: (delta) => send(res, { type: 'text', delta }),
            onReasoning: (delta) => send(res, { type: 'reasoning', delta }),
            onToolStart: (name, args) => {
              pending = { name, args: JSON.stringify(args ?? {}) };
              send(res, { type: 'tool_start', name, args });
            },
            onToolEnd: (name, result, okFlag, ms) => {
              tools.push({
                name,
                args: pending?.args ?? '',
                result: (result ?? '').slice(0, 4000),
                ok: okFlag,
                durationMs: ms,
              });
              pending = null;
              send(res, {
                type: 'tool_end',
                name,
                result: result.slice(0, 4000),
                ok: okFlag,
                durationMs: ms,
              });
            },
            onError: (message2) => {
              lastError = message2;
              send(res, { type: 'error', message: message2 });
            },
            onCompress: (info) => send(res, { type: 'compress', info }),
          });
        } catch (e) {
          const msg = (e as Error).message ?? String(e);
          if (!clientGone) {
            lastError = msg;
            send(res, { type: 'error', message: msg });
          } else {
            lastError = `已中断（${msg}）`;
          }
        }

        // 落盘：上下文 + 展示消息
        conv.history = sanitizeHistory(agent.history.slice());
        conv.summary = agent.summary;
        conv.compressedCount = agent.compressedCount;
        conv.compressedAt = agent.compressedAt || undefined;
        conv.messages.push({
          role: 'assistant',
          text: finalText,
          ts: Date.now(),
          tools: tools.length ? tools : undefined,
          error: lastError || undefined,
          provider: conv.provider,
          model: conv.model,
        });
        convStore.save(conv);
        if (!clientGone) {
          send(res, {
            type: 'done',
            id: conv.id,
            title: conv.title,
            summaryChars: agent.summary.length,
            compressedCount: agent.compressedCount,
            historyCount: agent.history.length,
          });
          res.end();
        }
        return;
      }

      if (req.method === 'POST' && route === '/api/clear') {
        const { conversationId } = JSON.parse((await readBody(req)) || '{}') as {
          conversationId?: string;
        };
        const id = conversationId ?? currentConvId;
        if (id) {
          convStore.clear(id);
          const a = agents.get(id);
          if (a) a.clear();
        }
        session.agent.clear();
        return json(res, { ok: true });
      }

      if (req.method === 'POST' && route === '/api/models/use') {
        const { provider, model } = JSON.parse((await readBody(req)) || '{}') as {
          provider?: string;
          model?: string;
        };
        if (!provider) return json(res, { error: '缺少 provider' }, 400);
        store.setActive(provider, model);
        session.agent.setModel(provider, model);
        if (currentConvId) {
          const a = agents.get(currentConvId);
          if (a) a.setModel(provider, model);
          const c = convStore.get(currentConvId);
          if (c) {
            c.provider = provider;
            c.model = model ?? undefined;
            convStore.save(c);
          }
        }
        return json(res, { ok: true });
      }

      // ---------- 自定义模型供应商 ----------
      if (req.method === 'POST' && route === '/api/providers') {
        const body = JSON.parse((await readBody(req)) || '{}') as Partial<ProviderDef> & {
          apiKey?: string;
          activate?: boolean;
        };
        try {
          if (!body.id && body.name) {
            body.id = suggestProviderId(body.name, store.models.providers.map((p) => p.id));
          }
          const def = normalizeProviderDef(body);
          // 明文 Key 一律写进 .env（不落 models.json），并记住变量名
          const rawKey = String(body.apiKey ?? '').trim();
          if (rawKey) {
            const envName =
              String(body.apiKeyEnv ?? '').trim() || `${def.id.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_API_KEY`;
            writeEnvVar(path.join(globalDir(), '.env'), envName, rawKey);
            def.apiKeyEnv = envName;
          }
          const r = store.upsertProvider(def, { activate: body.activate !== false });
          log(`模型供应商已保存：${def.id}（${def.name}，${def.protocol}）`);
          return json(res, { ok: true, created: r.created, file: r.file, id: def.id });
        } catch (e) {
          return json(res, { error: (e as Error).message }, 400);
        }
      }

      if (req.method === 'DELETE' && route.startsWith('/api/providers/')) {
        const id = decodeURIComponent(route.slice('/api/providers/'.length).split('/')[0]);
        if (!id) return json(res, { error: '缺少 id' }, 400);
        try {
          const r = store.removeProvider(id);
          log(`模型供应商已删除：${id}`);
          return json(res, { ok: true, hidden: r.hidden, file: r.file });
        } catch (e) {
          return json(res, { error: (e as Error).message }, 400);
        }
      }

      // 为已保存的厂商（含出厂预置）拉取在线模型列表并合并写回本地配置
      if (req.method === 'POST' && route === '/api/providers/fetch-models') {
        const { id } = JSON.parse((await readBody(req)) || '{}') as { id?: string };
        if (!id) return json(res, { error: '缺少 id' }, 400);
        try {
          const def = store.provider(id);
          // 拉取列表只依赖端点与密钥，不需要该厂商已配置模型
          const { provider, missingKeyEnv } = createProviderFromDef(def, undefined, { allowNoModel: true });
          const all = await provider.listModels();
          const chat = all.filter((m) => !NON_CHAT_MODEL_RE.test(m.toLowerCase()));
          if (!chat.length) {
            return json(res, { error: '服务返回了模型，但都被识别为非聊天模型；请检查 /v1/models 返回内容' }, 400);
          }
          const cfg = JSON.parse(JSON.stringify(store.models)) as typeof store.models;
          const target = cfg.providers.find((p) => p.id === id);
          if (!target) return json(res, { error: `未找到供应商 ${id}` }, 404);
          const existing = new Set(target.models.map((m) => m.id));
          const added = chat
            .filter((m) => !existing.has(m))
            .map((m) => ({ id: m, label: m, tools: true }));
          target.models = [...target.models, ...added];
          if (!target.defaultModel) target.defaultModel = chat[0]!;
          store.saveModels(cfg);
          log(`${def.name} 拉取模型：返回 ${all.length} 个，聊天模型 ${chat.length} 个，新增 ${added.length} 个`);
          return json(res, {
            ok: true,
            total: all.length,
            chatCount: chat.length,
            added: added.length,
            models: target.models.map((m) => ({ id: m.id, label: m.label, context: m.context, tools: m.tools })),
            missingKeyEnv,
          });
        } catch (e) {
          return json(res, { error: (e as Error).message }, 400);
        }
      }

      // 测试连通性 / 在线拉取模型列表（可传已保存的 id，也可传一份还没保存的 def）
      if (req.method === 'POST' && route === '/api/providers/test') {
        const body = JSON.parse((await readBody(req)) || '{}') as {
          id?: string;
          def?: Partial<ProviderDef>;
          mode?: 'chat' | 'models';
          model?: string;
          apiKey?: string;
        };
        try {
          let def: ProviderDef;
          if (body.def && !body.id) {
            def = normalizeProviderDef(body.def);
          } else {
            def = store.provider(body.id);
          }
          // 未保存的明文 Key 只在本次请求里生效
          if (body.apiKey) def = { ...def, apiKey: String(body.apiKey).trim() };
          if (body.mode !== 'models' && !body.model && !def.defaultModel && !def.models.length) {
            return json(res, { error: '该供应商还没有可用模型，请先拉取模型列表或填写一个模型 ID' }, 400);
          }
          const { provider, model, missingKeyEnv } = createProviderFromDef(def, body.model, {
            allowNoModel: body.mode === 'models',
          });
          if (body.mode === 'models') {
            const models = await provider.listModels();
            return json(res, { ok: true, models });
          }
          const started = Date.now();
          const out = await provider.chat({
            model,
            messages: [
              { role: 'system', content: '你是一个简洁的助手。' },
              { role: 'user', content: '只回复两个字：正常' },
            ],
            temperature: 0,
            maxTokens: 32,
          });
          return json(res, {
            ok: true,
            ms: Date.now() - started,
            model,
            reply: (out.message.content ?? '').trim() || '（空回复）',
            missingKeyEnv,
          });
        } catch (e) {
          return json(res, { error: (e as Error).message });
        }
      }

      // 在应用内直接保存 API Key（写入 ~/.simplework/.env）
      if (req.method === 'POST' && route === '/api/env') {
        const { key, value } = JSON.parse((await readBody(req)) || '{}') as {
          key?: string;
          value?: string;
        };
        if (!key || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
          return json(res, { error: '非法的环境变量名' }, 400);
        }
        const file = path.join(globalDir(), '.env');
        writeEnvVar(file, key, String(value ?? '').trim());
        store.reload();
        return json(res, { ok: true, file, hasKey: Boolean(process.env[key]) });
      }

      // 上下文自动压缩设置（写入 config.json，立即生效）
      if (req.method === 'POST' && route === '/api/config/compression') {
        const body = JSON.parse((await readBody(req)) || '{}') as Partial<typeof DEFAULT_CONTEXT_COMPRESSION>;
        const raw = { ...(store.app.agent?.contextCompression ?? DEFAULT_CONTEXT_COMPRESSION), ...body };
        const cfg = JSON.parse(JSON.stringify(store.app)) as typeof store.app;
        cfg.agent.contextCompression = {
          enabled: raw.enabled !== false,
          triggerMessages: Math.max(8, Math.min(1000, Number(raw.triggerMessages) || DEFAULT_CONTEXT_COMPRESSION.triggerMessages)),
          triggerChars: Math.max(2000, Math.min(5000000, Number(raw.triggerChars) || DEFAULT_CONTEXT_COMPRESSION.triggerChars)),
          keepRecentMessages: Math.max(2, Math.min(200, Number(raw.keepRecentMessages) || DEFAULT_CONTEXT_COMPRESSION.keepRecentMessages)),
          summaryMaxChars: Math.max(200, Math.min(20000, Number(raw.summaryMaxChars) || DEFAULT_CONTEXT_COMPRESSION.summaryMaxChars)),
          minOldMessages: Math.max(2, Math.min(100, Number(raw.minOldMessages) || DEFAULT_CONTEXT_COMPRESSION.minOldMessages)),
        };
        store.saveApp(cfg);
        return json(res, { ok: true, config: cfg.agent.contextCompression });
      }

      if (req.method === 'POST' && route === '/api/mcp/toggle') {
        const { id, enabled } = JSON.parse((await readBody(req)) || '{}') as {
          id?: string;
          enabled?: boolean;
        };
        if (!id) return json(res, { error: '缺少 id' }, 400);
        const cfg = JSON.parse(JSON.stringify(store.mcp)) as typeof store.mcp;
        cfg.servers = cfg.servers.map((s) => (s.id === id ? { ...s, enabled: Boolean(enabled) } : s));
        store.saveMcp(cfg);
        // 立即连接或断开
        await session.mcp.disconnect(id);
        if (enabled) {
          const def = store.mcp.servers.find((s) => s.id === id);
          if (def) {
            const st = await session.mcp.connect(def, cwd, 45000);
            session.mcpStatus = [...session.mcpStatus.filter((x) => x.id !== id), st];
            log(st.connected ? `MCP ${id} 已连接（${st.toolCount} 工具）` : `MCP ${id} 失败：${st.error}`);
            return json(res, { ok: true, status: st });
          }
        }
        session.mcpStatus = session.mcpStatus.filter((x) => x.id !== id);
        return json(res, { ok: true });
      }

      // 重新连接单个 MCP（不改配置，用于失败后重试 / 刷新工具列表）
      if (req.method === 'POST' && route === '/api/mcp/reconnect') {
        const { id } = JSON.parse((await readBody(req)) || '{}') as { id?: string };
        if (!id) return json(res, { error: '缺少 id' }, 400);
        const def = store.mcp.servers.find((s) => s.id === id);
        if (!def) return json(res, { error: 'MCP 不存在' }, 404);
        if (def.enabled === false) return json(res, { error: '该 MCP 已停用，请先启用' }, 400);
        await session.mcp.disconnect(id);
        const st = await session.mcp.connect(def, cwd, 45000);
        session.mcpStatus = [...session.mcpStatus.filter((x) => x.id !== id), st];
        log(st.connected ? `MCP ${id} 已连接（${st.toolCount} 工具）` : `MCP ${id} 失败：${st.error}`);
        return json(res, { ok: true, status: st });
      }

      // 新增/编辑自定义 MCP 服务器：支持单个 def，或 servers 数组一次保存多个
      if (req.method === 'POST' && route === '/api/mcp/save') {
        const raw = JSON.parse((await readBody(req)) || '{}') as Record<string, unknown>;
        const incoming = Array.isArray(raw.servers) ? raw.servers : [raw];
        if (!incoming.length) return json(res, { error: '没有可保存的 MCP 配置' }, 400);
        const defs: McpServerDef[] = [];
        for (const item of incoming) {
          const one = normalizeMcpDef(item);
          if (!one.ok) return json(res, { error: one.error }, 400);
          defs.push(one.def);
        }
        const cfg = JSON.parse(JSON.stringify(store.mcp)) as typeof store.mcp;
        for (const def of defs) {
          const idx = cfg.servers.findIndex((s) => s.id === def.id);
          // 校验：非自定义的内置 id 不允许被覆盖成自定义
          if (idx >= 0 && !cfg.servers[idx].custom) {
            return json(res, { error: `内置 MCP「${def.id}」不可编辑，请换一个标识` }, 400);
          }
          if (idx >= 0) cfg.servers[idx] = def;
          else cfg.servers.push(def);
        }
        store.saveMcp(cfg);
        // 保存后立即建立（或断开）连接：当前会话下一轮就能拿到新工具，无需重启
        const statuses = await Promise.all(
          defs.map(async (def) => {
            await session.mcp.disconnect(def.id);
            if (def.enabled === false) {
              return {
                id: def.id,
                name: def.name,
                enabled: false,
                transport: def.transport ?? 'stdio',
                connected: false,
                toolCount: 0,
                tools: [] as string[],
              };
            }
            const live = store.mcp.servers.find((s) => s.id === def.id) ?? def;
            const st = await session.mcp.connect(live, cwd, 45000);
            log(st.connected ? `MCP ${def.id} 已连接（${st.toolCount} 工具）` : `MCP ${def.id} 失败：${st.error}`);
            return st;
          }),
        );
        const touched = new Set(statuses.map((s) => s.id));
        session.mcpStatus = [...session.mcpStatus.filter((x) => !touched.has(x.id)), ...statuses];
        return json(res, { ok: true, id: defs[0].id, saved: defs.length, statuses });
      }

      // 删除自定义 MCP
      if (req.method === 'POST' && route === '/api/mcp/remove') {
        const { id } = JSON.parse((await readBody(req)) || '{}') as { id?: string };
        if (!id) return json(res, { error: '缺少 id' }, 400);
        const cfg = JSON.parse(JSON.stringify(store.mcp)) as typeof store.mcp;
        const found = cfg.servers.find((s) => s.id === id);
        if (!found) return json(res, { error: 'MCP 不存在' }, 404);
        if (!found.custom) return json(res, { error: '内置 MCP 不可删除' }, 400);
        cfg.servers = cfg.servers.filter((s) => s.id !== id);
        store.saveMcp(cfg);
        await session.mcp.disconnect(id);
        session.mcpStatus = session.mcpStatus.filter((x) => x.id !== id);
        return json(res, { ok: true });
      }

      if (req.method === 'GET' && route === '/api/skills/search') {
        const q = url.searchParams.get('q') ?? '';
        const outcome = await searchRemote(store, q, cwd);
        return json(res, { hits: outcome.hits.slice(0, 60), onlineError: outcome.onlineError });
      }

      if (req.method === 'POST' && route === '/api/skills/install') {
        const { spec } = JSON.parse((await readBody(req)) || '{}') as { spec?: string };
        if (!spec) return json(res, { error: '缺少 spec' }, 400);
        const r = await installSkill(store, spec, { cwd });
        skills.reload();
        return json(res, { ok: true, name: r.name, dir: r.dir });
      }

      if (req.method === 'POST' && route === '/api/skills/remove') {
        const { name } = JSON.parse((await readBody(req)) || '{}') as { name?: string };
        if (!name) return json(res, { error: '缺少 name' }, 400);
        removeSkill(store, name, cwd);
        skills.reload();
        return json(res, { ok: true });
      }

      // 读取 Skill 的 SKILL.md 正文（编辑回显）
      if (req.method === 'GET' && route === '/api/skills/read') {
        const name = (url.searchParams.get('name') ?? '').trim();
        if (!name) return json(res, { error: '缺少 name' }, 400);
        const meta = skills.get(name);
        if (!meta) return json(res, { error: 'Skill 不存在' }, 404);
        try {
          return json(res, { ok: true, name, content: fs.readFileSync(meta.file, 'utf8'), file: meta.file });
        } catch (e) {
          return json(res, { error: (e as Error).message }, 400);
        }
      }

      // 新建自定义 Skill（生成 SKILL.md 模板）
      if (req.method === 'POST' && route === '/api/skills/create') {
        const { name, description } = JSON.parse((await readBody(req)) || '{}') as {
          name?: string;
          description?: string;
        };
        const n = String(name ?? '').trim();
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(n)) {
          return json(res, { error: '名称只能用字母、数字、点、下划线、连字符，长度 1-64' }, 400);
        }
        if (skills.get(n)) return json(res, { error: '同名 Skill 已存在' }, 400);
        const dir = path.join(skillInstallDir(cwd), n);
        fs.mkdirSync(dir, { recursive: true });
        const desc = String(description ?? '').trim() || '一句话说明这个 Skill 做什么、什么时候该用它';
        const template = `---\nname: ${n}\ndescription: ${desc}\n---\n\n# ${n}\n\n## 适用场景\n\n- 场景 1\n\n## 操作步骤\n\n1. 第一步\n2. 第二步\n\n## 注意事项\n\n- 注意点\n`;
        fs.writeFileSync(path.join(dir, 'SKILL.md'), template, 'utf8');
        skills.reload();
        return json(res, { ok: true, name: n, dir });
      }

      // 保存 Skill 正文（仅可编辑用户目录里的自定义 Skill）
      if (req.method === 'POST' && route === '/api/skills/save') {
        const { name, content } = JSON.parse((await readBody(req)) || '{}') as {
          name?: string;
          content?: string;
        };
        const n = String(name ?? '').trim();
        if (!n || typeof content !== 'string') return json(res, { error: '缺少 name 或 content' }, 400);
        const meta = skills.get(n);
        if (!meta) return json(res, { error: 'Skill 不存在' }, 404);
        if (meta.scope === 'builtin') return json(res, { error: '内置 Skill 不可编辑' }, 400);
        try {
          fs.writeFileSync(meta.file, content, 'utf8');
          skills.reload();
          return json(res, { ok: true, name: n });
        } catch (e) {
          return json(res, { error: (e as Error).message }, 400);
        }
      }

      if (req.method === 'POST' && route === '/api/reload') {
        store.reload();
        skills.reload();
        return json(res, { ok: true });
      }

      // ---------- 本地知识库 ----------
      const kb = kbStoreFor(cwd);
      setOcrOptions(store.app.kb?.ocr);

      if (req.method === 'POST' && route === '/api/kb/create') {
        const { name, description } = JSON.parse((await readBody(req)) || '{}') as {
          name?: string;
          description?: string;
        };
        const meta = kb.create(name ?? '', description ?? '');
        return json(res, { ok: true, kb: meta });
      }

      if (req.method === 'POST' && route === '/api/kb/rename') {
        const { id, name } = JSON.parse((await readBody(req)) || '{}') as { id?: string; name?: string };
        if (!id) return json(res, { error: '缺少 id' }, 400);
        return json(res, { ok: true, kb: kb.rename(id, name ?? '') });
      }

      if (req.method === 'POST' && route === '/api/kb/remove') {
        const { id } = JSON.parse((await readBody(req)) || '{}') as { id?: string };
        if (!id) return json(res, { error: '缺少 id' }, 400);
        const ok = kb.remove(id);
        return json(res, { ok });
      }

      if (req.method === 'POST' && route === '/api/kb/toggle') {
        const { id, enabled } = JSON.parse((await readBody(req)) || '{}') as {
          id?: string;
          enabled?: boolean;
        };
        if (!id) return json(res, { error: '缺少 id' }, 400);
        return json(res, { ok: true, kb: kb.setEnabled(id, enabled !== false) });
      }

      // 桌面版：直接导入本机路径（不经过浏览器上传，大文件也快）
      if (req.method === 'POST' && route === '/api/kb/add-path') {
        const { id, paths } = JSON.parse((await readBody(req)) || '{}') as {
          id?: string;
          paths?: string[];
        };
        if (!id) return json(res, { error: '缺少 id' }, 400);
        if (!Array.isArray(paths) || !paths.length) return json(res, { error: '没有选择文件' }, 400);
        const added: { name: string; chunks: number }[] = [];
        const failed: { name: string; error: string }[] = [];
        for (const p of paths.slice(0, 200)) {
          try {
            const r = await kb.addPath(id, p);
            added.push({ name: r.doc.name, chunks: r.chunks });
          } catch (e) {
            failed.push({ name: path.basename(String(p)), error: (e as Error).message });
          }
        }
        return json(res, { ok: true, added, failed, docs: kb.docs(id), meta: kb.get(id) });
      }

      // 网页版：base64 上传
      if (req.method === 'POST' && route === '/api/kb/upload') {
        let raw = '';
        try {
          raw = await readBodyLimited(req, 140 * 1024 * 1024);
        } catch (e) {
          return json(res, { error: (e as Error).message }, 413);
        }
        const { id, files } = JSON.parse(raw || '{}') as {
          id?: string;
          files?: { name?: string; data?: string }[];
        };
        if (!id) return json(res, { error: '缺少 id' }, 400);
        if (!Array.isArray(files) || !files.length) return json(res, { error: '没有选择文件' }, 400);
        const added: { name: string; chunks: number }[] = [];
        const failed: { name: string; error: string }[] = [];
        for (const f of files.slice(0, 50)) {
          const name = String(f.name ?? 'untitled');
          try {
            const b64 = String(f.data ?? '').replace(/^data:[^,]*,/, '');
            const buf = Buffer.from(b64, 'base64');
            const r = await kb.addBuffer(id, name, buf);
            added.push({ name: r.doc.name, chunks: r.chunks });
          } catch (e) {
            failed.push({ name, error: (e as Error).message });
          }
        }
        return json(res, { ok: true, added, failed, docs: kb.docs(id), meta: kb.get(id) });
      }

      if (req.method === 'GET' && route === '/api/kb/docs') {
        const id = (url.searchParams.get('id') ?? '').trim();
        if (!id) return json(res, { error: '缺少 id' }, 400);
        const meta = kb.get(id);
        if (!meta) return json(res, { error: '知识库不存在' }, 404);
        return json(res, { ok: true, kb: meta, docs: kb.docs(id) });
      }

      if (req.method === 'POST' && route === '/api/kb/remove-doc') {
        const { id, docId } = JSON.parse((await readBody(req)) || '{}') as {
          id?: string;
          docId?: string;
        };
        if (!id || !docId) return json(res, { error: '缺少 id 或 docId' }, 400);
        const meta = kb.removeDoc(id, docId);
        return json(res, { ok: true, meta, docs: kb.docs(id) });
      }

      if (req.method === 'POST' && route === '/api/kb/search') {
        const { q, ids, topK } = JSON.parse((await readBody(req)) || '{}') as {
          q?: string;
          ids?: string[];
          topK?: number;
        };
        const query = String(q ?? '').trim();
        if (!query) return json(res, { error: '缺少检索词' }, 400);
        const t0 = Date.now();
        const hits = kb.search(query, {
          ids: Array.isArray(ids) && ids.length ? ids : undefined,
          topK: Math.max(1, Math.min(20, Number(topK) || 8)),
          maxChars: 12000,
        });
        return json(res, { ok: true, ms: Date.now() - t0, hits });
      }

      if (req.method === 'POST' && route === '/api/config/kb') {
        const body = JSON.parse((await readBody(req)) || '{}') as Record<string, unknown>;
        const next = { ...store.app };
        next.kb = {
          ...store.app.kb,
          ...(body.enabled != null ? { enabled: Boolean(body.enabled) } : {}),
          ...(body.autoSearch != null ? { autoSearch: Boolean(body.autoSearch) } : {}),
          ...(body.topK != null ? { topK: Math.max(1, Math.min(20, Number(body.topK) || 5)) } : {}),
          ...(body.maxChars != null ? { maxChars: Math.max(500, Math.min(20000, Number(body.maxChars) || 4000)) } : {}),
          ...(body.ocr != null ? {
            ocr: (() => {
              const o = body.ocr as { enabled?: boolean; maxPages?: number };
              return {
                enabled: o.enabled !== false,
                maxPages: Math.max(1, Math.min(500, Number(o.maxPages) || 20)),
              };
            })(),
          } : {}),
        };
        store.saveApp(next);
        setOcrOptions(store.app.kb?.ocr);
        return json(res, { ok: true, kb: store.app.kb });
      }

      if (req.method === 'POST' && route === '/api/reload') {
        store.reload();
        skills.reload();
        return json(res, { ok: true });
      }

      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
    } catch (e) {
      if (!res.headersSent) {
        json(res, { error: (e as Error).message }, 500);
      } else {
        try {
          send(res, { type: 'error', message: (e as Error).message });
          res.end();
        } catch {
          /* ignore */
        }
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });
  const actualPort = (server.address() as { port: number }).port;
  const url = `http://${host}:${actualPort}`;

  // MCP：桌面版后台连接，CLI 等待
  const connectMcp = opts.mcp ?? 'wait';
  if (connectMcp) {
    const runConnect = async () => {
      const statuses = await session.mcp.connectAll(store.mcp.servers, cwd, 45000);
      session.mcpStatus = statuses;
      for (const s of statuses) {
        log(s.connected ? `MCP ${s.id} 已连接（${s.toolCount} 工具）` : `MCP ${s.id} 失败：${s.error}`);
      }
    };
    if (connectMcp === 'wait') await runConnect();
    else void runConnect();
  }

  const close = async (): Promise<void> => {
    await session.dispose();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };

  if (opts.handleSignals) {
    const shutdown = () => {
      void close().finally(() => process.exit(0));
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  }

  if (opts.open ?? store.app.web.autoOpen) {
    const openCmd = process.platform === 'win32' ? 'start' : process.platform === 'darwin' ? 'open' : 'xdg-open';
    try {
      const { spawn } = await import('node:child_process');
      spawn(openCmd, [url], { detached: true, stdio: 'ignore', shell: process.platform === 'win32' }).unref();
    } catch {
      /* ignore */
    }
  }

  return { url, port: actualPort, cwd, close };
}
