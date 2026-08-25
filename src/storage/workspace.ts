/**
 * KDB storage/workspace：构建运行隔离（Kimi 并发保障 + P8/P9 机械执行）。
 * - runs/{domain}-{ts}/ 每次构建独立目录
 * - locks/{domain}.lock（同域同时仅一个构建）
 * - 全局缓存 cache/{extract,verify,embed}（key 五元组，TTL 7 天）
 * - logs JSONL（build/llm/error/audit）
 */
import { mkdir, writeFile, readFile, access, rm, symlink } from 'node:fs/promises';
import path from 'node:path';
import type { WorkflowState, ArtifactMeta, CacheKeyParts } from '../contracts/artifact-manifest.js';

export interface WorkspaceCtx {
  wsRoot: string; // build-workspace/（gitignore）
  domainId: string;
  runDir: string; // runs/{domain}-{ts}
}

export function buildRunDir(wsRoot: string, domainId: string, ts: string): string {
  return path.join(wsRoot, 'runs', `${domainId}-${ts}`);
}

export async function initRunDir(wsRoot: string, domainId: string, ts: string): Promise<WorkspaceCtx> {
  const runDir = buildRunDir(wsRoot, domainId, ts);
  for (const sub of ['artifacts', 'logs', 'cache']) {
    await mkdir(path.join(runDir, sub), { recursive: true });
  }
  await mkdir(path.join(runDir, 'artifacts'), { recursive: true });
  return { wsRoot, domainId, runDir };
}

/** PID 存活探测（陈旧锁接管：lock 写入者已死 → 接管） */
function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e: unknown) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}

/** 并发锁：同域同时仅一个构建（失败释放）；P1：陈旧锁（写入者 pid 已死）自动接管 */
export async function acquireLock(wsRoot: string, domainId: string): Promise<() => Promise<void>> {
  const lockPath = path.join(wsRoot, 'locks', `${domainId}.lock`);
  try {
    const raw = await readFile(lockPath, 'utf-8').catch(() => null);
    if (raw !== null) {
      const pid = Number(raw.trim());
      if (Number.isFinite(pid) && pid > 0 && pidAlive(pid)) {
        throw new Error(`build lock held: ${domainId} (pid ${pid} alive)`);
      }
      // 陈旧锁（写者已死）→ 接管
      await rm(lockPath, { force: true });
    }
  } catch (e: unknown) {
    if ((e as Error).message.startsWith('build lock held')) throw e;
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  await mkdir(path.dirname(lockPath), { recursive: true });
  await writeFile(lockPath, String(process.pid), 'utf-8');
  return async () => { await rm(lockPath, { force: true }); };
}

/** workflow_state 持久化 */
export async function saveState(ctx: WorkspaceCtx, state: WorkflowState): Promise<void> {
  await writeFile(path.join(ctx.runDir, 'workflow_state.json'), JSON.stringify(state, null, 2), 'utf-8');
}

export async function loadState(ctx: WorkspaceCtx): Promise<WorkflowState | null> {
  try {
    return JSON.parse(await readFile(path.join(ctx.runDir, 'workflow_state.json'), 'utf-8'));
  } catch {
    return null;
  }
}

/** 阶段产物落位（P9：每阶段独立目录 + _meta.json） */
export async function writeStageArtifact(
  ctx: WorkspaceCtx,
  slot: string,
  name: string,
  payload: unknown,
  meta: Pick<ArtifactMeta, 'artifact_hash' | 'input_hashes' | 'status'> & { stage: string },
): Promise<string> {
  const dir = path.join(ctx.runDir, 'artifacts', slot);
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, name);
  await writeFile(file, JSON.stringify(payload, null, 2), 'utf-8');
  await writeFile(path.join(dir, '_meta.json'), JSON.stringify({ ...meta, finished_at: new Date().toISOString() }, null, 2), 'utf-8');
  return file;
}

/** 回退规则：回退到 N → 删除 (N+1)-* 及之后目录 */
export async function rollbackFrom(ctx: WorkspaceCtx, fromSlot: number): Promise<void> {
  const artifactsDir = path.join(ctx.runDir, 'artifacts');
  const entries = await import('node:fs/promises').then((m) => m.readdir(artifactsDir)).catch(() => [] as string[]);
  for (const name of entries) {
    const slot = Number(name.split('-')[0]);
    if (!Number.isNaN(slot) && slot > fromSlot) {
      await rm(path.join(artifactsDir, name), { recursive: true, force: true });
    }
  }
}

/** 全局缓存：key 五元组 → 命中返回文件路径 */
export async function cachePath(wsRoot: string, kind: 'extract' | 'verify' | 'embed', key: CacheKeyParts): Promise<string | null> {
  const { cacheKey } = await import('../contracts/artifact-manifest.js');
  const file = path.join(wsRoot, 'cache', kind, cacheKey(key) + '.json');
  try { await access(file); return file; } catch { return null; }
}

export async function cacheWrite(wsRoot: string, kind: 'extract' | 'verify' | 'embed', key: CacheKeyParts, payload: unknown): Promise<void> {
  const { cacheKey } = await import('../contracts/artifact-manifest.js');
  const dir = path.join(wsRoot, 'cache', kind);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, cacheKey(key) + '.json'), JSON.stringify(payload), 'utf-8');
}

/** 日志：JSONL 追加 */
export async function logLine(ctx: WorkspaceCtx, kind: 'build' | 'llm' | 'error' | 'audit', entry: Record<string, unknown>): Promise<void> {
  const file = path.join(ctx.runDir, 'logs', `${kind}-${ctx.domainId}-${new Date().toISOString().slice(0, 10)}.log`);
  await import('node:fs/promises').then((m) => m.appendFile(file, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n', 'utf-8'));
}
