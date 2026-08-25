/**
 * KDB engine/mbdf-triple-filter：MBDF 三重筛选移植（V1/V2/V3 + MB 独立链）——§3.2 判据代码化。
 * - V1 证据独立性：确定性实现（独立场景 = 独立 source_ref 数 ≥2）
 * - V2 预测力 / V3 独特性：judge 注入（LLM 或人工），未注入时跳过并标 filter_note（PARTIAL——MBDF 轻确认精神）
 * - MB 来源独立性：独立链（L3/L4 不同 source）≥2 硬门槛（entry 级）
 * 不通过 → 不入 entry（降级为边界注记/术语），留档 rejected 集（审计）。
 */
import type { Entry } from '../contracts/entry-contract.js';
import type { Claim } from '../contracts/claim-contract.js';
import { isIndependentChain, claimSources } from '../contracts/claim-contract.js';

export interface TripleFilterOptions {
  /** V2 预测力 judge：注入 LLM/人工；无 → skip */
  judge?: { v2?: (entry: Entry, claims: Claim[]) => Promise<{ passed: boolean; note: string }>; v3?: (entry: Entry) => Promise<{ passed: boolean; note: string }> };
}

export interface TripleFilterResult {
  verdict: 'PASS' | 'PARTIAL' | 'REJECT';
  checks: Array<{ id: 'V1' | 'V2' | 'V3' | 'MB'; passed: boolean; note: string }>;
  filter_note?: string;
}

/** V1 证据独立性：独立场景（不同 source_ref / 不同章节）≥2——v0.4 读 sources 并集（跨书共识 claim） */
export function v1EvidenceIndependence(entry: Entry, claims: Claim[]): { passed: boolean; note: string } {
  const refs = (entry.evidence_refs ?? []).map((r) => claims.find((c) => c.claim_id === r.claim_id)).filter(Boolean) as Claim[];
  const scenes = new Set<string>();
  for (const c of refs) {
    for (const s of claimSources(c)) scenes.add(`${s}|${c.source_ref.chapter ?? ''}`);
  }
  return {
    passed: scenes.size >= 2,
    note: `独立场景 ${scenes.size} 个（≥2 通过）`,
  };
}

/** MB 来源独立性：独立链（L3/L4 不同 source）≥2（entry 级硬门槛——§3.2，由 claim 层筛选升级）；v0.4 sources 并集 */
export function mbSourceIndependence(entry: Entry, claims: Claim[]): { passed: boolean; note: string } {
  const refs = (entry.evidence_refs ?? []).map((r) => claims.find((c) => c.claim_id === r.claim_id)).filter(Boolean) as Claim[];
  const independent = new Set<string>();
  for (const c of refs.filter((c) => isIndependentChain(c.chain_level))) {
    for (const s of claimSources(c)) independent.add(s);
  }
  return {
    passed: independent.size >= 2,
    note: `独立链 ${independent.size} 条（≥2 通过；L3/L4 且不同来源）`,
  };
}

/** 全套三重筛选 + MB（V2/V3 可注入 judge；MBDF 的 baseline 对照/新问题构造成本高 → judge 接口由消费方承载） */
export async function tripleFilter(entry: Entry, claims: Claim[], opts: TripleFilterOptions = {}): Promise<TripleFilterResult> {
  const checks: TripleFilterResult['checks'] = [];
  let partial = false;

  const v1 = v1EvidenceIndependence(entry, claims);
  checks.push({ id: 'V1', ...v1 });

  const mb = mbSourceIndependence(entry, claims);
  checks.push({ id: 'MB', ...mb });

  let v2note = 'V2 未注入 judge（跳过——MBDF 新问题 baseline 对照由消费方承载；PARTIAL）';
  let v2pass = true;
  if (opts.judge?.v2) {
    const r = await opts.judge.v2(entry, claims);
    v2pass = r.passed; v2note = r.note;
  } else partial = true;
  checks.push({ id: 'V2', passed: v2pass, note: v2note });

  let v3note = 'V3 未注入 judge（跳过；PARTIAL）';
  let v3pass = true;
  if (opts.judge?.v3) {
    const r = await opts.judge.v3(entry);
    v3pass = r.passed; v3note = r.note;
  } else partial = true;
  checks.push({ id: 'V3', passed: v3pass, note: v3note });

  // v0.4 分级门禁（权威表对齐——用户裁定：非专家只提供书，系统须能出"单书背书"知识）：
  //  MB≥2 只约束 S（跨书共识通行证）；A/B/C 单书可入——tier 语义本就是 单书经典/专家/公开数据；
  //  单书条目的"较弱背书"由 confidence 公式（evidence 0.8/0.6）与晶体 CONSTRAINT（single-source 提示）透明标注，
  //  域 status 因 claim_multi_support_rate 自动 CONDITIONAL（不冒充多书共识）。
  const sHard = entry.tier === 'S';
  const hardFail = (!v1.passed && sHard) || (!mb.passed && sHard) || !v2pass || !v3pass;
  if (hardFail) return { verdict: 'REJECT', checks };
  const singleSourceNote = sHard ? undefined : (!v1.passed || !mb.passed) ? '单书背书（A/B/C 豁免 MB≥2——CONDITIONAL 语义，置信已按公式折扣）' : undefined;
  return {
    verdict: partial ? 'PARTIAL' : 'PASS',
    checks,
    filter_note: singleSourceNote ?? (partial ? 'V2/V3 未注入 judge——MBDF 完整预测力/独特性评测待 LLM 通道接入' : undefined),
  };
}
