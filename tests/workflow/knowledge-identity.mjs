/**
 * v0.3 知识身份层冒烟（tests/workflow/knowledge-identity.mjs）——单知识域构建器主题
 * 覆盖：规范化（全角/大小写/标点/空白 → 同指纹）｜ kid 确定性与稳定性（跨 id/内容/版本不变）｜
 *      类型参与指纹｜ 域内重复身份（dupes）｜ 旧包按指纹重算命中 ｜ kb_identity 工具（find/dupes）｜
 *      kb_build 烧入 + kb_inspect 展示
 * 注意：跨域追踪不在本主题（多域联邦 = v0.4 路线）——本测试全部为单域操作。
 */
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const lib = (rel) => pathToFileURL(path.resolve(HERE, '../../lib', rel)).href;

const { normalizeCanonical, knowledgeFingerprint, knowledgeKid, attachIdentity, buildIdentityIndex, findDuplicateIdentities, scanEntriesForKid } = await import(lib('engine/knowledge-identity.js'));
const { kb_build, kb_identity, kb_inspect } = await import(lib('tools/index.js'));

let pass = 0, fail = 0;
const assert = (cond, desc, detail = '') => {
  if (cond) { pass++; console.log(`PASS  ${desc}`); } else { fail++; console.log(`FAIL  ${desc} ${detail}`); }
};
const entry = (id, type, title) => ({ id, type, title, content: '内容', tier: 'S', source_books: [{ ref: '书A' }], evidence_refs: [{ claim_id: 'ledger:k1' }], confidence: 0.9, lifecycle: { status: 'active' } });

console.log('=== 1. 规范化：异形同义 → 同指纹 ===');
assert(normalizeCanonical(' 镜头 设计 ') === normalizeCanonical('镜头设计'), '半角空格/首尾空白折叠');
assert(normalizeCanonical('镜头　设计') === normalizeCanonical('镜头 设计'), '全角空格（NFKC）→ 半角');
assert(normalizeCanonical('3 秒钩子!') === normalizeCanonical('3秒钩子'), '标点剥离');
assert(normalizeCanonical('Axis Line') === normalizeCanonical('axis-line'), '大小写/连字符');
assert(knowledgeFingerprint(entry('x', 'concept', '镜头 设计')) === knowledgeFingerprint(entry('y', 'concept', '镜头设计')), '同 type+异形标题 → 同指纹');

console.log('\n=== 2. kid 确定性与稳定性 ===');
{
  const a = entry('concept/axis-1', 'concept', '动作轴线');
  const b = entry('concept/axis-2', 'concept', '动作轴线');
  assert(a.id !== b.id && knowledgeKid(a) === knowledgeKid(b), 'id 不同 → kid 相同（身份与本地 id 解耦）');
  const c = { ...a, content: '内容完全改写', source_books: [{ ref: '书B' }], tier: 'A', lifecycle: { status: 'active' } };
  assert(knowledgeKid(a) === knowledgeKid(c), '内容/tier/来源演化 → kid 不变（版本换身份不换）');
  assert(knowledgeKid(a) === knowledgeKid({ ...a, id: 'concept/renamed' }), '重命名 id → kid 不变');
  assert(/^kid:[0-9a-f]{24}$/.test(knowledgeKid(a)), `kid 格式（got ${knowledgeKid(a)}）`);
  assert(knowledgeKid(entry('x', 'principle', '动作轴线')) !== knowledgeKid(a), 'type 参与指纹（principle vs concept）');
}

console.log('\n=== 3. attachIdentity + 域内重复身份 ===');
{
  const e1 = entry('concept/a', 'concept', '轴线原则');
  const e2 = entry('concept/b', 'concept', '轴线 原则'); // 同知识（异形标题）
  const e3 = entry('concept/c', 'concept', '轴线原则'); // 完全重复
  const attached = attachIdentity([e1, e2, e3]);
  assert(attached.every((e) => e.kid && e.fingerprint), 'attachIdentity 全部烧入');
  const idx = buildIdentityIndex(attached);
  const dupes = findDuplicateIdentities(attached);
  assert(dupes.length === 1 && dupes[0].entries.length === 3, `重复身份 1 组 3 条（got ${JSON.stringify(dupes.map((d) => d.entries.length))}）`);
  assert(dupes[0].kid === attached[0].kid, 'dupes.kid 一致');
  assert(!findDuplicateIdentities([e1, entry('d', 'concept', '其他'), entry('f', 'principle', '轴线原则')]).length, '不同 type/标题 → 无重复');
}

console.log('\n=== 4. 旧包（无 kid 字段）按指纹重算命中 ===');
{
  const legacy = entry('concept/legacy', 'concept', '旧知识');
  const fresh = attachIdentity([entry('concept/new', 'concept', '旧知识')])[0];
  const hits = scanEntriesForKid([legacy], fresh.kid);
  assert(hits.length === 1 && hits[0].stored_kid === false, `旧包重算命中（stored_kid=false）`);
  const hits2 = scanEntriesForKid([fresh], fresh.kid);
  assert(hits2[0].stored_kid === true, '新包直接命中（stored_kid=true）');
}

console.log('\n=== 5. kb_identity 工具：单域 find/dupes（真实构建） ===');
{
  const WS = await mkdtemp(path.join(tmpdir(), 'kb-id-ws-'));
  const KIT = await mkdtemp(path.join(tmpdir(), 'kb-id-kit-'));
  const base = {
    domainId: 'id-single', domain: '身份域', buildMode: 'auto',
    boundary: { includes: ['演示'], excludes: [] },
    authority: { S: '多书', A: '单书', B: '专家', C: '公开', U: '未验证' },
    sources: [{ id: 's', type: 'book', path: 'x', critical: true }],
    wsRoot: WS,
  };
  const preExtracted = {
    claims: [
      { claim_statement: '共同概念', source_ref: { ref: '书1' }, chain_level: 'L3', confidence: 0.8, role: 'support' },
      { claim_statement: '共同概念独立', source_ref: { ref: '书2' }, chain_level: 'L3', confidence: 0.8, role: 'support' },
    ],
    drafts: [{ id: 'draft-1', type: 'concept', title: '共同概念', core: '内容', detail: 'd', boundary: [], counter_examples: [], evidence_pre: ['共同概念'], cross_books: 2 }],
    links: [],
  };
  const state = await kb_build({ ...base, kitDir: KIT, preExtracted });
  assert(state.status === 'completed', `单域构建完成（got ${state.status}）`);

  const dupes = JSON.parse(await kb_identity({ kitDir: KIT, action: 'dupes' }));
  assert(dupes.domain_id === 'id-single' && dupes.dupes.length === 0, '单条域无重复身份');

  const targetKid = knowledgeKid(entry('x', 'concept', '共同概念'));
  const found = JSON.parse(await kb_identity({ kitDir: KIT, action: 'find', kid: targetKid }));
  assert(found.hits.length === 1 && found.hits[0].stored_kid === true, `find 命中 1 条（stored_kid=true，got ${JSON.stringify(found.hits)}）`);
  assert(found.total_entries >= 1, 'find 返回域条目总数');

  const inspect = JSON.parse(await kb_inspect({ kitDir: KIT, entryId: undefined }));
  assert(/^kid:[0-9a-f]{24}$/.test(inspect.entries[0].kid), `kb_inspect 展示 kid（got ${inspect.entries[0].kid}）`);
  assert(inspect.entries[0].kid === targetKid, 'kb_inspect kid == 引擎重算 kid（一致性）');
}

console.log(`\n== 结果：${pass} PASS / ${fail} FAIL ==`);
process.exit(fail ? 1 : 0);
