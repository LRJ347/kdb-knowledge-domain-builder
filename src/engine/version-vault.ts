/**
 * KDB engine/version-vault：知识版本回滚（v0.4 GPT P-8——生产必备）。
 * 背景：writeKit/update 是"版本升级"，但无旧版本仓库——v1.5 污染无法回到 v1.4。
 * 机制：
 *  - 快照：runUpdate bump 前把当前 kit 全量复制到 vault/{domain}/{vX}/（production 前只存近 N 版=保留策略见 config）
 *  - 回滚：kb_rollback 从 vault 恢复（整包替换——domain.yaml/entries/ledger/graph/conflicts/index/meta 全部）
 *  - 血缘：bump 时 kit.manifest.parent_version = 前一版本（链式，不依赖 vault 存在）
 * 边界：vault 是 workspace 侧资产（不进包——P10）；回滚后旧包即"当前版本"，后续 bump 继续向前。
 */
import { cp, rm, mkdir, readdir, readFile, writeFile, stat } from 'node:fs/promises';
import path from 'node:path';

export interface VersionSnapshot {
  version: string;      // 快照版本（vX）
  at: string;
  entries: number;
  size_bytes: number;
}

const VAULT_SUBDIR = '.vault';

/** vault 根（默认=kit 同级 `.vault/<kit名>/`——与 kit 同生命周期，path 参数化可移植） */
export function vaultRoot(kitDir: string): string {
  return path.join(path.dirname(kitDir), VAULT_SUBDIR, path.basename(kitDir));
}

/** 快照当前 kit（bump 前调用——覆盖式写入前留档） */
export async function snapshotKit(kitDir: string, version: string, root?: string): Promise<string> {
  const rootDir = root ?? vaultRoot(kitDir);
  const dest = path.join(rootDir, version);
  await rm(dest, { recursive: true, force: true });
  await mkdir(path.dirname(dest), { recursive: true });
  await cp(kitDir, dest, { recursive: true });
  return dest;
}

/** 回滚：vault 快照 → 整包覆盖（先删当前，再复制快照） */
export async function restoreKit(kitDir: string, version: string, root?: string): Promise<{ restored_from: string; into: string }> {
  const src = path.join(root ?? vaultRoot(kitDir), version);
  try { await readdir(src); } catch { throw new Error(`vault 无该版本快照：${src}（先确认 kb_update 曾 bump 至此版本）`); }
  await rm(kitDir, { recursive: true, force: true });
  await mkdir(path.dirname(kitDir), { recursive: true });
  await cp(src, kitDir, { recursive: true });
  return { restored_from: src, into: kitDir };
}

/** vault 版本清单 */
export async function listSnapshots(kitDir: string, root?: string): Promise<VersionSnapshot[]> {
  const rootDir = root ?? vaultRoot(kitDir);
  let names: string[] = [];
  try { names = await readdir(rootDir); } catch { return []; }
  const out: VersionSnapshot[] = [];
  for (const v of names.sort()) {
    const dir = path.join(rootDir, v);
    let entries = 0, size = 0;
    try {
      entries = (await readdir(path.join(dir, 'entries'))).length;
      size = (await statDir(dir));
    } catch { /* 不完整快照跳过 */ }
    out.push({ version: v, at: 'n/a', entries, size_bytes: size });
  }
  return out;
}
async function statDir(dir: string): Promise<number> {
  let size = 0;
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) size += await statDir(full);
    else size += await stat(full).then((s) => s.size).catch(() => 0);
  }
  return size;
}

/** 血缘写入：bump 时更新 manifest（knowledge_version + parent_version——链式追溯） */
export async function stampManifestLineage(kitDir: string, version: string, parentVersion: string): Promise<void> {
  const mf = path.join(kitDir, 'kit.manifest.json');
  try {
    const m = JSON.parse(await readFile(mf, 'utf-8')) as Record<string, unknown>;
    m.knowledge_version = version;
    m.parent_version = parentVersion;
    await writeFile(mf, JSON.stringify(m, null, 2), 'utf-8');
  } catch { /* 无 manifest：非关键（增量临时包） */ }
}
