/**
 * v0.3 宿主双通道仲裁冒烟（tests/workflow/host-arbiter.mjs）
 * 覆盖：createHostArbiter（provider=deepseek-official / model=deepseek-v4-pro / JSON 裁定解析 /
 *       finish-error 透传）｜ getHostArbiter（无通道/disabled → null）｜
 *       kb_build 自动装配（suspect 窗口：conditional 条目被质询；agree 保留 / disagree 拦截 + 审计计数）。
 */
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const lib = (rel) => pathToFileURL(path.resolve(HERE, '../../lib', rel)).href;

const { installHostLlm, getHostArbiter, createHostArbiter } = await import(lib('adapters/host-llm-client.js'));
const { kb_build } = await import(lib('tools/index.js'));
const { kb_inspect } = await import(lib('tools/index.js'));
const { readdir, readFile } = await import('node:fs/promises');

let pass = 0, fail = 0;
const assert = (cond, desc, detail = '') => {
  if (cond) { pass++; console.log(`PASS  ${desc}`); } else { fail++; console.log(`FAIL  ${desc} ${detail}`); }
};

/** 假宿主：记录请求，按 setup 返回 JSON 裁定文本 */
function makeFakeHost({ verdict = 'agree', reason = '独立核实无误', fail = false } = {}) {
  const calls = [];
  const fakeCtx = {
    llm: {
      stream(opts) {
        calls.push(opts);
        const self = this;
        return (async function* () {
          if (fail) { yield { type: 'finish', reason: { kind: 'error', failure: { message: '假模型失败' } } }; return; }
          yield { type: 'text-delta', text: JSON.stringify({ verdict, reason }) };
          yield { type: 'finish', reason: { kind: 'stop' } };
        }).call(self);
      },
    },
  };
  return { fakeCtx, calls };
}
const subject = { kind: 'entry', ref: 'concept/1', primary_verdict: 'conditional', evidence: 'V-REF:conditionl;V-REAL:na', payload: { tier: 'A' } };

console.log('=== 1. createHostArbiter：通道与裁定解析 ===');
{
  const { fakeCtx, calls } = makeFakeHost({ verdict: 'disagree', reason: '证据链不足' });
  const arb = createHostArbiter(fakeCtx, {});
  assert(arb.id === 'host-arbiter:deepseek-v4-pro', `id 标注仲裁模型（${arb.id}）`);
  const r = await arb.arbitrate(subject);
  const req = calls[0];
  assert(req.provider === 'deepseek-official' && req.model === 'deepseek-v4-pro', `通道 provider/model（${req.provider}/${req.model}）`);
  assert(r.verdict === 'disagree' && r.reason === '证据链不足', 'JSON 裁定解析');
  assert(Array.isArray(req.messages[0].content) && req.messages[0].content[0].type === 'text', 'ContentBlock[] 契约（宿主硬约定）');
}
{
  const { fakeCtx } = makeFakeHost({ fail: true });
  const arb = createHostArbiter(fakeCtx, { arbiterModel: 'deepseek-v4-pro' });
  let err = '';
  try { await arb.arbitrate(subject); } catch (e) { err = e.message; }
  assert(err.includes('假模型失败'), `finish-error 透传（${err}）`);
}
{
  const { fakeCtx, calls } = makeFakeHost({});
  const arb = createHostArbiter(fakeCtx, {});
  let err = '';
  try { await arb.arbitrate({ ...subject, evidence: 'x' }); } catch (e) { err = e.message; }
  assert(!err, '正常请求无错');
  assert(calls[0].messages[1].content[0].text.includes('primary_verdict'), 'user 消息含 subject 全量（供质询）');
}

console.log('\n=== 2. getHostArbiter：无通道/disabled → null（特性中性） ===');
{
  installHostLlm({ llm: { stream: makeFakeHost({}).fakeCtx.llm.stream } }, { arbiterEnabled: false });
  assert(getHostArbiter() === null, 'arbiterEnabled=false → null');
  installHostLlm({ llm: { stream: makeFakeHost({}).fakeCtx.llm.stream } }, {});
  assert(getHostArbiter() !== null, '默认开启 → 有仲裁器');
  const custom = getHostArbiter('deepseek-v4-pro');
  assert(custom.id.includes('deepseek-v4-pro'), 'modelOverride 生效');
}

console.log('\n=== 3. kb_build 自动装配（suspect 窗口） ===');
const preExtracted = {
  claims: [
    { claim_statement: '轴线知识', source_ref: { ref: '书A' }, chain_level: 'L3', confidence: 0.8, role: 'support' },
    { claim_statement: '轴线知识独立', source_ref: { ref: '书B' }, chain_level: 'L3', confidence: 0.8, role: 'support' },
  ],
  drafts: [{ id: 'draft-1', type: 'concept', title: '轴线知识', core: '当对话建立时，机位限一侧。', detail: 'd', boundary: [], counter_examples: [], evidence_pre: ['轴线知识'], cross_books: 2 }],
  links: [],
};
const base = {
  domainId: 'arb-host', domain: '宿主仲裁域', buildMode: 'auto',
  boundary: { includes: ['演示'], excludes: [] },
  authority: { S: '多书', A: '单书', B: '专家', C: '公开', U: '未验证' },
  sources: [{ id: 's', type: 'book', path: 'x', critical: true }],
  wsRoot: await mkdtemp(path.join(tmpdir(), 'kb-arbhost-ws-')),
};
{
  const { fakeCtx } = makeFakeHost({ verdict: 'agree', reason: '链路无异议' });
  installHostLlm(fakeCtx, {});
  const KIT = await mkdtemp(path.join(tmpdir(), 'kb-arbhost-kit-agree-'));
  const st = await kb_build({ ...base, kitDir: KIT, preExtracted });
  const insp = JSON.parse(await kb_inspect({ kitDir: KIT }));
  assert(st.status === 'completed' && insp.entries.length === 1, `agree → 疑点条目保留（got ${insp.entries.length}）`);
}
{
  const { fakeCtx } = makeFakeHost({ verdict: 'disagree', reason: '单链不足' });
  installHostLlm(fakeCtx, {});
  const KIT = await mkdtemp(path.join(tmpdir(), 'kb-arbhost-kit-dis-'));
  const st = await kb_build({ ...base, kitDir: KIT, preExtracted });
  const insp = JSON.parse(await kb_inspect({ kitDir: KIT }));
  assert(st.status === 'completed' && insp.entries.length === 0, `disagree → 疑点条目拦截（got ${insp.entries.length}）`);
  // 审计：verification 产物 arbitrated=1 / contested=1
  let ok = false;
  for (const run of await readdir(path.join(base.wsRoot, 'runs'))) {
    const artDir = path.join(base.wsRoot, 'runs', run, 'artifacts');
    let slots = []; try { slots = await readdir(artDir); } catch { continue; }
    for (const s of slots) {
      try {
        const art = JSON.parse(await readFile(path.join(artDir, s, 'verification.json'), 'utf-8'));
        if (art.arbitrated === 1 && art.arbitration_contested === 1) ok = true;
      } catch { /* skip */ }
    }
  }
  assert(ok, '审计：arbitrated=1 / contested=1');
}

console.log(`\n== 结果：${pass} PASS / ${fail} FAIL ==`);
process.exit(fail ? 1 : 0);
