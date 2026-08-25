/**
 * KDB engine/gap-discovery：自动知识缺口发现（M4）。
 * 三类缺口：① 覆盖缺口（boundary.includes 无 S/A 支撑）② 查询缺口（feedback 高查询低命中）
 *          ③ 多源缺口（单独立源条目 —— MB≥2 不达标）。
 * 输出：补料建议清单（影响 KPI 优先排序）。
 */
import type { Entry } from '../contracts/entry-contract.js';
import type { Claim } from '../contracts/claim-contract.js';
import { isIndependentChain, claimSources } from '../contracts/claim-contract.js';
import type { FeedbackAnalysis } from './feedback-analyzer.js';

export interface GapDiscovery {
  subdomain_gaps: Array<{ subdomain: string; note: string; urgency: 1 | 2 | 3 }>;
  query_gaps: Array<{ query_text: string; exposures: number; note: string; urgency: 1 | 2 | 3 }>;
  multi_source_gaps: Array<{ entry_id: string; sources: number; note: string; urgency: 1 | 2 | 3 }>;
}

export function discoverGaps(
  entries: Entry[],
  claims: Claim[],
  boundaryIncludes: string[],
  sandboxIds: Set<string>,
  feedback?: FeedbackAnalysis,
): GapDiscovery {
  const formal = entries.filter((e) => !sandboxIds.has(e.id) && e.lifecycle.status !== 'removed');

  // ① 覆盖缺口
  const subdomain_gaps: GapDiscovery['subdomain_gaps'] = [];
  for (const sub of boundaryIncludes) {
    const covered = formal.some((e) => (e.subdomain === sub || (e.tags ?? []).includes(sub)) && (e.tier === 'S' || e.tier === 'A'));
    if (!covered) subdomain_gaps.push({ subdomain: sub, note: `无 S/A 级条目支撑（覆盖率缺 1 项）`, urgency: 1 });
  }

  // ② 查询缺口（feedback 提供时）
  const query_gaps: GapDiscovery['query_gaps'] = (feedback?.knowledge_gaps ?? [])
    .filter((g) => g.hit_rate < 0.5)
    .map((g) => ({ query_text: g.query_text, exposures: g.exposures, note: g.note, urgency: g.exposures >= 4 ? 1 : 2 }));

  // ③ 多源缺口（核心条目单独立源）
  const multi_source_gaps: GapDiscovery['multi_source_gaps'] = [];
  for (const e of formal.filter((x) => x.tier === 'S' || x.tier === 'A')) {
    const refs = (e.evidence_refs ?? []).map((r) => claims.find((c) => c.claim_id === r.claim_id)).filter(Boolean) as Claim[];
    // v0.5 口径补齐：独立源 = 独立链的 claimSources 并集（与 MB/confidence 同口径）
    const independent = new Set<string>();
    for (const c of refs.filter((ci) => isIndependentChain(ci.chain_level))) for (const s of claimSources(c)) independent.add(s);
    if (independent.size < 2) {
      multi_source_gaps.push({
        entry_id: e.id, sources: independent.size,
        note: `独立源 ${independent.size} < 2：MB≥2 不达标（tier=${e.tier}）`,
        urgency: 1,
      });
    }
  }

  return {
    subdomain_gaps: subdomain_gaps.sort((a, b) => a.urgency - b.urgency),
    query_gaps: query_gaps.sort((a, b) => a.urgency - b.urgency),
    multi_source_gaps: multi_source_gaps.sort((a, b) => a.urgency - b.urgency),
  };
}
