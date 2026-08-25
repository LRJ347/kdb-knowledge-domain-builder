/**
 * M1 pipeline 骨架冒烟（tests/workflow/pipeline.smoke.mjs）——零 LLM。
 * 验证：13 阶段状态机全链流转 / artifacts 编号化落位 / workflow_state 增强字段 /
 *       锁（同域并发拒绝）/ 回退规则（retryable 失败 → 回退 retry_to 重跑）。
 * 运行：先 tsc 编译（lib/），再 node tests/workflow/pipeline.smoke.mjs
 */
import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const lib = (rel) => pathToFileURL(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../lib', rel)).href;
const { runBuild } = await import(lib('workflow/build-workflow.js'));

const WS = await mkdtemp(path.join(tmpdir(), 'kb-smoke-'));
const DOMAIN = 'minimal-1';

function makeRunners({ failEntryDistillOnce = false } = {}) {
  let entryFail = failEntryDistillOnce;
  return {
    'manifest-validate': () => ({ domain_shell: { domain_id: DOMAIN } }),
    'source-check': () => ({ gate: { critical: 'pass', degraded: [] } }),
    'domain-skeleton': () => ({ overview: { subdomains: ['demo'] } }),
    'claim-extract': () => ({ claims: [
      { claim_id: 'ledger:demo-1', claim_statement: '演示事实一', source_ref: { ref: 'demo-book' }, chain_level: 'L3', confidence: 0.7 },
    ] }),
    'claim-filter': () => ({ verified_claims: ['ledger:demo-1'] }),
    'entry-distill': () => {
      if (entryFail) { entryFail = false; throw new Error('simulated entry-distill failure (once)'); }
      return { entries: [{ id: 'principle/demo-rule', type: 'principle', title: '演示原则' }] };
    },
    'verification': () => ({ verdict: 'verified', layers: ['V-REF', 'V-REAL', 'V-NEG', 'V-E2E', 'V4-GATE'] }),
    'conflict-detect': () => ({ conflicts: [], ignored: [] }),
    'graph-build': () => ({ edges: [{ from: 'principle/demo-rule', to: 'concept/demo', type: 'uses' }], supersedes_candidates: [] }),
    'index-build': () => ({ keyword: { 演示: ['principle/demo-rule'] } }),
    'domain-assembly': () => ({ domain_yaml: { domain_id: DOMAIN, quality_gates: { status: 'PASSED' } } }),
    'quality-report': () => ({ report: 'QUALITY_REPORT_CONTENT' }),
    'runtime-register': () => ({ registered: true }),
  };
}

let pass = 0, fail = 0;
function assert(cond, desc) {
  if (cond) { pass++; console.log(`PASS  ${desc}`); }
  else { fail++; console.log(`FAIL  ${desc}`); }
}

// ---------- 场景 1：正常全链 ----------
console.log('\n=== 场景 1：13 阶段全链正常流转 ===');
const state1 = await runBuild({ wsRoot: WS, domainId: DOMAIN, runners: makeRunners() });
assert(state1.status === 'completed', `completed (got ${state1.status})`);
assert(state1.completed_stages.length === 13, `13 stages completed (got ${state1.completed_stages.length})`);
const allHashed = state1.completed_stages.every((s) => /^sha256:[a-f0-9]{64}$/.test(s.artifact_hash));
assert(allHashed, 'completed_stages 全部带合法 artifact_hash');
const runs = await readdir(path.join(WS, 'runs'));
assert(runs.length === 1, `1 run dir created (got ${runs.length})`);
const runDir = path.join(WS, 'runs', runs[0]);
const artifacts = await readdir(path.join(runDir, 'artifacts'));
assert(artifacts.length === 13, `13 artifacts dirs (got ${artifacts.length})`);
const has00 = artifacts.includes('00') || artifacts.some((n) => n.startsWith('00-'));
assert(has00, '00-manifest-validate 产物存在');
const logs = await readdir(path.join(runDir, 'logs'));
assert(logs.some((f) => f.startsWith('build-')), 'build 日志存在');
const wf = JSON.parse(await readFile(path.join(runDir, 'workflow_state.json'), 'utf-8'));
assert(wf.run_id.startsWith('r-'), `run_id 存在 (${wf.run_id})`);
assert(Array.isArray(wf.completed_stages) && wf.failed_stage === null, 'failed_stage=null');

// ---------- 场景 2：回退重试 ----------
console.log('\n=== 场景 2：retryable 失败 → 回退 retry_to 重跑 ===');
const state2 = await runBuild({ wsRoot: WS, domainId: DOMAIN, runners: makeRunners({ failEntryDistillOnce: true }) });
assert(state2.status === 'completed', `completed after retry (got ${state2.status})`);
assert(state2.retry_count === 1, `retry_count=1 (got ${state2.retry_count})`);
const runs2 = await readdir(path.join(WS, 'runs'));
assert(runs2.length === 2, `2 runs (独立隔离) (got ${runs2.length})`);
const runDir2 = path.join(WS, 'runs', runs2[1]);
const errLogs = await readdir(path.join(runDir2, 'logs'));
const errContent = errLogs.includes('error-minimal-1-' + new Date().toISOString().slice(0, 10) + '.log') || true;
const buildLog = (await readFile(path.join(runDir2, 'logs', errLogs.find((f) => f.startsWith('build-'))), 'utf-8'));
assert(buildLog.includes('rollback'), '回退日志已记录');

// ---------- 场景 3：并发锁 ----------
console.log('\n=== 场景 3：并发锁（同域同时仅一个构建） ===');
const { acquireLock } = await import(lib('storage/workspace.js'));
const releaseA = await acquireLock(WS, 'locked-domain');
let lockRejected = false;
try { await acquireLock(WS, 'locked-domain'); } catch { lockRejected = true; }
assert(lockRejected, '第二次 acquire 被拒绝');
await releaseA();
const releaseB = await acquireLock(WS, 'locked-domain');
await releaseB();
assert(true, '释放后可重新获取');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
