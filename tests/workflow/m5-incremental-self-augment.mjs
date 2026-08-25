/**
 * M5 冒烟：增量蒸馏（kb_update）——门禁通过 bump / 拒绝不写回 / 决策日志 sandbox→promote
 * （tests/workflow/m5-incremental-self-augment.mjs）
 */
import { mkdtemp, readFile, writeFile, copyFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const lib = (rel) => pathToFileURL(path.resolve(HERE, '../../lib', rel)).href;
const SRC_KIT = path.resolve(HERE, '../smoke/photography/out');
const { kb_update } = await import(lib('tools/index.js'));
const { evaluateIncrement, bumpVersion } = await import(lib('engine/incremental-update.js'));

let pass = 0, fail = 0;
const assert = (cond, desc, detail = '') => {
  if (cond) { pass++; console.log(`PASS  ${desc}`); } else { fail++; console.log(`FAIL  ${desc} ${detail}`); }
};

// 工作副本（不改 seed 基线）
const KIT = await mkdtemp(path.join(tmpdir(), 'kb-m5-'));
for (const sub of ['entries', 'ledger', 'graph', 'conflicts', 'index', 'meta']) {
  const { cp } = await import('node:fs/promises');
  await cp(path.join(SRC_KIT, sub), path.join(KIT, sub), { recursive: true }).catch(() => {});
}
for (const f of ['domain.yaml', 'kit.manifest.json']) {
  await copyFile(path.join(SRC_KIT, f), path.join(KIT, f)).catch(() => {}); // kit.manifest 缺失时容错（seed 副本）
}

console.log('=== 1. 版本 bump 纯函数 ===');
assert(bumpVersion('1.0.0') === '1.1.0', 'minor bump（1.0.0 → 1.1.0）');

console.log('\n=== 2. 增量通过场景（门禁检查后 bump） ===');
const newClaim = { claim_id: 'ledger:inc-1', claim_statement: '补充：构图平衡原则（增量源A）', source_ref: { ref: '增量补充书A' }, chain_level: 'L3', confidence_history: [{ stage: 'extract', value: 0.7, at: 'now' }], current_confidence: 0.7, status: 'verified', tier_candidate: 'A', verified_by: 'V-REF', role: 'support', date: new Date().toISOString() };
const newClaim2 = { claim_id: 'ledger:inc-2', claim_statement: '构图平衡原则（增量源B，独立）', source_ref: { ref: '增量补充书B' }, chain_level: 'L3', confidence_history: [{ stage: 'extract', value: 0.7, at: 'now' }], current_confidence: 0.7, status: 'verified', tier_candidate: 'A', verified_by: 'V-REF', role: 'support', date: new Date().toISOString() };
const newEntry = { id: 'principle/composition-balance', type: 'principle', title: '构图平衡', content: '画面布局应平衡（补充增量条目，双源）', tier: 'A', source_books: [{ ref: '增量补充书A' }, { ref: '增量补充书B' }], evidence_refs: [{ claim_id: 'ledger:inc-1', role: 'support' }, { claim_id: 'ledger:inc-2', role: 'support' }], confidence: 0.75, lifecycle: { status: 'active' }, tags: ['构图法则'], subdomain: '构图法则', created_at: new Date().toISOString() };
const newEdge = { from: 'framework/storyboard-flow', to: 'principle/composition-balance', type: 'uses' };
const r1 = JSON.parse(await kb_update({ kitDir: KIT, newClaims: [newClaim, newClaim2], newEntries: [newEntry], newEdges: [newEdge] }));
assert(r1.ok && r1.version_bumped === '1.1.0', `增量通过 → 版本 bump ${r1.version_bumped}`, JSON.stringify(r1).slice(0, 200));
const yaml1 = JSON.parse(await readFile(path.join(KIT, 'domain.yaml'), 'utf-8'));
assert(yaml1.version === '1.1.0', 'domain.yaml version 已写回');
const hist = JSON.parse(await readFile(path.join(KIT, 'meta', 'verification-history.json'), 'utf-8'));
assert(hist.records.some((r) => r.knowledge_version === '1.1.0'), 'verification-history 记录增量');

console.log('\n=== 3. 拒绝场景（P2 违例/门禁不达标不写回） ===');
const badClaim = { claim_id: 'ledger:inc-2', claim_statement: 'x', source_ref: { ref: 'x' }, chain_level: 'L1', confidence_history: [{ stage: 'extract', value: 0.2, at: 'now' }], current_confidence: 0.2, status: 'candidate', date: 'now' };
const badEntry = { id: 'data/no-source', type: 'data', title: '无出处数字', content: '转化率 99%', collected_at: new Date().toISOString(), tier: 'C', source_books: [{ ref: '编造来源' }], evidence_refs: [{ claim_id: 'ledger:not-exist', role: 'support' }], confidence: 0.1, lifecycle: { status: 'active' }, tags: [] };
const r2 = JSON.parse(await kb_update({ kitDir: KIT, newClaims: [badClaim], newEntries: [badEntry] }));
assert(!r2.ok && r2.reason.includes('P2'), 'P2 违例（引用不存在 claim）→ 拒绝且不 bump', r2.reason);
const yaml2 = JSON.parse(await readFile(path.join(KIT, 'domain.yaml'), 'utf-8'));
assert(yaml2.version === '1.1.0', '拒绝后版本不变（不写回）');

console.log('\n=== 4. 决策日志知识化（sandbox → promote） ===');
const expertClaim = { claim_id: 'ledger:dec-1', claim_statement: '决策经验：爽点密度 30-60 秒为下限（消费方署名）', source_ref: { ref: '决策日志·drama-director-agent' }, chain_level: 'L3', confidence_history: [{ stage: 'extract', value: 0.6, at: 'now' }], current_confidence: 0.6, status: 'verified', tier_candidate: 'B', verified_by: 'manual', role: 'support', date: new Date().toISOString() };
const expertEntry = { id: 'principle/beat-density-floor', type: 'principle', title: '爽点密度下限', content: '30-60 秒一个爽点（消费方实践署名）', tier: 'B', source_books: [{ ref: '决策日志·drama-director-agent' }], evidence_refs: [{ claim_id: 'ledger:dec-1', role: 'support' }], confidence: 0.65, lifecycle: { status: 'active' }, tags: ['短剧'], subdomain: '视听语法', created_at: new Date().toISOString() };
const r3 = JSON.parse(await kb_update({ kitDir: KIT, newClaims: [expertClaim], newEntries: [expertEntry], fromDecisionLogs: true }));
assert(r3.ok && r3.sandboxed.includes('principle/beat-density-floor'), '决策日志候选入 sandbox（默认隔离）');
// promote
const r4 = JSON.parse(await kb_update({ kitDir: KIT, promote: true, newClaims: [], newEntries: [] }));
assert(r4.ok, 'promote 执行（sandbox → 正式）');
const yaml3 = JSON.parse(await readFile(path.join(KIT, 'domain.yaml'), 'utf-8'));
assert(yaml3.version === '1.2.0', `promote 后版本晋升为 1.2.0（got ${yaml3.version}）`);

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
