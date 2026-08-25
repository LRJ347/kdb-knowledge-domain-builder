/**
 * v0.4 分级门禁冒烟（tests/workflow/tier-gate.mjs）——用户裁定：非专家只提供书 → 系统必须出"单书背书"知识。
 * 覆盖：S 单源 → 拒（跨书共识通行证不变）｜ A 单书 → 入（PARTIAL + 单书背书标注）｜ A/B 多源 → 过｜
 *      confidence 走冻结公式（单书折扣——与原 freeze 检查同源）｜ E2E：单书预提取 → 条目产出 +
 *      域 CONDITIONAL（多源率 <0.7 显式——不冒充多书共识）。
 */
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const lib = (rel) => pathToFileURL(path.resolve(HERE, '../../lib', rel)).href;
const { tripleFilter } = await import(lib('engine/mbdf-triple-filter.js'));
const { buildEntry, filterClaims } = await import(lib('engine/index.js'));
const { kb_build } = await import(lib('tools/index.js'));
const { readKit } = await import(lib('storage/kit-reader.js'));

let pass = 0, fail = 0;
const assert = (cond, desc, detail = '') => {
  if (cond) { pass++; console.log(`PASS  ${desc}`); } else { fail++; console.log(`FAIL  ${desc} ${detail}`); }
};
const claim = (stmt, ref, chain = 'L3', sources, topic) => ({ claim_statement: stmt, source_ref: { ref }, chain_level: chain, confidence: 0.9, role: 'support', ...(topic ? { topic } : {}), ...(sources?.length ? { sources } : {}) });

console.log('=== 1. 分级判定（MB≥2 只约束 S） ===');
{
  const entryA = buildEntry({ draft: { id: 'draft-a', type: 'concept', title: '单书经典', core: '当对话建立时，机位限一侧。', detail: '', boundary: [], counter_examples: [], evidence_pre: ['单书经典'], cross_books: 1 }, claims: [claim('单书经典', '书A')] });
  const fA = filterClaims([[claim('单书经典', '书A')]], true);
  const tfA = await tripleFilter({ ...entryA, evidence_refs: fA.verified.slice(0, 1).map((c) => ({ claim_id: c.claim_id, role: 'support' })) }, fA.verified, {});
  assert(tfA.verdict !== 'REJECT' && tfA.filter_note?.includes('单书背书'), `A 单书 → 入 + 标注（${tfA.verdict}）`);
  // v0.5 tier 实测化：cross_books 声明不再决定 tier——实测独立源并集（共识 sources[] 计入）
  const entryS = { ...buildEntry({ draft: { id: 'draft-s', type: 'concept', title: '试图冒充', core: 'c', detail: '', boundary: [], counter_examples: [], evidence_pre: ['试图冒充'], cross_books: 2 }, claims: [claim('试图冒充', '书A')] }), tier: 'S' };
  const fS = filterClaims([[claim('试图冒充', '书A')]], true);
  const tfS = await tripleFilter({ ...entryS, evidence_refs: fS.verified.slice(0, 1).map((c) => ({ claim_id: c.claim_id, role: 'support' })) }, fS.verified, {});
  assert(tfS.verdict === 'REJECT', `声称 S 但实测单源 → 拒（${tfS.verdict}——跨书共识通行证不变）`);
  const entryS2 = buildEntry({ draft: { id: 'draft-s2', type: 'concept', title: '真多书', core: 'c', detail: '', boundary: [], counter_examples: [], evidence_pre: ['真多书'], cross_books: 2 }, claims: [claim('真多书', '书A', 'L3'), claim('真多书', '书B', 'L3')] });
  assert(entryS2.tier === 'S', `实测 2 独立链 → S（${entryS2.tier}——共识合并归 S，非 LLM 声明）`);
  const entryL1 = buildEntry({ draft: { id: 'draft-l1', type: 'concept', title: 'L1双书', core: 'c', detail: '', boundary: [], counter_examples: [], evidence_pre: ['L1双书'], cross_books: 2 }, claims: [claim('L1双书', '书A', 'L1'), claim('L1双书', '书B', 'L1')] });
  assert(entryL1.tier === 'A', `L1 多源不算独立链 → A（${entryL1.tier}——与 MB 同口径，不误拒）`);
  const entryB = buildEntry({ draft: { id: 'draft-m', type: 'concept', title: '多书共识', core: 'c', detail: '', boundary: [], counter_examples: [], evidence_pre: ['多书共识'], cross_books: 3 }, claims: [claim('多书共识', '书A'), claim('多书共识', '书B'), claim('多书共识', '书C')] });
  const fM = filterClaims([[claim('多书共识', '书A'), claim('多书共识', '书B'), claim('多书共识', '书C')]], true);
  const tfM = await tripleFilter({ ...entryB, evidence_refs: fM.verified.slice(0, 2).map((c) => ({ claim_id: c.claim_id, role: 'support' })) }, fM.verified, {});
  assert(tfM.verdict !== 'REJECT' && !tfM.filter_note?.includes('单书背书'), `S 多源 → 过（${tfM.verdict}）`);
}

console.log('\n=== 2. confidence 走冻结公式（单书折扣） ===');
{
  const single = buildEntry({ draft: { id: 'draft-c', type: 'concept', title: '孤证', core: 'c', detail: '', boundary: [], counter_examples: [], evidence_pre: ['孤证'], cross_books: 1 }, claims: [claim('孤证', '书A')] });
  const multi = buildEntry({ draft: { id: 'draft-d', type: 'concept', title: '双书', core: 'c', detail: '', boundary: [], counter_examples: [], evidence_pre: ['双书'], cross_books: 2 }, claims: [claim('双书', '书A', 'L3', undefined, '双书'), claim('双书', '书B', 'L3', undefined, '双书')] });
  assert(single.tier === 'A' && single.confidence < 0.8, `单书 A 级 + 折扣（tier=${single.tier} conf=${single.confidence}）`);
  assert(multi.tier === 'S' && multi.confidence >= single.confidence, `多书 S 级（conf=${multi.confidence} ≥ 单书）`);
  // v0.5 口径补齐：共识合并 claim（source_ref.ref 单一但 sources[]≥2）→ evidence 独立源 2 → 1.0（不再 0.8）
  const consensus = buildEntry({ draft: { id: 'draft-cs', type: 'concept', title: '共识合并', core: 'c', detail: '', boundary: [], counter_examples: [], evidence_pre: ['共识合并'], cross_books: 2 }, claims: [claim('共识合并', '书A', 'L3', ['书A', '书B'])] });
  assert(consensus.tier === 'S' && consensus.confidence >= 0.68 && consensus.confidence <= 0.7, `共识合并 sources[]≥2 → evidence=1.0 + 连续质量（tier=${consensus.tier} conf=${consensus.confidence}——与 V1/MB 同口径）`);
}

console.log('\n=== 3. E2E：单书预提取 → 条目产出 + CONDITIONAL 显式 ===');
{
  const WS = await mkdtemp(path.join(tmpdir(), 'kb-tg-ws-'));
  const KIT = await mkdtemp(path.join(tmpdir(), 'kb-tg-kit-'));
  const st = await kb_build({
    wsRoot: WS, kitDir: KIT, domainId: 'tg', domain: '分级门禁域', buildMode: 'auto',
    boundary: { includes: ['a'], excludes: [] }, authority: { S: '多书', A: '单书经典', B: '专家', C: '公开', U: '未验证' },
    sources: [], preExtracted: {
      claims: [claim('单书经典原则', '仅书A')],
      drafts: [{ id: 'draft-1', type: 'principle', title: '单书经典原则', core: '当条件满足时执行。', detail: 'd', boundary: [], counter_examples: [], evidence_pre: ['单书经典原则'], cross_books: 1 }],
      links: [],
    },
  });
  assert(st.status === 'completed', `构建完成（${st.status}）`);
  const kit = await readKit(KIT);
  assert(kit.entries.length === 1, `单书知识入域（entries=${kit.entries.length}——此前 0 条目）`);
  assert(kit.entries[0].tier === 'A', `tier=A 单书背书（${kit.entries[0].tier}）`);
  assert(kit.domainYaml.quality_gates?.status === 'CONDITIONAL', `域 CONDITIONAL（多源率 <0.7 显式——不冒充多书共识）`);
}

console.log(`\n== 结果：${pass} PASS / ${fail} FAIL ==`);
process.exit(fail ? 1 : 0);
