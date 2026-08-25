/**
 * P1 终点冒烟：kb_build 默认管线（gate 闸门 → kb_review → resume → 出包）+ 全自动模式（tests/workflow/p1-build-pipeline.mjs）
 * 数据：预提取候选（工作台模式，无 LLM）——验证 engine 链 + 闸门 + kit-writer 全链。
 */
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const lib = (rel) => pathToFileURL(path.resolve(HERE, '../../lib', rel)).href;
const { kb_build } = await import(lib('tools/index.js'));
const { applyReview, approvedDrafts } = await import(lib('engine/candidate-review.js'));

let pass = 0, fail = 0;
const assert = (cond, desc, detail = '') => {
  if (cond) { pass++; console.log(`PASS  ${desc}`); } else { fail++; console.log(`FAIL  ${desc} ${detail}`); }
};

const WS = await mkdtemp(path.join(tmpdir(), 'kb-p1-ws-'));
const KIT = await mkdtemp(path.join(tmpdir(), 'kb-p1-kit-'));
const REG = await mkdtemp(path.join(tmpdir(), 'kb-p1-reg-'));

const base = {
  domainId: 'p1-demo', domain: 'P1 演示域', buildMode: 'gate',
  boundary: { includes: ['演示'], excludes: [] },
  authority: { S: '多书独立证据链>=2', A: '单书经典+案例印证', B: '专家经验(署名)', C: '公开数据(带出处)', U: '未验证' },
  sources: [{ id: 'demo-book', type: 'book', path: 'x', critical: true }],
  wsRoot: WS, kitDir: KIT, registryDir: REG,
};

const preExtracted = {
  claims: [
    { claim_statement: '演示规则A（书A）', source_ref: { ref: '书A' }, chain_level: 'L3', confidence: 0.8, role: 'support' },
    { claim_statement: '演示规则A（书B独立）', source_ref: { ref: '书B' }, chain_level: 'L3', confidence: 0.8, role: 'support' },
    { claim_statement: '演示规则B（单书）', source_ref: { ref: '书C' }, chain_level: 'L3', confidence: 0.7, role: 'support' },
  ],
  drafts: [
    { id: 'draft-1', type: 'principle', title: '演示规则A', core: '演示规则A应当被执行', detail: 'detail', boundary: [], counter_examples: [], evidence_pre: ['演示规则A'], cross_books: 2 },
    { id: 'draft-2', type: 'principle', title: '演示规则B', core: '演示规则B单书孤例', detail: 'd', boundary: [], counter_examples: [], evidence_pre: ['演示规则B'], cross_books: 1 },
  ],
  links: [],
};

console.log('=== 1. gate 模式：构建 → 候选闸门暂停（entry-distill 后 stopAfter） ===');
const state1 = await kb_build({ ...base, preExtracted });
assert(state1.status === 'paused-gate', `gate 暂停（got ${state1.status}）`);
assert(state1.completed_stages.some((s) => s.stage === 5), 'entry-distill 已完成（闸门点）');
assert(!state1.completed_stages.some((s) => s.stage === 12), '未到 runtime-register（闸门截断）');

console.log('\n=== 2. 候选审阅（kb_review 决策模型） → resume ===');
let reviews = [{ draft_id: 'draft-1', decision: 'pending' }, { draft_id: 'draft-2', decision: 'pending' }];
reviews = applyReview(reviews, 'draft-1', 'approved', 'human:001', { note: '双源确认' });
reviews = applyReview(reviews, 'draft-2', 'rejected', 'human:001', { note: '单书孤例不合规范' });
assert(approvedDrafts(reviews).length === 1, '审阅结果：1 接受 1 剔除');
let doubleReject = false;
try { applyReview(reviews, 'draft-1', 'rejected', 'human:001'); } catch { doubleReject = true; }
assert(doubleReject, '已裁决候选不可重复裁决');

const state2 = await kb_build({ ...base, preExtracted, reviewEntries: reviews });
assert(state2.status === 'completed', `resume 后完整构建（got ${state2.status}）`);
const manifest = JSON.parse(await readFile(path.join(KIT, 'kit.manifest.json'), 'utf-8'));
assert(manifest.domain_id === 'p1-demo', 'kit 产物落盘（runtime-register）');

console.log('\n=== 3. auto 模式（无闸门直达出包） ===');
const WS2 = await mkdtemp(path.join(tmpdir(), 'kb-p1-ws2-'));
const KIT2 = await mkdtemp(path.join(tmpdir(), 'kb-p1-kit2-'));
// v0.4 pre-flight 严格门禁：无预提取模式源必须真实存在（快失败）——提供真实文件
const srcFile = path.join(WS2, 'demo-source.txt');
await writeFile(srcFile, 'demo source text', 'utf-8');
const state3 = await kb_build({ ...base, buildMode: 'auto', wsRoot: WS2, kitDir: KIT2, sources: [{ id: 'demo-book', type: 'book', path: srcFile, critical: true }] });
assert(state3.status === 'completed', `auto 全自动（got ${state3.status}）`);
const yaml = JSON.parse(await readFile(path.join(KIT2, 'domain.yaml'), 'utf-8'));
assert(yaml.quality_gates && yaml.domain_id === 'p1-demo', 'domain.yaml 落盘（KPI+域壳）');

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
