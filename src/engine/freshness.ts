/**
 * KDB engine/freshness：知识时效模型（M3 起参与门禁，§2.3/§2.4/§11.9）。
 * 规则：data 类条目按 collected_at → age_days → freshness_score（指数衰减）；
 *      域级 freshness = 数据条目加权；data 类 score < 0.6 → 门禁风险（CONDITIONAL）。
 */
import type { Entry } from '../contracts/entry-contract.js';

export interface FreshnessResult {
  domain_score: number;           // 域级：数据条目 freshness 加权平均（无数据条目 = 1.0）
  degraded_entries: Array<{ id: string; age_days: number; score: number }>;
  gate_risk: boolean;             // 存在 score < 0.6 的数据条目
}

/** 衰减率（按类型；通用默认：行业数据 0.02/天 → 90 天 ≈ 0.16 衰减） */
export const DECAY_RATE: Record<string, number> = {
  data: 0.02,      // 行业数据（快衰）
  case: 0.005,     // 案例（慢衰）
  principle: 0.002, // 原则（最慢）
};

export function freshnessOf(entry: Entry, now: Date = new Date()): { age_days: number; score: number } | null {
  const d = entry.type === 'data'
    ? (entry as { collected_at?: string }).collected_at
    : entry.created_at;
  if (!d) return null;
  const age_days = Math.max(0, Math.floor((now.getTime() - Date.parse(d)) / 86400000));
  const rate = DECAY_RATE[entry.type] ?? 0.005;
  const score = Number(Math.exp(-rate * age_days).toFixed(3));
  return { age_days, score };
}

export function evaluateFreshness(entries: Entry[], now: Date = new Date()): FreshnessResult {
  const dataEntries = entries.filter((e) => e.type === 'data' && e.lifecycle.status === 'active');
  let sum = 0, n = 0;
  const degraded_entries: FreshnessResult['degraded_entries'] = [];
  for (const e of dataEntries) {
    const f = freshnessOf(e, now);
    if (!f) continue;
    sum += f.score; n += 1;
    if (f.score < 0.6) degraded_entries.push({ id: e.id, age_days: f.age_days, score: f.score });
  }
  return {
    domain_score: n ? Number((sum / n).toFixed(3)) : 1.0,
    degraded_entries,
    gate_risk: degraded_entries.length > 0,
  };
}

/** 门禁集成：freshness 风险 → status 降级（CONDITIONAL；仅当原本 PASSED 且存在风险） */
export function applyFreshnessToGate(status: 'PASSED' | 'CONDITIONAL' | 'FAILED', freshness: FreshnessResult): 'PASSED' | 'CONDITIONAL' | 'FAILED' {
  if (status === 'FAILED') return status;
  if (freshness.gate_risk) return 'CONDITIONAL';
  return status;
}
