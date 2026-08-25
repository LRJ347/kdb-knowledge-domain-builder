/**
 * M4 冒烟：知识缺口发现 / 演进建议 / ledger 归档（tests/workflow/m4-gap-evolve-archive.mjs）
 * + CLI 冒烟（tests/cli/cli.smoke.mjs 单独跑）。
 */
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const lib = (rel) => pathToFileURL(path.resolve(HERE, '../../lib', rel)).href;
const KIT = path.resolve(HERE, '../smoke/photography/out');

const { kb_gaps, kb_evolve, kb_archive } = await import(lib('tools/index.js'));
const { discoverGaps } = await import(lib('engine/gap-discovery.js'));
const { adviseEvolution } = await import(lib('engine/evolution-advisor.js'));
const { readConflictsDir } = await import(lib('storage/conflicts.js'));
const { readKit } = await import(lib('storage/kit-reader.js'));

let pass = 0, fail = 0;
const assert = (cond, desc, detail = '') => {
  if (cond) { pass++; console.log(`PASS  ${desc}`); } else { fail++; console.log(`FAIL  ${desc} ${detail}`); }
};

console.log('=== 1. 知识缺口发现 ===');
const gaps = JSON.parse(await kb_gaps({ kitDir: KIT }));
assert(Array.isArray(gaps.gaps.subdomain_gaps) && Array.isArray(gaps.gaps.query_gaps), '三类缺口结构返回');
assert(gaps.gaps.multi_source_gaps.length === 1 && gaps.gaps.multi_source_gaps[0].entry_id === 'principle/low-angle-authority',
  '检出单源缺口（low-angle-authority 独立源 <2）', JSON.stringify(gaps.gaps.multi_source_gaps));
const gaps2 = discoverGaps(
  [{ id: 'principle/x', type: 'principle', title: 'x', content: 'x', tier: 'B', source_books: [], evidence_refs: [], confidence: 0.5, lifecycle: { status: 'active' }, subdomain: '无覆盖子域' }],
  [], ['景别体系', '构图法则', '视听语法'], new Set(),
  { knowledge_gaps: [{ query_text: '黑泽明调度', exposures: 4, hit_rate: 0.1, note: '' }] },
);
assert(gaps2.subdomain_gaps.length === 3, '覆盖缺口：3 个子域无 S/A 支撑', JSON.stringify(gaps2.subdomain_gaps));
const totalGaps = gaps2.subdomain_gaps.length + gaps2.query_gaps.length + gaps2.multi_source_gaps.length;
assert(totalGaps >= 4, `缺口总量正确（${totalGaps}）`);

console.log('\n=== 2. 演进建议（evolve 全动作覆盖） ===');
const evolve1 = JSON.parse(await kb_evolve({ kitDir: KIT }));
const actions = new Set(evolve1.suggestions.map((s) => s.action));
assert(evolve1.suggestions.length > 0, `建议非空（${evolve1.suggestions.length} 条）`);
assert(evolve1.summary && typeof evolve1.summary === 'object', 'summary 统计输出');
// 构造含全部动作的输入（用 advisor 直测）
const suggestions = adviseEvolution({
  entries: [], claims: [{ claim_id: 'ledger:r1', claim_statement: 'x', source_ref: { ref: 'x' }, chain_level: 'L1', confidence_history: [{ stage: 'extract', value: 0.3, at: 'now' }], current_confidence: 0.3, status: 'rejected', date: 'now' }],
  freshness: { domain_score: 0.4, degraded_entries: [{ id: 'data/old', age_days: 300, score: 0.02 }], gate_risk: true },
  conflicts: [{ conflict_id: 'cf-x', type: 'contradiction', parties: ['a', 'b'], description: 'd', status: 'pending', detected_at: '2026-08-01T00:00:00Z', detected_by: 'auto', history: [] }],
  supersedesCandidates: [{ from: 'p/old', to: 'p/new', date: '2026-08-01', reason: 'sim' }],
});
const allActions = new Set(suggestions.map((s) => s.action));
assert(allActions.has('refresh') && allActions.has('resolve') && allActions.has('replace') && allActions.has('withdraw'), `五类动作可得（${[...allActions].join(',')}）`);
assert(suggestions.some((s) => s.action === 'resolve' && s.urgency === 1), 'pending 冲突超 7 天 → 紧急');

console.log('\n=== 3. ledger 归档压缩 ===');
const kit = await readKit(KIT);
const oldClaim = { ...kit.claims[0], claim_id: 'ledger:archive-test', date: '2025-01-01T00:00:00Z' };
const { writeFile, appendFile } = await import('node:fs/promises');
await appendFile(path.join(KIT, 'ledger', 'claims.jsonl'), JSON.stringify(oldClaim) + '\n', 'utf-8');
const result = JSON.parse(await kb_archive({ kitDir: KIT, cutDays: 90 }));
assert(result.archived >= 1, `归档移动 ≥1 行（archived=${result.archived}）`);
const index = JSON.parse(await readFile(path.join(KIT, 'ledger', 'ledger-index.json'), 'utf-8'));
assert(index.entries['ledger:archive-test'].file.startsWith('archive/'), '索引指向归档文件');
const archiveFiles = await readdir(path.join(KIT, 'ledger', 'archive'));
assert(archiveFiles.some((f) => f.endsWith('.jsonl.gz')), '压缩归档存在（.jsonl.gz）');
// 幂等：再次归档无旧行
const result2 = JSON.parse(await kb_archive({ kitDir: KIT, cutDays: 90 }));
assert(result2.archived === 0, '幂等：二次归档 0 移动');

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
