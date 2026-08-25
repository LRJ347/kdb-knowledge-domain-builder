/**
 * KDB engine/evolution-advisor：自动更新建议（M4）。
 * 输入：条目/claim/freshness/冲突/pending supersedes candidates/feedback 使用率。
 * 输出：演进动作建议（deprecate / refresh / replace / resolve / withdraw），带理由与紧急度。
 * 构建阶段不暂停；建议由 runtime replay 驱动 kb_update 自动晋升，未达门槛继续留在 suggested。
 */
import type { Entry } from '../contracts/entry-contract.js';
import type { Claim } from '../contracts/claim-contract.js';
import type { FreshnessResult } from './freshness.js';
import type { FeedbackAnalysis } from './feedback-analyzer.js';
import type { SupersedesCandidate } from './supersedes-detector.js';
import type { ConflictRecord } from './conflict-workflow.js';

export interface EvolutionSuggestion {
  action: 'deprecate' | 'refresh' | 'replace' | 'resolve' | 'withdraw';
  target: string;
  reason: string;
  urgency: 1 | 2 | 3;
  via: string; // kb_update | kb_conflict_act | manual
}

export function adviseEvolution(input: {
  entries: Entry[];
  claims: Claim[];
  freshness: FreshnessResult;
  conflicts: ConflictRecord[];
  supersedesCandidates: SupersedesCandidate[];
  feedback?: FeedbackAnalysis;
}): EvolutionSuggestion[] {
  const { entries, claims, freshness, conflicts, supersedesCandidates, feedback } = input;
  const out: EvolutionSuggestion[] = [];

  // ① deprecate：使用率闲置/错误候选（feedback 提供时）
  for (const idle of feedback?.idle_candidates ?? []) {
    out.push({ action: 'deprecate', target: idle.entry_id, reason: idle.reason, urgency: 3, via: 'manual' });
  }
  for (const err of feedback?.error_candidates ?? []) {
    out.push({ action: 'deprecate', target: err.entry_id, reason: `错误候选: ${err.reason}`, urgency: 2, via: 'manual' });
  }

  // ② refresh：freshness 降级条目
  for (const degraded of freshness.degraded_entries) {
    out.push({
      action: 'refresh', target: degraded.id,
      reason: `数据已过期（age=${degraded.age_days}d score=${degraded.score}）——重新采集数据`,
      urgency: 1, via: 'kb_update',
    });
  }

  // ③ replace：supersedes 候选（runtime replay 达标后 kb_update 自动正式化）
  for (const c of supersedesCandidates) {
    out.push({
      action: 'replace', target: `${c.from} → ${c.to}`,
      reason: `supersedes 候选（${c.reason}）——等待客观 runtime cases 回放${c.status === 'auto-promotable' ? '；已具备自动晋升信号' : ''}`,
      urgency: 2, via: 'kb_update',
    });
  }

  // ④ resolve：pending 冲突（超 7 天未裁决 → 紧急）
  const now = Date.now();
  for (const c of conflicts.filter((x) => x.status === 'pending' || x.status === 'under_review')) {
    const ageDays = Math.floor((now - Date.parse(c.detected_at)) / 86400000);
    out.push({
      action: 'resolve', target: c.conflict_id,
      reason: `冲突待裁决 ${ageDays} 天（${c.parties.join(' vs ')}）`,
      urgency: ageDays > 7 ? 1 : 2, via: 'kb_conflict_act',
    });
  }

  // ⑤ withdraw：rejected/被取代的 claim（历史保留但标注 withdrawn 防引用）
  for (const c of claims.filter((x) => x.status === 'rejected' && x.lifecycle !== 'withdrawn')) {
    out.push({ action: 'withdraw', target: c.claim_id, reason: 'rejected claim 应显式 withdrawn（历史留痕）', urgency: 3, via: 'kb_update' });
  }

  return out.sort((a, b) => a.urgency - b.urgency);
}

/** 汇总（kb_status / 报告用） */
export function summarize(suggestions: EvolutionSuggestion[]): Record<string, number> {
  return suggestions.reduce((acc, s) => { acc[s.action] = (acc[s.action] ?? 0) + 1; return acc; }, {} as Record<string, number>);
}
