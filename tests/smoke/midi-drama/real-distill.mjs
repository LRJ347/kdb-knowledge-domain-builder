/**
 * 真实蒸馏冒烟（工作台模式）：镜头的语法（真实书）→ 候选 → gate 闸门 → 审阅 → 出 domain-kit。
 * 运行：node tests/smoke/midi-drama/real-distill.mjs
 */
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const lib = (rel) => pathToFileURL(path.resolve(HERE, '../../../lib', rel)).href;
const { kb_build } = await import(lib('tools/index.js'));
const { applyReview, approvedDrafts } = await import(lib('engine/candidate-review.js'));

const pre = JSON.parse(await readFile(path.join(HERE, 'pre-extracted.json'), 'utf-8'));
const WS = await mkdtemp(path.join(tmpdir(), 'kb-real-ws-'));
const KIT = await mkdtemp(path.join(tmpdir(), 'kb-real-kit-'));
const REG = await mkdtemp(path.join(tmpdir(), 'kb-real-reg-'));

let pass = 0, fail = 0;
const assert = (cond, desc, detail = '') => {
  if (cond) { pass++; console.log(`PASS  ${desc}`); } else { fail++; console.log(`FAIL  ${desc} ${detail}`); }
};

const buildArgs = {
  domainId: 'lens-grammar-v1', domain: '镜头语法知识域（真实书冒烟）', buildMode: 'gate',
  boundary: { includes: ['画幅与景别', '构图语法'], excludes: ['器材硬件'] },
  authority: { S: '多书独立证据链>=2', A: '单书经典+案例印证', B: '专家经验(署名)', C: '公开数据(带出处)', U: '未验证' },
  sources: [{ id: 'lens-grammar', type: 'book', path: path.join(HERE, 'sources', 'lens-grammar.txt'), critical: true }],
  preExtracted: pre,
  wsRoot: WS, kitDir: KIT, registryDir: REG,
};

console.log('=== 1. 真实书候选 → gate 暂停（候选闸门） ===');
const s1 = await kb_build(buildArgs);
assert(s1.status === 'paused-gate', `闸门暂停（got ${s1.status}）`);

console.log('\n=== 2. 人工审阅（各候选决策） ===');
let reviews = pre.drafts.map((d) => ({ draft_id: d.id, decision: 'pending' }));
reviews = applyReview(reviews, 'draft-frame-window', 'approved', 'human:导演', { note: '画幅定义清晰，保留' });
reviews = applyReview(reviews, 'draft-aspect-ratio', 'approved', 'human:导演', { note: '核心概念，补充 9:16 为未来扩展' });
reviews = applyReview(reviews, 'draft-shot-distancing', 'approved', 'human:导演', { note: '景别-距离映射实用，保留' });
assert(approvedDrafts(reviews).length === 3, '3 个候选全部通过');

console.log('\n=== 3. resume → 完整构建出包 ===');
const s2 = await kb_build({ ...buildArgs, reviewEntries: reviews });
assert(s2.status === 'completed', `构建完成（got ${s2.status}）`);
const yaml = JSON.parse(await readFile(path.join(KIT, 'domain.yaml'), 'utf-8'));
assert(yaml.domain_id === 'lens-grammar-v1', 'domain.yaml 落盘');
console.log(`      质量门禁: ${yaml.quality_gates.status} ｜ tier_sa_ratio=${yaml.quality_gates.tier_sa_ratio} ｜ traceability=${yaml.quality_gates.traceability_rate}`);

console.log('\n=== 4. 真实知识可查（kb_verify + kb_query 同引擎验证） ===');
const { kb_verify } = await import(lib('tools/index.js'));
const v = JSON.parse(await kb_verify({ kitDir: KIT }));
assert(v.status === 'CONSISTENT', `verify 一致（${v.status}）`);
const { kb_query } = await import(lib('tools/index.js'));
const q = JSON.parse(await kb_query({ kitDir: KIT, query: '宽高比' }));
const hit = q.hits.find((h) => h.id === 'concept/aspect-ratio') ?? q.hits[0];
console.log(`      查询「宽高比」→ ${q.hits.map((h) => h.id).join(', ')}`);
assert(q.hits.length > 0, '查询命中（真实知识可消费）');

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
console.log(`\n产物: ${KIT}（domain-kit 完整形态，真实书蒸馏）`);
