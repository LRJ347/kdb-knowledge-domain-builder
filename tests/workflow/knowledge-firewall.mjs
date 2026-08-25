/**
 * v0.3 Firewall 冒烟：知识污染检测器（tests/workflow/knowledge-firewall.mjs）
 * 覆盖：A 循环自证（真环 → FAIL）｜ C 引用条目当证据（单边 → WARN）｜
 *      B 来源熵（<0.5 WARN）/ 单源依赖率（>0.6 WARN）｜ applyFirewallToGate 门禁集成
 */
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const lib = (rel) => pathToFileURL(path.resolve(HERE, '../../lib', rel)).href;

const { detectCircularEvidence, sourceDistribution, evaluateFirewall, applyFirewallToGate } = await import(lib('engine/knowledge-firewall.js'));

let pass = 0, fail = 0;
const assert = (cond, desc, detail = '') => {
  if (cond) { pass++; console.log(`PASS  ${desc}`); } else { fail++; console.log(`FAIL  ${desc} ${detail}`); }
};

// ---- 助手：构 claim / entry ----
let seq = 0;
const claim = (source, level = 'L3') => ({
  claim_id: `ledger:fw-${++seq}`, claim_statement: `陈述@${source}`, source_ref: { ref: source, chapter: '§1' },
  chain_level: level, confidence_history: [], current_confidence: 0.9, status: 'verified', tier_candidate: 'S', verified_by: 'V-REF', date: 'now',
});
const entry = (id, title, claimIds, tier = 'S') => ({
  id, type: 'concept', title, content: `${title}内容`, tier,
  evidence_refs: claimIds.map((claim_id) => ({ claim_id })),
  confidence: 0.9, lifecycle: { status: 'active' }, semantic_invariants: [`${title}不变式`],
});

console.log('=== 1. A+C：循环自证 vs 单向自引 ===');
// C 单向：B 引用了域内条目 A 的 claim（A 不引用 B）→ 只 WARN 不 FAIL
{
  const ca = claim('书X'); // A 的证据：外部书
  const cb = claim('轴线'); // B 的证据：域内条目「轴线」= A
  const entries = [
    entry('concept/axis', '轴线', [ca.claim_id]),
    entry('principle/line', '线条', [cb.claim_id]),
  ];
  const { circular, self_refs } = detectCircularEvidence(entries, [ca, cb]);
  assert(circular.length === 0, '单向自引不构成环');
  assert(self_refs.length === 1 && self_refs[0].entry === 'principle/line', '单向自引记入 self_referential_claims（WARN）');
  const r = evaluateFirewall(entries, [ca, cb]);
  assert(r.verdict === 'WARN', `单向自引 → WARN（verdict=${r.verdict}）`);
}
// A 环：A 的来源是 B 条目，B 的来源是 A 条目 → 真环 FAIL
{
  const c1 = claim('线条'); // A 的证据来源：域内「线条」= B
  const c2 = claim('轴线'); // B 的证据来源：域内「轴线」= A
  const entries = [
    entry('concept/axis', '轴线', [c1.claim_id]),
    entry('principle/line', '线条', [c2.claim_id]),
  ];
  const { circular, self_refs } = detectCircularEvidence(entries, [c1, c2]);
  assert(circular.length >= 1, `真环检出（paths=${JSON.stringify(circular.map((c) => c.path))}）`);
  const r = evaluateFirewall(entries, [c1, c2]);
  assert(r.verdict === 'FAIL', `自证环 → FAIL（verdict=${r.verdict}）`);
}
// A 自环：entry 的 claim 来源命中的就是它自己的标题 → 直接自证 FAIL
{
  const c = claim('滚雪球');
  const entries = [entry('concept/self', '滚雪球', [c.claim_id])];
  const { circular } = detectCircularEvidence(entries, [c]);
  assert(circular.length >= 1, `自环检出（paths=${JSON.stringify(circular.map((x) => x.path))}）`);
  const r = evaluateFirewall(entries, [c]);
  assert(r.verdict === 'FAIL', `自环 → FAIL（verdict=${r.verdict}）`);
}

console.log('\n=== 2. B：来源熵 / 单源依赖率 ===');
{
  // 全部条目同一来源（bookZ）→ 熵 0，单源率 1 → WARN
  const cs = [claim('bookZ'), claim('bookZ'), claim('bookZ'), claim('bookZ')];
  const entries = cs.map((c, i) => entry(`concept/x${i}`, `条目${i}`, [c.claim_id]));
  const d = sourceDistribution(entries, cs);
  assert(d.source_entropy === 0, `单源熵=0（got ${d.source_entropy}）`);
  assert(d.single_source_rate === 1, `单源依赖率=1（got ${d.single_source_rate}）`);
  const r = evaluateFirewall(entries, cs);
  assert(r.verdict === 'WARN', `单源垄断 → WARN（verdict=${r.verdict}）`);
  assert(r.source_entropy === 0 && r.single_source_rate === 1, '判定结果携带熵与单源率');
}
{
  // 四书均衡 → 熵≈1，单源率 0 → PASS
  const cs = [claim('书A'), claim('书B'), claim('书C'), claim('书D')];
  const entries = cs.map((c, i) => entry(`concept/y${i}`, `条目Y${i}`, [c.claim_id]));
  const d = sourceDistribution(entries, cs);
  assert(d.source_entropy === 1, `四书均衡熵=1（got ${d.source_entropy}）`);
  const r = evaluateFirewall(entries, cs);
  assert(r.verdict === 'PASS', `均衡多源 → PASS（verdict=${r.verdict}）`);
}
{
  // 偏斜：10:1:1 → 熵≈0.52（<0.6），主导源占比 0.83 > 0.6 → WARN
  const mk = (src) => claim(src);
  const claimsArr = [];
  const entriesArr = [];
  let n = 0;
  for (let i = 0; i < 10; i++) { const c = mk('垄断书'); claimsArr.push(c); entriesArr.push(entry(`concept/m${n++}`, `条目M${i}`, [c.claim_id])); }
  for (const src of ['独立源A', '独立源B']) { const c = mk(src); claimsArr.push(c); entriesArr.push(entry(`concept/m${n++}`, `条目N${src}`, [c.claim_id])); }
  const d = sourceDistribution(entriesArr, claimsArr);
  const r = evaluateFirewall(entriesArr, claimsArr);
  assert(d.source_entropy < 0.6, `偏斜分布熵居中偏低（got ${d.source_entropy}）`);
  assert(d.single_source_rate > 0.6, `主导源占比超标（got ${d.single_source_rate}）`);
  assert(r.verdict === 'WARN', `偏斜分布 → WARN（verdict=${r.verdict}）`);
}

console.log('\n=== 3. applyFirewallToGate：门禁集成 ===');
assert(applyFirewallToGate('PASSED', { verdict: 'FAIL' }) === 'FAILED', 'FAIL → FAILED（阻断出包）');
assert(applyFirewallToGate('CONDITIONAL', { verdict: 'FAIL' }) === 'FAILED', 'FAIL 覆盖 CONDITIONAL');
assert(applyFirewallToGate('PASSED', { verdict: 'WARN' }) === 'CONDITIONAL', 'WARN 降级 PASSED → CONDITIONAL');
assert(applyFirewallToGate('CONDITIONAL', { verdict: 'WARN' }) === 'CONDITIONAL', 'WARN 不改变 CONDITIONAL');
assert(applyFirewallToGate('FAILED', { verdict: 'WARN' }) === 'FAILED', 'WARN 不提升 FAILED');
assert(applyFirewallToGate('PASSED', { verdict: 'PASS' }) === 'PASSED', 'PASS 保持 PASSED');

console.log(`\n== 结果：${pass} PASS / ${fail} FAIL ==`);
process.exit(fail ? 1 : 0);
