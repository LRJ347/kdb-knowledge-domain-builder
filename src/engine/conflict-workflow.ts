/**
 * KDB engine/conflict-workflow：冲突五态状态机（纯函数，无 IO——B3 合规）。
 * 状态：pending → under_review → resolved | accepted | stale（终态不可变）
 * 规则：resolved/accepted 必须带 resolution；withdrawn 触发 stale；
 *       stale 快照机制（entry hash 变更 >30% token 时自动 stale——M2 落地，§11.9）。
 */
export type ConflictStatus = 'pending' | 'under_review' | 'resolved' | 'accepted' | 'stale';
export type ConflictAction = 'review' | 'resolve' | 'accept' | 'stale';

export interface Resolution {
  strategy: 'override' | 'merge' | 'contextual' | 'multiple_valid' | 'deprecated';
  winner: string | string[];
  rationale: string;
  resolved_by: string;
  resolved_at: string;
}

export interface ConflictRecord {
  conflict_id: string;
  type: 'contradiction';
  parties: string[];
  description: string;
  status: ConflictStatus;
  detected_at: string;
  detected_by: string;
  resolution?: Resolution;
  history: Array<{ status: ConflictStatus; at: string; by: string; note?: string }>;
}

/** 合法转移表（终态不可变；resolve/accept 仅 under_review 允许——经 review 后裁决） */
const TRANSITIONS: Record<ConflictAction, Array<{ from: ConflictStatus; to: ConflictStatus }>> = {
  review: [{ from: 'pending', to: 'under_review' }],
  resolve: [{ from: 'under_review', to: 'resolved' }],
  accept: [{ from: 'under_review', to: 'accepted' }],
  stale: [
    { from: 'pending', to: 'stale' },
    { from: 'under_review', to: 'stale' },
  ],
};

export function canTransition(from: ConflictStatus, action: ConflictAction): ConflictStatus | null {
  return TRANSITIONS[action].find((t) => t.from === from)?.to ?? null;
}

export function applyTransition(record: ConflictRecord, action: ConflictAction, by: string, note?: string): ConflictRecord {
  const to = canTransition(record.status, action);
  if (!to) throw new Error(`illegal transition: ${record.status} --${action}--> (conflict ${record.conflict_id})`);
  const next: ConflictRecord = {
    ...record,
    status: to,
    history: [...record.history, { status: to, at: new Date().toISOString(), by, note }],
  };
  return next;
}

export function withResolution(record: ConflictRecord, res: Resolution): ConflictRecord {
  if (record.status !== 'resolved' && record.status !== 'accepted') {
    throw new Error(`resolution only allowed for resolved/accepted (current: ${record.status})`);
  }
  if (record.resolution) throw new Error(`resolution already set (${record.conflict_id}) —— 终态不可变`);
  if (res.strategy === 'multiple_valid' && Array.isArray(res.winner) && res.winner.length === 0) {
    // 允许空数组（双方并存）
  } else if (Array.isArray(res.winner) ? res.winner.length === 0 : res.winner === '') {
    throw new Error('winner required (non-empty) for this strategy');
  }
  return { ...record, resolution: res };
}

/* ---------- 特殊触发规则（§11.9） ---------- */

/** withdrawn 触发：任一 party 的 evidence_refs 中 claim 被 withdrawn → 自动 stale（reason: claim_withdrawn） */
export function checkClaimWithdrawn(
  record: ConflictRecord,
  claimsById: Map<string, { lifecycle?: string }>,
  entriesById: Map<string, { evidence_refs?: Array<{ claim_id: string }> }>,
): ConflictRecord {
  if (record.status === 'stale' || record.status === 'resolved' || record.status === 'accepted') return record;
  for (const party of record.parties) {
    const en = entriesById.get(party);
    for (const ref of en?.evidence_refs ?? []) {
      if (claimsById.get(ref.claim_id)?.lifecycle === 'withdrawn') {
        return applyTransition(record, 'stale', 'auto:claim_withdrawn', `party ${party} 引用的 ${ref.claim_id} 已 withdrawn`);
      }
    }
  }
  return record;
}

/** stale 快照机制：entry 当前 hash 与登记快照差异（token 变化率 >30%）→ stale（§11.9 #6） */
export function checkSnapshotDrift(
  record: ConflictRecord,
  snapshotHashes: Map<string, { hash: string; tokens: number }>,
  currentHashes: Map<string, { hash: string; tokens: number }>,
): ConflictRecord {
  if (record.status === 'pending' || record.status === 'under_review') {
    for (const party of record.parties) {
      const snap = snapshotHashes.get(party);
      const cur = currentHashes.get(party);
      if (snap && cur && snap.hash !== cur.hash) {
        const drift = Math.abs(cur.tokens - snap.tokens) / Math.max(1, snap.tokens);
        if (drift > 0.3) {
          return applyTransition(record, 'stale', 'auto:snapshot_drift',
            `party ${party} token 变化 ${(drift * 100).toFixed(0)}% > 30%（snapshot=${snap.tokens} → current=${cur.tokens}）`);
        }
      }
    }
  }
  return record;
}
