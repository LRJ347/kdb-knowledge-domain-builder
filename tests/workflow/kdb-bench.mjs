/**
 * v0.3 KDB-Bench 冒烟（tests/workflow/kdb-bench.mjs）
 * 覆盖：干净包 → 五类评分+总分/等级；污染包（FAIL 门禁）→ contamination=0；重复身份 → 模型可用性下降；
 *      probe 检索保真 top1 命中 S/A。
 */
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const lib = (rel) => pathToFileURL(path.resolve(HERE, '../../lib', rel)).href;

const { kb_build, kb_bench } = await import(lib('tools/index.js'));
const { readKit } = await import(lib('storage/kit-reader.js'));
const { runBench } = await import(lib('engine/benchmark.js'));

let pass = 0, fail = 0;
const assert = (cond, desc, detail = '') => {
  if (cond) { pass++; console.log(`PASS  ${desc}`); } else { fail++; console.log(`FAIL  ${desc} ${detail}`); }
};

const WS = await mkdtemp(path.join(tmpdir(), 'kb-bench-ws-'));
const KIT = await mkdtemp(path.join(tmpdir(), 'kb-bench-kit-'));
const base = {
  domainId: 'bench-demo', domain: '评测域', buildMode: 'auto',
  boundary: { includes: ['演示'], excludes: [] },
  authority: { S: '多书', A: '单书', B: '专家', C: '公开', U: '未验证' },
  sources: [{ id: 's', type: 'book', path: 'x', critical: true }], wsRoot: WS,
};
const preExtracted = {
  claims: [
    { claim_statement: '主线规则', source_ref: { ref: '书A' }, chain_level: 'L3', confidence: 0.8, role: 'support' },
    { claim_statement: '主线规则独立', source_ref: { ref: '书B' }, chain_level: 'L3', confidence: 0.8, role: 'support' },
    { claim_statement: '附属规则', source_ref: { ref: '书A' }, chain_level: 'L3', confidence: 0.7, role: 'support' },
    { claim_statement: '附属规则独立', source_ref: { ref: '书C' }, chain_level: 'L3', confidence: 0.7, role: 'support' },
  ],
  drafts: [
    { id: 'draft-1', type: 'principle', title: '主线规则', core: '当条件满足时执行主线动作。', detail: 'd', boundary: [], counter_examples: [], evidence_pre: ['主线规则'], cross_books: 2 },
    { id: 'draft-2', type: 'principle', title: '附属规则', core: '当条件满足时执行附属动作。', detail: 'd', boundary: [], counter_examples: [], evidence_pre: ['附属规则'], cross_books: 2 },
  ],
  links: [{ from: 'principle/1', to: 'principle/2', type: 'uses' }],
};
const state = await kb_build({ ...base, kitDir: KIT, preExtracted });
assert(state.status === 'completed', `构建完成（got ${state.status}）`);

console.log('\n=== 1. 干净包：五类评分 + 总分/等级 ===');
{
  const report = JSON.parse(await kb_bench({ kitDir: KIT }));
  assert(['retrieval_fidelity', 'atomic_integrity', 'contamination', 'model_usability', 'consistency'].every((k) => k in report.categories), '五类齐全');
  assert(report.overall.score >= 0 && report.overall.score <= 1 && ['A', 'B', 'C', 'D'].includes(report.overall.grade), `总分/等级合法（${report.overall.score}/${report.overall.grade}）`);
  assert(report.categories.contamination.score === 1, `干净包抗污染=1（got ${report.categories.contamination.score}）`);
  assert(report.categories.retrieval_fidelity.detail.top1_fidelity > 0, `probe 检索 top1 有命中（${report.categories.retrieval_fidelity.detail.top1_fidelity}）`);
  assert(report.categories.atomic_integrity.score > 0.5, `原子完整性（${report.categories.atomic_integrity.score}）`);
  assert(report.kit.entries === 2 && report.kit.claims === 2, `kit 摘要（entries=${report.kit.entries} claims=${report.kit.claims}——双书同知识对经共识合并为 2 条多源背书）`);
}

console.log('\n=== 2. 污染包（firewall=FAIL）→ contamination=0 ===');
{
  const kit = await readKit(KIT);
  const yaml = { ...kit.domainYaml, quality_gates: { ...kit.domainYaml.quality_gates, firewall_verdict: 'FAIL', source_entropy: 0.1 } };
  const r = runBench(kit.entries, kit.claims, kit.edges, kit.keywordIndex, yaml, kit.sandboxIds);
  assert(r.categories.contamination.score === 0, `FAIL 门禁 → 污染 0（got ${r.categories.contamination.score}）`);
  assert(r.overall.score < 0.8, '总分受污染拖底');
}

console.log('\n=== 3. 重复身份 → 模型可用性下降 ===');
{
  const kit = await readKit(KIT);
  const dupe = { ...kit.entries[0], id: 'principle/dupe', kid: kind(kit.entries[0]) };
  const r = runBench([...kit.entries, dupe], kit.claims, kit.edges, kit.keywordIndex, kit.domainYaml, kit.sandboxIds);
  assert(r.categories.model_usability.detail.duplicate_groups >= 1, `重复组检出（${r.categories.model_usability.detail.duplicate_groups}）`);
  assert(r.categories.model_usability.score < 1, `可用性下降（${r.categories.model_usability.score}）`);
}
function kind(e) { return e.kid ?? 'kid:000000000000000000000000'; }

console.log(`\n== 结果：${pass} PASS / ${fail} FAIL ==`);
process.exit(fail ? 1 : 0);
