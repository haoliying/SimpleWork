/** 文本切分：按标题与段落聚合成可检索的片段（chunk） */

export interface RawChunk {
  ordinal: number;
  heading?: string;
  text: string;
}

export interface ChunkOptions {
  /** 单块目标字符数 */
  maxChars: number;
  /** 长块切分时的重叠字符数 */
  overlap: number;
}

const HEADING_PATTERNS: RegExp[] = [
  /^\s{0,3}#{1,6}\s+(.{1,80})$/,                       // markdown 标题
  /^\s*第[一二三四五六七八九十百零〇\d]+[章节篇部分条]\s*\S{0,60}$/, // 第X章
  /^\s*[一二三四五六七八九十]+[、.．]\s*\S{1,40}$/,       // 一、
  /^\s*\d+(\.\d+){0,3}[、.．\s]\s*\S{1,60}$/,            // 1.1 标题
];

function headingOf(line: string): string | null {
  for (const re of HEADING_PATTERNS) {
    const m = re.exec(line);
    if (m) return (m[1] ?? line).trim().slice(0, 80);
  }
  return null;
}

function normalize(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/\u0000/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** 按句子边界切成不超过 max 的片段 */
function splitLong(text: string, max: number, overlap: number): string[] {
  const out: string[] = [];
  const sentences = text.split(/(?<=[。！？；!?;\n])/);
  let buf = '';
  for (const s of sentences) {
    if (!s) continue;
    if ((buf + s).length <= max) {
      buf += s;
      continue;
    }
    if (buf.trim()) out.push(buf.trim());
    if (s.length <= max) {
      buf = s;
    } else {
      // 单句仍然超长：硬切并保留少量重叠
      let i = 0;
      while (i < s.length) {
        const end = Math.min(s.length, i + max);
        out.push(s.slice(i, end).trim());
        if (end >= s.length) break;
        i = Math.max(i + 1, end - overlap);
      }
      buf = '';
    }
  }
  if (buf.trim()) out.push(buf.trim());
  return out.filter(Boolean);
}

export function splitChunks(input: string, opts: ChunkOptions): RawChunk[] {
  const text = normalize(input);
  if (!text) return [];
  const maxChars = Math.max(200, opts.maxChars);
  const overlap = Math.max(0, Math.min(opts.overlap, Math.floor(maxChars / 3)));

  const chunks: RawChunk[] = [];
  let heading: string | undefined;
  let buf = '';
  let ordinal = 0;

  const flush = () => {
    const body = buf.trim();
    buf = '';
    if (!body) return;
    if (body.length <= maxChars) {
      chunks.push({ ordinal: ++ordinal, heading, text: body });
      return;
    }
    for (const piece of splitLong(body, maxChars, overlap)) {
      chunks.push({ ordinal: ++ordinal, heading, text: piece });
    }
  };

  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const h = headingOf(line);
    if (h) {
      // 标题总是新块的起点，避免跨章节混在一起
      flush();
      heading = h;
      buf = line.trim() + '\n';
      continue;
    }
    if (!line.trim()) {
      if (buf.trim()) buf += '\n';
      continue;
    }
    buf += line + '\n';
    if (buf.length >= maxChars * 1.35) flush();
  }
  flush();

  // 太短的尾巴并入上一块（避免大量十几个字的碎片）
  const merged: RawChunk[] = [];
  for (const c of chunks) {
    const prev = merged[merged.length - 1];
    if (prev && c.text.length < 40 && prev.text.length + c.text.length <= maxChars * 1.2) {
      prev.text = `${prev.text}\n${c.text}`;
    } else {
      merged.push(c);
    }
  }
  return merged.map((c, idx) => ({ ...c, ordinal: idx + 1 }));
}
