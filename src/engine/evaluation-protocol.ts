/**
 * KDB engine/evaluation-protocol：MBDF 评估协议的可执行组件（移植版）。
 * - IRR：20% 双评抽样（确定性 seed 可复现；κ/ICC 计算留给消费方——此处提供抽样与一致性判定接口）
 * - Gold 三源：source/expert/empirical derived 声明（三问题三 gold——附录 C）
 * - 泄漏防护：四步冻结顺序检查器 + 术语遮蔽（§14）
 * - 阈值冻结：threshold 集合冻结（运行前；事后不得调低——协议违规检测）
 */
import { createHash } from 'node:crypto';

/* ---------- IRR：独立评估员双评抽样 ---------- */
export function sampleForDoubleReview(ids: string[], ratio = 0.2, seed = 'kb-irr'): string[] {
  const n = Math.max(5, Math.ceil(ids.length * ratio));
  const hashed = ids
    .map((id) => ({ id, h: createHash('sha256').update(`${seed}|${id}`).digest('hex') }))
    .sort((a, b) => a.h.localeCompare(b.h));
  return hashed.slice(0, Math.min(n, ids.length)).map((x) => x.id);
}

export interface AgreementScore {
  raw_agreement: number;
  /** 协议纪律：raw rate 不得单独作为通过依据（基础率陷阱）——需 κ/ICC 或分级判定 */
  verdict: 'RELIABLE' | 'CHECK' | 'BASELINE_RISK';
  note: string;
}

export function agreementScore(agreed: number, total: number): AgreementScore {
  const raw = total ? agreed / total : 0;
  const verdict: AgreementScore['verdict'] = raw >= 0.95 ? 'RELIABLE' : raw >= 0.85 ? 'CHECK' : 'BASELINE_RISK';
  return {
    raw_agreement: Number(raw.toFixed(3)),
    verdict,
    note: verdict === 'RELIABLE' ? '（仍需 κ/ICC 复核——raw rate 不单独作依据）' : '低一致率：修订 rubric 后重新评估（协议 §13：EVALUATION PROTOCOL FAIL，非 skill FAIL）',
  };
}

/* ---------- Gold 三源（三问题三 gold，生产者也分离） ---------- */
export interface GoldSource {
  question: 'fidelity' | 'novel' | 'performance';
  producer: 'evaluator' | 'expert' | 'empirical';
  label: string;
}

export const THREE_GOLD_SOURCES: GoldSource[] = [
  { question: 'fidelity', producer: 'evaluator', label: 'source_derived——忠实蒸馏了吗（V4）' },
  { question: 'novel', producer: 'expert', label: 'expert_derived——新问题合理吗（novel/real-world）' },
  { question: 'performance', producer: 'empirical', label: 'empirical_derived——现实中有效吗（性能）' },
];

/* ---------- 泄漏防护：四步冻结顺序 + 术语遮蔽 ---------- */
export type FreezeStep = 'skill' | 'scope' | 'test' | 'evaluation';
const FREEZE_ORDER: FreezeStep[] = ['skill', 'scope', 'test', 'evaluation'];

export class FreezeGuard {
  private done: FreezeStep[] = [];
  freeze(step: FreezeStep): void {
    const idx = FREEZE_ORDER.indexOf(step);
    if (idx === -1) throw new Error(`unknown freeze step: ${step}`);
    if (this.done.includes(step)) throw new Error(`already frozen: ${step}`);
    // 强制顺序：前置步骤必须已冻结（不含自身——§14.1）
    for (let i = 0; i < idx; i++) {
      if (!this.done.includes(FREEZE_ORDER[i]!)) throw new Error(`freeze order violation: ${step} 需要先 ${FREEZE_ORDER[i]}`);
    }
    this.done.push(step);
  }
  isComplete(): boolean { return this.done.length === FREEZE_ORDER.length; }
}

/** 术语遮蔽：测试 prompt 用中性描述替换 skill 术语（§14.2 防泄漏） */
export function maskTerms(text: string, terms: string[], replacement = '该主题'): string {
  let out = text;
  for (const t of terms.sort((a, b) => b.length - a.length)) {
    out = out.split(t).join(replacement);
  }
  return out;
}

/* ---------- 阈值冻结（运行前冻结；事后调低=违规） ---------- */
export interface FrozenThresholds {
  name: string;
  frozen_at: string;
  values: Record<string, number>;
  provenance: string; // domain_standard | historical_variance | expert_consensus | decision_cost
}

export function freezeThresholds(name: string, values: Record<string, number>, provenance: FrozenThresholds['provenance']): FrozenThresholds {
  return { name, frozen_at: new Date().toISOString(), values, provenance };
}

export function checkThresholdCompliance(frozen: FrozenThresholds, measured: Record<string, number>, thresholds: Record<string, number>): string[] {
  const violations: string[] = [];
  for (const [k, v] of Object.entries(thresholds)) {
    if (frozen.values[k] === undefined) violations.push(`未冻结阈值: ${k}`);
    else if (frozen.values[k] !== v) violations.push(`阈值被事后调整: ${k} ${frozen.values[k]} → ${v}（协议违规）`);
    // measured 低于阈值 → 结果侧 FAIL（不算协议违规）
  }
  return violations;
}
