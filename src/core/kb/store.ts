import fs from 'node:fs';
import path from 'node:path';
import { globalDir, projectDir } from '../paths.js';
import { extractBuffer, extractFile, pdfSupported } from './extract.js';
import { ocrSupported } from './ocr.js';
import { splitChunks } from './chunk.js';
import { buildIndex, makeSnippet, searchIndex } from './search.js';
import type { KbIndex } from './search.js';
import type { KbChunk, KbChunkFile, KbDoc, KbHit, KbMeta } from './types.js';

const MAX_FILE_BYTES = 30 * 1024 * 1024;
const MAX_CHUNKS_PER_KB = 60000;
const DEFAULT_CHUNK_CHARS = 800;
const DEFAULT_OVERLAP = 120;

/** 知识库根目录：有项目级 .simplework 就放项目级，否则放用户级（与其它配置一致） */
export function kbDir(cwd: string = process.cwd()): string {
  const base = projectDir(cwd) ?? globalDir();
  return path.join(base, 'kb');
}

function nowId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

function safeName(name: string): string {
  return (
    name
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120) || 'untitled'
  );
}

function readJson<T>(file: string, fallback: T): T {
  try {
    if (!fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

function writeJson(file: string, data: unknown): void {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data), 'utf8');
  fs.renameSync(tmp, file);
}

export interface AddResult {
  doc: KbDoc;
  chunks: number;
  meta: KbMeta;
}

export interface SearchOptions {
  /** 只在这些库内检索；不传则检索所有已启用的库 */
  ids?: string[];
  topK?: number;
  /** 结果片段总字符上限 */
  maxChars?: number;
}

export class KbStore {
  readonly dir: string;
  private chunkCache = new Map<string, { mtimeMs: number; data: KbChunkFile }>();
  private indexCache = new Map<string, { mtimeMs: number; index: KbIndex }>();

  constructor(dir?: string) {
    this.dir = dir ?? kbDir();
  }

  private kbPath(id: string): string {
    if (!/^[a-z0-9_-]+$/i.test(id)) throw new Error('知识库 ID 非法');
    return path.join(this.dir, id);
  }

  private metaFile(id: string): string {
    return path.join(this.kbPath(id), 'kb.json');
  }

  private chunksFile(id: string): string {
    return path.join(this.kbPath(id), 'chunks.json');
  }

  list(): KbMeta[] {
    try {
      if (!fs.existsSync(this.dir)) return [];
      return fs
        .readdirSync(this.dir, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => readJson<KbMeta | null>(path.join(this.dir, d.name, 'kb.json'), null))
        .filter((m): m is KbMeta => Boolean(m && m.id))
        .sort((a, b) => b.updatedAt - a.updatedAt);
    } catch {
      return [];
    }
  }

  get(id: string): KbMeta | null {
    return readJson<KbMeta | null>(this.metaFile(id), null);
  }

  create(name: string, description = ''): KbMeta {
    const clean = String(name ?? '').trim();
    if (!clean) throw new Error('知识库名称不能为空');
    const id = nowId('kb');
    const dir = this.kbPath(id);
    fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
    const meta: KbMeta = {
      id,
      name: clean.slice(0, 60),
      description: description.slice(0, 200),
      enabled: true,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      docCount: 0,
      chunkCount: 0,
      chars: 0,
    };
    writeJson(this.metaFile(id), meta);
    writeJson(this.chunksFile(id), { version: 1, docs: [], chunks: [] } satisfies KbChunkFile);
    return meta;
  }

  rename(id: string, name: string): KbMeta {
    const meta = this.get(id);
    if (!meta) throw new Error('知识库不存在');
    const clean = String(name ?? '').trim();
    if (!clean) throw new Error('名称不能为空');
    meta.name = clean.slice(0, 60);
    meta.updatedAt = Date.now();
    writeJson(this.metaFile(id), meta);
    return meta;
  }

  setEnabled(id: string, enabled: boolean): KbMeta {
    const meta = this.get(id);
    if (!meta) throw new Error('知识库不存在');
    meta.enabled = Boolean(enabled);
    meta.updatedAt = Date.now();
    writeJson(this.metaFile(id), meta);
    return meta;
  }

  remove(id: string): boolean {
    const dir = this.kbPath(id);
    if (!fs.existsSync(dir)) return false;
    fs.rmSync(dir, { recursive: true, force: true });
    this.chunkCache.delete(id);
    this.indexCache.delete(id);
    return true;
  }

  private loadChunks(id: string, refresh = false): KbChunkFile {
    const file = this.chunksFile(id);
    let mtimeMs = 0;
    try {
      mtimeMs = fs.statSync(file).mtimeMs;
    } catch {
      // 文件还没建好
    }
    const cached = this.chunkCache.get(id);
    if (!refresh && cached && cached.mtimeMs === mtimeMs) return cached.data;
    const data = readJson<KbChunkFile>(file, { version: 1, docs: [], chunks: [] });
    this.chunkCache.set(id, { mtimeMs, data });
    return data;
  }

  private saveChunks(id: string, data: KbChunkFile): void {
    writeJson(this.chunksFile(id), data);
    this.chunkCache.delete(id);
    this.indexCache.delete(id);
  }

  private syncMeta(id: string, data: KbChunkFile): KbMeta {
    const meta = this.get(id);
    if (!meta) throw new Error('知识库不存在');
    meta.docCount = data.docs.length;
    meta.chunkCount = data.chunks.length;
    meta.chars = data.docs.reduce((a, d) => a + (d.chars || 0), 0);
    meta.updatedAt = Date.now();
    writeJson(this.metaFile(id), meta);
    return meta;
  }

  docs(id: string): KbDoc[] {
    return this.loadChunks(id).docs.slice().sort((a, b) => b.addedAt - a.addedAt);
  }

  /** 导入本地路径（桌面版直接用这个，省一次上传） */
  async addPath(id: string, filePath: string): Promise<AddResult> {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) throw new Error('不是文件');
    if (stat.size > MAX_FILE_BYTES) {
      throw new Error(`文件超过 ${Math.round(MAX_FILE_BYTES / 1024 / 1024)}MB：${path.basename(filePath)}`);
    }
    const r = await extractFile(filePath);
    return this.commit(id, path.basename(filePath), r.text, stat.size, r.ext);
  }

  /** 导入内存中的文件（网页端上传走这个） */
  async addBuffer(id: string, fileName: string, buf: Buffer): Promise<AddResult> {
    if (buf.length > MAX_FILE_BYTES) {
      throw new Error(`文件超过 ${Math.round(MAX_FILE_BYTES / 1024 / 1024)}MB：${fileName}`);
    }
    const r = await extractBuffer(buf, fileName);
    return this.commit(id, path.basename(fileName), r.text, buf.length, r.ext);
  }

  private commit(id: string, fileName: string, text: string, size: number, ext: string): AddResult {
    const meta = this.get(id);
    if (!meta) throw new Error('知识库不存在');
    const data = this.loadChunks(id, true);

    // 同名文档视为更新：先移除旧版本，避免重复片段
    const existed = data.docs.find((d) => d.name === fileName);
    if (existed) {
      data.docs = data.docs.filter((d) => d.id !== existed.id);
      data.chunks = data.chunks.filter((c) => c.docId !== existed.id);
      try {
        for (const f of fs.readdirSync(path.join(this.kbPath(id), 'docs'))) {
          if (f.startsWith(existed.id)) fs.rmSync(path.join(this.kbPath(id), 'docs', f), { force: true });
        }
      } catch {
        /* 原文件没找到就忽略 */
      }
    }

    const docId = nowId('doc');
    const body = text.trim();
    const doc: KbDoc = {
      id: docId,
      name: fileName,
      ext,
      size,
      chars: body.length,
      chunks: 0,
      addedAt: Date.now(),
    };

    if (!body) {
      doc.error = '没有抽取到文本（可能是扫描件或空文件）';
      data.docs.push(doc);
      this.saveChunks(id, data);
      return { doc, chunks: 0, meta: this.syncMeta(id, data) };
    }

    const pieces = splitChunks(body, { maxChars: DEFAULT_CHUNK_CHARS, overlap: DEFAULT_OVERLAP });
    const chunks: KbChunk[] = pieces.map((p) => ({
      id: `${docId}#${p.ordinal}`,
      docId,
      docName: fileName,
      ordinal: p.ordinal,
      heading: p.heading,
      text: p.text,
    }));
    doc.chunks = chunks.length;

    // 原文件留档，方便回溯与重建索引
    try {
      fs.mkdirSync(path.join(this.kbPath(id), 'docs'), { recursive: true });
      fs.writeFileSync(path.join(this.kbPath(id), 'docs', `${docId}${ext || '.txt'}`), body, 'utf8');
    } catch {
      /* 留档失败不影响检索 */
    }

    data.docs.push(doc);
    data.chunks.push(...chunks);
    if (data.chunks.length > MAX_CHUNKS_PER_KB) {
      data.chunks = data.chunks.slice(data.chunks.length - MAX_CHUNKS_PER_KB);
      const keep = new Set(data.chunks.map((c) => c.docId));
      data.docs = data.docs.filter((d) => keep.has(d.id));
    }
    this.saveChunks(id, data);
    return { doc, chunks: chunks.length, meta: this.syncMeta(id, data) };
  }

  removeDoc(id: string, docId: string): KbMeta {
    const data = this.loadChunks(id, true);
    const doc = data.docs.find((d) => d.id === docId);
    data.docs = data.docs.filter((d) => d.id !== docId);
    data.chunks = data.chunks.filter((c) => c.docId !== docId);
    this.saveChunks(id, data);
    if (doc) {
      try {
        for (const f of fs.readdirSync(path.join(this.kbPath(id), 'docs'))) {
          if (f.startsWith(doc.id)) fs.rmSync(path.join(this.kbPath(id), 'docs', f), { force: true });
        }
      } catch {
        /* 忽略 */
      }
    }
    return this.syncMeta(id, data);
  }

  private indexOf(id: string): KbIndex {
    const file = this.chunksFile(id);
    let mtimeMs = 0;
    try {
      mtimeMs = fs.statSync(file).mtimeMs;
    } catch {
      /* 空库 */
    }
    const cached = this.indexCache.get(id);
    if (cached && cached.mtimeMs === mtimeMs) return cached.index;
    const data = this.loadChunks(id);
    const index = buildIndex(data.chunks);
    this.indexCache.set(id, { mtimeMs, index });
    return index;
  }

  search(query: string, opts: SearchOptions = {}): KbHit[] {
    const q = String(query ?? '').trim();
    if (!q) return [];
    const topK = Math.max(1, Math.min(50, opts.topK ?? 5));
    const maxChars = Math.max(300, opts.maxChars ?? 4000);
    const all = this.list();
    const targets = opts.ids?.length
      ? all.filter((m) => opts.ids!.includes(m.id))
      : all.filter((m) => m.enabled);

    const hits: KbHit[] = [];
    for (const meta of targets) {
      const idx = this.indexOf(meta.id);
      for (const s of searchIndex(idx, q, topK)) {
        hits.push({
          kbId: meta.id,
          kbName: meta.name,
          docId: s.chunk.docId,
          docName: s.chunk.docName,
          ordinal: s.chunk.ordinal,
          heading: s.chunk.heading,
          score: s.score,
          snippet: makeSnippet(s.chunk.text, q),
          text: s.chunk.text,
        });
      }
    }
    hits.sort((a, b) => b.score - a.score);

    // 多库检索时保证来源多样性：先给每个有命中的库留一个代表片段（最多占一半名额），
    // 剩余名额仍按相关度补，避免某个大库把所有结果都占满。
    if (targets.length > 1 && hits.length) {
      const topOfKb = new Map<string, KbHit>();
      for (const h of hits) if (!topOfKb.has(h.kbId)) topOfKb.set(h.kbId, h);
      const tops = [...topOfKb.values()].sort((a, b) => b.score - a.score);
      const quota = Math.max(1, Math.min(tops.length, Math.ceil(topK / 2)));
      const picked: KbHit[] = tops.slice(0, quota);
      for (const h of hits) {
        if (picked.length >= topK) break;
        const dup = picked.some((p) => p.kbId === h.kbId && p.docId === h.docId && p.ordinal === h.ordinal);
        if (dup) continue;
        picked.push(h);
      }
      picked.sort((a, b) => b.score - a.score);
      hits.length = 0;
      hits.push(...picked);
    }

    // 同一份资料可能同时存在于多个库，内容相同的片段只保留分数最高的一条
    const seen = new Set<string>();
    const uniq = hits.filter((h) => {
      const key = `${h.docName}|${h.text.slice(0, 120)}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    if (uniq.length !== hits.length) {
      hits.length = 0;
      hits.push(...uniq);
    }

    // 控制注入体积：按分数从高到低装，直到超过 maxChars
    const picked: KbHit[] = [];
    let used = 0;
    for (const h of hits) {
      if (picked.length >= topK) break;
      const cost = h.text.length;
      if (picked.length && used + cost > maxChars) continue;
      picked.push(h);
      used += cost;
    }
    return picked;
  }

  stats(): { dir: string; pdf: boolean; ocr: { ok: boolean; reason?: string }; totalDocs: number; totalChunks: number; enabled: number } {
    const list = this.list();
    return {
      dir: this.dir,
      pdf: pdfSupported(),
      ocr: ocrSupported(),
      totalDocs: list.reduce((a, m) => a + (m.docCount || 0), 0),
      totalChunks: list.reduce((a, m) => a + (m.chunkCount || 0), 0),
      enabled: list.filter((m) => m.enabled).length,
    };
  }
}

/** 把检索结果拼成注入模型的参考资料块 */
export function buildKbContext(hits: KbHit[], maxChars = 4000): string {
  if (!hits.length) return '';
  const lines: string[] = [
    '【本地知识库参考】以下是本机知识库里检索到的片段，请优先依据这些内容回答；引用时用 [K1]、[K2] 标注来源编号。若与问题无关，请忽略。',
  ];
  let used = 0;
  hits.forEach((h, i) => {
    const head = `[K${i + 1}] 来源：${h.docName}${h.heading ? ` · ${h.heading}` : ''} · 第 ${h.ordinal} 段`;
    const body = h.text.length > 1200 ? `${h.text.slice(0, 1200)}…` : h.text;
    const block = `${head}\n${body}`;
    if (used + block.length > maxChars) return;
    used += block.length;
    lines.push(block);
  });
  if (lines.length === 1) return '';
  return lines.join('\n\n');
}

let sharedStore: KbStore | null = null;
let sharedDir = '';

/** 同一进程内复用（带缓存），目录变了才重建 */
export function kbStoreFor(cwd: string = process.cwd()): KbStore {
  const dir = kbDir(cwd);
  if (!sharedStore || sharedDir !== dir) {
    sharedStore = new KbStore(dir);
    sharedDir = dir;
  }
  return sharedStore;
}

export { safeName };
