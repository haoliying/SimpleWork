import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import { ocrImage, ocrPdf, ocrOptions, ocrSupported } from './ocr.js';

const require = createRequire(import.meta.url);

/** 纯文本类扩展名：直接按文本解码 */
const TEXT_EXTS = new Set([
  '.md', '.markdown', '.txt', '.text', '.log', '.csv', '.tsv',
  '.json', '.jsonl', '.yaml', '.yml', '.xml', '.ini', '.conf', '.toml',
  '.sql', '.py', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.vue',
  '.java', '.go', '.rs', '.c', '.h', '.cpp', '.hpp', '.cs', '.php', '.rb',
  '.sh', '.ps1', '.bat', '.cmd', '.css', '.scss', '.less', '.env', '.gitignore',
]);

/** 解码文本：优先 UTF-8，出现大量替换符时回退 GBK（Windows 中文文本常见） */
export function decodeText(buf: Buffer): string {
  let utf8: string | null = null;
  try {
    utf8 = new TextDecoder('utf-8', { fatal: false }).decode(buf);
  } catch {
    utf8 = null;
  }
  if (utf8 != null) {
    const bad = (utf8.match(/\uFFFD/g) ?? []).length;
    // 替换符占比很低说明就是 UTF-8（个别坏字节容忍）
    if (bad === 0 || bad / Math.max(1, utf8.length) < 0.002) return utf8;
  }
  try {
    return new TextDecoder('gbk', { fatal: false }).decode(buf);
  } catch {
    return utf8 ?? '';
  }
}

function decodeXmlEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_m, d) => String.fromCodePoint(Number(d)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/** ---------- docx：zip + word/document.xml，纯 Node 解析，不引依赖 ---------- */

interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  offset: number;
}

function readZipEntries(buf: Buffer): ZipEntry[] {
  // 从尾部找 EOCD（0x06054b50），注释最长 64KB
  const maxBack = Math.min(buf.length, 0xffff + 22);
  let eocd = -1;
  for (let i = buf.length - 22; i >= buf.length - maxBack && i >= 0; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('不是有效的 zip/docx 文件');
  const total = buf.readUInt16LE(eocd + 10);
  let ptr = buf.readUInt32LE(eocd + 16);
  const entries: ZipEntry[] = [];
  for (let i = 0; i < total; i++) {
    if (ptr + 46 > buf.length || buf.readUInt32LE(ptr) !== 0x02014b50) break;
    const method = buf.readUInt16LE(ptr + 10);
    const compressedSize = buf.readUInt32LE(ptr + 20);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const offset = buf.readUInt32LE(ptr + 42);
    const name = buf.subarray(ptr + 46, ptr + 46 + nameLen).toString('utf8');
    entries.push({ name, method, compressedSize, offset });
    ptr += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function readZipFile(buf: Buffer, entry: ZipEntry): Buffer {
  const nameLen = buf.readUInt16LE(entry.offset + 26);
  const extraLen = buf.readUInt16LE(entry.offset + 28);
  const start = entry.offset + 30 + nameLen + extraLen;
  const raw = buf.subarray(start, start + entry.compressedSize);
  if (entry.method === 0) return Buffer.from(raw);
  if (entry.method === 8) return zlib.inflateRawSync(raw);
  throw new Error(`不支持的 zip 压缩方式：${entry.method}`);
}

function docxParagraphText(p: string): string {
  const s = p
    // 先把 <w:t> 内容取出，其余标签丢弃，保留制表/换行
    .replace(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g, (_m, t: string) => t)
    .replace(/<w:tab\s*\/>/g, '\t')
    .replace(/<w:br\s*\/>/g, '\n')
    .replace(/<[^>]+>/g, '');
  return decodeXmlEntities(s).replace(/[ \t]+$/g, '');
}

function extractDocx(buf: Buffer): string {
  const entries = readZipEntries(buf);
  const target = entries.find((e) => e.name === 'word/document.xml');
  if (!target) throw new Error('docx 缺少 word/document.xml');
  const xml = readZipFile(buf, target).toString('utf8');
  const out: string[] = [];
  for (const m of xml.matchAll(/<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g)) {
    const t = docxParagraphText(m[1]);
    if (t.trim()) out.push(t);
  }
  // 极少数文档段落结构不规范，兜底按 <w:t> 收一遍
  if (!out.length) {
    const all = [...xml.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)]
      .map((x) => decodeXmlEntities(x[1]))
      .join('');
    if (all.trim()) out.push(all);
  }
  return out.join('\n');
}

/** ---------- pdf：可选依赖，装了才启用 ---------- */

type PdfParse = (buf: Buffer, opts?: Record<string, unknown>) => Promise<{ text: string }>;
let pdfLoader: PdfParse | null | undefined;

function loadPdfParse(): PdfParse | null {
  if (pdfLoader !== undefined) return pdfLoader;
  try {
    // 用 lib 入口，绕开 pdf-parse 包顶层入口的 debug 分支（它会读包内测试文件）
    pdfLoader = require('pdf-parse/lib/pdf-parse.js') as PdfParse;
  } catch {
    pdfLoader = null;
  }
  return pdfLoader;
}

export function pdfSupported(): boolean {
  return loadPdfParse() !== null;
}

/** 图片：直接 OCR */
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.bmp', '.tif', '.tiff', '.webp']);

async function extractPdf(buf: Buffer): Promise<string> {
  const parse = loadPdfParse();
  if (!parse) throw new Error('未安装 PDF 解析组件（pdf-parse），该文件未导入');
  let text = '';
  try {
    const r = await parse(buf, { max: 0 });
    text = String(r?.text ?? '');
  } catch (e) {
    text = '';
    if (!ocrOptions().enabled) throw e;
  }
  // 有文本层就用文本层（快且准）；扫描件/文本极少时走本地 OCR
  if (text.trim().length >= 30) return text;
  if (!ocrOptions().enabled) return text;
  const st = ocrSupported();
  if (!st.ok) return text;
  try {
    const ocrText = await ocrPdf(buf);
    return ocrText.trim() ? ocrText : text;
  } catch (e) {
    // OCR 失败时仍保留原文本层（可能只是个别页图像损坏）
    if (!text.trim()) throw new Error(`扫描件 OCR 失败：${(e as Error).message}`);
    return text;
  }
}

/** ---------- html：去标签保留可读文本 ---------- */

function extractHtml(html: string): string {
  const body = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ');
  const text = body
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6]|section|article|blockquote|pre)>/gi, '\n')
    .replace(/<\/t[dh]>/gi, '\t')
    .replace(/<li[^>]*>/gi, '- ')
    .replace(/<[^>]+>/g, '');
  return decodeXmlEntities(text)
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

export interface ExtractResult {
  text: string;
  ext: string;
  kind: 'text' | 'html' | 'docx' | 'pdf' | 'image';
}

/** 从本地文件抽取纯文本 */
export async function extractFile(filePath: string): Promise<ExtractResult> {
  const ext = path.extname(filePath).toLowerCase();
  const buf = fs.readFileSync(filePath);
  return extractBuffer(buf, ext);
}

export async function extractBuffer(buf: Buffer, extOrName: string): Promise<ExtractResult> {
  const ext = (extOrName.startsWith('.') ? extOrName : path.extname(extOrName)).toLowerCase();
  if (ext === '.docx') {
    return { text: extractDocx(buf), ext, kind: 'docx' };
  }
  if (ext === '.pdf') {
    return { text: await extractPdf(buf), ext, kind: 'pdf' };
  }
  if (IMAGE_EXTS.has(ext)) {
    if (!ocrOptions().enabled) throw new Error('图片 OCR 已在知识库设置中关闭');
    const st = ocrSupported();
    if (!st.ok) throw new Error(`图片 OCR 不可用：${st.reason}`);
    return { text: await ocrImage(buf), ext, kind: 'image' };
  }
  const raw = decodeText(buf);
  if (ext === '.html' || ext === '.htm' || ext === '.htmx') {
    return { text: extractHtml(raw), ext, kind: 'html' };
  }
  if (TEXT_EXTS.has(ext) || !ext) {
    return { text: raw.replace(/^\uFEFF/, ''), ext, kind: 'text' };
  }
  // 未知扩展名：按文本尝试，全是二进制垃圾就报错
  const printable = raw.slice(0, 2000).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');
  if (printable.length < raw.slice(0, 2000).length * 0.6) {
    throw new Error(`暂不支持的文件类型：${ext || '(无扩展名)'}`);
  }
  return { text: raw.replace(/^\uFEFF/, ''), ext, kind: 'text' };
}
