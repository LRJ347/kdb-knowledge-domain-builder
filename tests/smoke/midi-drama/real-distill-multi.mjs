/**
 * 多书真实蒸馏冒烟：镜头的语法 + 卡茨 + 认识电影（三书合并候选 → 双独立链）
 * 期望：多书交叉 → KPI 从 CONDITIONAL 升级为 PASSED（验证"多书→门禁升级"）。
 * 运行：node tests/smoke/midi-drama/real-distill-multi.mjs
 */
import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const lib = (rel) => pathToFileURL(path.resolve(HERE, '../../../lib', rel)).href;
const { kb_build, kb_verify, kb_query } = await import(lib('tools/index.js'));
const { applyReview, approvedDrafts } = await import(lib('engine/candidate-review.js'));
const { readKit } = await import(lib('storage/kit-reader.js'));

const pre = JSON.parse(await readFile(path.join(HERE, 'pre-extracted-multi.json'), 'utf-8'));
const WS = await mkdtemp(path.join(tmpdir(), 'kb-multi-ws-'));
const KIT = await mkdtemp(path.join(tmpdir(), 'kb-multi-kit-'));
const REG = await mkdtemp(path.join(tmpdir(), 'kb-multi-reg-'));

let pass = 0, fail = 0;
const assert = (cond, desc, detail = '') => {
  if (cond) { pass++; console.log(`PASS  ${desc}`); } else { fail++; console.log(`FAIL  ${desc} ${detail}`); }
};

const buildArgs = {
  domainId: 'lens-grammar-multi-v1', domain: '视听语法知识域（三书真实蒸馏）', buildMode: 'gate',
  boundary: { includes: ['画幅与景别', '构图语法'], excludes: ['器材硬件'] },
  authority: { S: '多书独立证据链>=2', A: '单书经典+案例印证', B: '专家经验(署名)', C: '公开数据(带出处)', U: '未验证' },
  sources: [
    { id: 'lens-grammar', type: 'book', path: path.join(HERE, 'sources', 'lens-grammar.txt'), critical: true },
    { id: 'katz', type: 'book', path: path.join(HERE, 'sources', 'katz-film-design.txt'), critical: true },
    { id: 'understanding-film', type: 'book', path: path.join(HERE, 'sources', 'understanding-film-v1.txt'), critical: true },
  ],
  preExtracted: pre,
  wsRoot: WS, kitDir: KIT, registryDir: REG,
};

console.log('=== 1. 三书候选 → gate 暂停 ===');
const s1 = await kb_build(buildArgs);
assert(s1.status === 'paused-gate', `闸门暂停（got ${s1.status}）`);

console.log('\n=== 2. 审阅（导演确认 5/5） ===');
let reviews = pre.drafts.map((d) => ({ draft_id: d.id, decision: 'pending' }));
for (const d of pre.drafts) reviews = applyReview(reviews, d.id, 'approved', 'human:导演', { note: `多书交叉确认（${d.cross_books} 书）` });
assert(approvedDrafts(reviews).length === pre.drafts.length, `全部 ${pre.drafts.length} 候选通过`);

console.log('\n=== 3. resume → 出包（期望 PASSED） ===');
const s2 = await kb_build({ ...buildArgs, reviewEntries: reviews });
assert(s2.status === 'completed', `构建完成（got ${s2.status}）`);
const kit = await readKit(KIT);
const gates = kit.domainYaml.quality_gates;
console.log(`      门禁: ${gates.status} ｜ tier_sa=${gates.tier_sa_ratio} ｜ multi_support=${gates.claim_multi_support_rate} ｜ graph=${JSON.stringify(gates.graph_health)}`);
assert(gates.status === 'PASSED', `多书域 → PASSED（got ${gates.status}）——单书 CONDITIONAL→多书 PASSED 验证`);
assert(gates.claim_multi_support_rate >= 0.7, `多源支持率达标（${gates.claim_multi_support_rate}）`);
assert(gates.graph_health.isolated_ratio === 0, '图健康全连通（边消除孤立）');

console.log('\n=== 4. 多书知识可查（双链证据） ===');
const v = JSON.parse(await kb_verify({ kitDir: KIT }));
assert(v.status === 'CONSISTENT', 'verify 一致');
const q = JSON.parse(await kb_query({ kitDir: KIT, query: '轴线', opts: { tier_floor: 'S', explain: true } }));
console.log(`      查询「轴线」tier_floor=S → ${q.hits.map((h) => h.id).join(', ')}`);
assert(q.hits.some((h) => h.id === 'concept/axis-180'), 'S 级轴线条目命中（多书交叉产物）');
assert((q.hits.find((h) => h.id === 'concept/axis-180')?.evidence_refs ?? []).length >= 2, '轴线条目含 ≥2 条证据链（卡茨+镜头的语法）');

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
console.log(`\n产物: ${KIT}`);
