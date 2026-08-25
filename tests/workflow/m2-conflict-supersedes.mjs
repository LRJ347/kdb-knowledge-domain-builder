/**
 * M2 冒烟：冲突五态工作流 + supersedes suggested 检测 + explain 轨迹（tests/workflow/m2-conflict-supersedes.mjs）
 * 输入：M1 seed 产物（tests/smoke/photography/out/ 已有 pending 冲突 cf-20260822-001）。
 * 覆盖：review→resolve 全链 / 非法转移拒绝 / accept(multiple_valid) / mark_superseded 边写入 /
 *       withdrawn→stale / supersedes 候选（suggested 非正式边）/ explain_trace 语义层级。
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const lib = (rel) => pathToFileURL(path.resolve(HERE, '../../lib', rel)).href;
const { kb_conflict_act } = await import(lib('tools/index.js'));
const { detectSupersedesCandidates } = await import(lib('engine/supersedes-detector.js'));
const { applyTransition, canTransition, withResolution, checkClaimWithdrawn } = await import(lib('engine/conflict-workflow.js'));
const { readKit } = await import(lib('storage/kit-reader.js'));
const { resolve } = await import(lib('runtime/query.js'));
const { readConflictsDir } = await import(lib('storage/conflicts.js'));

const KIT = path.resolve(HERE, '../smoke/photography/out');

let pass = 0, fail = 0;
const assert = (cond, desc, detail = '') => {
  if (cond) { pass++; console.log(`PASS  ${desc}`); } else { fail++; console.log(`FAIL  ${desc} ${detail}`); }
};

console.log('=== 1. 冲突五态状态机（纯函数） ===');
const rec0 = { conflict_id: 'cf-001', type: 'contradiction', parties: ['a', 'b'], description: 'd', status: 'pending', detected_at: '2026-08-22T08:00:00Z', detected_by: 'auto', history: [] };
assert(canTransition('pending', 'review') === 'under_review', 'pending→under_review 合法');
assert(canTransition('pending', 'resolve') === null, 'pending→resolve 非法（须先 review）');
assert(canTransition('resolved', 'review') === null, '终态不可变');
let rec1 = applyTransition(rec0, 'review', 'human:001');
assert(rec1.status === 'under_review' && rec1.history.length >= 1, 'review 后状态+审计链');
let rec2 = applyTransition(rec1, 'accept', 'human:001');
rec2 = withResolution(rec2, { strategy: 'multiple_valid', winner: [], rationale: '双方并存', resolved_by: 'human:001', resolved_at: new Date().toISOString() });
assert(rec2.status === 'accepted' && Array.isArray(rec2.resolution.winner), 'accepted + multiple_valid 空数组 winner');
let rejected = false;
try { withResolution(rec2, { strategy: 'multiple_valid', winner: [], rationale: 'r', resolved_by: 'x', resolved_at: 'now' }); } catch { rejected = true; }
assert(rejected, '重复 resolution 写入被拒（终态）');

console.log('\n=== 2. withdrawn → 自动 stale（§11.9） ===');
const claimsMap = new Map([['ledger:p-x', { lifecycle: 'withdrawn' }]]);
const entriesMap = new Map([['principle/a', { evidence_refs: [{ claim_id: 'ledger:p-x' }] }]]);
const staleRec = checkClaimWithdrawn({ ...rec0, parties: ['principle/a'] }, claimsMap, entriesMap);
assert(staleRec.status === 'stale', 'party 引用 withdrawn claim → 自动 stale');

console.log('\n=== 3. supersedes suggested 自动检测（candidate ≠ 正式边） ===');
const { entries, edges, sandboxIds } = await readKit(KIT);
const candidates = detectSupersedesCandidates(entries, edges);
assert(Array.isArray(candidates), '返回候选数组');
console.log(`      候选数: ${candidates.length} ${candidates[0] ? `（${candidates[0].from} → ${candidates[0].to}）` : ''}`);
// 正用例：构造"旧被新替代"对（同 tags + 高相似 + 时间先后）→ 检测器必须能检出
const pairEntries = [
  { id: 'principle/old-device-flow', type: 'principle', title: '旧式测光流程', content: '先测高光再测阴影，然后以中间值曝光，适用于胶卷时代，流程稳定', tier: 'A', tags: ['测光'], subdomain: '测光', created_at: '2020-01-01T00:00:00Z' },
  { id: 'principle/new-device-flow', type: 'principle', title: '新式测光流程', content: '先测高光再测阴影，然后以中间值曝光，适用于数字化设备，流程稳定', tier: 'A', tags: ['测光'], subdomain: '测光', created_at: '2025-01-01T00:00:00Z' },
];
const pairSeeds = detectSupersedesCandidates(pairEntries, []);
assert(pairSeeds.length === 1 && pairSeeds[0].from === 'principle/old-device-flow' && pairSeeds[0].to === 'principle/new-device-flow',
  '检测器检出 suggested 候选（旧→新）', JSON.stringify(pairSeeds));
// 反向（新→旧）不得检出
const reverseSeeds = detectSupersedesCandidates([pairEntries[1], pairEntries[0]], []);
assert(reverseSeeds.length === 0, '时间反向不误报（新→旧不生成候选）');
// 人工确认通道：mark_superseded 写入正式边
if (candidates[0]) {
  const edgeFile = path.join(KIT, 'graph', 'edges', 'supersedes.jsonl');
  const before = (await readFile(edgeFile, 'utf-8')).trim().length;
  const r = await kb_conflict_act({ kitDir: KIT, action: 'mark_superseded', by: 'human:001', supersedes: { from: candidates[0].from, to: candidates[0].to } });
  const after = (await readFile(edgeFile, 'utf-8')).trim().length;
  assert(after > before, 'mark_superseded 写入 supersedes.jsonl（追加不覆盖 §11.3）');
} else {
  // 无候选时补一个合成验证
  const r = await kb_conflict_act({ kitDir: KIT, action: 'mark_superseded', by: 'human:001', supersedes: { from: 'principle/low-angle-authority', to: 'principle/angle-relative' } });
  assert(r.includes('ok'), 'mark_superseded 工作（合成边）');
}

console.log('\n=== 4. 冲突工作流端到端（kit 落盘） ===');
const reg = await readConflictsDir(KIT);
const cid = reg.registry[0]?.conflict_id;
assert(cid ? true : false, `registry 有冲突（${cid}）`, '无冲突记录');
if (cid && reg.records.get(cid)?.status === 'pending') {
  const r1 = await kb_conflict_act({ kitDir: KIT, conflict_id: cid, action: 'review', by: 'human:001' });
  const r2 = await kb_conflict_act({
    kitDir: KIT, conflict_id: cid, action: 'resolve', by: 'human:001',
    resolution: { strategy: 'contextual', winner: 'principle/angle-relative', rationale: '角度语义由故事决定；详见 ledger:p-015' },
  });
  const after = await readConflictsDir(KIT);
  assert(after.records.get(cid)?.status === 'resolved', 'pending→review→resolve 全链落盘');
  assert(!!after.records.get(cid)?.resolution?.rationale, 'resolution 落盘且带证据依据');
}

console.log('\n=== 5. explain_trace 语义层级（M2 完善） ===');
const { keywordIndex } = await readKit(KIT);
const r5 = resolve(entries, edges, keywordIndex, '轴线', { explain: true, tier_floor: 'B' }, sandboxIds);
const trace = r5.explain_trace ?? [];
assert(trace.length > 0, `explain_trace 非空（${trace.length} 节点）`);
const types = trace.map((t) => t.type);
const order = { concept: 0, principle: 1, framework: 1, case: 2, term: 2, data: 2 };
const sorted = [...types].sort((a, b) => (order[a] ?? 3) - (order[b] ?? 3));
assert(JSON.stringify(types) === JSON.stringify(sorted), `按语义层级排序（${types.join(',')}）`);
assert(trace.every((t) => typeof t.tier === 'string' && typeof t.confidence === 'number'), '每节点带 tier+confidence');

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
