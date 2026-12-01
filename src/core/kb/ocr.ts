import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { INSTALL_DIR } from '../paths.js';

const require = createRequire(import.meta.url);

/** 便携版 asar 内的路径换成真实解压路径（worker / wasm 必须走真实文件） */
export function unpackedPath(p: string): string {
  if (!p.includes(`app.asar${path.sep}`)) return p;
  const alt = p.replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);
  return fs.existsSync(alt) ? alt : p;
}

/** 中文语言包目录：优先环境变量（桌面版可覆盖），其次安装目录 */
export function langPath(): string {
  const env = (process.env.SIMPLEWORK_OCR_LANGPATH ?? '').trim();
  if (env && fs.existsSync(env)) return env;
  return unpackedPath(path.join(INSTALL_DIR, 'assets', 'tessdata'));
}

function corePath(): string {
  try {
    return unpackedPath(path.dirname(require.resolve('tesseract.js-core/package.json')));
  } catch {
    return '';
  }
}

function pdfWorkerSrc(): string {
  try {
    return pathToFileURL(
      unpackedPath(require.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs')),
    ).href;
  } catch {
    return '';
  }
}

export interface OcrStatus {
  ok: boolean;
  reason?: string;
}

/** 本地 OCR 是否可用（语言包 + wasm + PDF worker 齐全） */
export function ocrSupported(): OcrStatus {
  if (!fs.existsSync(path.join(langPath(), 'chi_sim.traineddata.gz'))) {
    return { ok: false, reason: '缺少中文语言包 assets/tessdata/chi_sim.traineddata.gz' };
  }
  if (!corePath()) return { ok: false, reason: '缺少 tesseract.js-core' };
  if (!pdfWorkerSrc()) return { ok: false, reason: '缺少 pdfjs-dist' };
  return { ok: true };
}

let options: { enabled: boolean; maxPages: number } = { enabled: true, maxPages: 20 };
export function setOcrOptions(next: { enabled?: boolean; maxPages?: number } | undefined): void {
  if (!next) return;
  options = {
    enabled: next.enabled !== false,
    maxPages: Math.max(1, Math.min(500, Number(next.maxPages) || 20)),
  };
}
export function ocrOptions(): { enabled: boolean; maxPages: number } {
  return { ...options };
}

type OcrWorker = {
  recognize: (image: Buffer | Uint8Array, options?: Record<string, unknown>) => Promise<{ data: { text: string } }>;
  terminate: () => Promise<void>;
};

let workerPromise: Promise<OcrWorker> | null = null;

async function getWorker(): Promise<OcrWorker> {
  if (workerPromise) return workerPromise;
  const st = ocrSupported();
  if (!st.ok) throw new Error(`OCR 不可用：${st.reason}`);
  workerPromise = (async () => {
    const mod = await import('tesseract.js' as string) as { createWorker: (langs: string, oem: number, opts: Record<string, unknown>) => Promise<OcrWorker> };
    return mod.createWorker('chi_sim', 1, {
      langPath: langPath(),
      corePath: corePath(),
      gzip: true,
      cacheMethod: 'readOnly',
      logger: () => { /* 不向控制台刷进度 */ },
    });
  })().catch((e) => {
    workerPromise = null;
    throw e;
  });
  return workerPromise;
}

/** 关闭单例 worker（进程退出或重新配置时调用） */
export async function shutdownOcr(): Promise<void> {
  const p = workerPromise;
  workerPromise = null;
  if (p) {
    try {
      const w = await p;
      await w.terminate();
    } catch {
      /* ignore */
    }
  }
}

/** OCR 结果清洗：去掉中文之间被误插入的空格、规范换行 */
export function normalizeOcrText(text: string): string {
  let s = String(text ?? '').replace(/\r/g, '');
  // tesseract 对中文常按字切分，如「通 道 台 账」；反复合并到稳定
  for (let i = 0; i < 6; i++) {
    const next = s.replace(/([\u3400-\u9fff])[ \t]+([\u3400-\u9fff])/g, '$1$2');
    if (next === s) break;
    s = next;
  }
  s = s
    .replace(/[ \t]+([\u3000-\u303f\uff00-\uffef])/g, '$1')
    .replace(/([\u3000-\u303f\uff00-\uffef])[ \t]+/g, '$1')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{4,}/g, '\n\n\n');
  return s.trim();
}

/** 识别一张图片（png/jpg/webp/bmp/tiff 等，tesseract 内部解码） */
export async function ocrImage(buf: Buffer): Promise<string> {
  if (!options.enabled) return '';
  const worker = await getWorker();
  const { data } = await worker.recognize(buf);
  return normalizeOcrText(data?.text ?? '');
}

/** ---------- PNG 编码：把 pdfjs 解出的原始像素交给 tesseract，无需原生 canvas ---------- */

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(b: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < b.length; i++) c = CRC_TABLE[(c ^ b[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

/** kind: 1=1bit 灰度(打包)，2=RGB24，3=RGBA32 */
function encodePng(width: number, height: number, raw: Uint8Array, kind: number): Buffer {
  const channels = kind === 1 ? 1 : kind === 3 ? 4 : 3;
  let src = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  if (kind === 1) {
    // 1 bit/px 展开成 8 bit/px，0=黑
    const out = Buffer.alloc(width * height);
    const stride = Math.ceil(width / 8);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const bit = (src[y * stride + (x >> 3)] >> (7 - (x & 7))) & 1;
        out[y * width + x] = bit ? 0 : 255;
      }
    }
    src = out;
  }
  const stride = width * channels;
  const scan = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    scan[y * (stride + 1)] = 0; // filter: none
    src.copy(scan, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = channels === 1 ? 0 : channels === 3 ? 2 : 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(scan)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * 扫描件 PDF：逐页取页面内最大的图像对象并 OCR。
 * 没有图像对象的页（纯文本/空白）跳过，因此文本型 PDF 不会被误处理。
 */
export async function ocrPdf(buf: Buffer): Promise<string> {
  if (!options.enabled) return '';
  const st = ocrSupported();
  if (!st.ok) throw new Error(`OCR 不可用：${st.reason}`);

  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs' as string) as {
    GlobalWorkerOptions: { workerSrc: string };
    OPS: Record<string, number>;
    getDocument: (o: Record<string, unknown>) => {
      promise: Promise<{
        numPages: number;
        getPage: (n: number) => Promise<{
          getOperatorList: () => Promise<{ fnArray: number[]; argsArray: unknown[][] }>;
          objs: { get: (id: string, cb: (v: PageImage | null) => void) => PageImage | null };
        }>;
      }>;
      destroy: () => Promise<void>;
    };
  };
  pdfjs.GlobalWorkerOptions.workerSrc = pdfWorkerSrc();

  const loadingTask = pdfjs.getDocument({
    data: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
    useSystemFonts: true,
    cMapUrl: unpackedPath(path.join(INSTALL_DIR, 'node_modules', 'pdfjs-dist', 'cmaps')) + '/',
  });
  const doc = await loadingTask.promise;
  const total = doc.numPages;
  const limit = Math.min(total, options.maxPages);
  const worker = await getWorker();
  const pages: string[] = [];

  try {
    for (let n = 1; n <= limit; n++) {
      const page = await doc.getPage(n);
      const ops = await page.getOperatorList();
      const imageIds: string[] = [];
      for (let i = 0; i < ops.fnArray.length; i++) {
        if (ops.fnArray[i] === pdfjs.OPS.paintImageXObject || ops.fnArray[i] === pdfjs.OPS.paintInlineImageXObject) {
          const id = (ops.argsArray[i]?.[0] as { objId?: string })?.objId ?? ops.argsArray[i]?.[0];
          if (typeof id === 'string') imageIds.push(id);
        }
      }
      let best: PageImage | null = null;
      for (const id of imageIds) {
        const img = await new Promise<PageImage | null>((resolve) => {
          try {
            const r = page.objs.get(id, (v) => resolve(v ?? null));
            if (r) resolve(r);
          } catch {
            resolve(null);
          }
        });
        if (!img?.data || !img.width || !img.height) continue;
        // 取页面里最大的图（扫描件整页图）；跳过小图标
        if (!best || img.width * img.height > best.width * best.height) best = img;
      }
      if (!best) continue;
      const png = encodePng(best.width, best.height, best.data, best.kind);
      const { data } = await worker.recognize(png);
      const text = normalizeOcrText(data?.text ?? '');
      if (text) pages.push(text);
    }
  } finally {
    await loadingTask.destroy().catch(() => { /* ignore */ });
  }

  let result = pages.join('\n\n');
  if (limit < total) result += `\n\n（本文档共 ${total} 页，已识别前 ${limit} 页）`;
  return result;
}

interface PageImage {
  width: number;
  height: number;
  kind: number;
  data: Uint8Array;
}
