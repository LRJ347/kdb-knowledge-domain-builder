/**
 * KDB scripts/bench-graph：图查询规模基准（v0.4 二批——先量后优化，已驱动 2 个真实修复）。
 * 已修复（本基准暴露）：
 *  - buildKeywordIndex O(N²)（共享 token bucket ids.includes 全表扫）→ Set 累积 —— 100k 从挂死 → ~1.5s
 *  - 每查询重建 byId/graph → query-context 复用 —— 100k 每查询 ~182ms → ~67ms（2.7x）
 * 输出：各规模 build 时间 + 旧路径/复用 per-query + 加速比。
 * 用法：node scripts/bench-graph.mjs [scale=100000]
 */
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const lib = (rel) => pathToFileURL(path.resolve(HERE, '../lib', rel)).href;
const { buildKeywordIndex } = await import(lib('engine/index-builder.js'));
const { buildQueryContext } = await import(lib('engine/query-context.js'));
const { resolve } = await import(lib('runtime/query.js'));

const SCALES = [1000, 10000, 100000].filter((n) => n <= Number(process.argv[2] ?? 100000));
const QUERIES = 5;
const round = (x) => Math.round(x * 10) / 10;

function makeKit(n) {
  const entries = [];
  const edges = [];
  for (let i = 0; i < n; i++) {
    entries.push({
      id: `concept/c${i}`, type: 'concept', title: `概念实体${i}`, content: `概念实体${i}的内容说明：当条件满足时执行断言动作，并保持边界不变式。这是第${i}条合成知识。`,
      tier: i % 3 === 0 ? 'S' : i % 3 === 1 ? 'A' : 'B',
      source_books: [{ ref: '书A' }, { ref: '书B' }],
      evidence_refs: [{ claim_id: `ledger:c${i}` }], confidence: 0.9, lifecycle: { status: 'active' },
    });
    if (i > 0) edges.push({ from: `concept/c${i - 1}`, to: `concept/c${i}`, type: 'uses' });
    if (i > 10 && i % 7 === 0) edges.push({ from: `concept/c${i}`, to: `concept/c${i - 5}`, type: 'belongs_to' });
    if (i > 20 && i % 11 === 0) edges.push({ from: `concept/c${i}`, to: `concept/c${i - 3}`, type: 'references' });
  }
  return { entries, edges };
}

console.log('scale | buildIdx | buildCtx | 旧路径/query | 上下文/query | speedup');
for (const n of SCALES) {
  const { entries, edges } = makeKit(n);
  let t = performance.now();
  const index = buildKeywordIndex(entries);
  const buildIdx = performance.now() - t;
  t = performance.now();
  const ctx = buildQueryContext(entries, edges);
  const buildCtx = performance.now() - t;
  const qs = [0, Math.floor(n / 5), Math.floor(n / 2), n - 1, n - 2].map((i) => `概念实体${i}`);
  const legacy = [];
  for (const q of qs) { const a = performance.now(); resolve(ctx.entries, edges, index, q, { depth: 2 }, new Set()); legacy.push(performance.now() - a); }
  const cached = [];
  for (const q of qs) { const a = performance.now(); resolve(ctx.entries, edges, index, q, { depth: 2 }, new Set(), ctx.graph, ctx.byId); cached.push(performance.now() - a); }
  const legacyAvg = legacy.reduce((a, b) => a + b, 0) / legacy.length;
  const cachedAvg = cached.reduce((a, b) => a + b, 0) / cached.length;
  console.log(`${n} | ${Math.round(buildIdx)}ms | ${Math.round(buildCtx)}ms | ${round(legacyAvg)}ms | ${round(cachedAvg)}ms | ${round(legacyAvg / Math.max(0.01, cachedAvg))}x`);
}
