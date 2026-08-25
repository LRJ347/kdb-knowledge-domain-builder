/**
 * KDB storage/conflicts：冲突目录（registry + history/）与 supersedes 边的读写（B3：engine 不直接碰文件）。
 * 所有冲突状态流转经本层落盘；supersedes.jsonl 追加写入（禁止覆盖 §11.3）。
 */
import { readFile, writeFile, appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import type { ConflictRecord } from '../engine/conflict-workflow.js';
import type { Edge } from '../engine/graph-builder.js';

export interface RegistryEntry {
  conflict_id: string;
  status: string;
  parties: string[];
  detected_at: string;
  history_file: string;
  snapshot_hashes?: Record<string, { hash: string; tokens: number }>;
}

export async function readConflictsDir(kitDir: string): Promise<{ registry: RegistryEntry[]; records: Map<string, ConflictRecord> }> {
  const conflictsDir = path.join(kitDir, 'conflicts');
  let registry: RegistryEntry[] = [];
  const records = new Map<string, ConflictRecord>();
  try {
    registry = (JSON.parse(await readFile(path.join(conflictsDir, 'registry.json'), 'utf-8'))).conflicts ?? [];
  } catch { return { registry, records }; }
  await mkdir(path.join(conflictsDir, 'history'), { recursive: true });
  for (const entry of registry) {
    try {
      const rec = JSON.parse(await readFile(path.join(conflictsDir, entry.history_file), 'utf-8')) as ConflictRecord;
      records.set(rec.conflict_id, rec);
    } catch { /* history 缺失：registry 孤立项，留待诊断 */ }
  }
  return { registry, records };
}

export async function writeConflictRecord(kitDir: string, record: ConflictRecord): Promise<void> {
  const dir = path.join(kitDir, 'conflicts', 'history');
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, `${record.conflict_id}.json`), JSON.stringify(record, null, 2), 'utf-8');
}

export async function updateRegistry(kitDir: string, registry: RegistryEntry[]): Promise<void> {
  await writeFile(path.join(kitDir, 'conflicts', 'registry.json'), JSON.stringify({ conflicts: registry }, null, 2), 'utf-8');
}

/** supersedes 边追加（禁止覆盖） */
export async function appendSupersedesEdge(kitDir: string, edge: Edge): Promise<void> {
  const file = path.join(kitDir, 'graph', 'edges', 'supersedes.jsonl');
  await mkdir(path.dirname(file), { recursive: true });
  await appendFile(file, JSON.stringify(edge) + '\n', 'utf-8');
}
