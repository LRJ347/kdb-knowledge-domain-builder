/**
 * v0.4 二批冒烟（tests/workflow/graph-transfer.mjs）
 * 覆盖：图索引正确性对齐（buildGraphIndex + resolve 复用 == 无索引逐次重建：hits/path/score 完全一致）
 *      迁移抗性评测（domain.yaml.benchmark.probes 声明 → kb_bench 第六类；换域表面仍命中原知识；
 *      无探针 → 类别缺席不拖总分）
 */
import { mkdtemp, writeFile, mkdir, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const lib = (rel) => pathToFileURL(path.resolve(HERE, '../../lib', rel)).href;

const { buildGraphIndex, hasGraphSupport } = await import(lib('engine/graph-index.js'));
const { resolve } = await import(lib('runtime/query.js'));
const { buildKeywordIndex } = await import(lib('engine/index-builder.js'));
const { getQueryContext, contextCacheStats } = await import(lib('engine/query-context.js'));
const { kb_build, kb_bench } = await import(lib('tools/index.js'));
const { readKit } = await import(lib('storage/kit-reader.js'));

let pass = 0, fail = 0;
const assert = (cond, desc, detail = '') => {
  if (cond) { pass++; console.log(`PASS  ${desc}`); } else { fail++; console.log(`FAIL  ${desc} ${detail}`); }
};

console.log('=== 1. 图索引正确性对齐（复用 == 重建，语义一致） ===');
{
  const entries = [
    { id: 'concept/a', type: 'concept', title: '镜头轴线', content: '当对话建立时机位限一侧。', tier: 'S', source_books: [{ ref: '书A' }], evidence_refs: [{ claim_id: 'ledger:k1' }], confidence: 0.9, lifecycle: { status: 'active' } },
    { id: 'principle/b', type: 'principle', title: '越轴规则', content: '越轴须先建立新轴线。', tier: 'A', source_books: [{ ref: '书A' }], evidence_refs: [{ claim_id: 'ledger:k2' }], confidence: 0.85, lifecycle: { status: 'active' } },
    { id: 'term/c', type: 'term', title: '三角机位', content: '主镜头兜底。', tier: 'B', source_books: [{ ref: '书A' }], evidence_refs: [{ claim_id: 'ledger:k3' }], confidence: 0.8, lifecycle: { status: 'active' } },
  ];
  const edges = [
    { from: 'concept/a', to: 'principle/b', type: 'uses' },
    { from: 'term/c', to: 'concept/a', type: 'belongs_to' },
    { from: 'principle/b', to: 'term/c', type: 'references' },
  ];
  const index = buildKeywordIndex(entries);
  const graphIdx = buildGraphIndex(edges);
  for (const q of ['镜头轴线', '越轴', '三角机位', '机位']) {
    const plain = resolve(entries, edges, index, q, { depth: 2 }, new Set());
    const cached = resolve(entries, edges, index, q, { depth: 2 }, new Set(), graphIdx);
    assert(JSON.stringify(plain.hits.map((h) => h.entry.id)) === JSON.stringify(cached.hits.map((h) => h.entry.id)), `对齐 hits（${q}）`);
    assert(JSON.stringify((plain.path_scores ?? []).map((s) => s.klass)) === JSON.stringify((cached.path_scores ?? []).map((s) => s.klass)), `对齐 path 分类（${q}）`);
  }
  assert(hasGraphSupport(graphIdx, 'concept/a') && !hasGraphSupport(graphIdx, 'ghost'), 'hasGraphSupport 判定');
  assert(graphIdx.adjacency.get('concept/a')?.length === 1 && graphIdx.reverseBelongsTo.get('concept/a')?.includes('term/c'), '索引结构（adjacency/reverse）');
}

console.log('\n=== 2. 迁移抗性评测（域声明探针 → 第六类） ===');
const WS = await mkdtemp(path.join(tmpdir(), 'kb-gt-ws-'));
const KIT1 = await mkdtemp(path.join(tmpdir(), 'kb-gt-kit1-'));
const preExtracted = {
  claims: [
    { claim_statement: '电影镜头设计中轴线原则', source_ref: { ref: '书A' }, chain_level: 'L3', confidence: 0.8, role: 'support' },
    { claim_statement: '电影镜头设计中轴线独立', source_ref: { ref: '书B' }, chain_level: 'L3', confidence: 0.8, role: 'support' },
  ],
  drafts: [{ id: 'draft-1', type: 'concept', title: '电影镜头设计轴线', core: '当对话建立时，机位限轴线一侧。', detail: 'd', boundary: [], counter_examples: [], evidence_pre: ['电影镜头设计中轴线'], cross_books: 2 }],
  links: [],
};
const base = {
  domainId: 'gt-demo', domain: '迁移域', buildMode: 'auto',
  boundary: { includes: ['演示'], excludes: [] },
  authority: { S: '多书', A: '单书', B: '专家', C: '公开', U: '未验证' },
  sources: [{ id: 's', type: 'book', path: 'x', critical: true }], wsRoot: WS,
};
{
  const st = await kb_build({ ...base, kitDir: KIT1, preExtracted });
  assert(st.status === 'completed', '构建完成');
  const kit = await readKit(KIT1);
  const entryId = kit.entries[0].id;
  // 迁移探针：换域表面（广告视频/游戏过场/短视频）→ 共核 镜头/设计/轴线 → 原知识应被检索
  const probes = [
    { query: '广告视频镜头设计轴线', expected: [entryId] },
    { query: '游戏过场镜头设计轴线', expected: [entryId] },
    { query: '短视频剪辑轴线', expected: [entryId] },
  ];
  // 方式1：kb_build 声明写入 domain.yaml.benchmark
  const WS2 = await mkdtemp(path.join(tmpdir(), 'kb-gt-ws2-'));
  const KIT2 = await mkdtemp(path.join(tmpdir(), 'kb-gt-kit2-'));
  await kb_build({ ...base, wsRoot: WS2, kitDir: KIT2, preExtracted, benchmark: { probes } });
  const report = JSON.parse(await kb_bench({ kitDir: KIT2 }));
  const tr = report.categories.transfer_robustness;
  assert(tr !== undefined, '有探针 → 第六类出现');
  assert(tr.detail.transfer_rate === 1 && tr.detail.probes === 3, `迁移命中率（${JSON.stringify(tr.detail.items)}）`);
  assert('transfer_robustness' in report.categories && report.overall.score > 0, '总分计入迁移类别');
  // 无探针 → 类别缺席
  const reportPlain = JSON.parse(await kb_bench({ kitDir: KIT1 }));
  assert(!('transfer_robustness' in reportPlain.categories), '无探针 → 类别缺席（不拖总分）');
}

console.log('\n=== 3. 查询上下文缓存 + 展开预算护栏（100k 分片工程化） ===');
{
  // 上下文 LRU：同一 kitDir 两次 → 复用同一 ctx（byId/graph 不重建）
  const KINDIR = await mkdtemp(path.join(tmpdir(), 'kb-ctx-'));
  await writeFile(path.join(KINDIR, 'domain.yaml'), JSON.stringify({ domain_id: 'ctx', version: '1.0.0' }), 'utf-8');
  const entries = [
    { id: 'concept/a', type: 'concept', title: '锚点', content: '内容', tier: 'S', source_books: [{ ref: '书A' }], evidence_refs: [{ claim_id: 'ledger:k1' }], confidence: 0.9, lifecycle: { status: 'active' } },
  ];
  const c1 = await getQueryContext(KINDIR, [], async () => entries);
  const c2 = await getQueryContext(KINDIR, [], async () => entries);
  assert(c1 === c2 && contextCacheStats().cached === 1, '上下文复用（同一 ctx 对象，LRU cached=1）');
  // 展开预算：星形图（根 → 500 叶子）+ max_expand=10 → warning
  const starEntries = [{ id: 'concept/root', type: 'concept', title: '枢纽', content: '内容', tier: 'S', source_books: [{ ref: '书A' }], evidence_refs: [{ claim_id: 'ledger:k1' }], confidence: 0.9, lifecycle: { status: 'active' } },
    ...Array.from({ length: 500 }, (_, i) => ({ id: `term/l${i}`, type: 'term', title: `叶子${i}`, content: '内容', tier: 'B', source_books: [{ ref: '书A' }], evidence_refs: [{ claim_id: 'ledger:k1' }], confidence: 0.8, lifecycle: { status: 'active' } }))];
  const starEdges = Array.from({ length: 500 }, (_, i) => ({ from: `term/l${i}`, to: 'concept/root', type: 'belongs_to' }));
  const starIndex = buildKeywordIndex(starEntries);
  const starGraph = buildGraphIndex(starEdges);
  const r = resolve(starEntries, starEdges, starIndex, '枢纽', { depth: 2, max_expand: 10 }, new Set(), starGraph);
  assert(r.warnings.some((w) => w.includes('展开达预算')), '展开预算护栏触发（星形图最坏 BFS 防护）');
}

console.log(`\n== 结果：${pass} PASS / ${fail} FAIL ==`);
process.exit(fail ? 1 : 0);
