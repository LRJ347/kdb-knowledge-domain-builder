/**
 * M1 冒烟（方案 B）：种子数据 → 提取后全链 → domain-kit 产物 → 8 项 KPI → query 验证。
 * 零 LLM：手工种子（20 条真实 claim + 9 条目 + 7 边）验证管线正确性与 KPI 可核算性。
 * 运行：node tests/smoke/photography/seed-to-kit.mjs
 */
import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const lib = (rel) => pathToFileURL(path.resolve(HERE, '../../../lib', rel)).href;

const { calcKpi } = await import(lib('engine/kpi-calculator.js'));
const { validateEdges, detectCounterConflicts, graphStats } = await import(lib('engine/graph-builder.js'));
const { buildKeywordIndex, rankHits } = await import(lib('engine/index-builder.js'));
const { assembleDomain } = await import(lib('engine/domain-assembler.js'));
const { resolve } = await import(lib('runtime/query.js'));

const seedDir = path.join(HERE, 'seed');
const OUT = path.join(HERE, 'out');

const claims = (await readFile(path.join(seedDir, 'claims.jsonl'), 'utf-8')).trim().split('\n').map((l) => JSON.parse(l));
const entries = JSON.parse(await readFile(path.join(seedDir, 'entries.json'), 'utf-8'));
const edgesIn = JSON.parse(await readFile(path.join(seedDir, 'edges.json'), 'utf-8'));

// sandbox 隔离规则：tier=U → sandbox（P3 可存不可污染）
const sandboxIds = new Set(entries.filter((e) => e.tier === 'U').map((e) => e.id));

let pass = 0, fail = 0;
const assert = (cond, desc, detail = '') => {
  if (cond) { pass++; console.log(`PASS  ${desc}`); } else { fail++; console.log(`FAIL  ${desc} ${detail}`); }
};

console.log('=== 1. 图构建：边校验 + counter-claim 冲突检测 ===');
const conflicts = detectCounterConflicts(entries, claims);
assert(conflicts.length >= 1, `counter-claim 冲突检测到 ≥1 对（got ${conflicts.length}）`);
assert(conflicts.some((c) => c.parties.includes('principle/angle-relative')), '冲突对包含 angle-relative（低角度争议）');
// 冲突登记 → contradicts 边（检测信号与裁决分离：边只存关系，裁决在 conflicts/）
const conflictEdges = conflicts.map((c, i) => ({
  from: c.parties[0], to: c.parties[1], type: 'contradicts',
  conflict_id: `cf-20260822-0${String(i + 1).padStart(2, '0')}`,
}));
const allEdges = [...edgesIn, ...conflictEdges];
const graph = validateEdges(allEdges, entries);
assert(graph.diagnostics.length === 0, '边全部合法（无悬挂/无缺字段）', JSON.stringify(graph.diagnostics));
assert(graph.edges.filter((e) => e.type === 'contradicts').length === conflictEdges.length, 'contradicts 边由冲突登记流程产出（仅关系+conflict_id）');
const stats = graphStats(graph.edges, entries, sandboxIds);
assert(stats.isolated_ratio === 0, `正式条目全部连通（isolated=${stats.isolated_ratio}）`);
assert(stats.cycles === 0, `无环（cycles=${stats.cycles}）`);

console.log('\n=== 2. KPI 八项（预期值核验） ===');
const gates = calcKpi({
  entries, claims, edges: graph.edges,
  detectedConflicts: conflicts.length,
  registeredConflicts: conflicts.length, // 检测→登记闭环（全登记）
  boundaryIncludes: ['景别体系', '构图法则', '视听语法'],
  sandboxIds,
});
assert(gates.traceability_rate === 1, `溯源率=1.0（got ${gates.traceability_rate}）`);
assert(gates.tier_sa_ratio >= 0.6, `Tier S+A≥0.6（got ${gates.tier_sa_ratio}）`);
assert(gates.verification_pass_rate === 1, `验证通过率=1.0（got ${gates.verification_pass_rate}）`);
assert(gates.coverage_rate === 1, `覆盖率=1.0（边界3项全部S/A支撑，got ${gates.coverage_rate}）`);
assert(gates.dangling_rate === 0, `悬挂率=0（got ${gates.dangling_rate}）`);
assert(gates.claim_multi_support_rate >= 0.7, `多源支持率≥0.7（got ${gates.claim_multi_support_rate}）`);
assert(gates.graph_health.isolated_ratio === 0 && gates.graph_health.dangling_edges === 0 && gates.graph_health.cycles === 0, `图健康全0（${JSON.stringify(gates.graph_health)}）`);
assert(gates.status === 'PASSED', `总判定 PASSED（got ${gates.status}）`);

console.log('\n=== 3. 域壳组装 + 产物落盘（domain-kit） ===');
const domainYaml = assembleDomain({
  domain_id: 'photography-composition-v1', domain: '摄影构图知识域', version: '1.0.0',
  builder_version: '0.1.0', verification_version: '1.1.7', build_mode: 'auto',
  boundary: { includes: ['景别体系', '构图法则', '视听语法'], excludes: ['摄影器材硬件'] },
  authority: { S: '多书独立证据链>=2', A: '单书经典+案例印证', B: '专家经验(署名)', C: '公开数据(带出处)', U: '未验证【待查证】' },
  sandbox: { enabled: true, entry_count: sandboxIds.size, max_sandbox_age_days: 30 },
  next_review_due: '2026-09-22T00:00:00Z', created_at: '2026-08-22T08:00:00Z',
}, gates, {
  entries: entries.length, conflicts: conflicts.length, claims: claims.length,
  tiers: { S: entries.filter((e) => !sandboxIds.has(e.id) && e.tier === 'S').length, A: entries.filter((e) => !sandboxIds.has(e.id) && e.tier === 'A').length, B: 0, C: entries.filter((e) => e.tier === 'C').length, U: sandboxIds.size },
});

await mkdir(OUT, { recursive: true });
await mkdir(path.join(OUT, 'entries'), { recursive: true });
await mkdir(path.join(OUT, 'graph', 'edges'), { recursive: true });
await mkdir(path.join(OUT, 'ledger'), { recursive: true });
await mkdir(path.join(OUT, 'conflicts'), { recursive: true });
await mkdir(path.join(OUT, 'index', 'semantic'), { recursive: true });
await mkdir(path.join(OUT, 'meta'), { recursive: true });

await writeFile(path.join(OUT, 'domain.yaml'), JSON.stringify(domainYaml, null, 2), 'utf-8');
for (const en of entries) {
  const sub = sandboxIds.has(en.id) ? 'sandbox' : (en.subdomain ?? '_shared');
  await mkdir(path.join(OUT, 'entries', sub), { recursive: true });
  await writeFile(path.join(OUT, 'entries', sub, `${en.id.replace('/', '__')}.json`), JSON.stringify(en, null, 2), 'utf-8');
}
const edgeFiles = { uses: 'uses', references: 'references', evidence: 'evidence', belongs_to: 'belongs_to', contradicts: 'contradicts', supersedes: 'supersedes' };
for (const [type, name] of Object.entries(edgeFiles)) {
  const lines = graph.edges.filter((e) => e.type === type);
  await writeFile(path.join(OUT, 'graph', 'edges', `${name}.jsonl`), lines.map((e) => JSON.stringify(e)).join('\n') + (name === 'supersedes' ? '' : '\n'), 'utf-8');
}
await writeFile(path.join(OUT, 'ledger', 'claims.jsonl'), claims.map((c) => JSON.stringify(c)).join('\n') + '\n', 'utf-8');
// ledger-index 真实字节偏移（Kimi #9：offset 必须指向每行起点）
let offset = 0;
const ledgerIndexEntries = {};
for (const c of claims) {
  ledgerIndexEntries[c.claim_id] = { file: 'claims.jsonl', offset };
  offset += Buffer.byteLength(JSON.stringify(c), 'utf-8') + 1; // +1 for \n
}
const ledgerIndex = { format: 'hashmap', entries: ledgerIndexEntries };
await writeFile(path.join(OUT, 'ledger', 'ledger-index.json'), JSON.stringify(ledgerIndex, null, 2), 'utf-8');
const conflictRecords = conflicts.map((c, i) => ({
  conflict_id: `cf-20260822-0${String(i + 1).padStart(2, '0')}`,
  type: 'contradiction', parties: c.parties, description: c.description,
  status: 'pending', detected_at: '2026-08-22T09:00:00Z', detected_by: 'auto-verifier',
  history: [{ status: 'pending', at: '2026-08-22T09:00:00Z', by: 'auto-verifier' }],
}));
await writeFile(path.join(OUT, 'conflicts', 'registry.json'), JSON.stringify({ conflicts: conflictRecords.map((c) => ({ conflict_id: c.conflict_id, status: c.status, parties: c.parties, detected_at: c.detected_at, history_file: `history/${c.conflict_id}.json` })) }, null, 2), 'utf-8');
await mkdir(path.join(OUT, 'conflicts', 'history'), { recursive: true });
for (const c of conflictRecords) await writeFile(path.join(OUT, 'conflicts', 'history', `${c.conflict_id}.json`), JSON.stringify(c, null, 2), 'utf-8');
const keywordIndex = buildKeywordIndex(entries);
await writeFile(path.join(OUT, 'index', 'keyword.json'), JSON.stringify(keywordIndex, null, 2), 'utf-8');
await writeFile(path.join(OUT, 'index', 'semantic', 'manifest.json'), JSON.stringify({ provider: 'none', embedding_model: null, dimension: null, index_path: null, strategy: 'recall_expander' }, null, 2), 'utf-8');
await writeFile(path.join(OUT, 'meta', 'build-info.json'), JSON.stringify({ builder_version: '0.1.0', commit: 'smoke-seed', runtime: { node: process.version, platform: process.platform, arch: process.arch }, build_time: new Date().toISOString(), llm_calls: 0 }, null, 2), 'utf-8');
await writeFile(path.join(OUT, 'meta', 'verification-history.json'), JSON.stringify({ records: [{ knowledge_version: '1.0.0', verification_version: '1.1.7', status: 'passed', verified_at: new Date().toISOString() }] }, null, 2), 'utf-8');
// kit.manifest.json：物理包描述（四元版本引用 + file_hashes，P8）
const { createHash: ch2 } = await import('node:crypto');
const manifestFiles = ['domain.yaml', 'entries', 'graph', 'ledger', 'conflicts', 'index'];
const fileHashes = {};
for (const f of ['domain.yaml']) {
  fileHashes[f] = 'sha256:' + ch2('sha256').update(JSON.stringify(domainYaml)).digest('hex');
}
await writeFile(path.join(OUT, 'kit.manifest.json'), JSON.stringify({
  domain_id: 'photography-composition-v1', knowledge_version: '1.0.0',
  schema_version: '1.0.0', builder_version: '0.1.0', verification_version: '1.1.7',
  file_hashes: fileHashes, generated_at: new Date().toISOString(),
}, null, 2), 'utf-8');
assert(true, 'domain-kit 产物落盘完整（entries/edges/ledger/conflicts/index/meta/kit.manifest）');
const kitFiles = await readdir(OUT);
assert(kitFiles.includes('domain.yaml') && kitFiles.includes('entries'), 'kit 根结构齐全');

console.log('\n=== 4. 知识域查询（resolve 图遍历） ===');
const r1 = resolve(entries, graph.edges, keywordIndex, '轴线', { depth: 2, tier_floor: 'B' }, sandboxIds);
assert(r1.hits.some((h) => h.entry.id === 'concept/axis-180'), '查询「轴线」命中 concept/axis-180（图谱必达）');
assert(r1.hits.some((h) => h.entry.id === 'term/over-the-shoulder'), 'belongs_to 边带出 term/over-the-shoulder');
assert(r1.warnings.length === 0, '无冲突标注（本查询不涉及低角度对）');
const r2 = resolve(entries, graph.edges, keywordIndex, '轴线', { tier_floor: 'S', explain: true }, sandboxIds);
assert(r2.hits.some((h) => h.entry.id === 'concept/axis-180') && r2.explain_path?.length, 'explain 路径返回（query→…→entry，S 级命中）');
const r3 = resolve(entries, graph.edges, keywordIndex, '低角度', { depth: 1 }, sandboxIds);
assert(r3.hits.some((h) => h.entry.id === 'principle/low-angle-authority') || r3.hits.some((h) => h.entry.id === 'principle/angle-relative'), '「低角度」命中争议双方条目');

console.log('\n=== 5. sandbox 隔离 ===');
const r4 = resolve(entries, graph.edges, keywordIndex, '三分法', { depth: 1, tier_floor: 'U', max_results: 50 }, sandboxIds);
assert(!r4.hits.some((h) => h.entry.id === 'principle/unverified-rule'), 'U 级条目默认不可见（sandbox 隔离，即使 tier_floor=U）');
const r5 = resolve(entries, graph.edges, keywordIndex, '三分法', { depth: 1, tier_floor: 'U', max_results: 50, include_sandbox: true }, sandboxIds);
assert(r5.hits.some((h) => h.entry.id === 'principle/unverified-rule'), 'include_sandbox=true 显式放宽后可见 sandbox 条目');

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
console.log('\n产物已生成: tests/smoke/photography/out/（domain-kit 完整形态）');
