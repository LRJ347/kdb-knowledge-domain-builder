/**
 * 运行时案例回放：把消费期的客观结果接回验证/演化，而不把人工审阅
 * 引入首次构建。原始案例仍在 workspace；本模块只做确定性匹配与聚合。
 */
import type { Entry } from '../contracts/entry-contract.js';
import type { RuntimeCase } from '../contracts/runtime-case.js';
import { knowledgeKid } from './knowledge-identity.js';
import type { VerifyResources } from './verifier.js';

export interface RuntimeCaseStats {
  confirmed: number;
  refuted: number;
  unclear: number;
  objective: number;
  pass_rate: number;
  coverage: number;
}

export interface RuntimeCaseSummary {
  generated_at: string;
  cases: number;
  objective_cases: number;
  by_entry: Record<string, RuntimeCaseStats>;
  case_ids: string[];
}

export function caseMatchesEntry(c: RuntimeCase, entry: Entry): boolean {
  const kid = entry.kid ?? knowledgeKid(entry);
  return (c.target_entry_ids ?? []).includes(entry.id) || (c.target_kids ?? []).includes(kid);
}

export function casesForEntry(cases: RuntimeCase[], entry: Entry): RuntimeCase[] {
  return cases.filter((c) => caseMatchesEntry(c, entry));
}

export function statsForEntry(cases: RuntimeCase[], entry: Entry): RuntimeCaseStats {
  const matched = casesForEntry(cases, entry);
  const objective = matched.filter((c) => c.result !== 'unclear' && (c.observed_outcome || c.evidence_ref || c.quality_score !== undefined));
  const confirmed = objective.filter((c) => c.result === 'confirmed').length;
  const refuted = objective.filter((c) => c.result === 'refuted').length;
  const unclear = matched.filter((c) => c.result === 'unclear').length;
  return {
    confirmed, refuted, unclear, objective: objective.length,
    pass_rate: objective.length ? Number((confirmed / objective.length).toFixed(3)) : 0,
    coverage: matched.length ? 1 : 0,
  };
}

/** runtime 案例映射到现有 verifier 的 V-REAL 单元；V-NEG/E2E 仍需独立资源。 */
export function runtimeCasesToVerifyResources(cases: RuntimeCase[], entry: Entry): VerifyResources {
  const matched = casesForEntry(cases, entry);
  return {
    real_cases: matched.map((c) => ({
      unit: entry.id,
      result: c.result,
      source: c.source,
      case_id: c.case_id,
    })),
  };
}

export function runtimeConfidenceFactor(stats: RuntimeCaseStats): number {
  if (!stats.objective) return 1;
  // 运行时证据只作 verification 调制，不推翻书本 authority/evidence；失败最多降至 0.7。
  return Number((0.7 + 0.3 * stats.pass_rate).toFixed(3));
}

export function summarizeRuntimeCases(entries: Entry[], cases: RuntimeCase[]): RuntimeCaseSummary {
  const by_entry: Record<string, RuntimeCaseStats> = {};
  for (const entry of entries) {
    const stats = statsForEntry(cases, entry);
    if (stats.coverage) by_entry[entry.id] = stats;
  }
  const objective_cases = cases.filter((c) => c.result !== 'unclear' && (c.observed_outcome || c.evidence_ref || c.quality_score !== undefined)).length;
  return {
    generated_at: new Date().toISOString(), cases: cases.length, objective_cases,
    by_entry, case_ids: [...new Set(cases.map((c) => c.case_id))],
  };
}

export function canAutoSupersede(oldEntry: Entry, newEntry: Entry, cases: RuntimeCase[]): boolean {
  const stats = statsForEntry(cases, newEntry);
  const oldStats = statsForEntry(cases, oldEntry);
  // 至少两个客观成功样本，且新版本没有反例；旧版本没有成功优势时才自动替代。
  return stats.confirmed >= 2 && stats.refuted === 0 && stats.pass_rate >= 0.8 && stats.confirmed >= oldStats.confirmed;
}
