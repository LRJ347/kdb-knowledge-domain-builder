/**
 * KDB workflow/conflict-workflow：kb_conflict_act 编排层（B 分层）。
 * 流程：读冲突目录 → withdrawn 触发检查（自动 stale）→ 状态转移（非法拒绝）→ resolution 写入
 *   → 落盘（history + registry 快照）→ mark_superseded（supersedes 边追加，人工确认通道）。
 */
import { readKit } from '../storage/kit-reader.js';
import { readConflictsDir, writeConflictRecord, updateRegistry, appendSupersedesEdge } from '../storage/conflicts.js';
import { applyTransition, withResolution, checkClaimWithdrawn, type ConflictAction } from '../engine/conflict-workflow.js';
import type { Edge } from '../engine/graph-builder.js';

export interface ConflictActArgs {
  kitDir: string;
  conflict_id?: string;
  action?: ConflictAction | 'mark_superseded';
  by: string;
  resolution?: { strategy: 'override' | 'merge' | 'contextual' | 'multiple_valid' | 'deprecated'; winner: string | string[]; rationale: string };
  supersedes?: { from: string; to: string; date?: string };
}

export async function runConflictAct(args: ConflictActArgs): Promise<Record<string, unknown>> {
  const { kitDir, conflict_id, action, by, resolution } = args;

  if (action === 'mark_superseded') {
    const s = args.supersedes;
    if (!s) throw new Error('mark_superseded requires supersedes={from,to}');
    await appendSupersedesEdge(kitDir, {
      from: s.from, to: s.to, type: 'supersedes', date: s.date ?? new Date().toISOString().slice(0, 10),
    });
    return { ok: true, action: 'mark_superseded', edge: s, note: 'supersedes 边已写入（人工确认通道，M2）' };
  }

  if (!conflict_id || !action) throw new Error('requires conflict_id + action (review|resolve|accept|stale)');
  const registry = await readConflictsDir(kitDir);
  const record = registry.records.get(conflict_id);
  if (!record) throw new Error(`conflict not found: ${conflict_id}`);

  // withdrawn 触发检查（§11.9）：任何自动 stale 先行
  const kit = await readKit(kitDir);
  const claimsById = new Map(kit.claims.map((c) => [c.claim_id, c]));
  const entriesById = new Map(kit.entries.map((e) => [e.id, e]));
  let rec = checkClaimWithdrawn(record, claimsById as Map<string, { lifecycle?: string }>, entriesById as Map<string, { evidence_refs?: Array<{ claim_id: string }> }>);
  if (rec.status !== record.status) await writeConflictRecord(kitDir, rec);

  rec = applyTransition(rec, action, by);
  if (action === 'resolve' || action === 'accept') {
    if (!resolution) throw new Error(`${action} requires resolution`);
    rec = withResolution(rec, { ...resolution, resolved_by: by, resolved_at: new Date().toISOString() });
  }
  await writeConflictRecord(kitDir, rec);
  // registry 同步（snapshot 快照写入：stale 检测依据 §11.9#6）
  const registryEntry = registry.registry.find((e) => e.conflict_id === conflict_id);
  if (registryEntry) {
    registryEntry.status = rec.status;
    registryEntry.snapshot_hashes = Object.fromEntries(
      rec.parties.map((p) => {
        const en = entriesById.get(p);
        return [p, { hash: `sha256:${simpleHash(en?.content ?? '')}`, tokens: Math.ceil((en?.content?.length ?? 0) / 4) }];
      }),
    );
    await updateRegistry(kitDir, registry.registry);
  }
  return { ok: true, conflict_id, from: registry.records.get(conflict_id)?.status ?? '', to: rec.status, resolution: rec.resolution };
}

function simpleHash(s: string): string {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return Math.abs(h).toString(16);
}
