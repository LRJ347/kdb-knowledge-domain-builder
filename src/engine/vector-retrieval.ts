/**
 * KDB engine/vector-retrieval：向量召回接线（kb_query use_semantic='vector'）。
 * 语义：P5 钉死——主链=图遍历；向量召回只是**候选提示**（永不穿透 tier_floor/不绕过图）。
 * 存储：workspace 侧缓存 `.vector-cache/{kit名}/`（不进包——P10；SSOT=entry 数据，mtime 失效重建）。
 */
import path from 'node:path';
import { stat, writeFile } from 'node:fs/promises';
import type { Entry } from '../contracts/entry-contract.js';
import { hashEmbed, IVFStore, LSHStore, type VectorStoreProvider } from './vector-store.js';

export interface VectorRetrievalOpts {
  dim?: number;          // 嵌入维度（默认 128）
  topK?: number;         // 召回数（默认 10）
  nprobe?: number;       // IVF 探测桶数（默认 8）
  provider?: 'auto' | 'ivf' | 'lsh' | 'faiss'; // auto：≥500k→faiss（可用）>50k→lsh；≤50k→ivf
  /** v0.5 语义主链：真语义嵌入（bge 等）注入——缺省 hashEmbed（词面近似） */
  embedFn?: (text: string) => Promise<number[]> | number[];
  /** v0.5 批量嵌入（一次模型调用 N 条——索引构建 5-10×；结果与串行等价——测试断言） */
  embedBatch?: (texts: string[]) => Promise<number[][]>;
  /** IVF 簇数（缺省 sqrt(n)） */
  nlist?: number;
}

export interface VectorRetrievalResult {
  hits: Array<{ id: string; score: number }>;
  from_cache: boolean;
  count: number;
  provider: string;
  provider_fallback?: string;
}

export function vectorCacheDir(kitDir: string): string {
  return path.join(path.dirname(kitDir), '.vector-cache', path.basename(kitDir));
}

async function embedText(entries: Entry[], dim: number, fn?: (text: string) => Promise<number[]> | number[], fnBatch?: (texts: string[]) => Promise<number[][]>) {
  const texts = entries.map((en) => `${en.title} ${en.title} ${en.content} ${(en.tags ?? []).join(' ')}`);
  // v0.5 批量嵌入：embedBatch 优先（一次模型调用 N 条——索引构建 5-10×；结果与串行等价——测试断言）
  if (fnBatch) {
    const vecs = await fnBatch(texts);
    return entries.map((en, i) => ({ id: en.id, embedding: vecs[i]! }));
  }
  const emb = fn ?? ((text: string) => hashEmbed(text, dim));
  return Promise.all(entries.map(async (en, i) => ({ id: en.id, embedding: await emb(texts[i]!) })));
}

/** 构建/装载向量库（mtime 失效；provider=auto：>50k→lsh 秒级建库，≤50k→ivf；embedFn 可插拔——bge 语义） */
export async function ensureVectorStore(
  kitDir: string, entries: Entry[], opts: VectorRetrievalOpts = {},
): Promise<{ store: VectorStoreProvider; from_cache: boolean; count: number; provider: string; provider_fallback?: string }> {
  const dim = opts.dim ?? 128;
  const embedLabel = opts.embedFn ? 'semantic' : 'hash';
  const dir = vectorCacheDir(kitDir);
  const mf = path.join(kitDir, 'domain.yaml');
  let mtime = 0;
  try { mtime = (await stat(mf)).mtimeMs; } catch { /* 新目录 */ }
  const kind0 = opts.provider ?? (entries.length >= 500_000 ? 'faiss' : entries.length > 50_000 ? 'lsh' : 'ivf');
  // store 工厂：faiss 动态探测（缺失/失败 → 回退 lsh——meta 标注 provider_fallback）
  const makeStore = async (k: string): Promise<{ store: VectorStoreProvider; kind: string; fallback?: string }> => {
    if (k === 'faiss') {
      const { tryCreateFaissStore } = await import('./vector-store-faiss.js');
      const s = await tryCreateFaissStore();
      if (s) return { store: s, kind: 'faiss' };
      return { store: new LSHStore(), kind: 'lsh', fallback: 'faiss-missing' };
    }
    if (k === 'lsh') return { store: new LSHStore(), kind: 'lsh' };
    return { store: new IVFStore({ nlist: opts.nlist, seed: 42 }), kind: 'ivf' };
  };
  const picked = await makeStore(kind0);
  const kind = picked.kind;
  const fallback = picked.fallback;
  const store = picked.store;
  await store.load(dir);
  const loadedCount = await store.count();
  if (loadedCount > 0) {
    // 已存在：校验元数据匹配（mtime——entry 变更 → 重建；embed 标签——hash/semantic 不混用）
    try {
      const fs = await import('node:fs/promises');
      const meta = JSON.parse(await fs.readFile(path.join(dir, 'meta.json'), 'utf-8')) as { mtime: number; count: number; embed?: string };
      if (meta.mtime === mtime && meta.embed === embedLabel) return { store, from_cache: true, count: meta.count, provider: kind, provider_fallback: fallback };
    } catch { /* meta 缺失 → 重建 */ }
  }
  const records = await embedText(entries, dim, opts.embedFn, opts.embedBatch);
  const freshPicked = await makeStore(kind0);
  await freshPicked.store.upsert(records);
  await freshPicked.store.save(dir);
  await writeFile(path.join(dir, 'meta.json'), JSON.stringify({ mtime, count: records.length, dim, provider: freshPicked.kind, provider_fallback: freshPicked.fallback, embed: embedLabel }), 'utf-8');
  return { store: freshPicked.store, from_cache: false, count: records.length, provider: freshPicked.kind, provider_fallback: freshPicked.fallback };
}

/** 查询向量召回（v0.5 起语义候选入主链——SEMANTIC 路径；embedFn 注入 bge 时基于真语义相似度） */
export async function vectorSearch(
  kitDir: string, entries: Entry[], query: string, opts: VectorRetrievalOpts = {},
): Promise<VectorRetrievalResult> {
  const { ensureVectorStore } = await import('./vector-retrieval.js');
  const { store, from_cache, count, provider, provider_fallback } = await ensureVectorStore(kitDir, entries, opts);
  const qv = opts.embedFn ? await opts.embedFn(query) : hashEmbed(query, opts.dim ?? 128);
  const hits = await store.search(qv, opts.topK ?? 10, opts.nprobe ?? 8);
  return { hits, from_cache, count, provider, provider_fallback };
}
