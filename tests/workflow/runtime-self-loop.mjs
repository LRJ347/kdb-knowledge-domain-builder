/** 消费期自循环：runtime case → 回放 → 连续置信调制 → supersedes 自动晋升。 */
import { mkdtemp, cp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const lib = (rel) => pathToFileURL(path.join(ROOT, 'lib', rel)).href;
const { kb_feedback, kb_update } = await import(lib('tools/index.js'));

let pass = 0, fail = 0;
const assert = (ok, msg) => { if (ok) { pass++; console.log(`PASS  ${msg}`); } else { fail++; console.log(`FAIL  ${msg}`); } };

const src = path.join(HERE, '../smoke/photography/out');
const kit = await mkdtemp(path.join(tmpdir(), 'kdb-self-loop-'));
for (const sub of ['entries', 'ledger', 'graph', 'conflicts', 'index', 'meta']) await cp(path.join(src, sub), path.join(kit, sub), { recursive: true }).catch(() => {});
for (const file of ['domain.yaml', 'kit.manifest.json']) await cp(path.join(src, file), path.join(kit, file)).catch(() => {});

const feedbackDir = path.join(kit, 'feedback');
const traces = [1, 2].map((i) => ({
  trace_id: `t-loop-${i}`, timestamp: `2026-08-24T0${i}:00:00Z`, consumer_id: 'agent-v1',
  query: { text: '角度语义相对化' }, resolved_entries: ['principle/angle-relative'],
  runtime_case: { result: 'confirmed', target_entry_ids: ['principle/angle-relative-v2'], observed_outcome: '任务客观通过', evidence_ref: `eval:${i}` },
}));
const fb = JSON.parse(await kb_feedback({ feedbackDir, domainHint: 'photography', traces }));
assert(fb.runtime_cases_recorded === 2, '反馈自动提取并落盘 2 个 runtime case');

const claim = {
  claim_id: 'ledger:runtime-loop', claim_statement: '角度语义相对化运行时补充证据',
  source_ref: { ref: 'runtime-eval' }, chain_level: 'L3',
  confidence_history: [{ stage: 'extract', value: 0.9, at: '2026-08-24T00:00:00Z' }],
  current_confidence: 0.9, status: 'verified', tier_candidate: 'A', verified_by: 'V-REF', role: 'support', date: '2026-08-24T00:00:00Z',
};
const entry = {
  id: 'principle/angle-relative-v2', type: 'principle', title: '角度语义相对化',
  content: '根据叙事上下文判断角度的权力语义；运行时回放确认。', tier: 'A',
  source_books: [{ ref: 'runtime-eval' }], evidence_refs: [{ claim_id: claim.claim_id, role: 'support' }],
  confidence: 0.8, lifecycle: { status: 'active' }, tags: ['角度'], subdomain: '视听语法',
  created_at: '2026-08-24T00:00:00Z', semantic_invariants: ['角度语义'],
};
const update = JSON.parse(await kb_update({
  kitDir: kit, feedbackDir, newClaims: [claim], newEntries: [entry],
  newEdges: [{ from: 'framework/storyboard-flow', to: entry.id, type: 'uses' }],
}));
assert(update.ok, 'runtime replay 增量更新通过');
assert(update.runtime_cases?.cases >= 2, 'kb_update 读取 workspace runtime cases');
assert(update.supersedes_candidates?.some((c) => c.from === 'principle/angle-relative' && c.to === entry.id), '同 kid + 时间生成 supersedes 候选');
const saved = JSON.parse(await readFile(path.join(kit, 'meta', 'supersedes-candidates.json'), 'utf8'));
assert(saved.auto_promoted?.some((e) => e.to === entry.id), '两次客观成功后自动晋升正式 supersedes');

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
