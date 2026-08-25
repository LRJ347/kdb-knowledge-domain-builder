/**
 * KDB storage/kit-writer：domain-kit 单向写包（B2：workspace → domain-kit 只允许此层写）。
 * 输入：组装好的 KitAssembly（引擎链产物）；输出：完整 domain-kit 落盘
 * （entries 按 subdomain/sandbox 分层、graph 六类边分片、ledger 热文件+索引、
 *   conflicts registry+history、index keyword+semantic 占位、meta、kit.manifest(全量 file_hashes)、
 *   QUALITY_REPORT 由 KPI 生成）。
 */
import { mkdir, writeFile, rm, rename } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import type { Entry } from '../contracts/entry-contract.js';
import type { Claim } from '../contracts/claim-contract.js';
import type { Edge } from '../engine/graph-builder.js';
import type { KeywordIndex } from '../engine/index-builder.js';
import type { ConflictRecord } from '../engine/conflict-workflow.js';
import type { QualityGates } from '../engine/kpi-calculator.js';
import type { EntryVerificationRecord } from '../engine/verifier.js';

export interface KitAssembly {
  domainId: string;
  domain: string;
  version: string;
  builderVersion: string;
  verificationVersion: string;
  boundary: { includes: string[]; excludes: string[] };
  authority: Record<string, string>;
  buildMode: 'gate' | 'auto' | 'cond';
  nextReviewDue: string;
  sandbox: { enabled: boolean; entry_count: number; max_sandbox_age_days: number };
  entries: Entry[];
  sandboxIds: Set<string>;
  claims: Claim[];
  edges: Edge[];
  conflicts: ConflictRecord[];
  gates: QualityGates;
  keywordIndex: KeywordIndex;
  semanticManifest: Record<string, unknown>;
  buildInfo: Record<string, unknown>;
  /** 条目级四层验证结果（机器可回放；原始 runtime cases 仍留 workspace）。 */
  verificationResults?: EntryVerificationRecord[];
  /** v0.4 迁移抗性探针（域声明——P11 领域无感；缺省不写 benchmark 段） */
  benchmark?: { probes: Array<{ query: string; expected: string[] }> };
}

const sha = (s: string) => 'sha256:' + createHash('sha256').update(s).digest('hex');

function layerValidation(records: EntryVerificationRecord[], id: EntryVerificationRecord['layers'][number]['id']): 'done' | 'pending' | 'skipped' {
  const layers = records.flatMap((r) => r.layers.filter((l) => l.id === id));
  if (!layers.length) return 'skipped';
  return layers.every((l) => l.status === 'pass') ? 'done' : 'pending';
}

/**
 * 写入 staging 目录的实现。公开 writeKit 负责最后的原子晋升；这样任何中途
 * 的 JSON/IO 错误都不会先删除已有可用知识域。
 */
async function writeKitUnsafe(kitDir: string, asm: KitAssembly): Promise<void> {
  await rm(kitDir, { recursive: true, force: true });
  await mkdir(path.join(kitDir, 'entries'), { recursive: true });
  await mkdir(path.join(kitDir, 'graph', 'edges'), { recursive: true });
  await mkdir(path.join(kitDir, 'ledger'), { recursive: true });
  await mkdir(path.join(kitDir, 'conflicts', 'history'), { recursive: true });
  await mkdir(path.join(kitDir, 'index', 'semantic'), { recursive: true });
  await mkdir(path.join(kitDir, 'meta'), { recursive: true });

  // domain.yaml（域壳——§2.3 四段 + 四元版本）
  await writeFile(path.join(kitDir, 'domain.yaml'), JSON.stringify({
    domain_id: asm.domainId, domain: asm.domain, version: asm.version,
    builder_version: asm.builderVersion, verification_version: asm.verificationVersion,
    build_mode: asm.buildMode, created: new Date().toISOString(), updated: new Date().toISOString(),
    ...(asm.benchmark ? { benchmark: asm.benchmark } : {}),
    boundary: asm.boundary, authority: asm.authority,
    validation: {
      v_ref: layerValidation(asm.verificationResults ?? [], 'V-REF'),
      v_real: layerValidation(asm.verificationResults ?? [], 'V-REAL'),
      v_neg: layerValidation(asm.verificationResults ?? [], 'V-NEG'),
      v_e2e: layerValidation(asm.verificationResults ?? [], 'V-E2E'),
      v4_gate: (asm.verificationResults ?? []).length === 0 ? 'na' : (asm.verificationResults ?? []).every((r) => r.layers.find((l) => l.id === 'V4-GATE')?.status === 'pass') ? 'pass' : 'fail',
    },
    compatibility: { schema_version: '1.0.0', min_consumer_version: '0.5.0' },
    lifecycle: { created_at: new Date().toISOString(), last_verified_at: new Date().toISOString(), next_review_due: asm.nextReviewDue },
    quality_gates: asm.gates, sandbox: asm.sandbox,
    stats: {
      entries: asm.entries.length, claims: asm.claims.length, conflicts: asm.conflicts.length,
      tiers: countTiers(asm.entries, asm.sandboxIds),
    },
  }, null, 2), 'utf-8');

  // v0.5 评审修复：验证记录按最终 entries 过滤（kid 合并 305→266 后 39 条孤儿——
  //  此前验证发生在合并前、写盘未同步 → consumers 看到孤儿验证记录）
  const finalEntryIds = new Set(asm.entries.map((e) => e.id));
  await writeFile(path.join(kitDir, 'meta', 'verification-results.json'), JSON.stringify({
    generated_at: new Date().toISOString(),
    records: (asm.verificationResults ?? []).filter((r) => finalEntryIds.has((r as { entry_id?: string }).entry_id ?? '')),
  }, null, 2), 'utf-8');

  // entries（正式按 subdomain、_shared、sandbox 分层）
  const entryMap: Record<string, string> = {};
  for (const en of asm.entries) {
    const sub = asm.sandboxIds.has(en.id) ? 'sandbox' : (en.subdomain ?? '_shared');
    await mkdir(path.join(kitDir, 'entries', sub), { recursive: true });
    const file = entryFileName(en);
    entryMap[en.id] = `entries/${sub}/${file}`;
    await writeFile(path.join(kitDir, 'entries', sub, file), JSON.stringify(en, null, 2), 'utf-8');
  }

  // graph 六类边分片（supersedes 空占位——M1 人工标注通道）
  for (const type of ['uses', 'references', 'evidence', 'belongs_to', 'contradicts', 'supersedes'] as const) {
    const lines = asm.edges.filter((e) => e.type === type);
    await writeFile(path.join(kitDir, 'graph', 'edges', `${type}.jsonl`), lines.map((e) => JSON.stringify(e)).join('\n') + (lines.length ? '\n' : ''), 'utf-8');
  }
  await writeFile(path.join(kitDir, 'graph', '_meta.json'), JSON.stringify({
    node_count: asm.entries.length,
    edge_count: asm.edges.length,
    edge_counts: asm.edges.reduce((acc, e) => { acc[e.type] = (acc[e.type] ?? 0) + 1; return acc; }, {} as Record<string, number>),
    checksum: sha(JSON.stringify(asm.edges)),
    last_updated: new Date().toISOString(),
    subdomain_map: Object.fromEntries(asm.entries.map((e) => [e.id, asm.sandboxIds.has(e.id) ? 'sandbox' : (e.subdomain ?? '_shared')])),
  }, null, 2), 'utf-8');

  // ledger（claims 热文件 + 真实字节偏移索引）
  let offset = 0;
  const indexEntries: Record<string, { file: string; offset: number }> = {};
  const lines = asm.claims.map((c) => JSON.stringify(c));
  for (let i = 0; i < asm.claims.length; i++) {
    indexEntries[asm.claims[i]!.claim_id] = { file: 'claims.jsonl', offset };
    offset += Buffer.byteLength(lines[i]!, 'utf-8') + 1;
  }
  await writeFile(path.join(kitDir, 'ledger', 'claims.jsonl'), lines.join('\n') + (lines.length ? '\n' : ''), 'utf-8');
  await writeFile(path.join(kitDir, 'ledger', 'ledger-index.json'), JSON.stringify({ format: 'hashmap', entries: indexEntries }, null, 2), 'utf-8');

  // conflicts
  await writeFile(path.join(kitDir, 'conflicts', 'registry.json'), JSON.stringify({
    conflicts: asm.conflicts.map((c) => ({ conflict_id: c.conflict_id, status: c.status, parties: c.parties, detected_at: c.detected_at, history_file: `history/${c.conflict_id}.json` })),
  }, null, 2), 'utf-8');
  for (const c of asm.conflicts) {
    await writeFile(path.join(kitDir, 'conflicts', 'history', `${c.conflict_id}.json`), JSON.stringify(c, null, 2), 'utf-8');
  }

  // index
  await writeFile(path.join(kitDir, 'index', 'keyword.json'), JSON.stringify(asm.keywordIndex, null, 2), 'utf-8');
  // v0.6：中文标题文件名可读化后，机器入口必须依赖显式 map，不能反推文件名。
  await writeFile(path.join(kitDir, 'index', 'entry-map.json'), JSON.stringify({ format: 'entry-id-to-file', entries: entryMap }, null, 2), 'utf-8');
  await writeFile(path.join(kitDir, 'index', 'semantic', 'manifest.json'), JSON.stringify(asm.semanticManifest, null, 2), 'utf-8');

  // meta
  await writeFile(path.join(kitDir, 'meta', 'build-info.json'), JSON.stringify(asm.buildInfo, null, 2), 'utf-8');
  await writeFile(path.join(kitDir, 'meta', 'verification-history.json'), JSON.stringify({
    records: [{ knowledge_version: asm.version, verification_version: asm.verificationVersion, status: asm.gates.status === 'PASSED' ? 'passed' : 'conditional', verified_at: new Date().toISOString() }],
  }, null, 2), 'utf-8');

  // kit.manifest（全量 file_hashes——除本文件自身）
  const files: string[] = ['domain.yaml'];
  await collectFiles(path.join(kitDir, 'entries'), files, 'entries');
  await collectFiles(path.join(kitDir, 'graph'), files, 'graph');
  await collectFiles(path.join(kitDir, 'ledger'), files, 'ledger');
  await collectFiles(path.join(kitDir, 'conflicts'), files, 'conflicts');
  await collectFiles(path.join(kitDir, 'index'), files, 'index');
  await collectFiles(path.join(kitDir, 'meta'), files, 'meta');
  const { createHash: h } = await import('node:crypto');
  const file_hashes: Record<string, string> = {};
  for (const f of files) {
    try {
      const { readFile } = await import('node:fs/promises');
      file_hashes[f] = 'sha256:' + h('sha256').update(await readFile(path.join(kitDir, f))).digest('hex');
    } catch { /* 容错 */ }
  }
  await writeFile(path.join(kitDir, 'kit.manifest.json'), JSON.stringify({
    domain_id: asm.domainId, knowledge_version: asm.version, schema_version: '1.0.0',
    builder_version: asm.builderVersion, verification_version: asm.verificationVersion,
    file_hashes, generated_at: new Date().toISOString(),
    // v0.4 跨域互操作声明：格式级支持（外部按 kid 引用，不建联邦编排——生成的知识域即互操作资产）
    interop: { cross_domain: 'reference-only-via-kid', kid_contract: 'kid=type+规范化标题确定性哈希——同知识同 kid，跨域引用以 kid 为锚点（无本地路径/时间戳）', domain_scoped: true },
  }, null, 2), 'utf-8');
}

/**
 * 原子写包：先写同盘 staging，再晋升到目标路径。
 * Windows 下 rename 目标目录不能直接覆盖，因此先把旧包移到同盘备份名；
 * 晋升失败时立即恢复，保证已有可用包不因新构建失败而消失。
 */
export async function writeKit(kitDir: string, asm: KitAssembly): Promise<void> {
  const absolute = path.resolve(kitDir);
  const parent = path.dirname(absolute);
  const base = path.basename(absolute);
  await mkdir(parent, { recursive: true });
  const suffix = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const staging = path.join(parent, `.${base}.staging-${suffix}`);
  const backup = path.join(parent, `.${base}.backup-${suffix}`);
  let movedOld = false;
  try {
    await writeKitUnsafe(staging, asm);
    try {
      await rename(absolute, backup);
      movedOld = true;
    } catch (e) {
      // ENOENT means first publication; other errors (权限/占用) 必须暴露。
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
    try {
      await rename(staging, absolute);
    } catch (e) {
      if (movedOld) {
        try { await rename(backup, absolute); } catch { /* 保留 backup 供人工恢复 */ }
      }
      throw e;
    }
    if (movedOld) await rm(backup, { recursive: true, force: true });
  } catch (e) {
    await rm(staging, { recursive: true, force: true });
    throw e;
  }
}

export function entryFileName(entry: Entry): string {
  const readable = entry.title.normalize('NFKC')
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'entry';
  const hash8 = createHash('sha256').update(entry.id).digest('hex').slice(0, 8);
  return `${entry.type}__${readable}-${hash8}.json`;
}

function countTiers(entries: Entry[], sandboxIds: Set<string>): Record<string, number> {
  const tiers: Record<string, number> = { S: 0, A: 0, B: 0, C: 0, U: 0 };
  for (const e of entries) { if (!sandboxIds.has(e.id)) tiers[e.tier] = (tiers[e.tier] ?? 0) + 1; }
  tiers.U = entries.filter((e) => sandboxIds.has(e.id)).length;
  return tiers;
}

async function collectFiles(dir: string, out: string[], prefix: string): Promise<void> {
  const { readdir } = await import('node:fs/promises');
  try {
    for (const name of await readdir(dir, { withFileTypes: true })) {
      const rel = `${prefix}/${name.name}`;
      if (name.isDirectory()) await collectFiles(path.join(dir, name.name), out, rel);
      else if (!name.name.startsWith('.')) out.push(rel);
    }
  } catch { /* 目录缺失容错 */ }
}
