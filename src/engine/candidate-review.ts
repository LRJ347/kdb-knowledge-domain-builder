/**
 * KDB engine/candidate-review：候选审阅闸门（P1 ⑥ —— MBDF"用户轻确认"的代码化）。
 * 决策模型：pending（待审）→ approved（接受构造）| rejected(剔除，留档) | edited（修改后接受）。
 * 痕迹写 workspace（review-log）——不污染包（P10）；gate 模式构建在候选审阅后 resume。
 */
import type { Entry } from '../contracts/entry-contract.js';

export interface EntryDraft {
  id: string; // 候选 id（draft-{n}）
  type: Entry['type'];
  title: string;
  core: string;
  detail: string;
  boundary: string[];
  counter_examples: string[];
  evidence_pre: string[];
  cross_books: number;
  subdomain?: string;
  tags?: string[];
}

export type ReviewDecision = 'pending' | 'approved' | 'rejected' | 'edited';

export interface ReviewEntry {
  draft_id: string;
  decision: ReviewDecision;
  reviewed_by?: string;
  reviewed_at?: string;
  note?: string;
  /** edited：修改后的 draft 内容 */
  edits?: Partial<EntryDraft>;
}

export function applyReview(entries: ReviewEntry[], draftId: string, decision: Exclude<ReviewDecision, 'pending'>, by: string, opts: { note?: string; edits?: Partial<EntryDraft> } = {}): ReviewEntry[] {
  const idx = entries.findIndex((e) => e.draft_id === draftId);
  if (idx < 0) throw new Error(`draft not found: ${draftId}`);
  if (entries[idx]!.decision !== 'pending') throw new Error(`draft already decided: ${draftId} (${entries[idx]!.decision})`);
  const next = [...entries];
  next[idx] = {
    ...next[idx]!, decision, reviewed_by: by, reviewed_at: new Date().toISOString(),
    note: opts.note, edits: decision === 'edited' ? opts.edits : undefined,
  };
  return next;
}

/** 通过审核的 draft（approved + edited）→ 进入构造阶段 */
export function approvedDrafts(entries: ReviewEntry[]): ReviewEntry[] {
  return entries.filter((e) => e.decision === 'approved' || e.decision === 'edited');
}

/** 修改草稿（编辑 → 构造输入用 edits 覆盖） */
export function resolveDraft(entry: ReviewEntry, original: EntryDraft): EntryDraft {
  return entry.edits ? { ...original, ...entry.edits } : original;
}
