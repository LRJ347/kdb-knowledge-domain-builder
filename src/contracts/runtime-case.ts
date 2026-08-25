export type RuntimeCaseResult = 'confirmed' | 'refuted' | 'unclear';
export type RuntimeCaseSource = 'runtime' | 'external' | 'domain-case' | 'e2e';
export interface RuntimeCase {
  case_id: string;
  occurred_at: string;
  source: RuntimeCaseSource;
  target_entry_ids?: string[];
  target_kids?: string[];
  query?: string;
  result: RuntimeCaseResult;
  observed_outcome?: string;
  evidence_ref?: string;
  quality_score?: number;
  min_quality?: number;
  evaluator?: string;
  confidence?: number;
}
export function runtimeCaseTargets(c: RuntimeCase): string[] {
  return [...new Set([...(c.target_entry_ids ?? []), ...(c.target_kids ?? [])])];
}
export function isObjectiveRuntimeCase(c: RuntimeCase): boolean {
  return c.result !== 'unclear' && Boolean(c.observed_outcome || c.evidence_ref || c.quality_score !== undefined);
}
