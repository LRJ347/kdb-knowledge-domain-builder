/**
 * KDB claim-contract：证据账本（事实层）的代码实体。
 * 来源：schema/v1/domain-kit/ledger/claim.schema.json（SSOT）。
 */
import type { Tier } from './entry-contract.js';

export type ChainLevel = 'L0' | 'L1' | 'L2' | 'L3' | 'L4';
export type ClaimStatus = 'candidate' | 'filtered' | 'verified' | 'rejected';
export type ClaimLifecycle = 'active' | 'disputed' | 'deprecated' | 'withdrawn';
export type VerifierId = 'V-REF' | 'V-REAL' | 'V-NEG' | 'V-E2E' | 'V4-GATE' | 'manual';
export type ConfidenceStage = 'extract' | 'filter-v1' | 'filter-v2' | 'filter-v3' | 'mb-check' | 'v4-gate' | 'manual';

export interface ClaimSourceRef {
  ref: string;
  chapter?: string;
  pages?: string;
}

export interface ConfidencePoint {
  stage: ConfidenceStage;
  value: number; // 0-1
  at: string; // date-time
}

/** claim = 原子事实（ledger/claims.jsonl 每行一条）。未声明 chain_level → 按 L1 保守计（协议 §1.6）。 */
export interface Claim {
  claim_id: string; // pattern: ^ledger:[a-zA-Z0-9-]+$
  claim_statement: string; // 来源证明了什么
  source_ref: ClaimSourceRef;
  chain_level: ChainLevel;
  confidence_history: ConfidencePoint[]; // 至少 1 条（审计链）
  current_confidence: number; // 0-1（供条目直接读）
  status: ClaimStatus;
  lifecycle?: ClaimLifecycle; // 消费期（§11.4），默认 active
  tier_candidate?: Tier;
  verified_by?: VerifierId; // status=verified 时必填（schema if/then）
  role?: 'support' | 'oppose' | 'counter';
  date: string;
  superseded_by?: string; // 被新 claim 取代（保留留痕）
  /** v0.4 跨源共识层：多源背书（独立源列表——跨书 claim 的异构溯源） */
  sources?: string[];
  /** v0.4 跨源共识层：共识审计（合并成员数/来源碎片 claim_id 列表） */
  consensus?: { member_count: number; merged_from: string[] };
  /** v0.5 原子化（Atomic Knowledge Unit）：适用条件/上下文——核心断言独立于条件 */
  condition?: string;
  /** v0.5 原子化：主题槽（1-2 个精确词）——evidence 精确绑定 + 联邦对齐 */
  topic?: string;
}

/** 独立源并集（source_ref.ref + sources[]）——MB/V1/多源率/路径分统一消费入口 */
export function claimSources(c: Claim | { source_ref?: ClaimSourceRef; sources?: string[] }): Set<string> {
  const out = new Set<string>();
  if (c.source_ref?.ref) out.add(c.source_ref.ref);
  for (const s of c.sources ?? []) if (s) out.add(s);
  return out;
}

/** entry 引用合法性（P2）：rejected/不存在 → 禁止引用 */
export function isClaimReferencable(c: Claim): boolean {
  return c.status === 'verified' || c.status === 'filtered';
}

/** 独立链判定辅助（协议 §1）：L0-L2 非独立；L3/L4 独立 */
export function isIndependentChain(level: ChainLevel): boolean {
  return level === 'L3' || level === 'L4';
}

/** 置信度加权（entry.confidence 默认值）：S=1.0 A=0.85 B=0.7 C=0.55 U=0.35 */
export const TIER_MULTIPLIER: Record<Tier, number> = { S: 1.0, A: 0.85, B: 0.7, C: 0.55, U: 0.35 };
