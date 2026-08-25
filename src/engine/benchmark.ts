/**
 * KDB engine/benchmark：KDB-Bench（v0.3 四件套之一——模型优先评测）。
 * 立场：知识域的消费者是模型——所以评测"模型能否用这个域拿到高保真知识"，而不是给人打分。
 * 五类（全确定性，零 LLM——LLM 主观评判归双模型仲裁组件）：
 *  A 检索保真  probe（top-tier 关键词）× resolve：top1 保真率 / 图谱覆盖率 / 路径均分
 *  B 原子完整性  entry↔claim 溯源率 + 无死 claim（claim 覆盖）
 *  C 抗污染     firewall 判定映射 + 来源熵 + 替代率（superseded 占比）
 *  D 模型可用性  晶体合规率 + token 密度 + 重复身份 + 悬挂引用
 *  E 一致性     冲突显式率 + confidence 冻结合规率（§11.5）
 * 总分 = 0.25A + 0.20B + 0.25C + 0.15D + 0.15E；Grade：A≥0.85 / B≥0.7 / C≥0.5 / D 其余
 */
import type { Entry } from '../contracts/entry-contract.js';
import type { Claim } from '../contracts/claim-contract.js';
import type { Edge } from './graph-builder.js';
import type { KeywordIndex } from './index-builder.js';
import { rankHits } from './index-builder.js';
import { scoreQueryPaths } from './query-path-score.js';
import { scoreCrystal } from './prompt-crystal.js';
import { findDuplicateIdentities } from './knowledge-identity.js';
import { resolve as resolveQuery } from '../runtime/query.js';
import { buildGraphIndex } from './graph-index.js';
import { confidenceComponents } from './kpi-calculator.js';

export interface BenchCategory { score: number; detail: Record<string, unknown> }
export interface BenchReport {
  kit: { domain_id: string; version: string; entries: number; claims: number; edges: number };
  overall: { score: number; grade: 'A' | 'B' | 'C' | 'D' };
  categories: Record<string, BenchCategory>;
  note: string;
}

const round = (n: number) => Math.round(n * 1000) / 1000;
const clip = (n: number) => Math.max(0, Math.min(1, n));

export function runBench(
  entries: Entry[], claims: Claim[], edges: Edge[], index: KeywordIndex,
  domainYaml: Record<string, unknown>, sandboxIds: Set<string>,
): BenchReport {
  const formal = entries.filter((e) => !sandboxIds.has(e.id) && e.lifecycle.status !== 'removed');

  /* A 检索保真：S/A 条目标题关键词为 probe（≤8），resolve 后评估 top1 是否命中 S/A + 路径分 */
  const probes = formal
    .filter((e) => e.tier === 'S' || e.tier === 'A')
    .slice(0, 8)
    .map((e) => e.title)
    .filter(Boolean);
  let top1Fidelity = 0, pathSum = 0, hits = 0, directGraph = 0;
  const probeItems: Array<Record<string, unknown>> = [];
  for (const probe of probes) {
    const seeds = rankHits(formal, index, probe, 10);
    if (!seeds.length) { probeItems.push({ probe, hit: false, note: '关键词零命中' }); continue; }
    const scored = scoreQueryPaths(
      seeds.slice(0, 3).map((e) => ({ entry: e, path: [e.id] })), seeds.map((s) => s.id), edges, 2, claims);
    const top = scored[0];
    if (!top) continue;
    const topEntry = seeds.find((s) => s.id === top.entry_id)!;
    const isSA = topEntry.tier === 'S' || topEntry.tier === 'A';
    top1Fidelity += isSA ? 1 : 0;
    pathSum += top.score;
    hits += 1;
    if (top.klass === 'DIRECT' || top.klass === 'GRAPH') directGraph += 1;
    probeItems.push({ probe, hit: true, top: { entry_id: top.entry_id, klass: top.klass, score: top.score }, tier: topEntry.tier });
  }
  const nProbe = Math.max(1, probes.length);
  const retrieveScore = hits ? round(0.5 * (top1Fidelity / hits) + 0.3 * (directGraph / hits) + 0.2 * (pathSum / hits)) : 0;
  const retrieval_fidelity: BenchCategory = { score: retrieveScore, detail: { probes: nProbe, top1_fidelity: hits ? round(top1Fidelity / hits) : 0, graph_coverage: hits ? round(directGraph / hits) : 0, path_score_avg: hits ? round(pathSum / hits) : 0, items: probeItems } };

  /* B 原子完整性 */
  const claimIds = new Set(claims.map((c) => c.claim_id));
  const traceable = formal.filter((e) => (e.evidence_refs ?? []).every((r) => claimIds.has(r.claim_id)));
  const traceable_rate = formal.length ? traceable.length / formal.length : 0;
  const referenced = new Set(formal.flatMap((e) => (e.evidence_refs ?? []).map((r) => r.claim_id)));
  const claim_coverage = claims.length ? referenced.size / claims.length : 1;
  const atomic_integrity: BenchCategory = { score: round((traceable_rate + claim_coverage) / 2), detail: { traceable_rate: round(traceable_rate), claim_coverage: round(claim_coverage), dead_claims: claims.length - referenced.size } };

  /* C 抗污染 */
  const verdict = (domainYaml.quality_gates as Record<string, unknown>)?.firewall_verdict as string ?? 'PASS';
  const entropy = (domainYaml.quality_gates as Record<string, unknown>)?.source_entropy as number ?? 1;
  const verdictScore = verdict === 'PASS' ? 1 : verdict === 'WARN' ? 0.6 : 0;
  const superseded = edges.filter((e) => e.type === 'supersedes').length;
  const supersededRatio = edges.length ? superseded / edges.length : 0;
  const base = clip(verdictScore * 0.6 + (entropy > 0.8 ? 0.2 : entropy * 0.25) + (1 - supersededRatio) * 0.2);
  // 门禁语义：FAIL=阻断（0 分）；WARN=封顶 0.6——防火墙判定优先于子分
  const contaminationScore = verdict === 'FAIL' ? 0 : verdict === 'WARN' ? Math.min(base, 0.6) : base;
  const contamination: BenchCategory = { score: round(contaminationScore), detail: { firewall_verdict: verdict, source_entropy: entropy, superseded_ratio: round(supersededRatio), superseded_edges: superseded } };

  /* D 模型可用性 */
  const { compliance_rate, violations } = scoreCrystal(formal);
  const tokPerEntry = formal.length ? Math.round((formal.reduce((s, e) => s + e.content.length, 0) / 4) / formal.length) : 0;
  const dupes = findDuplicateIdentities(formal);
  const dupRatio = formal.length ? dupes.reduce((s, d) => s + d.entries.length - 1, 0) / formal.length : 0;
  const dangling = formal.flatMap((e) => (e.evidence_refs ?? []).filter((r) => !claimIds.has(r.claim_id))).length;
  const danglingRatio = formal.length ? dangling / formal.flatMap((e) => e.evidence_refs ?? []).length : 0;
  const tokScore = clip(1 - Math.max(0, tokPerEntry - 100) / 400);
  const model_usability: BenchCategory = { score: round(clip(compliance_rate * 0.4 + tokScore * 0.2 + (1 - dupRatio) * 0.2 + (1 - danglingRatio) * 0.2)), detail: { crystal_compliance: compliance_rate, crystal_violations: violations.length, tokens_per_entry: tokPerEntry, duplicate_ratio: round(dupRatio), duplicate_groups: dupes.length, dangling_refs: dangling, dangling_ratio: round(danglingRatio) } };

  /* E 一致性：冲突显式率 + confidence 冻结合规 */
  const conflictEdges = edges.filter((e) => e.type === 'contradicts');
  const conflictsRegistered = (domainYaml.stats as Record<string, unknown>)?.conflicts ?? 0;
  const conflictExplicit = conflictEdges.length ? Math.min(1, Number(conflictsRegistered) / conflictEdges.length) : 1;
  let freezeOk = 0;
  for (const e of formal) {
    const refs = (e.evidence_refs ?? []).map((r) => claims.find((c) => c.claim_id === r.claim_id)).filter(Boolean) as Claim[];
    if (!refs.length) { freezeOk += 1; continue; }
    // v0.4 bug 修复：冻结检查直接用 confidenceComponents（§11.5 唯一公式——权重/冲突因子与 TIER_MULTIPLIER 对齐，杜绝双份映射漂移）
    const expected = confidenceComponents(e, claims, new Set(conflictEdges.flatMap((x) => [x.from, x.to]))).overall;
    if (Math.abs(e.confidence - expected) <= 0.05) freezeOk += 1;
  }
  const freezeRate = formal.length ? freezeOk / formal.length : 1;
  const consistency: BenchCategory = { score: round(clip(conflictExplicit * 0.5 + freezeRate * 0.5)), detail: { conflict_explicit_rate: round(conflictExplicit), conflict_edges: conflictEdges.length, confidence_freeze_rate: round(freezeRate) } };

  const categories: Record<string, BenchCategory> = { retrieval_fidelity, atomic_integrity, contamination, model_usability, consistency };

  /* F 迁移抗性（v0.4：知识是否真的抽象——换域表面仍被检索；P11 领域无感——探针由域声明；无探针跳过不拖总分） */
  const shiftProbes = ((domainYaml.benchmark as { probes?: Array<{ query: string; expected: string[] }> })?.probes ?? []);
  if (shiftProbes.length) {
    const graphIdx = buildGraphIndex(edges);
    const probeItems: Array<Record<string, unknown>> = [];
    let probeHit = 0;
    for (const p of shiftProbes.slice(0, 20)) {
      const r = resolveQuery(formal, edges, index, p.query, { depth: 2, tier_floor: 'B', max_results: 5 }, sandboxIds, graphIdx);
      const topId = r.hits[0]?.entry.id ?? null;
      const hit = Boolean(topId && (p.expected ?? []).includes(topId));
      if (hit) probeHit += 1;
      probeItems.push({ query: p.query, expected: p.expected, top: topId, hit });
    }
    categories.transfer_robustness = { score: round(probeHit / shiftProbes.length), detail: { probes: shiftProbes.length, transfer_rate: round(probeHit / shiftProbes.length), items: probeItems } };
  }

  /* 总分：权重重归一化（无迁移探针 = 五类原权重；有探针 = transfer 0.15，原五类 ×0.85 缩放——不因有无探针而系统性偏差） */
  const weights: Record<string, number> = { retrieval_fidelity: 0.25, atomic_integrity: 0.2, contamination: 0.25, model_usability: 0.15, consistency: 0.15 };
  let weightedSum = 0;
  let weightSum = 0;
  for (const [name, cat] of Object.entries(categories)) {
    const w = Object.keys(weights).includes(name) ? weights[name]! * 0.85 : 0.15;
    weightedSum += w * cat.score;
    weightSum += w;
  }
  const overallRenorm = weightSum ? weightedSum / weightSum : 0;
  const finalOverall = overallRenorm;
  const finalGrade: BenchReport['overall']['grade'] = finalOverall >= 0.85 ? 'A' : finalOverall >= 0.7 ? 'B' : finalOverall >= 0.5 ? 'C' : 'D';

  return {
    kit: { domain_id: String(domainYaml.domain_id ?? ''), version: String(domainYaml.version ?? ''), entries: formal.length, claims: claims.length, edges: edges.length },
    overall: { score: round(finalOverall), grade: finalGrade },
    categories,
    note: 'KDB-Bench：模型优先评测（检索保真/原子完整/抗污染/模型可用/一致性 + 迁移抗性[域声明探针]）——全确定性零 LLM；主观评判归双模型仲裁（v0.3）',
  };
}
