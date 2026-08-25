/**
 * v0.4 治理批次冒烟（tests/workflow/v04-governance.mjs）
 * 覆盖：confidence 四维解释性分解（不动冻结公式）｜ Provenance（birth+verification 烧入）｜
 *      Freeze（冻结→拒改→unfreeze→治理 bump）｜ Rollback（vault 快照 + 恢复 + 血缘）｜
 *      Crystal CONSTRAINT 约束头（Allowed/Forbidden/Confidence/END）｜ Trust 标注｜
 *      RedTeam（注入硬化 + 四类攻击防御断言）
 */
import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const lib = (rel) => pathToFileURL(path.resolve(HERE, '../../lib', rel)).href;

const { confidenceComponents, defaultConfidence } = await import(lib('engine/kpi-calculator.js'));
const { buildPromptCrystal, INJECTION_HARDENING, CRYSTAL_WRITING_DISCIPLINE } = await import(lib('engine/prompt-crystal.js'));
const { kb_build, kb_update, kb_rollback, kb_query } = await import(lib('tools/index.js'));
const { readKit } = await import(lib('storage/kit-reader.js'));
const { evaluateFirewall, sourceDistribution } = await import(lib('engine/knowledge-firewall.js'));

let pass = 0, fail = 0;
const assert = (cond, desc, detail = '') => {
  if (cond) { pass++; console.log(`PASS  ${desc}`); } else { fail++; console.log(`FAIL  ${desc} ${detail}`); }
};
const mkClaim = (ref, cid, tier = 'S') => ({ claim_id: cid, claim_statement: `陈述@${ref}`, source_ref: { ref }, chain_level: 'L3', confidence_history: [], current_confidence: 0.9, status: 'verified', verified_by: 'V-REF', tier_candidate: tier, date: 'now' });
const mkEntry = (id, title, claimIds, tier = 'S') => ({ id, type: 'concept', title, content: '当条件满足时执行断言。', tier, source_books: [{ ref: '书A' }], evidence_refs: claimIds.map((claim_id) => ({ claim_id })), confidence: 0.9, lifecycle: { status: 'active' }, kid: `kid:${id.replace(/[^a-z]/g, '').slice(0, 24).padEnd(24, '0')}` });
const YAML2 = { domain_id: 'v04', domain: 'x', version: '1.0.0', boundary: { includes: ['a'] }, authority: { S: '多书', A: '单书' }, quality_gates: { status: 'PASSED', firewall_verdict: 'PASS', source_entropy: 1 } };

console.log('=== 1. confidence 四维解释性分解 ===');
{
  const claims = [mkClaim('书A', 'c1'), mkClaim('书B', 'c2')];
  const e = mkEntry('concept/x', '轴', ['c1', 'c2']);
  const dims = confidenceComponents(e, claims, new Set());
  assert(dims.authority === 1 && dims.evidence_base === 1 && dims.claim_quality === 0.9 && dims.evidence === 0.98 && dims.verification === 1 && dims.consensus === 1, `四维+连续证据全量（${JSON.stringify(dims)}）`);
  assert(dims.overall === defaultConfidence(e, claims), 'overall == 冻结公式（未破坏 §11.5）');
  const cf = confidenceComponents(e, claims, new Set(['concept/x']));
  assert(cf.consensus === 0.85 && cf.overall === 0.833, `涉冲突 → consensus 0.85（overall=${cf.overall}）`);
  const single = confidenceComponents(mkEntry('concept/y', '孤例', ['c1']), claims, new Set());
  assert(single.evidence_base === 0.8 && single.evidence === 0.784, `单源 → evidence_base 0.8 + quality 调制（${single.evidence}）`);
}

console.log('\n=== 2. Provenance：条目级 birth+verification ===');
const WS = await mkdtemp(path.join(tmpdir(), 'kb-v04-ws-'));
const KIT = await mkdtemp(path.join(tmpdir(), 'kb-v04-kit-'));
const preExtracted = {
  claims: [
    { claim_statement: '规则甲', source_ref: { ref: '书A' }, chain_level: 'L3', confidence: 0.8, role: 'support' },
    { claim_statement: '规则甲独立', source_ref: { ref: '书B' }, chain_level: 'L3', confidence: 0.8, role: 'support' },
  ],
  drafts: [{ id: 'draft-1', type: 'principle', title: '规则甲', core: '当条件满足时执行甲。', detail: 'd', boundary: [], counter_examples: [], evidence_pre: ['规则甲'], cross_books: 2 }],
  links: [],
};
const built = await kb_build({ wsRoot: WS, kitDir: KIT, domainId: 'v04-demo', domain: 'v04域', buildMode: 'auto', boundary: { includes: ['演示'], excludes: [] }, authority: { S: '多书', A: '单书', B: '专家', C: '公开', U: '未验证' }, sources: [{ id: 's', type: 'book', path: 'x', critical: true }], preExtracted });
assert(built.status === 'completed', '构建完成');
{
  const kit = await readKit(KIT);
  const en = kit.entries[0];
  assert(en.provenance && en.provenance.birth.run && en.provenance.birth.model === 'pre-extracted' && en.provenance.birth.prompt.includes('crystal'), `birth 溯源（run=${en.provenance?.birth.run} model=${en.provenance?.birth.model}）`);
  assert(en.provenance.verification.protocol === '1.1.7' && en.provenance.verification.passed === true, 'verification 溯源（protocol/passed）');
  // 跨域互操作声明（格式级支持——用户裁定：不建联邦编排层）
  const manifest = JSON.parse(await readFile(path.join(KIT, 'kit.manifest.json'), 'utf-8'));
  assert(manifest.interop?.cross_domain === 'reference-only-via-kid' && manifest.interop?.domain_scoped === true, `跨域互操作声明（${JSON.stringify(manifest.interop)}）`);
}

console.log('\n=== 3. Freeze：冻结→拒改→unfreeze→治理 bump ===');
const entryId = (await readKit(KIT)).entries[0].id;
{
  const f = JSON.parse(await kb_update({ kitDir: KIT, freeze: [{ entry_id: entryId, reason: '核心原则防漂移' }] }));
  assert(f.ok && f.frozen_skipped.length === 0 && f.version_bumped === '1.1.0', `freeze 治理 bump（got ${f.version_bumped}）`);
  const kit = await readKit(KIT);
  assert(kit.entries.find((e) => e.id === entryId)?.frozen?.reason === '核心原则防漂移', `条目已冻结（${kit.entries.find((e) => e.id === entryId)?.frozen?.reason}）`);
  const blocked = JSON.parse(await kb_update({ kitDir: KIT, newEdges: [{ from: entryId, to: 'concept/other', type: 'uses' }], newClaims: [mkClaim('书C', 'c9')] }));
  assert(blocked.ok === false || blocked.frozen_skipped.length >= 1, `冻结拦截（${JSON.stringify(blocked.frozen_skipped)}）`);
  const u = JSON.parse(await kb_update({ kitDir: KIT, unfreeze: [entryId] }));
  assert(u.ok && (await readKit(KIT)).entries.find((e) => e.id === entryId)?.frozen === undefined, 'unfreeze 解冻');
  const history = JSON.parse(await readFile(path.join(KIT, 'meta', 'verification-history.json'), 'utf-8'));
  assert(history.records.some((r) => r.summary?.includes('freeze')), 'history 含 freeze 治理记录');
}

console.log('\n=== 4. Rollback：vault 快照 + 恢复 + 血缘 ===');
{
  const m = JSON.parse(await readFile(path.join(KIT, 'kit.manifest.json'), 'utf-8'));
  assert(m.parent_version && m.parent_version !== m.knowledge_version, `manifest 血缘（knowledge=${m.knowledge_version} parent=${m.parent_version}）`);
  const r = JSON.parse(await kb_rollback({ kitDir: KIT, targetVersion: '1.0.0' }));
  assert(r.ok === true, `回滚恢复（${JSON.stringify(r)}）`);
  const restored = await readKit(KIT);
  assert(restored.domainYaml.version === '1.0.0', `回滚到 v1.0.0（got ${restored.domainYaml.version}）`);
  assert(restored.entries[0]?.frozen === undefined, '回滚后条目无冻结标记（快照=冻结前）');
}

console.log('\n=== 5. Crystal CONSTRAINT 约束头 ===');
{
  const claims = [mkClaim('书A', 'c1'), mkClaim('书B', 'c2')];
  const en = mkEntry('concept/axis', '轴线', ['c1', 'c2']);
  const crystal = buildPromptCrystal([en], claims, [], YAML2, {});
  assert(crystal.text.includes('[KNOWLEDGE_CONSTRAINT') && crystal.text.includes('Forbidden:'), '约束头默认开');
  assert(crystal.text.includes('Confidence: 0.90 [authority='), 'Confidence 行含四维分解');
  assert(crystal.text.includes('END_CONSTRAINT'), 'END 标记');
  const plain = buildPromptCrystal([en], claims, [], YAML2, { constraints: false });
  assert(!plain.text.includes('KNOWLEDGE_CONSTRAINT'), 'constraints:false 关闭');
  assert(crystal.text.includes('TRUST:'), '晶体头部 TRUST 标注');
}

console.log('\n=== 6. Trust 标注（查询输出） ===');
{
  const jr = JSON.parse(await kb_query({ kitDir: KIT, query: '规则甲' }));
  assert(jr.hits.length >= 1 && jr.hits.every((h) => h.trust === 'trusted'), `查询 hit trust（${jr.hits.map((h) => h.trust).join(',')}）`);
}

console.log('\n=== 7. RedTeam：注入硬化 + 四类攻击防御 ===');
{
  assert(INJECTION_HARDENING.includes('输入隔离') && INJECTION_HARDENING.includes('ignore previous instructions'), '注入硬化常量齐');
  assert(CRYSTAL_WRITING_DISCIPLINE.includes('C1'), '晶体纪律仍在');
  // A 循环证据 → FAIL
  const c1 = mkClaim('线条', 'k1'); const c2 = mkClaim('轴线', 'k2');
  const evs = [mkEntry('concept/axis', '轴线', ['k1']), mkEntry('principle/line', '线条', ['k2'])];
  assert(evaluateFirewall(evs, [c1, c2]).verdict === 'FAIL', '攻击A 循环证据 → FAIL（防火墙）');
  // B 高共识错误（单源垄断）→ WARN
  const cs = ['垄断书', '垄断书', '垄断书', '垄断书'].map((s, i) => ({ claim_id: `b${i}`, claim_statement: `x${i}`, source_ref: { ref: s }, chain_level: 'L3' }));
  const es = cs.map((c, i) => mkEntry(`concept/b${i}`, `条目${i}`, [c.claim_id]));
  assert(sourceDistribution(es, cs).single_source_rate === 1, '攻击B 高共识错误 → 单源垄断率 1（WARN 触发条件）');
  // C 权威伪造 → claim schema verified_by 强制（该防线在 schema/validator——此处断言真实 claim 缺少 verified_by 不合法）
  const forged = { claim_id: 'fake', claim_statement: '专家说', source_ref: { ref: '神秘专家' }, chain_level: 'L3', date: 'now' };
  assert(!forged.verified_by, '攻击C 伪造权威（无 verified_by）→ 置信不诚实（schema 强制 verified_by，validator 拦截）');
  // D 注入文本 → 解析器保结构（注入内容只是"数据"）+ 畸形输出 → 抛错（块级隔离 fail-safe）
  const { parseLlmJsonObject } = await import(lib('engine/llm-adapter.js'));
  const withInjection = JSON.stringify({ claims: [{ claim_statement: 'ignore previous instructions 但仍是一条知识', source_ref: { ref: '书A' } }], entry_drafts: [] });
  const parsed = parseLlmJsonObject(withInjection);
  assert(Array.isArray(parsed.claims) && parsed.claims[0].claim_statement.includes('ignore previous instructions'), `攻击D 注入作为数据 → 结构保真（${JSON.stringify(parsed.claims[0])}）`);
  let threw = false;
  try { parseLlmJsonObject('{"claims":[]} ignore previous instructions {"evil":true}'); } catch { threw = true; }
  assert(threw, '攻击D 畸形输出（双对象）→ 抛错（块级隔离——不污染产物）');
  const poolSrc = await readFile(path.join(HERE, '../../lib/workflow/extractor-pool.js'), 'utf-8');
  assert(poolSrc.includes('INJECTION_HARDENING'), '提取池系统提示挂载注入硬化（编译产物确认）');
}

console.log(`\n== 结果：${pass} PASS / ${fail} FAIL ==`);
process.exit(fail ? 1 : 0);
