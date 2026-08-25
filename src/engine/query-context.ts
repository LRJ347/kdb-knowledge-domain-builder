/**
 * KDB engine/query-context：查询上下文（100k 分片工程化的"读侧缓存"核心）。
 * 背景：kb_query 每次 readKit + resolve（每查询重建 pool/byId/graph）——100k 下每查询 ~50ms+。
 * 本层：kit 级一次构建（pool/byId/graphIndex；keywordIndex 由 kit 文件载入），LRU（≤8 kit，mtime 失效）——JSONL 仍 SSOT。
 * 另：walk 展开预算（max_expand——最坏 BFS 爆炸护栏，命中即 warning）。
 */
import { stat } from 'node:fs/promises';
import path from 'node:path';
import type { Entry } from '../contracts/entry-contract.js';
import type { KeywordIndex } from './index-builder.js';
import type { Edge } from './graph-builder.js';
import { buildGraphIndex, type GraphIndex } from './graph-index.js';

export interface QueryContext {
  entries: Entry[];            // 全量（含 sandbox——隔离在 resolve 内做，语义不变）
  byId: Map<string, Entry>;
  graph: GraphIndex;
  built_at: number;
}

export function buildQueryContext(entries: Entry[], edges: Edge[], _sandboxIds: Set<string> = new Set()): QueryContext {
  return { entries, byId: new Map(entries.map((e) => [e.id, e])), graph: buildGraphIndex(edges), built_at: Date.now() };
}

/* kit 级 LRU（domain.yaml mtime 失效——构建后 kit 变化即重建） */
interface CacheEntry { key: string; mtime: number; ctx: QueryContext; touched: number }
const CACHE = new Map<string, CacheEntry>();
const MAX_CACHE = 8;

export async function getQueryContext(kitDir: string, edges: Edge[], loadEntries: () => Promise<Entry[]>): Promise<QueryContext> {
  const mf = path.join(kitDir, 'domain.yaml');
  let mtime = 0;
  try { mtime = (await stat(mf)).mtimeMs; } catch { /* 目录缺失：按新构建处理 */ }
  const key = kitDir;
  const hit = CACHE.get(key);
  if (hit && hit.mtime === mtime) { hit.touched = Date.now(); return hit.ctx; }
  const entries = await loadEntries();
  const ctx = buildQueryContext(entries, edges);
  CACHE.set(key, { key, mtime, ctx, touched: Date.now() });
  if (CACHE.size > MAX_CACHE) {
    const oldest = [...CACHE.values()].sort((a, b) => a.touched - b.touched)[0];
    if (oldest) CACHE.delete(oldest.key);
  }
  return ctx;
}

export function clearQueryContextCache(): void { CACHE.clear(); }

/** 查询上下文使用统计（诊断/基准用） */
export function contextCacheStats(): { cached: number; capacity: number } {
  return { cached: CACHE.size, capacity: MAX_CACHE };
}
