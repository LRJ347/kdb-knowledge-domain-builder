/**
 * v0.5 语义主链接入冒烟（tests/workflow/semantic-mainline.mjs）
 * 覆盖：① resolve 语义种子融合（keyword 未命中的语义召回附加为种子）② SEMANTIC 路径分类+权重 0.6
 *       ③ 去重（语义命中已在 keyword 种子 → 不重复）④ tier_floor 保持（P5）
 */
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const lib = (rel) => pathToFileURL(path.resolve(HERE, '../../lib', rel)).href;
const { resolve } = await import(lib('runtime/query.js'));
const { buildKeywordIndex } = await import(lib('engine/index-builder.js'));

let pass = 0, fail = 0;
const assert = (cond, desc, detail = '') => {
  if (cond) { pass++; console.log(`PASS  ${desc}`); } else { fail++; console.log(`FAIL  ${desc} ${detail}`); }
};

const entries = [
  { id: 'concept/over-shoulder', type: 'concept', title: '过肩镜头', content: '从演员肩后拍摄另一角色，用于对话。', tier: 'A', source_books: [], evidence_refs: [{ claim_id: 'ledger:1', role: 'support' }], confidence: 0.6, lifecycle: { status: 'active' } },
  { id: 'concept/frame-width', type: 'concept', title: '画幅制式', content: '银幕宽高比制式。', tier: 'A', source_books: [], evidence_refs: [{ claim_id: 'ledger:2', role: 'support' }], confidence: 0.6, lifecycle: { status: 'active' } },
];
const edges = [];
const claims = [];
const index = buildKeywordIndex(entries);
const kw = index;
// 查询 '正反打'：keyword 不命中（词面无）；语义召回 '过肩镜头'
const keywordHits = []; // 模拟词面零命中
const semanticIds = ['concept/over-shoulder']; // 模拟 bge 语义召回

console.log('=== 1. 语义种子融合（keyword 零命中 → 语义召回进主链） ===');
{
  const r = resolve(entries, edges, kw, '正反打', { tier_floor: 'A' }, new Set(), undefined, undefined, semanticIds);
  assert(r.hits.some((h) => h.entry.id === 'concept/over-shoulder'), `语义召回条目入 hits（${r.hits.map((h) => h.entry.id).join(', ')}）`);
  const ps = r.path_scores?.find((s) => s.entry_id === 'concept/over-shoulder');
  assert(ps?.klass === 'SEMANTIC', `路径类 SEMANTIC（${ps?.klass}）`);
  assert(ps && ps.score > 0.2 && ps.score < 0.7, `权重区间（score=${ps?.score}——0.6×组件，低于 DIRECT/GRAPH 高于 FUZZY 序）`);
  assert(ps?.note?.includes('语义召回'), `note 语义标注（${ps?.note?.slice(0, 30)}…）`);
}

console.log('\n=== 2. 去重（语义命中已在 keyword 种子 → 不重复计入） ===');
{
  const kwSeeds = ['concept/over-shoulder'];
  const r = resolve(entries, edges, kw, '过肩镜头', { tier_floor: 'A' }, new Set(), undefined, undefined, ['concept/over-shoulder']);
  const ps = r.path_scores?.find((s) => s.entry_id === 'concept/over-shoulder');
  // keyword 种子命中（'过肩' 词面）→ DIRECT/FUZZY 而非 SEMANTIC
  assert(ps?.klass !== 'SEMANTIC', `keyword 命中优先（${ps?.klass}——语义不覆盖词面命中）`);
}

console.log('\n=== 3. P5 保持：tier_floor 过滤语义候选 ===');
{
  const r = resolve(entries, edges, kw, '正反打', { tier_floor: 'S' }, new Set(), undefined, undefined, ['concept/over-shoulder']);
  assert(r.hits.length === 0, `tier_floor=S 过滤语义候选（hits=0——语义不豁免门禁）`);
}

console.log(`\n== 结果：${pass} PASS / ${fail} FAIL ==`);
process.exit(fail ? 1 : 0);
