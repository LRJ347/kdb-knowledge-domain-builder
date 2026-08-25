/** v0.6 收口回归：confidence 连续化、来源平衡、原子写包、必需阶段 preflight。 */
import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const lib = (rel) => pathToFileURL(path.resolve(HERE, '../../lib', rel)).href;
const { confidenceComponents } = await import(lib('engine/kpi-calculator.js'));
const { writeKit } = await import(lib('storage/kit-writer.js'));
const { runBuild } = await import(lib('workflow/build-workflow.js'));

let pass = 0, fail = 0;
const assert = (condition, message) => {
  if (condition) { pass++; console.log(`PASS ${message}`); }
  else { fail++; console.log(`FAIL ${message}`); }
};

const claim = (id, source, confidence) => ({
  claim_id: id, claim_statement: id, source_ref: { ref: source }, chain_level: 'L3',
  current_confidence: confidence, confidence_history: [], status: 'verified',
  verified_by: 'V-REF', date: '2026-01-01', tier_candidate: 'B',
});
const entry = (refs) => ({
  id: 'concept/confidence', type: 'concept', title: 'confidence', content: 'c', tier: 'A',
  source_books: [{ ref: 'book' }], evidence_refs: refs.map((claim_id) => ({ claim_id })),
  confidence: 0.5, lifecycle: { status: 'active' },
});

console.log('=== confidence ===');
{
  const low = [claim('c1', 'book-a', 0.5)];
  const high = [claim('c1', 'book-a', 1.0)];
  const a = confidenceComponents(entry(['c1']), low);
  const b = confidenceComponents(entry(['c1']), high);
  assert(a.claim_quality === 0.5 && b.claim_quality === 1, 'claim quality is clamped and exposed');
  assert(b.overall > a.overall && b.evidence > a.evidence, 'same tier is strictly monotonic');
  const duplicated = confidenceComponents(entry(['c1', 'c2']), [claim('c1', 'book-a', 0.5), claim('c2', 'book-a', 1.0)]);
  assert(duplicated.claim_quality === 0.75, 'same-source claims are source-balanced');
  const oppose = confidenceComponents({ ...entry(['c1']), evidence_refs: [{ claim_id: 'c1', role: 'oppose' }] }, high);
  assert(oppose.overall === 0.5, 'oppose evidence is not counted as positive support');
}

console.log('=== atomic write and entry map ===');
{
  const kit = await mkdtemp(path.join(tmpdir(), 'kb-hardening-kit-'));
  const base = {
    domainId: 'hardening', domain: 'hardening', version: '1.0.0', builderVersion: '0.6.0', verificationVersion: '1.1.7',
    boundary: { includes: ['x'], excludes: [] }, authority: { S: 'S', A: 'A', B: 'B', C: 'C', U: 'U' }, buildMode: 'auto',
    nextReviewDue: '2099-01-01T00:00:00.000Z', sandbox: { enabled: true, entry_count: 0, max_sandbox_age_days: 30 },
    entries: [{ id: 'concept/chinese-title', type: 'concept', title: '中文标题', content: 'c', tier: 'A', source_books: [{ ref: 'book' }], evidence_refs: [], confidence: 0.5, lifecycle: { status: 'active' } }],
    sandboxIds: new Set(), claims: [], edges: [], conflicts: [], gates: { traceability_rate: 1, tier_sa_ratio: 1, verification_pass_rate: 1, conflict_explicit_rate: 1, coverage_rate: 1, dangling_rate: 0, claim_multi_support_rate: 1, graph_health: { isolated_ratio: 0, dangling_edges: 0, cycles: 0 }, status: 'PASSED' },
    keywordIndex: {}, semanticManifest: {}, buildInfo: {},
  };
  await writeKit(kit, base);
  const map = JSON.parse(await readFile(path.join(kit, 'index', 'entry-map.json'), 'utf8'));
  const file = map.entries['concept/chinese-title'];
  assert(file?.includes('中文标题-') && file.endsWith('.json'), 'entry filename is readable and hashed');
  const filesBefore = await readdir(path.join(kit, 'entries', '_shared'));
  const bad = { ...base, entries: [{ ...base.entries[0], content: {} }] };
  bad.entries[0].content.self = bad.entries[0].content;
  let failed = false;
  try { await writeKit(kit, bad); } catch { failed = true; }
  const filesAfter = await readdir(path.join(kit, 'entries', '_shared'));
  assert(failed && JSON.stringify(filesAfter) === JSON.stringify(filesBefore), 'failed write preserves previous kit');
}

console.log('=== build preflight ===');
{
  const ws = await mkdtemp(path.join(tmpdir(), 'kb-hardening-ws-'));
  let failed = false;
  try { await runBuild({ wsRoot: ws, domainId: 'missing-runners', runners: {} }); } catch (e) { failed = /missing required stage runners/.test(e.message); }
  assert(failed, 'missing required runner fails before creating a build');
}

console.log(`== ${pass} PASS / ${fail} FAIL ==`);
process.exit(fail ? 1 : 0);
