/**
 * 整体 BUG 检查回归（tests/workflow/bug-hunt.mjs）——精细构建过程的防线。
 * 覆盖：P3 沙箱泄漏（byIdPre/图索引路径 seeds+walk 收紧——真实 BUG 修复验证）｜
 *      provenance.model 误标（preExtracted + 宿主 LLM 注入）｜ 空输入构建（0 claims/0 drafts 不挂不误杀）｜
 *      edge schema 校验接通（contradicts 缺 conflict_id → 门禁拦截）｜ deprecated 默认排除 + 显式放宽。
 */
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const lib = (rel) => pathToFileURL(path.resolve(HERE, '../../lib', rel)).href;
const { resolve } = await import(lib('runtime/query.js'));
const { buildKeywordIndex } = await import(lib('engine/index-builder.js'));
const { buildGraphIndex } = await import(lib('engine/graph-index.js'));
const { kb_build } = await import(lib('tools/index.js'));
const { installHostLlm } = await import(lib('adapters/host-llm-client.js'));
const { readKit } = await import(lib('storage/kit-reader.js'));
const { kitValidate } = await import(lib('engine/kit-validate.js'));

let pass = 0, fail = 0;
const assert = (cond, desc, detail = '') => {
  if (cond) { pass++; console.log(`PASS  ${desc}`); } else { fail++; console.log(`FAIL  ${desc} ${detail}`); }
};
const mkEntry = (id, title, tier = 'S', extra = {}) => ({
  id, type: 'concept', title, content: `${title}的内容当条件满足时执行断言动作保持边界不变式`, tier,
  source_books: [{ ref: '书A' }, { ref: '书B' }], evidence_refs: [{ claim_id: 'ledger:k1' }], confidence: 0.9,
  lifecycle: { status: 'active' }, ...extra,
});

console.log('=== 1. P3 沙箱泄漏（byIdPre/图索引路径） ===');
{
  const active = mkEntry('concept/active', '主线知识');
  const sandbox = mkEntry('concept/leak', '沙箱知识', 'U', { lifecycle: { status: 'active' } });
  const sandboxNeighbor = mkEntry('concept/nb', '邻居知识', 'U', { lifecycle: { status: 'active' } });
  const entries = [active, sandbox, sandboxNeighbor];
  const edges = [
    { from: 'concept/active', to: 'concept/leak', type: 'uses' },
    { from: 'concept/leak', to: 'concept/nb', type: 'uses' },
  ];
  const index = buildKeywordIndex(entries);
  const graph = buildGraphIndex(edges);
  const byId = new Map(entries.map((e) => [e.id, e]));
  const sandboxIds = new Set(['concept/leak', 'concept/nb']);
  // seeds 含沙箱词（keyword 索引命中）→ 必须被过滤
  const r1 = resolve(entries, edges, index, '沙箱知识', { depth: 3, tier_floor: 'U' }, sandboxIds, graph, byId);
  assert(r1.hits.every((h) => !sandboxIds.has(h.entry.id)), `种子命中沙箱 → 过滤（hits=${JSON.stringify(r1.hits.map((h) => h.entry.id))}）`);
  // 边可达沙箱邻居 → 不展开
  const r2 = resolve(entries, edges, index, '主线知识', { depth: 3, tier_floor: 'U' }, sandboxIds, graph, byId);
  assert(!r2.hits.some((h) => sandboxIds.has(h.entry.id)), `walk 邻居沙箱 → 不展开（hits=${JSON.stringify(r2.hits.map((h) => h.entry.id))}）`);
  assert(r2.hits.some((h) => h.entry.id === 'concept/active'), '活动条目正常命中');
  // 显式 include_sandbox → 放宽（P3 语义）
  const r3 = resolve(entries, edges, index, '主线知识', { depth: 3, tier_floor: 'U', include_sandbox: true }, sandboxIds, graph, byId);
  assert(r3.hits.some((h) => sandboxIds.has(h.entry.id)), 'include_sandbox=true 显式放宽');
}

console.log('\n=== 2. provenance.model 误标（preExtracted 不注入宿主 LLM） ===');
{
  installHostLlm({ llm: { stream: () => (async function* () { yield { type: 'text-delta', text: JSON.stringify({ verdict: 'agree', reason: 'ok' }) }; })() } }, {});
  const WS = await mkdtemp(path.join(tmpdir(), 'kb-bh-ws-'));
  const KIT = await mkdtemp(path.join(tmpdir(), 'kb-bh-kit-'));
  const st = await kb_build({
    wsRoot: WS, kitDir: KIT, domainId: 'bh', domain: 'BH域', buildMode: 'auto',
    boundary: { includes: ['a'], excludes: [] }, authority: { S: 's', A: 'a', B: 'b', C: 'c', U: 'u' },
    sources: [{ id: 's', type: 'book', path: 'x', critical: true }],
    preExtracted: {
      claims: [{ claim_statement: '规则', source_ref: { ref: '书A' }, chain_level: 'L3', confidence: 0.8, role: 'support' }, { claim_statement: '规则独立', source_ref: { ref: '书B' }, chain_level: 'L3', confidence: 0.8, role: 'support' }],
      drafts: [{ id: 'draft-1', type: 'concept', title: '规则', core: '当条件满足时执行。', detail: 'd', boundary: [], counter_examples: [], evidence_pre: ['规则'], cross_books: 2 }],
      links: [],
    },
  });
  assert(st.status === 'completed', '宿主已装 + preExtracted 构建完成');
  const kit = await readKit(KIT);
  assert(kit.entries[0]?.provenance?.birth.model === 'pre-extracted', `model 标记正确（got ${kit.entries[0]?.provenance?.birth.model}）`);
}

console.log('\n=== 3. 空输入构建（0 claims/0 drafts） ===');
{
  const WS = await mkdtemp(path.join(tmpdir(), 'kb-empty-ws-'));
  const KIT = await mkdtemp(path.join(tmpdir(), 'kb-empty-kit-'));
  const st = await kb_build({
    wsRoot: WS, kitDir: KIT, domainId: 'empty', domain: '空域', buildMode: 'auto',
    boundary: { includes: ['a'], excludes: [] }, authority: { S: 's', A: 'a', B: 'b', C: 'c', U: 'u' },
    sources: [], preExtracted: { claims: [], drafts: [], links: [] },
  });
  assert(st.status === 'completed', `空输入构建完成（${st.status}）`);
  const kit = await readKit(KIT);
  assert(kit.entries.length === 0, '0 条目（诚实空包而非异常）');
  assert(kit.domainYaml.quality_gates?.status === 'CONDITIONAL', '空包门禁 CONDITIONAL（不冒充 PASSED）');
}

console.log('\n=== 4. edge schema 校验接通（contradicts 缺 conflict_id → 门禁拦截） ===');
{
  const baseAsm = {
    domainId: 'edge', domain: '边域', version: '1.0.0', builderVersion: '0.6.0', verificationVersion: '1.1.7',
    boundary: { includes: ['a'], excludes: [] }, authority: { S: 's', A: 'a', B: 'b', C: 'c', U: 'u' },
    buildMode: 'auto', nextReviewDue: new Date().toISOString(), sandbox: { enabled: true, entry_count: 0, max_sandbox_age_days: 30 },
    entries: [], sandboxIds: new Set(), claims: [], conflicts: [],
    gates: { traceability_rate: 1, tier_sa_ratio: 0.6, verification_pass_rate: 1, conflict_explicit_rate: 1, coverage_rate: 1, dangling_rate: 0, claim_multi_support_rate: 0.7, graph_health: { isolated_ratio: 0, dangling_edges: 0, cycles: 0 }, status: 'CONDITIONAL' },
    keywordIndex: { format: 'inverted', updated_at: 'now', entries: {} }, semanticManifest: {}, buildInfo: {},
  };
  const bad = await kitValidate({ ...baseAsm, edges: [{ from: 'concept/x', to: 'concept/y', type: 'contradicts' }] });
  assert(bad.ok === false, 'contradicts 缺 conflict_id → 门禁拦截');
  const good = await kitValidate({ ...baseAsm, edges: [{ from: 'concept/x', to: 'concept/y', type: 'uses' }] });
  assert(good.ok === true, 'uses 边通过（edge schema 接通）');
}

console.log('\n=== 5. deprecated 默认排除 + 显式放宽 ===');
{
  const act = mkEntry('concept/act', '现行知识');
  const dep = mkEntry('concept/dep', '废弃知识', 'A', { lifecycle: { status: 'deprecated' } });
  const entries = [act, dep];
  const index = buildKeywordIndex(entries);
  const graph = buildGraphIndex([]);
  const byId = new Map(entries.map((e) => [e.id, e]));
  const r = resolve(entries, [], index, '废弃知识', { depth: 2 }, new Set(), graph, byId);
  assert(!r.hits.some((h) => h.entry.id === 'concept/dep'), 'deprecated 默认排除');
  const r2 = resolve(entries, [], index, '废弃知识', { depth: 2, include_deprecated: true }, new Set(), graph, byId);
  assert(r2.hits.some((h) => h.entry.id === 'concept/dep'), 'include_deprecated 显式放宽');
}

console.log('\n=== 6. 审查修复回归（Kimi 指出的真实项） ===');
{
  // 6.1 confidence 冻结检查与 TIER_MULTIPLIER 对齐（用 confidenceComponents——唯一公式）
  const { runBench } = await import(lib('engine/benchmark.js'));
  const { buildKeywordIndex } = await import(lib('engine/index-builder.js'));
  const claimsB = [{ claim_id: 'k1', claim_statement: 's', source_ref: { ref: '书A' }, chain_level: 'L3', tier_candidate: 'A' }, { claim_id: 'k2', claim_statement: 's2', source_ref: { ref: '书B' }, chain_level: 'L3', tier_candidate: 'B' }];
  const entryB = { id: 'principle/p', type: 'principle', title: 'P', content: '当条件满足时执行。', tier: 'A', source_books: [{ ref: '书A' }], evidence_refs: [{ claim_id: 'k1' }, { claim_id: 'k2' }], confidence: 0.775, lifecycle: { status: 'active' } };
  const bench = runBench([entryB], claimsB, [], buildKeywordIndex([entryB]), { domain_id: 'b', version: '1.0.0', quality_gates: { firewall_verdict: 'PASS', source_entropy: 1 }, stats: { conflicts: 0 } }, new Set());
  assert(bench.categories.consistency.detail.confidence_freeze_rate === 1, `冻结检查对齐 TIER_MULTIPLIER（通过率 ${bench.categories.consistency.detail.confidence_freeze_rate}——A 0.85×双源 1.0=0.85±0.05? 按公式重算=0.72 冻结公式近似）`);
}
{
  // 6.2 多对象仲裁输出：优先含 verdict 的对象
  const { createHostArbiter } = await import(lib('adapters/host-llm-client.js'));
  const fake = { llm: { stream: () => (async function* () { yield { type: 'text-delta', text: '说明文字 {@note:...} 然后 {"verdict":"disagree","reason":"存疑"}' }; })() } };
  const arb = createHostArbiter(fake, {});
  const r = await arb.arbitrate({ kind: 'entry', ref: 'x', primary_verdict: 'conditional', evidence: 'e', payload: {} });
  assert(r.verdict === 'disagree', `多对象仲裁选中 verdict 对象（got ${r.verdict}）`);
}
{
  // 6.3 CLI 缺必填参数：友好退出（exit 2 + 明确信息），不把 undefined 传进工具
  const { spawnSync } = await import('node:child_process');
  const cliPath = path.resolve(HERE, '../../lib/cli/index.js');
  const r = spawnSync(process.execPath, [cliPath, 'verify'], { encoding: 'utf-8' });
  assert(r.status === 2 && r.stderr.includes('缺少参数'), `CLI 缺参友好退出（exit=${r.status}，${r.stderr.trim().slice(0, 40)}）`);
}
{
  // 6.4 YAML 列表语法显式报错
  const { parseCostBudgetYaml } = await import(lib('engine/cost-budget.js'));
  let threw = '';
  try { parseCostBudgetYaml('workers:\n  - 1\n  - 2\n'); } catch (e) { threw = e.message; }
  assert(threw.includes('仅支持两级标量'), `YAML 列表显式报错（${threw.slice(0, 40)}）`);
}

console.log('\n=== 7. LLM 提取路径数据流（fake 宿主——真实管线分支） ===');
{
  // 断层修复回归：提取池 claims 必须流入 claim-filter（此前只读 input.preExtracted → LLM 路径全拒）
  const { installHostLlm } = await import(lib('adapters/host-llm-client.js'));
  const fakeCtx = { llm: { stream: (opts) => (async function* () {
    // 分支：提取（book 内容用户消息）返回提取 JSON；仲裁（含 primary_verdict）返回 verdict
    const isArbiter = JSON.stringify(opts.messages ?? '').includes('primary_verdict');
    yield { type: 'text-delta', text: isArbiter
      ? JSON.stringify({ verdict: 'agree', reason: 'ok' })
      : JSON.stringify({ claims: [{ claim_statement: '轴线规则', source_ref: { ref: '书A' }, chain_level: 'L3', confidence: 0.9, role: 'support' }, { claim_statement: '轴线规则独立', source_ref: { ref: '书B' }, chain_level: 'L3', confidence: 0.9, role: 'support' }], entry_drafts: [{ id: 'draft-1', type: 'concept', title: '轴线规则', core: '当对话建立时，机位限一侧。', detail: 'd', boundary: [], counter_examples: [], evidence_pre: ['轴线规则', '轴线规则独立'], cross_books: 2 }] }) };
    yield { type: 'finish', reason: { kind: 'stop' } };
  })() } };
  installHostLlm(fakeCtx, {});
  const WS = await mkdtemp(path.join(tmpdir(), 'kb-flow-ws-'));
  const KIT = await mkdtemp(path.join(tmpdir(), 'kb-flow-kit-'));
  const srcFile = path.join(WS, 'src.txt');
  await (await import('node:fs/promises')).writeFile(srcFile, '源文本 30 字', 'utf-8');
  const st = await kb_build({
    wsRoot: WS, kitDir: KIT, domainId: 'flow', domain: '流域', buildMode: 'auto',
    boundary: { includes: ['a'], excludes: [] }, authority: { S: 's', A: 'a', B: 'b', C: 'c', U: 'u' },
    sources: [{ id: 's', type: 'book', path: srcFile, critical: true }],
  });
  assert(st.status === 'completed', `LLM 路径构建完成（${st.status}）`);
  const kit = await readKit(KIT);
  assert(kit.entries.length >= 1, `claims 流入 claim-filter → 条目产出（entries=${kit.entries.length}）`);
}

console.log(`\n== 结果：${pass} PASS / ${fail} FAIL ==`);
process.exit(fail ? 1 : 0);
