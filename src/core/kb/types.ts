/** 本地知识库的数据结构（全部落在本机目录，不上传） */

export interface KbMeta {
  id: string;
  name: string;
  description?: string;
  /** 是否参与对话自动检索 */
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
  docCount: number;
  chunkCount: number;
  chars: number;
}

export interface KbDoc {
  id: string;
  name: string;
  ext: string;
  /** 字节数 */
  size: number;
  /** 抽取出的正文字符数 */
  chars: number;
  chunks: number;
  addedAt: number;
  /** 抽取失败时的原因（文档仍保留，便于排查） */
  error?: string;
}

export interface KbChunk {
  id: string;
  docId: string;
  docName: string;
  /** 文档内序号，从 1 开始 */
  ordinal: number;
  /** 所属标题（若能识别） */
  heading?: string;
  text: string;
}

export interface KbHit {
  kbId: string;
  kbName: string;
  docId: string;
  docName: string;
  ordinal: number;
  heading?: string;
  score: number;
  /** 命中位置附近的片段，用于界面展示 */
  snippet: string;
  /** 完整片段内容，用于注入模型 */
  text: string;
}

export interface KbChunkFile {
  version: number;
  docs: KbDoc[];
  chunks: KbChunk[];
}

export const SUPPORTED_EXTS = [
  '.md', '.markdown', '.txt', '.text', '.log', '.csv', '.tsv',
  '.json', '.jsonl', '.yaml', '.yml', '.xml', '.ini', '.conf', '.toml',
  '.html', '.htm', '.htmx',
  '.pdf', '.docx',
  '.sql', '.py', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.vue',
  '.java', '.go', '.rs', '.c', '.h', '.cpp', '.hpp', '.cs', '.php', '.rb',
  '.sh', '.ps1', '.bat', '.cmd', '.css', '.scss', '.less',
];
