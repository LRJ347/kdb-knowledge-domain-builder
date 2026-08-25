/**
 * v0.3 双模型仲裁冒烟（tests/workflow/arbitration.mjs）
 * 覆盖：runArbitration 单元（agree→kept / disagree conservative→contested / primary-wins→kept /
 *      仲裁抛错→contested（失败不放行））｜ 管线集成：arbiter disagree → 条目不入验证集（conservative）；
 *      arbiter agree → 全量入集；无 arbiter = 特性中性（基线）。
 */
import { mkdtemp, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const lib = (rel) => pathToFileURL(path.resolve(HERE, '../../lib', rel)).href;

const { runArbitration } = await import(lib('engine/arbitration.js'));
const { kb_build } = await import(lib('tools/index.js'));
const { kb_inspect } = await import(lib('tools/index.js'));

let pass = 0, fail = 0;
const assert = (cond, desc, detail = '') => {
  if (cond) { pass++; console.log(`PASS  ${desc}`); } else { fail++; console.log(`FAIL  ${desc} ${detail}`); }
};

const subject = { kind: 'entry', ref: 'entry/1', primary_verdict: 'pass', evidence: 'V-REF:2源', payload: {} };
const arbiter = (id, verdict, reason = '独立依据不足') => ({ id, arbitrate: async () => ({ verdict, reason }) });

console.log('=== 1. runArbitration 单元 ===');
{
  assert((await runArbitration(subject, arbiter('m2-a', 'agree'))).outcome === 'kept', 'agree → kept');
  const d = await runArbitration(subject, arbiter('m2-d', 'disagree'), { policy: 'conservative' });
  assert(d.outcome === 'contested' && d.note?.includes('保守处置'), 'disagree + conservative → contested');
  const p = await runArbitration(subject, arbiter('m2-p', 'disagree'), { policy: 'primary-wins' });
  assert(p.outcome === 'kept' && p.note?.includes('记录异议'), 'disagree + primary-wins → kept（记录异议）');
  const fail = await runArbitration(subject, { id: 'm2-f', arbitrate: async () => { throw new Error('上游挂了'); } });
  assert(fail.outcome === 'contested' && fail.reason.includes('仲裁调用失败'), '仲裁抛错 → contested（失败不放行）');
  const slow = await runArbitration(subject, { id: 'm2-s', arbitrate: async () => new Promise(() => {}) }, { timeoutMs: 50 });
  assert(slow.outcome === 'contested' && slow.reason.includes('仲裁超时'), '仲裁超时 → contested');
}

console.log('\n=== 2. 管线集成（conservative 默认） ===');
const base = {
  wsRoot: await mkdtemp(path.join(tmpdir(), 'kb-arb-ws-')),
  domainId: 'arb-demo', domain: '仲裁域', buildMode: 'auto',
  boundary: { includes: ['演示'], excludes: [] },
  authority: { S: '多书', A: '单书', B: '专家', C: '公开', U: '未验证' },
  sources: [{ id: 's', type: 'book', path: 'x', critical: true }],
  preExtracted: {
    claims: [
      { claim_statement: '规则丙', source_ref: { ref: '书A' }, chain_level: 'L3', confidence: 0.8, role: 'support' },
      { claim_statement: '规则丙独立', source_ref: { ref: '书B' }, chain_level: 'L3', confidence: 0.8, role: 'support' },
    ],
    drafts: [{ id: 'draft-1', type: 'principle', title: '规则丙', core: '当条件满足时执行丙。', detail: 'd', boundary: [], counter_examples: [], evidence_pre: ['规则丙'], cross_books: 2 }],
    links: [],
  },
};
{
  const KIT = await mkdtemp(path.join(tmpdir(), 'kb-arb-kit-agree-'));
  const agree = await kb_build({ ...base, kitDir: KIT, arbiter: arbiter('m2-agree', 'agree') });
  const insp = JSON.parse(await kb_inspect({ kitDir: KIT }));
  assert(agree.status === 'completed' && insp.entries.length === 1, `agree → 条目入集（got ${insp.entries.length}）`);
}
{
  const KIT = await mkdtemp(path.join(tmpdir(), 'kb-arb-kit-dis-'));
  const dis = await kb_build({ ...base, kitDir: KIT, arbiter: arbiter('m2-dis', 'disagree') });
  const insp = JSON.parse(await kb_inspect({ kitDir: KIT }));
  assert(dis.status === 'completed' && insp.entries.length === 0, `disagree → 条目不入集（got ${insp.entries.length}）`);
  // verification 阶段产物（artifacts/<slot>/verification.json）应含 arbitration_contested=1
  const runsRoot = path.join(base.wsRoot, 'runs');
  let found = false;
  for (const runDir of await readdir(runsRoot)) {
    const artDir = path.join(runsRoot, runDir, 'artifacts');
    let slots = [];
    try { slots = await readdir(artDir); } catch { continue; }
    for (const d of slots) {
      try {
        const art = JSON.parse(await readFile(path.join(artDir, d, 'verification.json'), 'utf-8'));
        if (art.arbitration_contested === 1) { found = true; break; }
      } catch { /* 其他阶段 */ }
    }
    if (found) break;
  }
  assert(found, 'verification 阶段产物含 arbitration_contested=1（审计链）');
}
{
  const KIT = await mkdtemp(path.join(tmpdir(), 'kb-arb-kit-none-'));
  const none = await kb_build({ ...base, kitDir: KIT });
  const insp = JSON.parse(await kb_inspect({ kitDir: KIT }));
  assert(none.status === 'completed' && insp.entries.length === 1, `无 arbiter → 特性中性（基线 1 条）`);
}

console.log(`\n== 结果：${pass} PASS / ${fail} FAIL ==`);
process.exit(fail ? 1 : 0);
