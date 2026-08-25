/**
 * KDB engine/kpi-calculator：八项质量门禁 KPI（DESIGN §2.4）。
 * 输入：entries（含 sandbox）/ claims / edges / conflicts / boundary。
 * 输出：quality_gates 对象（与 domain.yaml.schema 一致）。
 */
import type { Entry } from '../contracts/entry-contract.js';
import type { Claim } from '../contracts/claim-contract.js';
import { isIndependentChain, claimSources, TIER_MULTIPLIER } from '../contracts/claim-contract.js';
import type { Edge } from './graph-builder.js';
import { detectCyclesDirect } from './graph-builder.js';
import type { EntryVerificationRecord } from './verifier.js';

export interface KpiInput {
  entries: Entry[]; // 全部（含 sandbox，按 lifecycle.status 区分）
  claims: Claim[];
  edges: Edge[];
  /** detected：检测到的冲突对总数（含自动+人工）；registered：已登记 conflicts/ 的数量 */
  detectedConflicts?: number;
  registeredConflicts?: number;
  boundaryIncludes: string[];
  sandboxIds: Set<string>;
  /** 可选条目级验证结果；缺省兼容旧包，缺席不惩罚。 */
  verificationResults?: EntryVerificationRecord[];
}

export interface QualityGates {
  traceability_rate: number;
  tier_sa_ratio: number;
  verification_pass_rate: number;
  verification_coverage?: number;
  verification_completeness?: number;
  conflict_explicit_rate: number;
  coverage_rate: number;
  dangling_rate: number;
  claim_multi_support_rate: number;
  graph_health: { isolated_ratio: number; dangling_edges: number; cycles: number };
  status: 'PASSED' | 'CONDITIONAL' | 'FAILED';
  /** v0.3 Firewall：来源分布熵（归一化，<0.5 → 来源过于集中 WARN） */
  source_entropy?: number;
  /** v0.3 Firewall：知识污染检测判定（FAIL=阻断出包；WARN=CONDITIONAL 标注） */
  firewall_verdict?: 'PASS' | 'WARN' | 'FAIL';
}

export function calcKpi(input: KpiInput): QualityGates {
  const {
    entries, claims, edges, boundaryIncludes, sandboxIds,
    detectedConflicts = 0, registeredConflicts = 0,
  } = input;
  const formal = entries.filter((e) => !sandboxIds.has(e.id) && e.lifecycle.status !== 'removed');

  /* 1 溯源率：evidence_refs 全部指向 ledger-index 中存在的 claim */
  const claimIds = new Set(claims.map((c) => c.claim_id));
  const traceable = formal.filter((e) => (e.evidence_refs ?? []).every((r) => claimIds.has(r.claim_id)));
  const traceability_rate = formal.length ? traceable.length / formal.length : 0;

  /* 2 S+A 占比 */
  const sa = formal.filter((e) => e.tier === 'S' || e.tier === 'A').length;
  const tier_sa_ratio = formal.length ? sa / formal.length : 0;

  /* 3 验证通过率：M1 规则 = 非 sandbox 且非 U 级条目（U 级默认未验证不进统计） */
  const verifiable = formal.filter((e) => e.tier !== 'U');
  const verified = verifiable.filter((e) => e.confidence >= 0.5 && e.lifecycle.status === 'active');
  const verification_pass_rate = verifiable.length ? verified.length / verifiable.length : 0;
  const verificationRecords = input.verificationResults ?? [];
  const recordById = new Map(verificationRecords.map((r) => [r.entry_id, r]));
  const verification_coverage = verifiable.length ? verifiable.filter((e) => recordById.has(e.id)).length / verifiable.length : 0;
  const verification_completeness = verificationRecords.length
    ? verificationRecords.filter((r) => r.layers.every((l) => l.status !== 'na')).length / verificationRecords.length
    : 0;

  /* 4 冲突显式率（Kimi🔴8）：detected>0 时 = registered/detected（漏检=虚假通过被修复）；detected=0 时 =1（无冲突即显式） */
  const conflict_explicit_rate = detectedConflicts > 0
    ? Math.min(1, registeredConflicts / detectedConflicts)
    : 1;

  /* 5 覆盖率：boundary.includes 每项 ≥1 条 S/A 支撑 */
  const covered = boundaryIncludes.filter((sub) =>
    formal.some((e) => (e.subdomain === sub || e.tags?.includes(sub)) && (e.tier === 'S' || e.tier === 'A')));
  const coverage_rate = boundaryIncludes.length ? covered.length / boundaryIncludes.length : 0;

  /* 6 悬挂率：指向 removed/不存在的边（archive 不计） */
  const formalIds = new Set(formal.map((e) => e.id));
  const removedIds = new Set(entries.filter((e) => e.lifecycle.status === 'removed').map((e) => e.id));
  let dangling_edges = 0;
  for (const e of edges) {
    if (!formalIds.has(e.from) || !formalIds.has(e.to)) {
      if (!removedIds.has(e.from) && !removedIds.has(e.to)) dangling_edges += 1;
    }
  }
  const dangling_rate = edges.length ? dangling_edges / edges.length : 0;

  /* 7 多源支持率（Kimi🟡：分母=有 evidence_refs 的正式条目，B/C 级核心 claim 也计入） */
  const multiRef = formal.filter((e) => (e.evidence_refs ?? []).length > 0);
  const multi = multiRef.filter((e) => {
    const refs = (e.evidence_refs ?? []).map((r) => claims.find((c) => c.claim_id === r.claim_id)).filter(Boolean) as Claim[];
    const independentChains = refs.filter((c) => isIndependentChain(c.chain_level));
    const distinctSources = new Set<string>();
    for (const c of independentChains) for (const s of claimSources(c)) distinctSources.add(s);
    return distinctSources.size >= 2;
  });
  const claim_multi_support_rate = multiRef.length ? multi.length / multiRef.length : 0;

  /* 8 图健康 */
  const ids = new Set(formal.map((e) => e.id));
  const connected = new Set<string>();
  for (const e of edges) { if (ids.has(e.from) && ids.has(e.to)) { connected.add(e.from); connected.add(e.to); } }
  const isolated = formal.filter((e) => !connected.has(e.id)).length;
  const cycles = detectCyclesDirect(edges.filter((e) => e.type !== 'evidence'), ids); // v0.5：evidence 关联边（证据共引用）不计环——知识相关图 A↔B↔C 是正常拓扑，语义环（uses/supersedes/contradicts）才体现矛盾
  const isolated_ratio = formal.length ? isolated / formal.length : 0;

  /* 总判定 */
  const allPass =
    traceability_rate >= 1 &&
    tier_sa_ratio >= 0.6 &&
    verification_pass_rate >= 1 &&
    conflict_explicit_rate >= 1 &&
    coverage_rate >= 1 &&
    dangling_rate === 0 &&
    claim_multi_support_rate >= 0.7 &&
    isolated_ratio === 0 && dangling_edges === 0 && cycles === 0;
  const status: QualityGates['status'] = allPass ? 'PASSED' : 'CONDITIONAL';

  return {
    traceability_rate: round(traceability_rate),
    tier_sa_ratio: round(tier_sa_ratio),
    verification_pass_rate: round(verification_pass_rate),
    verification_coverage: round(verification_coverage),
    verification_completeness: round(verification_completeness),
    conflict_explicit_rate,
    coverage_rate: round(coverage_rate),
    dangling_rate: round(dangling_rate),
    claim_multi_support_rate: round(claim_multi_support_rate),
    graph_health: { isolated_ratio: round(isolated_ratio), dangling_edges, cycles },
    status,
  };
}

function round(n: number): number { return Math.round(n * 1000) / 1000; }

/** entry.confidence 默认值：§11.5 冻结公式 = tier_weight × evidence_support × verification_factor × conflict_state */
export function defaultConfidence(
  entry: Entry, claims: Claim[],
  conflictIds: Set<string> = new Set(),
  verificationFactor: number = 1.0,
): number {
  return confidenceComponents(entry, claims, conflictIds, verificationFactor).overall;
}

/** v0.4 解释性分解：confidence 单值保留；v0.6 在 evidence 内回收 claim quality 信号。
 * evidence 仍代表独立来源支持度；evidence_base/claim_quality 是可审计子分量。
 */
export interface ConfidenceComponents {
  authority: number;    // tier_weight：引用 claim 的 tier 乘数均值（来源权威）
  evidence: number;     // evidence_support × qualityFactor（向后兼容的总 evidence 维度）
  evidence_base: number; // evidence_support：独立源数（≥2→1.0 / 1→0.8 / 0→0.6）
  claim_quality: number; // 按独立来源平衡后的提取信号（0.5–1.0）
  verification: number; // verification_factor（默认 1.0；冻结/验证标记下调）
  consensus: number;    // conflict_state：条目涉冲突 → 0.85，否则 1.0
  overall: number;
}

export function confidenceComponents(
  entry: Entry, claims: Claim[],
  conflictIds: Set<string> = new Set(),
  verificationFactor: number = 1.0,
): ConfidenceComponents {
  const runtimeVerification = Math.max(0, Math.min(1, entry.verification_factor ?? verificationFactor));
  // 只有 support 证据进入正向质量均值；oppose/counter 交给 consensus 维度。
  // role 缺省按历史包兼容处理为 support。
  const refs = (entry.evidence_refs ?? [])
    .filter((r) => (r.role ?? 'support') === 'support')
    .map((r) => claims.find((c) => c.claim_id === r.claim_id))
    .filter(Boolean) as Claim[];
  if (!refs.length) {
    return {
      authority: 1,
      evidence: 0.6,
      evidence_base: 0.6,
      claim_quality: 0.75,
      verification: runtimeVerification,
      consensus: conflictIds.has(entry.id) ? 0.85 : 1,
      overall: round(entry.confidence * runtimeVerification),
    };
  }
  const authority = refs.reduce((s, c) => s + TIER_MULTIPLIER[c.tier_candidate ?? 'B'], 0) / refs.length;
  // v0.5 口径补齐：evidence 独立源 = 独立链的 claimSources 并集（含共识合并 sources[]——此前只算
  //  source_ref.ref → 共识合并的 S 条目恒 0.8 折扣，与 V1/MB 判定不一致）
  const independent = new Set<string>();
  for (const c of refs.filter((ci) => isIndependentChain(ci.chain_level))) for (const s of claimSources(c)) independent.add(s);
  const evidenceBase = independent.size >= 2 ? 1.0 : independent.size === 1 ? 0.8 : 0.6;

  // v0.6 连续化：提取器已有 0.5–1.0 信号，过去在 entry 公式中被完全丢弃。
  // 先按独立来源聚合，再跨来源取均值，避免“一本书拆出更多 claim”机械放大权重。
  // 信号目前未做模型校准，故仅允许 0–10% 调制；校准后再扩大幅度。
  const qualityBySource = new Map<string, number[]>();
  for (const c of refs) {
    const sourceIds = [...claimSources(c)];
    const ids = sourceIds.length ? sourceIds : ['__unknown__'];
    // buildEntry 在 claim-filter 前也会被单测/适配器直接调用；兼容提取器的
    // 临时 confidence 字段，避免把已给出的 0.9 误当成缺失而回落 0.75。
    const candidate = Number.isFinite(c.current_confidence)
      ? c.current_confidence
      : Number((c as Claim & { confidence?: unknown }).confidence);
    const raw = Number.isFinite(candidate) ? candidate : 0.75;
    const quality = Math.max(0.5, Math.min(1, raw));
    for (const source of ids) {
      const values = qualityBySource.get(source) ?? [];
      values.push(quality);
      qualityBySource.set(source, values);
    }
  }
  const sourceMeans = [...qualityBySource.values()].map((values) => values.reduce((s, v) => s + v, 0) / values.length);
  const claimQuality = sourceMeans.length
    ? sourceMeans.reduce((s, v) => s + v, 0) / sourceMeans.length
    : 0.75;
  const qualityFactor = 0.9 + 0.1 * ((claimQuality - 0.5) / 0.5);
  const evidence = evidenceBase * qualityFactor;
  const consensus = conflictIds.has(entry.id) ? 0.85 : 1.0;
  const overall = round(authority * evidence * runtimeVerification * consensus);
  return {
    authority: round(authority),
    evidence: round(evidence),
    evidence_base: evidenceBase,
    claim_quality: round(claimQuality),
    verification: runtimeVerification,
    consensus,
    overall,
  };
}
