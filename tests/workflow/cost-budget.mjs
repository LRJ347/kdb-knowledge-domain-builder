/**
 * v0.3 cost_budget.yaml 冒烟（tests/workflow/cost-budget.mjs）
 * 覆盖：极简 YAML 解析（两级缩进/注释/标量类型）｜ loadCostBudget（yaml/json/默认）｜
 *      BudgetGuard 三护栏（calls/时长/成本，超限抛结构化原因）｜ kb_build 装载 costBudgetPath
 */
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const lib = (rel) => pathToFileURL(path.resolve(HERE, '../../lib', rel)).href;

const { parseCostBudgetYaml, loadCostBudget, BudgetGuard, DEFAULT_COST_BUDGET } = await import(lib('engine/cost-budget.js'));
const { kb_build } = await import(lib('tools/index.js'));

let pass = 0, fail = 0;
const assert = (cond, desc, detail = '') => {
  if (cond) { pass++; console.log(`PASS  ${desc}`); } else { fail++; console.log(`FAIL  ${desc} ${detail}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

console.log('=== 1. YAML 解析（两级缩进/注释/标量） ===');
{
  const parsed = parseCostBudgetYaml(`# 构建预算声明
max_llm_calls: 90
max_seconds: 900
max_cost_usd: 0.05
cost_per_call_usd_estimate: 0.0004
extractor:
  per_call_timeout_ms: 45000
note: "短剧域 3 本书预算"
`);
  assert(parsed.max_llm_calls === 90 && parsed.max_seconds === 900, '顶级数值');
  assert(parsed.max_cost_usd === 0.05 && parsed.cost_per_call_usd_estimate === 0.0004, '浮点数值');
  assert(parsed.extractor.per_call_timeout_ms === 45000, '两级缩进（extractor.*）');
  assert(parsed.note === '短剧域 3 本书预算', '字符串去引号 + 注释跳过');
}

console.log('\n=== 2. loadCostBudget（yaml/json/默认） ===');
{
  const dir = await mkdtemp(path.join(tmpdir(), 'kb-budget-'));
  const y = path.join(dir, 'cost_budget.yaml');
  await writeFile(y, 'max_llm_calls: 30\nmax_seconds: 300\nextractor:\n  per_call_timeout_ms: 30000\n', 'utf-8');
  const b = await loadCostBudget(y);
  assert(b.max_llm_calls === 30 && b.max_seconds === 300 && b.extractor.per_call_timeout_ms === 30000, 'yaml 装载');
  const j = path.join(dir, 'cost_budget.json');
  await writeFile(j, JSON.stringify({ max_llm_calls: 12, max_seconds: 120 }), 'utf-8');
  const bj = await loadCostBudget(j);
  assert(bj.max_llm_calls === 12 && bj.max_seconds === 120 && bj.extractor.per_call_timeout_ms === 60000, 'json 装载（缺省值补全）');
  const d = await loadCostBudget();
  assert(d.max_llm_calls === DEFAULT_COST_BUDGET.max_llm_calls && d.max_seconds === DEFAULT_COST_BUDGET.max_seconds, '无路径 → 默认 60/600s');
}

console.log('\n=== 3. BudgetGuard 三护栏 ===');
{
  const g = new BudgetGuard({ max_llm_calls: 3, max_seconds: 600, extractor: {} });
  g.recordCall(); g.recordCall(); g.recordCall();
  assert(g.snapshot().calls === 3, '3 次调用内正常');
  let thrown = '';
  try { g.recordCall(); } catch (e) { thrown = e.message; }
  assert(thrown.includes('LLM 调用 4 > 3'), `calls 护栏（${thrown.split('——')[0]}）`);
  const g2 = new BudgetGuard({ max_llm_calls: 100, max_seconds: 1, extractor: {} });
  await sleep(1100);
  let t2 = '';
  try { g2.recordCall(); } catch (e) { t2 = e.message; }
  assert(t2.includes('时长'), `时长护栏（${t2.split('——')[0]}）`);
  const g3 = new BudgetGuard({ max_llm_calls: 100, max_seconds: 600, max_cost_usd: 0.001, cost_per_call_usd_estimate: 0.001, extractor: {} });
  g3.recordCall();
  let t3 = '';
  try { g3.recordCall(); } catch (e) { t3 = e.message; }
  assert(t3.includes('成本≈$0.002 > $0.001'), `成本护栏（${t3.split('——')[0]}）`);
}

console.log('\n=== 4. kb_build 装载 costBudgetPath（构建不中断，预算生效路径） ===');
{
  const dir = await mkdtemp(path.join(tmpdir(), 'kb-budget4-'));
  const budgetFile = path.join(dir, 'cost_budget.yaml');
  await writeFile(budgetFile, 'max_llm_calls: 50\nmax_seconds: 600\nextractor:\n  per_call_timeout_ms: 60000\n', 'utf-8');
  const WS = await mkdtemp(path.join(tmpdir(), 'kb-budget-ws-'));
  const KIT = await mkdtemp(path.join(tmpdir(), 'kb-budget-kit-'));
  const state = await kb_build({
    wsRoot: WS, kitDir: KIT, costBudgetPath: budgetFile,
    domainId: 'budget-demo', domain: '预算域', buildMode: 'auto',
    boundary: { includes: ['演示'], excludes: [] },
    authority: { S: '多书', A: '单书', B: '专家', C: '公开', U: '未验证' },
    sources: [{ id: 's', type: 'book', path: 'x', critical: true }],
    preExtracted: {
      claims: [{ claim_statement: '规则', source_ref: { ref: '书A' }, chain_level: 'L3', confidence: 0.8, role: 'support' }, { claim_statement: '规则独立', source_ref: { ref: '书B' }, chain_level: 'L3', confidence: 0.8, role: 'support' }],
      drafts: [{ id: 'draft-1', type: 'principle', title: '规则', core: '当条件满足时执行。', detail: 'd', boundary: [], counter_examples: [], evidence_pre: ['规则'], cross_books: 2 }],
      links: [],
    },
  });
  assert(state.status === 'completed', `装载预算文件构建完成（got ${state.status}）——最大调用数=50 注入管线`);
}

console.log(`\n== 结果：${pass} PASS / ${fail} FAIL ==`);
process.exit(fail ? 1 : 0);
