/**
 * KDB engine/incremental-update：增量蒸馏内核（M5 重定义 —— kb_update）。
 * 流程（复用 build 契约，B2 单向）：
 *   ingest 候选（新 claims / entry 草稿）→ schema 校验 → 与现有包合并
 *   → 重算 8 项 KPI → 门禁通过才写回（knowledge_version +1 + verification-history 记录）
 *   → 不通过：不写回，输出 CONDITIONAL 报告（知识域变更契约 §11.3）。
 * 决策日志通道：优质决策轨迹 → expert 型 claim（tier B 署名 consumer）→ 默认入 sandbox，
 *   人工 promote 才进正式 entries。
 */
import type { Entry } from '../contracts/entry-contract.js';
import type { Claim } from '../contracts/claim-contract.js';
import type { QualityGates } from './kpi-calculator.js';
import { calcKpi } from './kpi-calculator.js';
import type { Edge } from './graph-builder.js';

export interface IncrementInput {
  newClaims: Claim[];
  newEntries: Entry[];
  /** 增量边声明（新条目必须带边——否则孤立导致图健康不达标，§2.4） */
  newEdges?: Edge[];
  /** 决策日志知识化：expert 型候选——默认进 sandbox */
  fromDecisionLogs?: boolean;
  boundaryIncludes: string[];
  sandboxIds: Set<string>;
}

export interface IncrementResult {
  accepted: boolean;
  reason: string;
  gates?: QualityGates;
  /** 若无误将通过，给出需要 bump 的版本 */
  next_version?: string;
  sandboxed: Entry[];
}

/** 版本 bump（知识版本：minor +1） */
export function bumpVersion(v: string): string {
  const [maj, min] = v.split('.').map(Number);
  return `${maj ?? 0}.${(min ?? 0) + 1}.0`;
}

export function evaluateIncrement(
  baseEntries: Entry[],
  baseClaims: Claim[],
  baseEdges: Edge[],
  input: IncrementInput,
  currentVersion: string,
): IncrementResult {
  const { newClaims, newEntries, newEdges = [], fromDecisionLogs = false, boundaryIncludes, sandboxIds } = input;

  // 校验：entry 的证据必须指向新+旧 claim 并集（P2）
  const claimIds = new Set([...baseClaims, ...newClaims].map((c) => c.claim_id));
  const broken = newEntries.filter((e) => (e.evidence_refs ?? []).some((r) => !claimIds.has(r.claim_id)));
  if (broken.length) {
    return { accepted: false, reason: `P2 违规：${broken.map((e) => e.id).join(', ')} 引用不存在的 claim`, sandboxed: [] };
  }

  // 决策日志通道：expert 候选默认入 sandbox（隔离，人工 promote）
  let sandboxed: Entry[] = [];
  let formalNew = newEntries;
  let formalEdges = newEdges;
  if (fromDecisionLogs) {
    sandboxed = newEntries.map((e) => ({ ...e, tier: e.tier === 'S' || e.tier === 'A' ? 'B' : e.tier }) as Entry);
    formalNew = []; // 全部先入 sandbox（人工确认后 promote 为正式）
    formalEdges = []; // sandbox 条目无边（图健康排除 sandbox）
  }

  // 合并 + 重算 KPI（图健康用 baseEdges + 增量边；新条目无边会孤立 → 拒绝）
  const merged = [...baseEntries, ...formalNew];
  const gates = calcKpi({
    entries: merged, claims: [...baseClaims, ...newClaims],
    edges: [...baseEdges, ...formalEdges],
    detectedConflicts: 0, registeredConflicts: 0,
    boundaryIncludes, sandboxIds,
  });

  if (gates.status === 'FAILED') {
    return { accepted: false, reason: `KPI 不达标（${JSON.stringify(gates)}）`, gates, sandboxed };
  }
  if (gates.status === 'CONDITIONAL') {
    return {
      accepted: false,
      reason: `增量导致 CONDITIONAL（不写回，需补料后重试）。gates=${JSON.stringify({ tier_sa_ratio: gates.tier_sa_ratio, coverage_rate: gates.coverage_rate, claim_multi_support_rate: gates.claim_multi_support_rate })}`,
      gates, sandboxed,
    };
  }
  return { accepted: true, reason: '门禁通过', gates, next_version: bumpVersion(currentVersion), sandboxed };
}
