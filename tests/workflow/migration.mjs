/**
 * v0.3 迁移形式化冒烟（tests/workflow/migration.mjs）
 * 覆盖：首迁 v0.3-backfill-kid（旧包无 kid → 回填）｜ dry-run 不落盘｜ 幂等（重复执行全跳过）｜
 *      兼容矩阵（schema 版本不一致 → issues）｜ 迁移后 kb_identity find 可命中（stored_kid=true）
 */
import { mkdtemp, readFile, writeFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const lib = (rel) => pathToFileURL(path.resolve(HERE, '../../lib', rel)).href;

const { kb_build, kb_migrate, kb_identity } = await import(lib('tools/index.js'));
const { knowledgeKid } = await import(lib('engine/knowledge-identity.js'));

let pass = 0, fail = 0;
const assert = (cond, desc, detail = '') => {
  if (cond) { pass++; console.log(`PASS  ${desc}`); } else { fail++; console.log(`FAIL  ${desc} ${detail}`); }
};

async function loadEntries(kitDir) {
  const entries = [];
  for (const sub of await readdir(path.join(kitDir, 'entries'))) {
    for (const f of await readdir(path.join(kitDir, 'entries', sub))) {
      entries.push({ file: path.join(kitDir, 'entries', sub, f), entry: JSON.parse(await readFile(path.join(kitDir, 'entries', sub, f), 'utf-8')) });
    }
  }
  return entries;
}
async function stripKid(kitDir) {
  const all = await loadEntries(kitDir);
  for (const { file, entry } of all) {
    delete entry.kid; delete entry.fingerprint;
    await writeFile(file, JSON.stringify(entry, null, 2), 'utf-8');
  }
  return all.length;
}

// ---- 构建新包（带 kid）→ 模拟旧包（剥离 kid）→ 迁移 ----
const WS = await mkdtemp(path.join(tmpdir(), 'kb-mig-ws-'));
const KIT = await mkdtemp(path.join(tmpdir(), 'kb-mig-kit-'));
const base = {
  domainId: 'mig-demo', domain: '迁移域', buildMode: 'auto',
  boundary: { includes: ['演示'], excludes: [] },
  authority: { S: '多书', A: '单书', B: '专家', C: '公开', U: '未验证' },
  sources: [{ id: 's', type: 'book', path: 'x', critical: true }], wsRoot: WS,
};
const preExtracted = {
  claims: [
    { claim_statement: '规则甲', source_ref: { ref: '书A' }, chain_level: 'L3', confidence: 0.8, role: 'support' },
    { claim_statement: '规则甲独立', source_ref: { ref: '书B' }, chain_level: 'L3', confidence: 0.8, role: 'support' },
    { claim_statement: '规则乙', source_ref: { ref: '书A' }, chain_level: 'L3', confidence: 0.7, role: 'support' },
    { claim_statement: '规则乙独立', source_ref: { ref: '书C' }, chain_level: 'L3', confidence: 0.7, role: 'support' },
  ],
  drafts: [
    { id: 'draft-1', type: 'principle', title: '规则甲', core: '当条件满足时执行甲。', detail: 'd', boundary: [], counter_examples: [], evidence_pre: ['规则甲'], cross_books: 2 },
    { id: 'draft-2', type: 'principle', title: '规则乙', core: '当条件满足时执行乙。', detail: 'd', boundary: [], counter_examples: [], evidence_pre: ['规则乙'], cross_books: 2 },
  ],
  links: [],
};
const state = await kb_build({ ...base, kitDir: KIT, preExtracted });
assert(state.status === 'completed', `构建完成（got ${state.status}）`);

// 旧包化：剥离 kid
assert((await loadEntries(KIT)).every((x) => x.entry.kid), '新包自带 kid');
const stripped = await stripKid(KIT);
assert(stripped >= 2, `模拟旧包完成（${stripped} 条剥离 kid）`);

console.log('\n=== 1. dry-run：只统计不落盘 ===');
{
  const dry = JSON.parse(await kb_migrate({ kitDir: KIT, dryRun: true }));
  assert(dry.dry_run === true && dry.compatibility.ok === true, `dry-run + 兼容矩阵 OK（${JSON.stringify(dry.compatibility)}）`);
  const step = dry.ran.find((r) => r.id === 'v0.3-backfill-kid');
  assert(step.applied === true && step.affected === stripped && step.skipped === 0, `dry-run 检出 ${step.affected} 条待迁`);
  assert((await loadEntries(KIT)).every((x) => !x.entry.kid), 'dry-run 未改盘');
}

console.log('\n=== 2. 真实迁移：回填 + 幂等 ===');
{
  const m = JSON.parse(await kb_migrate({ kitDir: KIT }));
  const step = m.ran.find((r) => r.id === 'v0.3-backfill-kid');
  assert(step.applied === true && step.affected === stripped, `迁出 ${step.affected} 条`);
  const all = await loadEntries(KIT);
  assert(all.every((x) => x.entry.kid && x.entry.fingerprint), '全部条目已烧入 kid/fingerprint');
  const e0 = all[0].entry;
  assert(e0.kid === knowledgeKid(e0), `kid 与指纹重算一致（${e0.kid}）`);
  const m2 = JSON.parse(await kb_migrate({ kitDir: KIT }));
  assert(m2.ran.every((r) => r.applied === false), '二次执行幂等（全部跳过）');
  const hist = JSON.parse(await readFile(path.join(KIT, 'meta', 'verification-history.json'), 'utf-8'));
  assert(hist.records.some((r) => r.note === 'v0.3-backfill-kid'), 'verification-history 追加迁移审计记录');
}

console.log('\n=== 3. 兼容矩阵：schema 版本不一致 → issues ===');
{
  const mf = path.join(KIT, 'kit.manifest.json');
  const m = JSON.parse(await readFile(mf, 'utf-8'));
  m.schema_version = '9.9.9';
  await writeFile(mf, JSON.stringify(m, null, 2), 'utf-8');
  const bad = JSON.parse(await kb_migrate({ kitDir: KIT, dryRun: true }));
  assert(bad.compatibility.ok === false && bad.compatibility.issues.length >= 1, `不一致检出（${JSON.stringify(bad.compatibility.issues)}）`);
  m.schema_version = '1.0.0';
  await writeFile(mf, JSON.stringify(m, null, 2), 'utf-8');
}

console.log('\n=== 4. 迁移产物可被身份层消费 ===');
{
  const all = await loadEntries(KIT);
  const kid = all[0].entry.kid;
  const found = JSON.parse(await kb_identity({ kitDir: KIT, action: 'find', kid }));
  assert(found.hits.length === 1 && found.hits[0].stored_kid === true, `迁移后 find 命中（stored_kid=true）`);
}

console.log(`\n== 结果：${pass} PASS / ${fail} FAIL ==`);
process.exit(fail ? 1 : 0);
