/**
 * KDB engine/index-builder：keyword 倒排索引（M1 唯一查询索引）。
 * 来源字段：title / tags / content（简单分词：中文按 2-gram+全词，英文按词边界）。
 */
import type { Entry, EntryType } from '../contracts/entry-contract.js';

export interface KeywordIndex {
  format: 'inverted';
  updated_at: string;
  entries: Record<string, { ids: string[]; aliases: string[] }>;
}

/** 中文 2-gram + 全词 + 英文词切分（零依赖朴素实现） */
export function tokenize(s: string): string[] {
  const tokens = new Set<string>();
  const cjk = s.match(/[\u4e00-\u9fff]+/g) ?? [];
  for (const seg of cjk) {
    tokens.add(seg);
    if (seg.length >= 2) { for (let i = 0; i + 2 <= seg.length; i++) tokens.add(seg.slice(i, i + 2)); }
  }
  for (const w of (s.match(/[a-zA-Z0-9][a-zA-Z0-9\-]*/g) ?? [])) tokens.add(w.toLowerCase());
  return [...tokens];
}

export function buildKeywordIndex(entries: Entry[]): KeywordIndex {
  const entriesMap: KeywordIndex['entries'] = {};
  // 100k 规模基准暴露：共享 token（内容高频词如"当/条件/执行"）bucket 到达 10 万后 `ids.includes()` 全表扫 → O(N²)
  // 修复：先 Set 累积，末尾一次性物化（保持插入顺序，语义不变）
  const buckets = new Map<string, Set<string>>();
  for (const en of entries) {
    const hay = [en.title, en.content, ...(en.tags ?? []), en.id].join(' ');
    for (const t of tokenize(hay)) {
      let set = buckets.get(t);
      if (!set) { set = new Set(); buckets.set(t, set); }
      set.add(en.id);
    }
  }
  for (const [t, set] of buckets) {
    entriesMap[t] = { ids: [...set], aliases: [] };
  }
  return { format: 'inverted', updated_at: new Date().toISOString(), entries: entriesMap };
}

/** 查询命中：token 交集 → 相关度（命中 token 数降序）。byId 预传（query-context 复用）避免每查询 O(N) 重建 */
export function rankHits(entries: Entry[], index: KeywordIndex, queryText: string, limit = 50, byId?: Map<string, Entry>): Entry[] {
  const tokens = tokenize(queryText);
  const scores = new Map<string, number>();
  for (const t of tokens) {
    for (const id of index.entries[t]?.ids ?? []) {
      scores.set(id, (scores.get(id) ?? 0) + 1);
    }
  }
  const idMap = byId ?? new Map(entries.map((e) => [e.id, e]));
  return [...scores.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([id]) => idMap.get(id))
    .filter((e): e is Entry => !!e);
}
