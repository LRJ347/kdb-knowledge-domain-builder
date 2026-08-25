/**
 * v0.3 Firewall 端到端：kb_build（auto 工作台模式）→ domain.yaml 烧入 source_entropy/firewall_verdict
 * （tests/workflow/firewall-e2e.mjs）——验证 domain-assembly 集成 + schema 序列化全链。
 */
import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const lib = (rel) => pathToFileURL(path.resolve(HERE, '../../lib', rel)).href;
const { kb_build } = await import(lib('tools/index.js'));

let pass = 0, fail = 0;
const assert = (cond, desc, detail = '') => {
  if (cond) { pass++; console.log(`PASS  ${desc}`); } else { fail++; console.log(`FAIL  ${desc} ${detail}`); }
};

const base = {
  domainId: 'fw-e2e', domain: 'Firewall E2E 域', buildMode: 'auto',
  boundary: { includes: ['演示'], excludes: [] },
  authority: { S: '多书独立证据链>=2', A: '单书经典+案例印证', B: '专家经验(署名)', C: '公开数据(带出处)', U: '未验证' },
  sources: [{ id: 'demo-book', type: 'book', path: 'x', critical: true }],
};
const preExtracted = (sources) => ({
  claims: [
    { claim_statement: '演示规则A', source_ref: { ref: sources[0] }, chain_level: 'L3', confidence: 0.8, role: 'support' },
    { claim_statement: '演示规则A独立', source_ref: { ref: sources[1] }, chain_level: 'L3', confidence: 0.8, role: 'support' },
    { claim_statement: '演示规则B', source_ref: { ref: sources[2] }, chain_level: 'L3', confidence: 0.7, role: 'support' },
  ],
  drafts: [
    { id: 'draft-1', type: 'principle', title: '演示规则A', core: 'A应当被执行', detail: 'detail', boundary: [], counter_examples: [], evidence_pre: ['演示规则A'], cross_books: 2 },
    { id: 'draft-2', type: 'principle', title: '演示规则B', core: 'B规则', detail: 'd', boundary: [], counter_examples: [], evidence_pre: ['演示规则B'], cross_books: 1 },
  ],
  links: [],
});

console.log('=== 1. 均衡三源 → PASS 烧入 ===');
{
  const WS = await mkdtemp(path.join(tmpdir(), 'kb-fw-e2e-ws1-'));
  const KIT = await mkdtemp(path.join(tmpdir(), 'kb-fw-e2e-kit1-'));
  const state = await kb_build({ ...base, wsRoot: WS, kitDir: KIT, preExtracted: preExtracted(['书A', '书B', '书C']) });
  assert(state.status === 'completed', `build 完成（got ${state.status}）`);
  const yaml = JSON.parse(await readFile(path.join(KIT, 'domain.yaml'), 'utf-8'));
  const g = yaml.quality_gates;
  assert(g.firewall_verdict === 'PASS', `firewall_verdict=PASS（got ${g.firewall_verdict}）`);
  assert(g.source_entropy === 1, `source_entropy=1（got ${g.source_entropy}）`);
  assert(g.single_source_rate === undefined, 'single_source_rate 不写 domain.yaml（仅内部指标）');
}

console.log('\n=== 2. 偏斜输入构建 → 烧入字段与 kit 内容重算一致（无漂移） ===');
{
  const WS = await mkdtemp(path.join(tmpdir(), 'kb-fw-e2e-ws2-'));
  const KIT = await mkdtemp(path.join(tmpdir(), 'kb-fw-e2e-kit2-'));
  const state = await kb_build({ ...base, wsRoot: WS, kitDir: KIT, preExtracted: preExtracted(['书A', '书B', '书A']) });
  assert(state.status === 'completed', `build 完成（got ${state.status}）`);
  const yaml = JSON.parse(await readFile(path.join(KIT, 'domain.yaml'), 'utf-8'));
  const g = yaml.quality_gates;
  assert(['PASS', 'WARN', 'FAIL'].includes(g.firewall_verdict), `firewall_verdict 合法枚举（got ${g.firewall_verdict}）`);
  // 全链一致性：从 kit 自身 entries/ 与 ledger/claims.jsonl 重算，须与 domain.yaml 烧入值完全一致
  const { sourceDistribution, evaluateFirewall } = await import(lib('engine/knowledge-firewall.js'));
  const entryFiles = [];
  for (const sub of await readdir(path.join(KIT, 'entries'))) {
    for (const f of await readdir(path.join(KIT, 'entries', sub))) entryFiles.push(path.join(KIT, 'entries', sub, f));
  }
  const kitEntries = await Promise.all(entryFiles.map(async (f) => JSON.parse(await readFile(f, 'utf-8'))));
  const kitClaims = (await readFile(path.join(KIT, 'ledger', 'claims.jsonl'), 'utf-8')).trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const d = sourceDistribution(kitEntries, kitClaims);
  assert(g.source_entropy === d.source_entropy, `烧入熵 == kit 重算熵（${g.source_entropy} == ${d.source_entropy}）`);
  const r = evaluateFirewall(kitEntries, kitClaims);
  assert(g.firewall_verdict === r.verdict, `烧入判定 == kit 重算判定（${g.firewall_verdict} == ${r.verdict}）`);
  assert(g.status === 'CONDITIONAL', `多源门禁未满仍 CONDITIONAL（got ${g.status}）`);
}

console.log(`\n== 结果：${pass} PASS / ${fail} FAIL ==`);
process.exit(fail ? 1 : 0);
