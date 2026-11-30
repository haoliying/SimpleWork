import type { KbChunk } from './types.js';

/** 极简分词：英文/数字按词，中文按 2-gram（无需分词词典，中文召回稳定） */
export function tokenize(input: string): string[] {
  const s = String(input ?? '').toLowerCase();
  const out: string[] = [];
  for (const m of s.matchAll(/[a-z0-9][a-z0-9_+#.-]*/g)) {
    const w = m[0];
    if (w.length > 1 || /\d/.test(w)) out.push(w);
  }
  for (const m of s.matchAll(/[\u4e00-\u9fa5]+/g)) {
    const w = m[0];
    if (w.length === 1) out.push(w);
    else for (let i = 0; i < w.length - 1; i++) out.push(w.slice(i, i + 2));
  }
  return out;
}

export interface IndexedChunk {
  chunk: KbChunk;
  len: number;
}

export interface KbIndex {
  items: IndexedChunk[];
  postings: Map<string, Map<number, number>>;
  avgLen: number;
}

const K1 = 1.5;
const B = 0.75;

export function buildIndex(chunks: KbChunk[]): KbIndex {
  const items: IndexedChunk[] = [];
  const postings = new Map<string, Map<number, number>>();
  let totalLen = 0;

  chunks.forEach((chunk, idx) => {
    const bodyTerms = tokenize(chunk.text);
    // 标题单独加权：让「章节标题」命中排得更前
    const headTerms = chunk.heading ? tokenize(chunk.heading) : [];
    const tf = new Map<string, number>();
    for (const t of bodyTerms) tf.set(t, (tf.get(t) ?? 0) + 1);
    for (const t of headTerms) tf.set(t, (tf.get(t) ?? 0) + 2);
    const len = bodyTerms.length + headTerms.length * 2;
    totalLen += len;
    items.push({ chunk, len });
    for (const [term, n] of tf) {
      let posting = postings.get(term);
      if (!posting) {
        posting = new Map();
        postings.set(term, posting);
      }
      posting.set(idx, n);
    }
  });

  return { items, postings, avgLen: items.length ? totalLen / items.length : 0 };
}

export interface ScoredChunk {
  chunk: KbChunk;
  score: number;
}

export function searchIndex(index: KbIndex, query: string, topK: number): ScoredChunk[] {
  const terms = [...new Set(tokenize(query))];
  if (!terms.length || !index.items.length) return [];
  const N = index.items.length;
  const avgLen = index.avgLen || 1;
  const scores = new Map<number, number>();

  for (const term of terms) {
    const posting = index.postings.get(term);
    if (!posting) continue;
    const df = posting.size;
    const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
    for (const [idx, tf] of posting) {
      const len = index.items[idx].len || 1;
      const denom = tf + K1 * (1 - B + (B * len) / avgLen);
      const add = idf * ((tf * (K1 + 1)) / (denom || 1));
      scores.set(idx, (scores.get(idx) ?? 0) + add);
    }
  }

  const ranked = [...scores.entries()]
    .map(([idx, score]) => ({ chunk: index.items[idx].chunk, score }))
    .sort((a, b) => b.score - a.score);

  // 相对阈值：低于最高分 15% 的命中基本是噪音
  const best = ranked[0]?.score ?? 0;
  const floor = best * 0.15;
  return ranked.filter((r) => r.score >= floor).slice(0, Math.max(1, topK));
}

/** 截取命中词附近的片段，供界面展示 */
export function makeSnippet(text: string, query: string, radius = 110): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  const terms = [...new Set(tokenize(query))].sort((a, b) => b.length - a.length);
  const lower = flat.toLowerCase();
  let pos = -1;
  for (const t of terms) {
    const p = lower.indexOf(t);
    if (p >= 0) {
      pos = p;
      break;
    }
  }
  if (pos < 0) return flat.slice(0, radius * 2) + (flat.length > radius * 2 ? '…' : '');
  const start = Math.max(0, pos - radius);
  const end = Math.min(flat.length, pos + radius);
  return (start > 0 ? '…' : '') + flat.slice(start, end) + (end < flat.length ? '…' : '');
}
