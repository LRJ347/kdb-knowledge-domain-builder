/**
 * KDB workflow/verify-workflow：kb_verify 编排层（B 分层：workflow=校验流程，tools=薄入口）。
 * 读包（B2 单向）→ KPI 重算 + freshness 门禁 → 与 domain.yaml.quality_gates 对比（DRIFT 检测）。
 */
import { readKit } from '../storage/kit-reader.js';
import { calcKpi } from '../engine/kpi-calculator.js';
import { evaluateFreshness, applyFreshnessToGate } from '../engine/freshness.js';
import type { EntryVerificationRecord } from '../engine/verifier.js';
import path from 'node:path';

export interface VerifyFlowResult {
  kitDir: string;
  status: 'CONSISTENT' | 'DRIFT';
  recomputed: ReturnType<typeof calcKpi>;
  drift: string[];
  freshness: { domain_score: number; degraded: unknown[]; gate_risk: boolean; gated_status: string };
}

export async function runVerify(kitDir: string): Promise<VerifyFlowResult> {
  const kit = await readKit(kitDir);
  // v0.5 评审修复：kb_verify 必须加载 meta/verification-results.json（此前未读 → coverage 重算 0
  //  与声明 1 不一致且未被 drift 捕获——验证产物一致性缺陷）
  let verificationResults: EntryVerificationRecord[] = [];
  try {
    const { readFile } = await import('node:fs/promises');
    const vr = JSON.parse(await readFile(path.join(kitDir, 'meta', 'verification-results.json'), 'utf-8'));
    verificationResults = vr.records ?? [];
  } catch { /* 无产物（旧包）→ 空 */ }
  const gates = calcKpi({
    entries: kit.entries, claims: kit.claims, edges: kit.edges,
    detectedConflicts: 0, registeredConflicts: 0,
    boundaryIncludes: (kit.domainYaml.boundary as { includes: string[] })?.includes ?? [],
    sandboxIds: kit.sandboxIds,
    verificationResults,
  });
  const freshness = evaluateFreshness(kit.entries);
  const gatedStatus = applyFreshnessToGate(gates.status, freshness);
  const declared = (kit.domainYaml.quality_gates as Record<string, unknown>) ?? {};
  const drift: string[] = [];
  const gatesAsRecord = gates as unknown as Record<string, number>;
  for (const k of ['traceability_rate', 'tier_sa_ratio', 'verification_pass_rate', 'coverage_rate', 'dangling_rate', 'claim_multi_support_rate', 'verification_coverage', 'verification_completeness']) {
    if (declared[k] !== undefined && Math.abs((declared[k] as number) - (gatesAsRecord[k] ?? 0)) > 0.001) {
      drift.push(`${k}: declared=${declared[k]} recomputed=${gatesAsRecord[k]}`);
    }
  }
  return {
    kitDir,
    status: drift.length ? 'DRIFT' : 'CONSISTENT',
    recomputed: gates, drift,
    freshness: { domain_score: freshness.domain_score, degraded: freshness.degraded_entries, gate_risk: freshness.gate_risk, gated_status: gatedStatus },
  };
}
