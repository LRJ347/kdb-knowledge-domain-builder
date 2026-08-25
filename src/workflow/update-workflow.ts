/**
 * KDB workflow/update-workflow：kb_update 编排层（B 分层）。
 * 增量蒸馏流程：读包 → evaluateIncrement（P2 校验 + KPI 重算 + 门禁）→ 写回（sandbox/正式）
 *   → claim 追加 → 版本晋升（仅 promote/正式增量 bump；sandbox-only 不 bump）→ 验证史记录。
 */
import { mkdir, writeFile, appendFile, readFile, access, readdir } from 'node:fs/promises';
import path from 'node:path';
import { readKit } from '../storage/kit-reader.js';
import { entryFileName } from '../storage/kit-writer.js';
import { evaluateIncrement, bumpVersion, type IncrementInput } from '../engine/incremental-update.js';
import type { Claim } from '../contracts/claim-contract.js';
import type { Entry } from '../contracts/entry-contract.js';
import type { Edge } from '../engine/graph-builder.js';
import type { RuntimeCase } from '../contracts/runtime-case.js';
import { detectSupersedesCandidates } from '../engine/supersedes-detector.js';
import { canAutoSupersede, runtimeConfidenceFactor, statsForEntry, summarizeRuntimeCases } from '../engine/runtime-case-ledger.js';
import { defaultConfidence } from '../engine/kpi-calculator.js';

function isSandboxOnlyLocal(args: UpdateFlowArgs): boolean {
  return Boolean(args.fromDecisionLogs && !args.promote);
}

async function readRuntimeCases(feedbackDir: string | undefined, domainId: string, supplied: RuntimeCase[] = []): Promise<RuntimeCase[]> {
  const files = feedbackDir ? [
    path.join(feedbackDir, 'runtime-cases', `${domainId}.jsonl`),
    path.join(feedbackDir, `${domainId}.jsonl`),
  ] : [];
  if (feedbackDir) {
    const dir = path.join(feedbackDir, 'runtime-cases');
    const names = (await readdir(dir).catch(() => [] as string[])).filter((name) => name.endsWith('.jsonl'));
    // 只有域文件缺失且目录中恰好只有一个文件时才做兼容回退，避免跨域案例串入。
    const preferred = names.find((name) => name === `${domainId}.jsonl`);
    if (!preferred && names.length === 1) files.push(path.join(dir, names[0]!));
  }
  const loaded: RuntimeCase[] = [...supplied];
  for (const file of files) {
    const raw = await readFile(file, 'utf-8').catch(() => '');
    for (const line of raw.split('\n').map((x) => x.trim()).filter(Boolean)) {
      try { loaded.push(JSON.parse(line) as RuntimeCase); } catch { /* 单行损坏不阻断后续案例 */ }
    }
  }
  return [...new Map(loaded.filter((c) => c.case_id).map((c) => [c.case_id, c])).values()];
}

export interface UpdateFlowArgs {
  kitDir: string;
  newClaims?: Claim[];
  newEntries?: Entry[];
  newEdges?: Edge[];
  fromDecisionLogs?: boolean;
  promote?: boolean;
  /** v0.4 冻结协议：冻结目标（存在即冻结——随后 kb_update 拒绝修改/引用冻结条目） */
  freeze?: Array<{ entry_id: string; reason: string }>;
  unfreeze?: Array<{ entry_id: string }>;
  /** 消费期自循环：客观案例直接进入回放；不要求人工 promote。 */
  runtimeCases?: RuntimeCase[];
  feedbackDir?: string;
}

export async function runUpdate(args: UpdateFlowArgs): Promise<{ ok: boolean; reason?: string; version_bumped: string | null; sandboxed: string[]; frozen_skipped: string[]; supersedes_candidates?: unknown[]; runtime_cases?: unknown; note: string }> {
  const { kitDir, fromDecisionLogs = false, promote = false } = args;
  const kit = await readKit(kitDir);
  const currentVersion = (kit.domainYaml.version as string) ?? '1.0.0';
  const boundary = (kit.domainYaml.boundary as { includes: string[] })?.includes ?? [];
  const runtimeCases = await readRuntimeCases(args.feedbackDir, String(kit.domainYaml.domain_id ?? path.basename(kitDir)), args.runtimeCases);

  /* v0.4 Freeze ① 拦截：新条目/新边触碰冻结条目 → 剔除（只报告不写入） */
  const frozenIds = new Set(kit.entries.filter((e) => e.frozen).map((e) => e.id));
  const entryById = new Map(kit.entries.map((e) => [e.id, e]));
  const frozenSkipped: string[] = [];
  const allowedNewEntries: Entry[] = [];
  for (const en of args.newEntries ?? []) {
    if (frozenIds.has(en.id)) { frozenSkipped.push(`entry:${en.id}`); continue; }
    allowedNewEntries.push(en);
  }
  const allowedNewEdges: Edge[] = [];
  for (const e of args.newEdges ?? []) {
    // 冻结条目只允许被新版本 supersedes；其它关系仍然拒绝，防止绕过冻结语义。
    if (e.type !== 'supersedes' && (frozenIds.has(e.from) || frozenIds.has(e.to))) { frozenSkipped.push(`edge:${e.from}--${e.to}`); continue; }
    allowedNewEdges.push(e);
  }

  const newIds = new Set(allowedNewEntries.map((e) => e.id));
  const supersedesCandidates = detectSupersedesCandidates([...kit.entries, ...allowedNewEntries], [...kit.edges, ...allowedNewEdges])
    .filter((candidate) => newIds.has(candidate.from) || newIds.has(candidate.to));
  const autoSupersedes = supersedesCandidates.filter((c) => {
    const oldEntry = entryById.get(c.from);
    const newEntry = allowedNewEntries.find((e) => e.id === c.to);
    return Boolean(oldEntry && !kit.sandboxIds.has(c.from) && newEntry && newIds.has(c.to) && !fromDecisionLogs && canAutoSupersede(oldEntry, newEntry, runtimeCases));
  });
  const autoSupersedesEdges: Edge[] = autoSupersedes.map((c) => ({ from: c.from, to: c.to, type: 'supersedes', date: c.date, note: 'runtime-case replay auto-promoted' }));
  const effectiveNewEdges = [...allowedNewEdges, ...autoSupersedesEdges];
  const confidenceClaims = [...kit.claims, ...(args.newClaims ?? [])];
  const runtimeAdjustedEntries = allowedNewEntries.map((entry) => {
    const factor = runtimeConfidenceFactor(statsForEntry(runtimeCases, entry));
    if (factor === 1) return entry;
    const recalculated = defaultConfidence({ ...entry, verification_factor: factor }, confidenceClaims);
    return { ...entry, verification_factor: factor, confidence: Math.round(recalculated * 1000) / 1000 } as Entry;
  });

  /* v0.4 Freeze ② 治理动作：freeze/unfreeze（写条目文件 + 报告） */
  const now = new Date().toISOString();
  const entryFiles = new Map<string, string>();
  try {
    const map = JSON.parse(await readFile(path.join(kitDir, 'index', 'entry-map.json'), 'utf-8')) as { entries?: Record<string, string> };
    for (const [id, rel] of Object.entries(map.entries ?? {})) entryFiles.set(id, rel);
  } catch { /* legacy kit: fall back to deterministic hashed path */ }
  const freezeReport: string[] = [];
  const freezeChanged = new Map<string, { frozen?: { at: string; reason: string } }>();
  for (const f of args.freeze ?? []) {
    const en = entryById.get(f.entry_id);
    if (!en) { frozenSkipped.push(`freeze:missing:${f.entry_id}`); continue; }
    if (en.frozen) { frozenSkipped.push(`freeze:already:${f.entry_id}`); continue; }
    freezeChanged.set(f.entry_id, { frozen: { at: now, reason: f.reason } });
    freezeReport.push(f.entry_id);
  }
  for (const u of args.unfreeze ?? []) {
    const id = typeof u === 'string' ? u : (u as { entry_id: string }).entry_id;
    const en = entryById.get(id);
    if (!en) { frozenSkipped.push(`unfreeze:missing:${id}`); continue; }
    if (!en.frozen) { frozenSkipped.push(`unfreeze:not-frozen:${id}`); continue; }
    freezeChanged.set(id, {});
    freezeReport.push(`unfreeze:${id}`);
  }
  const governanceOnly = freezeChanged.size > 0 && runtimeAdjustedEntries.length === 0 && effectiveNewEdges.length === 0 && (args.newClaims ?? []).length === 0;

  const input: IncrementInput = {
    newClaims: args.newClaims ?? [], newEntries: runtimeAdjustedEntries, newEdges: effectiveNewEdges,
    fromDecisionLogs,
    boundaryIncludes: boundary, sandboxIds: kit.sandboxIds,
  };
  let result;
  if (governanceOnly) {
    result = { accepted: true as const, sandboxed: [], next_version: bumpVersion(currentVersion), reason: 'governance-only（freeze/unfreeze）' };
  } else {
    result = evaluateIncrement(kit.entries, kit.claims, kit.edges, input, currentVersion);
  }
  if (!result.accepted) return {
    ok: false, reason: result.reason, version_bumped: null, sandboxed: [], frozen_skipped: frozenSkipped,
    supersedes_candidates: supersedesCandidates,
    runtime_cases: runtimeCases.length ? summarizeRuntimeCases([...kit.entries, ...runtimeAdjustedEntries], runtimeCases) : { cases: 0 },
    note: '不写回（知识域变更契约 §11.3；runtime cases 与候选仍可供下一轮回放）',
  };

  // v0.4 Rollback：任何 bump 前置快照（**写入前**——快照必须是"变更前状态"；sandbox-only 不 bump 不快照）
  if (!(fromDecisionLogs && !promote)) {
    const { snapshotKit } = await import('../engine/version-vault.js');
    await snapshotKit(kitDir, currentVersion);
  }

  // v0.4 Freeze ③ 应用治理写入（快照之后——保证 vault 里是冻结前状态）
  for (const [id, patch] of freezeChanged) {
    const en = entryById.get(id)!;
    const sub = kit.sandboxIds.has(en.id) ? 'sandbox' : (en.subdomain ?? '_shared');
    const legacyRel = `entries/${sub}/${id.replace('/', '__')}.json`;
    const rel = entryFiles.get(id) ?? (await access(path.join(kitDir, legacyRel)).then(() => legacyRel).catch(() => `entries/${sub}/${entryFileName(en)}`));
    const target = path.join(kitDir, rel);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, JSON.stringify({ ...en, ...patch, frozen: (patch.frozen as { at: string; reason: string } | undefined) ?? undefined }, null, 2), 'utf-8');
    entryFiles.set(id, rel);
  }

  // 自循环自动演化：只有客观案例达到门槛才把 suggested 升为正式边；旧版本
  // 保留内容但标记 deprecated/replaced_by，查询层自然降级，支持整包回滚。
  for (const candidate of autoSupersedes) {
    const old = entryById.get(candidate.from);
    if (!old) continue;
    const sub = kit.sandboxIds.has(old.id) ? 'sandbox' : (old.subdomain ?? '_shared');
    const legacyRel = `entries/${sub}/${old.id.replace('/', '__')}.json`;
    const rel = entryFiles.get(old.id) ?? (await access(path.join(kitDir, legacyRel)).then(() => legacyRel).catch(() => `entries/${sub}/${entryFileName(old)}`));
    const target = path.join(kitDir, rel);
    const lifecycle = { ...old.lifecycle, status: 'deprecated' as const, deprecated_at: now, reason: `runtime-case supersedes → ${candidate.to}`, replaced_by: candidate.to };
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, JSON.stringify({ ...old, lifecycle }, null, 2), 'utf-8');
    entryFiles.set(old.id, rel);
  }

  const entryDir = path.join(kitDir, 'entries');
  if (fromDecisionLogs && !promote) {
    await mkdir(path.join(kitDir, 'entries', 'sandbox'), { recursive: true });
    for (const en of result.sandboxed) {
      const rel = `entries/sandbox/${entryFileName(en)}`;
      await writeFile(path.join(kitDir, rel), JSON.stringify(en, null, 2), 'utf-8');
      entryFiles.set(en.id, rel);
    }
  } else {
    for (const en of [...result.sandboxed, ...(fromDecisionLogs ? [] : runtimeAdjustedEntries)]) {
      const sub = kit.sandboxIds.has(en.id) ? 'sandbox' : (en.subdomain ?? '_shared');
      await mkdir(path.join(entryDir, sub), { recursive: true });
      const rel = `entries/${sub}/${entryFileName(en)}`;
      await writeFile(path.join(kitDir, rel), JSON.stringify(en, null, 2), 'utf-8');
      entryFiles.set(en.id, rel);
    }
  }
  for (const c of args.newClaims ?? []) {
    await appendFile(path.join(kitDir, 'ledger', 'claims.jsonl'), JSON.stringify(c) + '\n', 'utf-8');
  }
  // 增量边持久化（按类型分片追加——图健康依赖边存在，§2.4；sandbox 条目无边）
  if (!isSandboxOnlyLocal(args)) {
    for (const edge of effectiveNewEdges) {
      await appendFile(path.join(kitDir, 'graph', 'edges', `${edge.type}.jsonl`), JSON.stringify(edge) + '\n', 'utf-8');
    }
  }

  // 版本晋升（sandbox-only 不 bump——promote 才构成知识变更）
  const isSandboxOnly = fromDecisionLogs && !promote;
  const ver = isSandboxOnly ? currentVersion : (result.next_version ?? currentVersion);
  if (!isSandboxOnly) {
    const { stampManifestLineage } = await import('../engine/version-vault.js');
    const historyFile = path.join(kitDir, 'meta', 'verification-history.json');
    const history = JSON.parse(await readFile(historyFile, 'utf-8').catch(() => '{"records":[]}'));
    history.records.push({
      knowledge_version: ver, verification_version: kit.domainYaml.verification_version,
      status: 'passed', verified_at: new Date().toISOString(),
      summary: governanceOnly ? `kb_update 治理（freeze×${freezeReport.filter((x) => !x.startsWith('unfreeze')).length} / unfreeze×${freezeReport.filter((x) => x.startsWith('unfreeze')).length}）` : 'kb_update 增量（门禁通过，KPI 重算 PASSED）',
    });
    await writeFile(historyFile, JSON.stringify(history, null, 2), 'utf-8');
    await stampManifestLineage(kitDir, ver, currentVersion);
    const domainFile = path.join(kitDir, 'domain.yaml');
    const domainYaml = JSON.parse(await readFile(domainFile, 'utf-8'));
    domainYaml.version = ver;
    domainYaml.updated = new Date().toISOString();
    await writeFile(domainFile, JSON.stringify(domainYaml, null, 2), 'utf-8');
  }
  // v0.6：哈希文件名不允许消费者反推；增量更新必须同步维护 id→file 索引。
  await mkdir(path.join(kitDir, 'index'), { recursive: true });
  await writeFile(path.join(kitDir, 'index', 'entry-map.json'), JSON.stringify({ format: 'entry-id-to-file', entries: Object.fromEntries(entryFiles) }, null, 2), 'utf-8');
  await mkdir(path.join(kitDir, 'meta'), { recursive: true });
  await writeFile(path.join(kitDir, 'meta', 'supersedes-candidates.json'), JSON.stringify({
    generated_at: new Date().toISOString(), candidates: supersedesCandidates,
    auto_promoted: autoSupersedes.map((c) => ({ from: c.from, to: c.to, date: c.date })),
  }, null, 2), 'utf-8');
  if (runtimeCases.length) {
    await writeFile(path.join(kitDir, 'meta', 'runtime-case-summary.json'), JSON.stringify(summarizeRuntimeCases([...kit.entries, ...runtimeAdjustedEntries], runtimeCases), null, 2), 'utf-8');
  }
  return {
    ok: true, version_bumped: isSandboxOnly ? null : ver,
    sandboxed: result.sandboxed.map((e) => e.id),
    frozen_skipped: frozenSkipped,
    supersedes_candidates: supersedesCandidates,
    runtime_cases: runtimeCases.length ? summarizeRuntimeCases([...kit.entries, ...runtimeAdjustedEntries], runtimeCases) : { cases: 0 },
    note: (isSandboxOnly ? '候选已入 sandbox（未 bump——promote 才构成知识变更）' : '知识域已更新（版本晋升；ledger-index 需在校验后重建——增量含 claims 时提示）') + (frozenSkipped.length ? `；冻结拦截 ${frozenSkipped.length} 项（${frozenSkipped.slice(0, 3).join(', ')}…）` : ''),
  };
}
