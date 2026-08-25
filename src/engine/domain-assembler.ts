/**
 * KDB engine/domain-assembler：域壳终版组装（step 10）。
 * 输入：KPI + 身份/边界/权威/生命周期/兼容 + 统计；输出：domain.yaml 完整对象。
 * !!! 注意（v0.4 核查）：本模块为历史存根——实际构建路径为 build-runners 的
 *     domain-assembly → kit-writer（动态）；保留仅为兼容旧引用，管线中勿调用。
 */
import type { QualityGates } from './kpi-calculator.js';

export interface KitIdentity {
  domain_id: string;
  domain: string;
  version: string;
  builder_version: string;
  verification_version: string;
  build_mode: 'gate' | 'auto' | 'cond';
  boundary: { includes: string[]; excludes: string[] };
  authority: Record<string, string>;
  sandbox: { enabled: boolean; entry_count: number; max_sandbox_age_days: number };
  next_review_due: string;
  created_at: string;
}

export function assembleDomain(identity: KitIdentity, gates: QualityGates, stats: { entries: number; tiers: Record<string, number>; conflicts: number; claims: number }): Record<string, unknown> {
  return {
    domain_id: identity.domain_id,
    domain: identity.domain,
    version: identity.version,
    builder_version: identity.builder_version,
    verification_version: identity.verification_version,
    build_mode: identity.build_mode,
    created: identity.created_at,
    updated: new Date().toISOString(),
    boundary: identity.boundary,
    authority: identity.authority,
    validation: {
      v_ref: 'done', v_real: 'done', v_neg: 'done', v_e2e: 'done', v4_gate: gates.status === 'PASSED' ? 'pass' : 'fail',
    },
    compatibility: { schema_version: '1.0.0', min_consumer_version: '0.5.0' },
    lifecycle: { created_at: identity.created_at, last_verified_at: new Date().toISOString(), next_review_due: identity.next_review_due },
    quality_gates: gates,
    sandbox: identity.sandbox,
    stats,
  };
}
