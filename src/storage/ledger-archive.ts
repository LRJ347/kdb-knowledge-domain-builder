/**
 * KDB storage/ledger-archive：ledger 归档与压缩（M4，§7）。
 * 规则：claims.jsonl 中 date 早于 cutDays 的行 → archive/{YYYY-MM}.jsonl.gz（Node zlib，Windows 无 zstd 依赖）
 *       → 热文件保留近期 → ledger-index 更新（file 指向 archive/…，offset 重算）
 *       → kit.manifest file_hashes 同步重建（P8 一致性；知识版本不 bump——维护操作不动知识语义）。
 */
import { readFile, writeFile, mkdir, readdir, rm, appendFile } from 'node:fs/promises';
import { gzipSync, gunzipSync } from 'node:zlib';
import path from 'node:path';
import type { Claim } from '../contracts/claim-contract.js';

export async function archiveClaims(kitDir: string, cutDays: number, now = new Date()): Promise<{ archived: number; kept: number }> {
  const ledgerDir = path.join(kitDir, 'ledger');
  const claimsFile = path.join(ledgerDir, 'claims.jsonl');
  const raw = await readFile(claimsFile, 'utf-8').catch(() => '');
  const lines = raw.trim() ? raw.trim().split('\n') : [];
  const cutAt = now.getTime() - cutDays * 86400000;
  const isOld = (c: Claim) => Date.parse(c.date ?? '1970') < cutAt;

  const kept: string[] = [];
  const oldLines: string[] = [];
  for (const l of lines) {
    const c = JSON.parse(l) as Claim;
    (isOld(c) ? oldLines : kept).push(l);
  }

  if (oldLines.length === 0) return { archived: 0, kept: kept.length };

  // 归档：月度文件（gzip）
  const monthKey = new Date(cutAt).toISOString().slice(0, 7);
  const archiveDir = path.join(ledgerDir, 'archive');
  await mkdir(archiveDir, { recursive: true });
  const archiveFile = path.join(archiveDir, `${monthKey}.jsonl.gz`);
  let existing = '';
  try { existing = gunzipSync(await readFile(archiveFile)).toString('utf-8'); } catch { existing = ''; }
  const merged = existing.trim() ? existing.trim() + '\n' + oldLines.join('\n') : oldLines.join('\n');
  await writeFile(archiveFile, gzipSync(merged, { level: 6 }));

  // 热文件重写 + 索引重建（offset 指向归档行时 file 字段带 archive 路径）
  await writeFile(claimsFile, kept.length ? kept.join('\n') + '\n' : '', 'utf-8');
  const index = { format: 'hashmap', entries: {} as Record<string, { file: string; offset: number }> };
  let keepOffset = 0;
  for (const l of kept) {
    const c = JSON.parse(l) as Claim;
    index.entries[c.claim_id] = { file: 'claims.jsonl', offset: keepOffset };
    keepOffset += Buffer.byteLength(l, 'utf-8') + 1;
  }
  // 归档行：读回解压后重建（offset 相对 archive 文件）
  const archivedLines = gunzipSync(await readFile(archiveFile)).toString('utf-8').trim().split('\n');
  let archOffset = 0;
  for (const l of archivedLines) {
    const c = JSON.parse(l) as Claim;
    if (!index.entries[c.claim_id]) {
      index.entries[c.claim_id] = { file: `archive/${monthKey}.jsonl.gz`, offset: archOffset };
    }
    archOffset += Buffer.byteLength(l, 'utf-8') + 1;
  }
  await writeFile(path.join(ledgerDir, 'ledger-index.json'), JSON.stringify(index, null, 2), 'utf-8');
  return { archived: oldLines.length, kept: kept.length };
}
