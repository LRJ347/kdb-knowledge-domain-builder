/**
 * P1 冒烟：MBDF 移植版引擎（tests/workflow/p1-mbdf-engine.mjs）
 * 覆盖：三重筛选（V1/MB 确定性 + V2/V3 judge 注入）｜ 四层验证（V-REF/V4 确定性，资源缺失 na）
 *      评估协议（IRR 抽样/FreezeGuard 顺序/术语遮蔽/阈值冻结违规）｜ kit-writer 落盘 + kit.manifest 校验和
 */
import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const lib = (rel) => pathToFileURL(path.resolve(HERE, '../../lib', rel)).href;

const { tripleFilter, v1EvidenceIndependence, mbSourceIndependence } = await import(lib('engine/mbdf-triple-filter.js'));
const { verifyEntry, vRef, v4Gate } = await import(lib('engine/verifier.js'));
const { sampleForDoubleReview, agreementScore, FreezeGuard, maskTerms, freezeThresholds, checkThresholdCompliance, THREE_GOLD_SOURCES } = await import(lib('engine/evaluation-protocol.js'));
const { writeKit } = await import(lib('storage/kit-writer.js'));
const { buildKeywordIndex } = await import(lib('engine/index-builder.js'));

let pass = 0, fail = 0;
const assert = (cond, desc, detail = '') => {
  if (cond) { pass++; console.log(`PASS  ${desc}`); } else { fail++; console.log(`FAIL  ${desc} ${detail}`); }
};

// ---- 测试数据：双源/单源 claim 集 ----
const claims = [
  { claim_id: 'ledger:c-1', claim_statement: '轴线原则（书A）', source_ref: { ref: '书A', chapter: '§3' }, chain_level: 'L3', confidence_history: [], current_confidence: 0.9, status: 'verified', tier_candidate: 'S', verified_by: 'V-REF', date: 'now' },
  { claim_id: 'ledger:c-2', claim_statement: '轴线原则（书B，独立）', source_ref: { ref: '书B', chapter: '§5' }, chain_level: 'L3', confidence_history: [], current_confidence: 0.9, status: 'verified', tier_candidate: 'S', verified_by: 'V-REF', date: 'now' },
  { claim_id: 'ledger:c-3', claim_statement: '孤例主张（单书）', source_ref: { ref: '书C', chapter: '§1' }, chain_level: 'L3', confidence_history: [], current_confidence: 0.8, status: 'verified', tier_candidate: 'A', verified_by: 'V-REF', date: 'now' },
];
const multiEntry = { id: 'concept/axis', type: 'concept', title: '轴线', content: '轴线维持空间连贯', tier: 'S', source_books: [], evidence_refs: [{ claim_id: 'ledger:c-1' }, { claim_id: 'ledger:c-2' }], confidence: 0.9, lifecycle: { status: 'active' }, semantic_invariants: ['轴线维持空间连贯'] };
const singleEntry = { ...multiEntry, id: 'principle/single', title: '孤例', content: '孤例主张', evidence_refs: [{ claim_id: 'ledger:c-3' }], tier: 'A' };

console.log('=== 1. 三重筛选（V1/MB 确定性 + V2/V3 judge 注入） ===');
assert(v1EvidenceIndependence(multiEntry, claims).passed, 'V1：双源条目通过');
assert(!v1EvidenceIndependence(singleEntry, claims).passed, 'V1：单源条目拒绝');
assert(mbSourceIndependence(multiEntry, claims).passed, 'MB：双独立链通过');
assert(!mbSourceIndependence(singleEntry, claims).passed, 'MB：单链拒绝');
const t1 = await tripleFilter(multiEntry, claims, {});
assert(t1.verdict === 'PARTIAL' && t1.checks.find((c) => c.id === 'V1')?.passed, '无 judge → PARTIAL（V2/V3 跳过标注）');
let v2Called = false;
const t2 = await tripleFilter(multiEntry, claims, {
  judge: {
    v2: async () => { v2Called = true; return { passed: true, note: 'novel 问题可推导' }; },
    v3: async () => ({ passed: true, note: '反直觉（非常识）' }),
  },
});
assert(t2.verdict === 'PASS' && v2Called, '注入 judge → 全 PASS');

console.log('\n=== 2. 四层验证（V-REF/V4 确定性；资源缺失 na） ===');
const v1 = vRef(multiEntry, claims);
assert(v1.status === 'pass', `V-REF 双独立链 pass（${v1.detail}）`);
const v2r = vRef(singleEntry, claims);
assert(v2r.status === 'conditional', 'V-REF 单链 conditional（低权威）');
const v4 = await v4Gate(multiEntry, {});
assert(v4.status === 'pass', `V4 启发式：invariant 保留（${v4.detail}）`);
const v4bad = await v4Gate({ ...multiEntry, content: '完全无关的内容' }, {});
assert(v4bad.status === 'rejected', 'V4 启发式：invariant 丢失 → rejected');
const outcome = await verifyEntry(multiEntry, claims, {});
assert(outcome.verdict === 'conditional' && outcome.layers.filter((l) => l.status === 'na').length === 3, '无资源 → conditional（V-REAL/V-NEG/V-E2E na，PARTIALLY-VERIFIED 不冒充）');
const outcomeFull = await verifyEntry(multiEntry, claims, {
  real_cases: [{ unit: '轴线', result: 'confirmed' }],
  counter_examples: [{ description: 'x', is_violation: false }],
  e2e_scenarios: [{ name: 's1', constraints_met: true, quality_score: 9, min_quality: 8 }],
});
assert(outcomeFull.verdict === 'verified', `全资源 → verified（${outcomeFull.layers.map((l) => l.status).join('/')}）`);

console.log('\n=== 3. 评估协议（IRR/冻结/遮蔽/阈值） ===');
const sampled = sampleForDoubleReview(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l']);
assert(sampled.length === 5 && new Set(sampled).size === 5, `IRR 抽样：20%（12→5）确定性（${sampled.join(',')}）`);
const sameSample = sampleForDoubleReview(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l']);
assert(JSON.stringify(sampled) === JSON.stringify(sameSample), 'IRR 抽样可复现（seed）');
const ag = agreementScore(9, 10);
assert(ag.verdict === 'BASELINE_RISK' || ag.verdict === 'CHECK', `agreement 判定（${ag.verdict}）`);
const guard = new FreezeGuard();
guard.freeze('skill'); guard.freeze('scope'); guard.freeze('test'); guard.freeze('evaluation');
assert(guard.isComplete(), '四步冻结按序完成');
const guard2 = new FreezeGuard();
let orderViolated = false;
try { guard2.freeze('evaluation'); } catch { orderViolated = true; }
assert(orderViolated, '跳步冻结 → 协议违规拒绝');
const masked = maskTerms('两个人隔着桌子对峙', ['轴线', '正反拍']);
assert(masked === '两个人隔着桌子对峙', '无术语命中时文本不变');
assert(maskTerms('测试轴线规则的正反拍', ['轴线', '正反拍']).includes('该主题'), '术语遮蔽生效');
const frozen = freezeThresholds('m1', { coverage: 80 }, 'domain_standard');
const violations = checkThresholdCompliance(frozen, {}, { coverage: 85 });
assert(violations.length === 1, '阈值事后调整 → 违规检测');
assert(THREE_GOLD_SOURCES.length === 3 && new Set(THREE_GOLD_SOURCES.map((g) => g.question)).size === 3, '金标准三源声明');

console.log('\n=== 4. kit-writer 落盘（B2 单向 + kit.manifest 校验和） ===');
const KIT = await mkdtemp(path.join(tmpdir(), 'kb-p1-kit-'));
await writeKit(KIT, {
  domainId: 'p1-demo', domain: 'P1 演示域', version: '1.0.0', builderVersion: '0.6.0', verificationVersion: '1.1.7',
  boundary: { includes: ['演示'], excludes: [] },
  authority: { S: '多书独立证据链>=2', A: '单书经典+案例印证', B: '专家经验(署名)', C: '公开数据(带出处)', U: '未验证' },
  buildMode: 'gate',
  nextReviewDue: '2026-09-22T00:00:00Z',
  sandbox: { enabled: true, entry_count: 0, max_sandbox_age_days: 30 },
  entries: [multiEntry, singleEntry], sandboxIds: new Set(),
  claims, edges: [{ from: 'concept/axis', to: 'principle/single', type: 'uses' }],
  conflicts: [],
  gates: { traceability_rate: 1, tier_sa_ratio: 1, verification_pass_rate: 1, conflict_explicit_rate: 1, coverage_rate: 1, dangling_rate: 0, claim_multi_support_rate: 1, graph_health: { isolated_ratio: 0, dangling_edges: 0, cycles: 0 }, status: 'PASSED' },
  keywordIndex: buildKeywordIndex([multiEntry, singleEntry]),
  semanticManifest: { provider: 'local-ngram', embedding_model: 'local-ngram-v1', dimension: 64, index_path: 'index/semantic/features.json', strategy: 'recall_expander' },
  buildInfo: { builder_version: '0.6.0', commit: 'p1', runtime: { node: process.version, platform: process.platform, arch: process.arch }, build_time: new Date().toISOString(), llm_calls: 0 },
});
const kitFiles = await readdir(KIT);
assert(kitFiles.includes('domain.yaml') && kitFiles.includes('kit.manifest.json') && kitFiles.includes('entries'), 'kit 根结构完整');
const manifest = JSON.parse(await readFile(path.join(KIT, 'kit.manifest.json'), 'utf-8'));
assert(Object.keys(manifest.file_hashes).length >= 5, `file_hashes 覆盖多文件（${Object.keys(manifest.file_hashes).length}）`);
const idx = JSON.parse(await readFile(path.join(KIT, 'ledger', 'ledger-index.json'), 'utf-8'));
assert(idx.entries['ledger:c-1'].offset === 0 && idx.entries['ledger:c-2'].offset > 0, 'ledger 索引真实字节偏移');
const meta = JSON.parse(await readFile(path.join(KIT, 'graph', '_meta.json'), 'utf-8'));
assert(meta.subdomain_map['concept/axis'] === '_shared', 'subdomain_map 生成');

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
