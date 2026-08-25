/**
 * KDB engine/migration：版本迁移形式化（v0.3 四件套之一；单知识域主题）。
 * 机制：迁移步骤注册表 MIGRATIONS（applies 判定 + apply 执行）+ 兼容矩阵验证（schema 版本一致性）。
 * 真实首迁：v0.3-backfill-kid —— 旧包（无 kid/fingerprint 字段）→ 按指纹回填（正是身份层"旧包兼容"的写路径）。
 * 原则：①迁移只做"字段回填/结构补齐"，不改知识语义（改语义 = kb_update 领域）②dry-run 先行
 *      ③每次迁移落 verification-history 记录（审计链）；幂等（applies=false → 跳过）。
 */
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Entry } from '../contracts/entry-contract.js';
import { knowledgeKid, knowledgeFingerprint } from './knowledge-identity.js';

export interface MigratedEntryFile { file: string; id: string; entry: Entry }

export interface MigrationStep {
  id: string;
  description: string;
  /** 是否适用（旧包判定——纯读，无副作用） */
  applies: (entries: Entry[]) => boolean;
  /** 执行迁移（返回受影响条目数；dryRun 时只统计不改写） */
  apply: (kitDir: string, items: MigratedEntryFile[], dryRun: boolean) => Promise<{ affected: number; skipped: number }>;
}

async function loadEntryFiles(kitDir: string): Promise<MigratedEntryFile[]> {
  const out: MigratedEntryFile[] = [];
  const fileToId = new Map<string, string>();
  // v0.6 哈希文件名不再编码 entry id；优先读取显式 map，旧包继续走文件名兼容路径。
  try {
    const map = JSON.parse(await readFile(path.join(kitDir, 'index', 'entry-map.json'), 'utf-8')) as { entries?: Record<string, string> };
    for (const [id, rel] of Object.entries(map.entries ?? {})) fileToId.set(path.resolve(kitDir, rel), id);
  } catch { /* legacy kit */ }
  const entriesRoot = path.join(kitDir, 'entries');
  let subs: string[] = [];
  try { subs = await readdir(entriesRoot); } catch { return out; }
  for (const sub of subs) {
    const dir = path.join(entriesRoot, sub);
    let files: string[] = [];
    try { files = await readdir(dir); } catch { continue; }
    for (const f of files.filter((x) => x.endsWith('.json'))) {
      try {
        const file = path.join(dir, f);
        const raw = JSON.parse(await readFile(file, 'utf-8')) as Entry;
        const id = fileToId.get(path.resolve(file)) ?? f.replace(/\.json$/, '').split('__').join('/');
        out.push({ file, id, entry: raw });
      } catch { /* 坏文件：迁移跳过（由审计发现） */ }
    }
  }
  return out;
}

/** 首迁：v0.3 身份回填（旧包 entries 无 kid → 按指纹烧入；幂等——有 kid 的不覆盖） */
const backfillKid: MigrationStep = {
  id: 'v0.3-backfill-kid',
  description: '旧包 entry 回填 kid/fingerprint（知识身份层——按 type+规范化标题 确定性哈希）',
  applies: (entries) => entries.some((e) => !e.kid || !e.fingerprint),
  apply: async (_kitDir, items, dryRun) => {
    const affectedItems = items.filter((x) => !x.entry.kid || !x.entry.fingerprint);
    if (!dryRun) {
      for (const item of items) {
        const en = item.entry;
        if (en.kid && en.fingerprint) continue;
        await writeFile(item.file, JSON.stringify({
          ...en,
          kid: en.kid ?? knowledgeKid(en),
          fingerprint: en.fingerprint ?? knowledgeFingerprint(en),
        }, null, 2), 'utf-8');
      }
    }
    return { affected: affectedItems.length, skipped: items.length - affectedItems.length };
  },
};

export const MIGRATIONS: MigrationStep[] = [backfillKid];

export interface MigrateResult {
  kitDir: string;
  compatibility: { ok: boolean; issues: string[] };
  ran: Array<{ id: string; description: string; affected: number; skipped: number; applied: boolean }>;
  dry_run: boolean;
  migration_history: number;
  note: string;
}

export async function migrateKit(kitDir: string, dryRun = false): Promise<MigrateResult> {
  const items = await loadEntryFiles(kitDir);
  const entries = items.map((x) => x.entry);
  // 兼容矩阵：domain.yaml.compatibility.schema_version == kit.manifest.schema_version（防装配错位）
  const issues: string[] = [];
  let schemaYaml: string | undefined; let schemaManifest: string | undefined;
  try {
    const y = JSON.parse(await readFile(path.join(kitDir, 'domain.yaml'), 'utf-8')) as Record<string, unknown>;
    schemaYaml = (y.compatibility as Record<string, unknown>)?.schema_version as string;
  } catch { issues.push('domain.yaml 不可读'); }
  try {
    const m = JSON.parse(await readFile(path.join(kitDir, 'kit.manifest.json'), 'utf-8')) as Record<string, unknown>;
    schemaManifest = m.schema_version as string;
  } catch { issues.push('kit.manifest.json 不可读'); }
  if (schemaYaml && schemaManifest && schemaYaml !== schemaManifest) issues.push(`schema 版本不一致：domain.yaml=${schemaYaml} vs manifest=${schemaManifest}`);
  if (schemaYaml && schemaYaml !== '1.0.0') issues.push(`schema 版本 ${schemaYaml} 无迁移路径（当前仅支持 1.0.0）`);

  const ran: MigrateResult['ran'] = [];
  for (const step of MIGRATIONS) {
    if (!step.applies(entries)) { ran.push({ id: step.id, description: step.description, affected: 0, skipped: entries.length, applied: false }); continue; }
    const r = await step.apply(kitDir, items, dryRun);
    ran.push({ id: step.id, description: step.description, affected: r.affected, skipped: r.skipped, applied: true });
  }
  const migration_history = ran.filter((r) => r.applied).length;

  // 非 dry-run 且真执行过迁移：verification-history 追加记录（审计链——§11.3 只追加不覆盖）
  if (!dryRun && migration_history > 0) {
    const histFile = path.join(kitDir, 'meta', 'verification-history.json');
    try {
      const hist = JSON.parse(await readFile(histFile, 'utf-8')) as { records: Array<Record<string, unknown>> };
      hist.records.push({ knowledge_version: 'migration', verification_version: '1.1.7', status: 'migrated', verified_at: new Date().toISOString(), note: ran.filter((r) => r.applied).map((r) => r.id).join('+') });
      await writeFile(histFile, JSON.stringify(hist, null, 2), 'utf-8');
    } catch { /* 无 history 文件：跳过（非关键路径） */ }
  }

  return {
    kitDir, compatibility: { ok: issues.length === 0, issues }, ran, dry_run: dryRun,
    migration_history,
    note: '迁移只做字段回填/结构补齐（不改知识语义）；幂等——重复执行 applies=false 全跳过',
  };
}
