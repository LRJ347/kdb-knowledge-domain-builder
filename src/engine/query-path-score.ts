/**
 * KDB engine/query-path-score：查询路径分（v0.3 四件套之一——模型优先）。
 * 立场：模型消费知识时，"这条知识怎么来的"与"这条知识多可信"同样重要——
 *      路径分类让模型一眼看清：图谱必达锚点 / 边可达 / 纯文本模糊命中。
 * 分类（确定性子）：
 *  DIRECT：关键词种子命中 且 参与图（有边）——图谱必达锚点
 *  GRAPH ：由种子经边/反向 belongs_to 可达（hops>0）
 *  FUZZY ：关键词种子命中 但 零边支持（纯文本匹配——可信度提示）
 *  NONE  ：既非种子也不可达（异常兜底）
 * 评分（0-1，确定性文档化公式）：score = classWeight × (0.35×seed + 0.25×tier + 0.25×support + 0.15×reach)
 *  classWeight：DIRECT=1.0 / GRAPH=0.75 / FUZZY=0.5 / NONE=0.25 —— 保证类序单调（锚点 > 图可达 > 纯文本）
 */
import type { Entry, Tier } from '../contracts/entry-contract.js';
import type { Claim } from '../contracts/claim-contract.js';
import { claimSources } from '../contracts/claim-contract.js';
import type { Edge } from './graph-builder.js';

export type PathClass = 'DIRECT' | 'GRAPH' | 'FUZZY' | 'SEMANTIC' | 'NONE';

export interface PathScore {
  entry_id: string;
  klass: PathClass;
  hops: number;
  seed_rank: number; // 种子名次（0 起；-1 = 非种子）
  score: number;
  components: { seed: number; tier: number; support: number; reach: number };
  path_cost: number; // 模型侧 token 成本（content 朴素估算）
  note?: string;
}

const TIER_NORM: Record<Tier, number> = { S: 1, A: 0.8, B: 0.6, C: 0.4, U: 0.2 };

/** hits 与 seeds/edges 对齐后打分（纯函数——resolve 与 bench 共用）
 *  v0.5：semanticIds（语义召回种子——非关键词命中）→ SEMANTIC 类（classWeight 0.6——
 *  DIRECT 1.0 > GRAPH 0.75 > SEMANTIC 0.6 > FUZZY 0.5：语义=可能相关，图谱确认才升级） */
export function scoreQueryPaths(
  hits: Array<{ entry: Entry; path: string[] }>,
  seedIds: string[], // 有序（rankHits 名次 = 下标）
  edges: Edge[],
  depth: number,
  claims: Claim[] = [],
  semanticIds: Set<string> = new Set(),
): PathScore[] {
  const seedRank = new Map(seedIds.map((id, i) => [id, i]));
  return hits.map(({ entry, path }) => {
    const rank = seedRank.get(entry.id) ?? -1;
    const hasEdges = edges.some((e) => e.from === entry.id || e.to === entry.id);
    const hops = rank >= 0 ? 0 : Math.max(0, path.length - 1);
    const klass: PathClass = rank >= 0
      ? (semanticIds.has(entry.id) ? 'SEMANTIC' : hasEdges ? 'DIRECT' : 'FUZZY')
      : (path.length > 1 ? 'GRAPH' : 'NONE');

    const seedComp = rank >= 0
      ? Math.max(0.1, 1 - rank / 10)
      : Math.max(0.05, 0.7 - hops / (depth + 2));
    const tierComp = TIER_NORM[entry.tier];
    const sources = new Set<string>();
    for (const r of entry.evidence_refs ?? []) {
      const c = claims.find((cc) => cc.claim_id === r.claim_id);
      if (c) for (const s of claimSources(c)) sources.add(String(s));
    }
    const supportComp = sources.size >= 2 ? 1 : sources.size === 1 ? 0.6 : 0.3;
    const reachComp = Math.max(0, 1 - hops / (depth + 1));

    const classWeight = klass === 'DIRECT' ? 1 : klass === 'GRAPH' ? 0.75 : klass === 'SEMANTIC' ? 0.6 : klass === 'FUZZY' ? 0.5 : 0.25;
    const score = Number((classWeight * (0.35 * seedComp + 0.25 * tierComp + 0.25 * supportComp + 0.15 * reachComp)).toFixed(3));
    const path_cost = Math.ceil((entry.content?.length ?? 0) / 4);
    const note = klass === 'FUZZY' ? '纯文本命中（无图支持）——仅作线索，非图谱必达' : klass === 'DIRECT' ? '图谱必达锚点（种子+有边）' : klass === 'GRAPH' ? `边可达（hops=${hops}）` : klass === 'SEMANTIC' ? '语义召回候选（可能相关——未确认关系；图谱关联后升 DIRECT/GRAPH）' : undefined;
    return { entry_id: entry.id, klass, hops, seed_rank: rank, score, components: { seed: seedComp, tier: tierComp, support: supportComp, reach: reachComp }, path_cost, note };
  });
}

/** 路径分汇总（bench 用）：DIRECT/GRAPH 占比、均分 */
export function summarizePathScores(scores: PathScore[]): { direct: number; graph: number; fuzzy: number; score_avg: number; graph_coverage: number } {
  const n = scores.length || 1;
  const direct = scores.filter((s) => s.klass === 'DIRECT').length;
  const graph = scores.filter((s) => s.klass === 'GRAPH').length;
  const fuzzy = scores.filter((s) => s.klass === 'FUZZY').length;
  const avg = Number((scores.reduce((a, b) => a + b.score, 0) / n).toFixed(3));
  const graphCoverage = Number(((direct + graph) / n).toFixed(3));
  return { direct, graph, fuzzy, score_avg: avg, graph_coverage: graphCoverage };
}
