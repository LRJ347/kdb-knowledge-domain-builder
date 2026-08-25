/**
 * KDB engine/verifier：四层验证 + V4 Gate（MBDF 移植版——协议 SSOT 阈值，代码只执行不复制数字）。
 * - V-REF 引用权威：chain_level L3/L4 + tier_candidate 一致性（确定性）
 * - V-REAL 真实世界：真实案例集资源（域 manifest 声明；无 → na，产物标记 PARTIALLY-VERIFIED）
 * - V-NEG 反例：反例集（构造者独立——协议纪律）；无 → na
 * - V-E2E 端到端：场景集；无 → na
 * - V4 语义不变量：semantic_invariants 蒸馏前后保留（关键词覆盖启发式；LLM judge 可注入）
 * 输出判定：verified / conditional / rejected（映射 Protocol §11 判定矩阵精神）。
 */
import type { Entry } from '../contracts/entry-contract.js';
import type { Claim } from '../contracts/claim-contract.js';
import { isIndependentChain } from '../contracts/claim-contract.js';
import { tokenize } from './index-builder.js';

export interface VerifyResources {
  /** V-REAL 真实案例集（域声明：evaluation_unit 目标 + 真实数据）；缺失 → V-REAL=na */
  real_cases?: Array<{ unit?: string; entry_ids?: string[]; kids?: string[]; result: 'confirmed' | 'refuted' | 'unclear'; source?: 'runtime' | 'external' | 'domain-case' | 'e2e'; case_id?: string }>;
  /** V-NEG 反例集（构造者 ≠ 设计者——协议纪律由消费方保证） */
  counter_examples?: Array<{ description: string; is_violation: boolean; entry_ids?: string[] }>;
  /** V-E2E 端到端场景（hard_constraints + quality 评分标准） */
  e2e_scenarios?: Array<{ name: string; constraints_met: boolean; quality_score: number; min_quality: number; entry_ids?: string[] }>;
  /** V4 语义不变量 judge（注入 LLM；无 → 关键词启发式） */
  invariant_judge?: (entry: Entry, invariant: string) => Promise<{ preserved: boolean; note: string }>;
}

export interface LayerResult {
  id: 'V-REF' | 'V-REAL' | 'V-NEG' | 'V-E2E' | 'V4-GATE';
  status: 'pass' | 'conditional' | 'na' | 'rejected';
  detail: string;
}

export interface VerifyOutcome {
  verdict: 'verified' | 'conditional' | 'rejected';
  layers: LayerResult[];
}

/** 条目级验证结果；构建 artifact 与运行时回放共同消费，避免只落一个总分。 */
export interface EntryVerificationRecord {
  entry_id: string;
  verdict: VerifyOutcome['verdict'];
  layers: LayerResult[];
  verified_at: string;
}

/** V-REF：引用权威校验（tier_candidate L3/L4 → 权威支撑；单链 → conditional） */
export function vRef(entry: Entry, claims: Claim[]): LayerResult {
  const refs = (entry.evidence_refs ?? []).map((r) => claims.find((c) => c.claim_id === r.claim_id)).filter(Boolean) as Claim[];
  const chains = refs.filter((c) => isIndependentChain(c.chain_level));
  if (chains.length >= 2) return { id: 'V-REF', status: 'pass', detail: `独立权威链 ${chains.length} 条（L3/L4）` };
  if (chains.length === 1) return { id: 'V-REF', status: 'conditional', detail: `单独立链（${chains.length}）——低权威，需补第二来源` };
  return { id: 'V-REF', status: 'conditional', detail: '无 L3/L4 独立链——证据不足（tier 应降级）' };
}

/** V-REAL：真实世界验证（coverage≥80%/overreach≤10% 精神——资源缺失 → na，不虚高不惩罚 §5） */
export function vReal(entry: Entry, res: VerifyResources): LayerResult {
  if (!res.real_cases?.length) return { id: 'V-REAL', status: 'na', detail: '真实案例集未声明（PARTIALLY-VERIFIED），不冒充全量验证' };
  const units = res.real_cases.filter((c) => c.unit === entry.title || c.unit === entry.id || c.entry_ids?.includes(entry.id) || c.kids?.includes(entry.kid ?? ''));
  if (!units.length) return { id: 'V-REAL', status: 'na', detail: '无本条目对应 evaluation_unit' };
  const confirmed = units.filter((u) => u.result === 'confirmed').length;
  const rate = confirmed / units.length;
  return rate >= 0.8
    ? { id: 'V-REAL', status: 'pass', detail: `coverage ${(rate * 100).toFixed(0)}% ≥80%（n=${units.length}）` }
    : { id: 'V-REAL', status: 'conditional', detail: `coverage ${(rate * 100).toFixed(0)}% <80%——真实世界表现不足` };
}

/** V-NEG：反例验证（hard=0 精神；反例集由独立构造者提供——协议纪律） */
export function vNeg(entry: Entry, res: VerifyResources): LayerResult {
  if (!res.counter_examples?.length) return { id: 'V-NEG', status: 'na', detail: '反例集未声明（PARTIALLY-VERIFIED）' };
  const cases = res.counter_examples.filter((c) => !c.entry_ids?.length || c.entry_ids.includes(entry.id));
  const violations = cases.filter((c) => c.is_violation);
  if (violations.length === 0) return { id: 'V-NEG', status: 'pass', detail: `反例 ${cases.length} 条全部识别（hard=0）` };
  return { id: 'V-NEG', status: 'rejected' as LayerResult['status'], detail: `反例未识别（hard=${violations.length}≠0）` };
}

/** V-E2E：端到端（hard_constraints + quality 最低分——评分标准运行前冻结 §7.2） */
export function vE2e(entry: Entry, res: VerifyResources): LayerResult {
  if (!res.e2e_scenarios?.length) return { id: 'V-E2E', status: 'na', detail: '端到端场景未声明（PARTIALLY-VERIFIED）' };
  const scenarios = res.e2e_scenarios.filter((s) => !s.entry_ids?.length || s.entry_ids.includes(entry.id));
  const failed = scenarios.filter((s) => !s.constraints_met || s.quality_score < s.min_quality);
  if (!failed.length) return { id: 'V-E2E', status: 'pass', detail: `E2E ${scenarios.length} 场景全过（constraints+quality）` };
  return { id: 'V-E2E', status: 'conditional', detail: `${failed.length} 场景未过（constraints/quality）` };
}

/** V4 Gate：语义不变量保留（蒸馏前后——entry.semantic_invariants 前置定义；关键词覆盖启发式/judge） */
export async function v4Gate(entry: Entry, res: VerifyResources): Promise<LayerResult> {
  const invariants = entry.semantic_invariants ?? [];
  if (!invariants.length) return { id: 'V4-GATE', status: 'pass', detail: '无 invariants（term/concept 免）' };
  if (res.invariant_judge) {
    const results: boolean[] = [];
    for (const inv of invariants) { results.push((await res.invariant_judge(entry, inv)).preserved); }
    return results.every(Boolean)
      ? { id: 'V4-GATE', status: 'pass', detail: `invariants ${invariants.length} 项保留（judge）` }
      : { id: 'V4-GATE', status: 'rejected' as LayerResult['status'], detail: `invariants 丢失（judge: ${results.filter(Boolean).length}/${invariants.length}）` };
  }
  // 启发式：invariant 的 token ≥50% 出现在 content 即视为语义保留（允许结构重组 §8）
  const contentTokens = new Set(tokenize(entry.content ?? ''));
  const hits = invariants.filter((inv) => {
    const t = tokenize(inv);
    const covered = t.filter((x) => x.length > 1 && contentTokens.has(x)).length / Math.max(1, t.length);
    return covered >= 0.5;
  });
  return hits.length === invariants.length
    ? { id: 'V4-GATE', status: 'pass', detail: `invariants ${invariants.length} 项保留（启发式 ≥50% 覆盖）` }
    : { id: 'V4-GATE', status: 'rejected' as LayerResult['status'], detail: `invariants 丢失（${hits.length}/${invariants.length} 保留）` };
}

/** 四层验证编排（判定：任一 rejected → rejected；有 conditional/na → conditional；全 pass → verified） */
export async function verifyEntry(entry: Entry, claims: Claim[], res: VerifyResources): Promise<VerifyOutcome> {
  const layers: LayerResult[] = [
    vRef(entry, claims),
    vReal(entry, res),
    vNeg(entry, res),
    vE2e(entry, res),
    await v4Gate(entry, res),
  ];
  if (layers.some((l) => l.status === 'rejected')) return { verdict: 'rejected', layers };
  if (layers.some((l) => l.status === 'conditional' || l.status === 'na')) return { verdict: 'conditional', layers };
  return { verdict: 'verified', layers };
}
