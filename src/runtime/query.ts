/**
 * KDB runtime/query：resolve 查询服务（读包不写包 + P5 图谱必达）。
 * 流程：keyword 命中 → 图遍历（uses/references/evidence/belongs_to 按 depth 展开）
 *       → tier_floor 过滤 → sandbox 隔离（默认不可见）→ 预算截断（depth/max_results/max_tokens）
 *       → conflict/supersedes 标注（supersedes 降级）→ explain（按语义层级分组）。
 * M1 注记：truncation_strategy 仅 tier_priority 实现（breadth_first/recency 为 M2 预留）。
 */
import type { Entry, Tier } from '../contracts/entry-contract.js';
import type { Edge } from '../engine/graph-builder.js';
import type { KeywordIndex } from '../engine/index-builder.js';
import type { PathScore } from '../engine/query-path-score.js';
import { rankHits } from '../engine/index-builder.js';
import { scoreQueryPaths } from '../engine/query-path-score.js';
import { buildGraphIndex, type GraphIndex } from '../engine/graph-index.js';

export interface ResolveOpts {
  depth?: 1 | 2 | 3;
  tier_floor?: Tier;
  max_results?: number;
  max_tokens?: number; // 内容 token 预算（朴素估算 content.length/4）
  truncation_strategy?: 'tier_priority' | 'breadth_first' | 'recency'; // M1 仅 tier_priority
  include_deprecated?: boolean;
  include_sandbox?: boolean; // 默认 false（§2.1 sandbox 隔离）
  explain?: boolean;
  /** v0.4 展开预算：图遍历已收集节点上限（默认 5000——最坏 BFS 爆炸护栏，命中即 warning） */
  max_expand?: number;
}

export interface ResolveResult {
  query: string;
  hits: Array<{ entry: Entry; path: string[]; tier: Tier; confidence: number }>;
  graph_subset: Edge[];
  warnings: string[];
  explain_path?: string[];
  /** explain 语义轨迹（M2 完善）：每节点带 type/tier/confidence/到达边——对应 §2.5 查询路径语义 */
  explain_trace?: Array<{ id: string; type: string; tier: Tier; confidence: number; via?: string }>;
  /** v0.3 查询路径分：每命中 DIRECT/GRAPH/FUZZY 分类 + 评分（模型优先——路径可信度与内容同时可见） */
  path_scores?: PathScore[];
}

const EDGE_TYPES: Record<Edge['type'], boolean> = {
  uses: true, references: true, evidence: true, belongs_to: true, contradicts: false, supersedes: false,
};
const TIER_RANK: Record<Tier, number> = { S: 5, A: 4, B: 3, C: 2, U: 1 };
/** 朴素 token 估算（§2.5 max_tokens 预算；M2 接入 LLM 前按此核算） */
function estimateTokens(entries: Entry[]): number {
  return entries.reduce((s, e) => s + Math.ceil((e.content?.length ?? 0) / 4), 0);
}

export function resolve(
  entries: Entry[],
  edges: Edge[],
  index: KeywordIndex,
  queryText: string,
  opts: ResolveOpts = {},
  sandboxIds: Set<string> = new Set(),
  graphIndex?: GraphIndex,
  byIdPre?: Map<string, Entry>,
  semanticIds: string[] = [], // v0.5 语义召回种子（bge——候选池融合；SEMANTIC 路径分类）
): ResolveResult {
  const {
    depth = 2, tier_floor = 'B', max_results = 20, max_tokens = 4000,
    include_deprecated = false, include_sandbox = false, explain = false,
    truncation_strategy = 'tier_priority', max_expand = 5000,
  } = opts;
  const warnings: string[] = [];
  if (truncation_strategy !== 'tier_priority') warnings.push(`truncation_strategy=${truncation_strategy} 为 M2 预留，M1 按 tier_priority 执行`);

  // sandbox 隔离：默认剔除（§2.1），include_sandbox 显式放宽（P3 可存不可污染）
  // v0.4 bug 修复：byIdPre（全量上下文）曾使 seeds/walk 绕过 pool——inPool 显式收紧（P3 沙箱不可泄漏）
  const inPool = (e: Entry): boolean =>
    (include_sandbox || !sandboxIds.has(e.id)) &&
    (e.lifecycle.status === 'active' || (include_deprecated && e.lifecycle.status === 'deprecated'));
  const pool = entries.filter(inPool);
  const supersededIds = new Set(edges.filter((e) => e.type === 'supersedes').map((e) => e.from));

  const kwSeeds = rankHits(pool, index, queryText, 10, byIdPre).filter(inPool);
  // v0.5 语义种子融合：关键词未命中的语义召回（bge）附加为种子——SEMANTIC 路径（可能相关）；
  //  去重（已在 keyword 种子 → 不重复）；P5 保持：tier_floor/预算照常在 resolve 过滤
  const byIdL = byIdPre ?? new Map(pool.map((e) => [e.id, e]));
  const semOnly = semanticIds
    .map((id) => byIdL.get(id))
    .filter((e): e is Entry => !!e && inPool(e) && !kwSeeds.some((s) => s.id === e.id));
  const seeds = [...kwSeeds, ...semOnly].filter(inPool).slice(0, 15);

  const byId = byIdPre ?? new Map(pool.map((e) => [e.id, e]));
  // v0.4 图索引加速层：预建复用（JSONL 仍是 SSOT）；无索引时现建（行为/语义完全一致）
  const graph = graphIndex ?? buildGraphIndex(edges);
  const { adjacency, reverseBelongsTo } = graph;
  let expandWarned = false;

  const gathered = new Map<string, { entry: Entry; path: string[]; via?: string }>();
  const walk = (id: string, path: string[], level: number, via?: string) => {
    if (level > depth) return;
    const en = byId.get(id);
    if (!en || !inPool(en)) return;
    gathered.set(id, { entry: en, path, via });
    const next: Array<{ id: string; via: string }> = [];
    for (const edge of adjacency.get(id) ?? []) { const to = byId.get(edge.to); if (to && inPool(to)) next.push({ id: edge.to, via: `${edge.type}:${edge.from}→${edge.to}` }); }
    for (const term of reverseBelongsTo.get(id) ?? []) { const to = byId.get(term); if (to && inPool(to)) next.push({ id: term, via: `belongs_to(reverse):${id}→${term}` }); }
    for (const n of next) {
      if (gathered.has(n.id)) continue;
      if (gathered.size >= max_expand) { expandWarned = true; return; } // v0.4 展开预算护栏（最坏 BFS 爆炸）
      walk(n.id, [...path, n.id], level + 1, n.via);
    }
  };
  for (const s of seeds) walk(s.id, [s.id], 1);
  if (expandWarned) warnings.push(`图遍历展开达预算（${max_expand}）——结果可能不完整（超大连通图防护）`);

  // tier_floor 过滤；supersedes 降级（被替代条目 confidence×0.5 后置——Kimi🟡）
  const floorRank = TIER_RANK[tier_floor];
  let hits = [...gathered.values()]
    .filter(({ entry }) => TIER_RANK[entry.tier] >= floorRank)
    .map((h) => ({
      ...h,
      confidence: (supersededIds.has(h.entry.id) ? h.entry.confidence * 0.5 : h.entry.confidence),
    }) as { entry: Entry; path: string[]; confidence: number })
    .sort((a, b) => TIER_RANK[b.entry.tier] - TIER_RANK[a.entry.tier] || b.confidence - a.confidence);

  // 预算截断：max_results（条目数）+ max_tokens（内容 token）
  if (estimateTokens(hits.map((h) => h.entry)) > max_tokens) {
    let acc = 0;
    const kept: typeof hits = [];
    for (const h of hits) {
      acc += Math.ceil((h.entry.content?.length ?? 0) / 4);
      if (acc > max_tokens) break;
      kept.push(h);
    }
    warnings.push(`token 预算：命中 ${hits.length} → 保留 ${kept.length}（朴素估算 ${max_tokens} tokens）`);
    hits = kept;
  }
  if (hits.length > max_results) {
    hits = hits.slice(0, max_results);
    warnings.push(`预算截断：保留 ${max_results}（tier_priority）`);
  }

  // conflict/supersedes 标注（Kimi🟡：supersedes 对被替代条目加降级警告）
  const conflictEdges = edges.filter((e) => e.type === 'contradicts' && hits.some((h) => h.entry.id === e.from));
  const superEdges = edges.filter((e) => e.type === 'supersedes' && hits.some((h) => h.entry.id === e.from));
  for (const c of conflictEdges) warnings.push(`冲突标记：${c.from} ↔ ${c.to}（见 conflicts/，已裁决）`);
  for (const s of superEdges) warnings.push(`演化标记：${s.from} 已被 ${s.to} 替代（${s.date}），confidence 已降级`);

  // graph_subset：命中节点出发 + 指向（Kimi🟡 修复）
  const hitIds = new Set(hits.map((h) => h.entry.id));
  const seedIds = new Set(seeds.map((s) => s.id));
  const graph_subset = edges.filter((e) =>
    hitIds.has(e.from) || hitIds.has(e.to) || seedIds.has(e.from) || seedIds.has(e.to));

  const result: ResolveResult = {
    query: queryText,
    hits: hits.map(({ entry, path, confidence }) => ({ entry, path, tier: entry.tier, confidence })),
    graph_subset,
    warnings,
  };
  // v0.3 查询路径分：基于最终命中（含截断后）打路径分——模型消费时路径可信度与内容同屏
  result.path_scores = scoreQueryPaths(hits, seeds.map((s) => s.id), edges, depth, [], new Set(semOnly.map((s) => s.id)));
  if (explain) {
    // explain 语义轨迹（M2 完善）：按语义层级排序（concept→principle/framework→case/term/data），带 type/tier/confidence
    const order: Record<string, number> = { concept: 0, principle: 1, framework: 1, case: 2, term: 2, data: 2 };
    const explainTrace: NonNullable<ResolveResult['explain_trace']> = hits[0]
      ? hits[0].path
          .map((id) => byId.get(id))
          .filter((e): e is Entry => !!e)
          .sort((a, b) => (order[a.type] ?? 3) - (order[b.type] ?? 3))
          .map((e) => ({ id: e.id, type: e.type, tier: e.tier, confidence: e.confidence }))
      : [];
    result.explain_trace = explainTrace;
    result.explain_path = explainTrace.map((t) => t.id);
  }
  return result;
}
