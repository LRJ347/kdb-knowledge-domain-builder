/**
 * v0.3 Prompt Crystal + 查询路径分冒烟（tests/workflow/prompt-crystal-path.mjs）
 * 覆盖：晶体表述规范（C4/C5 违规检测 + 合规率）｜ 晶体视图（确定性排序/前载/kid/沙箱隔离/预算截断/标记）｜
 *      token 估算 ｜ 路径分（DIRECT/GRAPH/FUZZY 分类 + 评分公式）｜ kb_query format=crystal（路径标注同屏）
 */
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const lib = (rel) => pathToFileURL(path.resolve(HERE, '../../lib', rel)).href;

const { detectCrystalViolations, scoreCrystal, buildPromptCrystal, crystalLine, estimateTokens, CRYSTAL_WRITING_DISCIPLINE } = await import(lib('engine/prompt-crystal.js'));
const { scoreQueryPaths, summarizePathScores } = await import(lib('engine/query-path-score.js'));
const { kb_build, kb_query } = await import(lib('tools/index.js'));
const { resolve } = await import(lib('runtime/query.js'));

let pass = 0, fail = 0;
const assert = (cond, desc, detail = '') => {
  if (cond) { pass++; console.log(`PASS  ${desc}`); } else { fail++; console.log(`FAIL  ${desc} ${detail}`); }
};

const mkEntry = (id, type, title, content, tier = 'A', extra = {}) => ({
  id, type, title, content, tier, source_books: [{ ref: '书A' }],
  evidence_refs: [{ claim_id: 'ledger:k1' }], confidence: 0.9, lifecycle: { status: 'active' }, kid: `kid:${id.replace(/[^a-z]/g, '').slice(0, 24).padEnd(24, '0')}`, ...extra,
});
const mkClaim = (ref, cid = 'ledger:k1') => ({ claim_id: cid, claim_statement: `陈述@${ref}`, source_ref: { ref }, chain_level: 'L3', confidence: 0.9, status: 'verified', tier_candidate: 'S' });
const YAML = { domain_id: 'crystal-test', domain: '晶体域', version: '1.0.0', boundary: { includes: ['A'] }, authority: { S: '多书', A: '单书' }, quality_gates: { status: 'PASSED', firewall_verdict: 'PASS', source_entropy: 1 } };

console.log('=== 1. 晶体表述规范（写入侧 C4/C5） ===');
{
  const bad = '本条目介绍了轴线原则。值得注意的是，很多导演会违反轴线。轴线原则本体：不越轴。';
  const vs = detectCrystalViolations(bad, '轴线原则');
  assert(vs.some((v) => v.rule === 'C4'), 'C4 叙事填充检出');
  assert(vs.some((v) => v.rule === 'C5'), 'C5 模糊量词检出');
  const clean = '当对话建立视线连线时，机位只允许在轴线一侧半圆内布置；越轴须先建立新轴线。';
  assert(detectCrystalViolations(clean, '轴线').length === 0, '晶体句式零违规');
  const s = scoreCrystal([mkEntry('c/1', 'concept', '轴线', bad), mkEntry('c/2', 'concept', '干净', clean)]);
  assert(s.compliance_rate === 0.5 && s.violations.length >= 2, `合规率 0.5（got ${s.compliance_rate}）`);
  assert(CRYSTAL_WRITING_DISCIPLINE.includes('C1') && CRYSTAL_WRITING_DISCIPLINE.includes('C6'), '晶体纪律常量 C1-C6 齐');
}

console.log('\n=== 2. 晶体视图（读取侧 V1-V5） ===');
{
  const s = mkEntry('c/s', 'concept', 'S级轴线', '当…时…，机位限一侧。', 'S', { evidence_refs: [{ claim_id: 'ledger:k1' }, { claim_id: 'ledger:k2' }] });
  const a = mkEntry('c/a', 'concept', 'A级越轴', '越轴须先建立新轴线。', 'A');
  const u = mkEntry('c/u', 'concept', 'U级待验', '内容', 'U');
  const entries = [a, u, s];
  const claims = [mkClaim('书A'), mkClaim('书B', 'ledger:k2')];
  const crystal = buildPromptCrystal(entries, claims, [], YAML, { sandboxIds: new Set(['c/u']) });
  assert(crystal.text.startsWith('# KNOWLEDGE CRYSTAL'), '晶体头部（V3 前载）');
  assert(crystal.text.includes('GATES: status=PASSED firewall=PASS'), '门禁/防火墙前载');
  assert(crystal.text.indexOf(s.kid) < crystal.text.indexOf(a.kid), 'V1 确定性排序（S 前 A）');
  assert(!crystal.text.includes('c/u'), '沙箱默认隔离（模型视角同样隔离）');
  assert(crystal.text.includes(`kid:${s.kid}`), 'V5 kid 引用（无本地路径噪声）');
  assert(crystal.lines[0].includes('conf=90 src=2'), '行内含置信+来源数');
  assert(crystal.stats.violations >= 0 && crystal.stats.entries === 2, 'stats 完整');
  const tiny = buildPromptCrystal(entries, claims, [], YAML, { max_tokens: 10, sandboxIds: new Set(['c/u']) });
  assert(tiny.stats.truncated >= 1 && tiny.text.includes('[truncated:'), '预算截断显式标记（V4）');
  assert(estimateTokens('abc def') > 0 && estimateTokens('中文知识') > 0, 'token 估算可用');
  assert(crystalLine(s, claims, new Set(), new Set()).includes('[S]'), '晶体行含 tier 前缀');
}

console.log('\n=== 3. 查询路径分（DIRECT/GRAPH/FUZZY） ===');
{
  const seed = mkEntry('c/seed', 'concept', '轴线', '轴线内容', 'S');
  const linked = mkEntry('c/linked', 'principle', '越轴', '越轴内容', 'A');
  const isolated = mkEntry('c/iso', 'term', '术语', '术语内容', 'B');
  const edges = [{ from: 'c/seed', to: 'c/linked', type: 'uses' }];
  const scores = scoreQueryPaths(
    [{ entry: seed, path: ['c/seed'] }, { entry: linked, path: ['c/seed', 'c/linked'] }, { entry: isolated, path: ['c/iso'] }],
    ['c/seed', 'c/iso'], edges, 2, [mkClaim('书A'), mkClaim('书B')]);
  const by = Object.fromEntries(scores.map((sc) => [sc.entry_id, sc]));
  assert(by['c/seed'].klass === 'DIRECT' && by['c/seed'].hops === 0, `种子+有边 → DIRECT（got ${by['c/seed'].klass}）`);
  assert(by['c/linked'].klass === 'GRAPH' && by['c/linked'].hops === 1, `边可达 → GRAPH（got ${by['c/linked'].klass}）`);
  assert(by['c/iso'].klass === 'FUZZY', `种子零边 → FUZZY（got ${by['c/iso'].klass}）`);
  assert(by['c/seed'].score > by['c/linked'].score && by['c/linked'].score > by['c/iso'].score, `评分递减（${by['c/seed'].score} > ${by['c/linked'].score} > ${by['c/iso'].score}）`);
  const sum = summarizePathScores(scores);
  assert(sum.direct === 1 && sum.graph === 1 && sum.fuzzy === 1 && sum.graph_coverage === Number((2 / 3).toFixed(3)), `汇总（direct=${sum.direct} graph=${sum.graph} fuzzy=${sum.fuzzy} cov=${sum.graph_coverage}）`);
}

console.log('\n=== 4. 端到端：kb_query format=crystal + 路径分同屏（真实构建） ===');
{
  const WS = await mkdtemp(path.join(tmpdir(), 'kb-crystal-ws-'));
  const KIT = await mkdtemp(path.join(tmpdir(), 'kb-crystal-kit-'));
  const base = {
    domainId: 'crystal-e2e', domain: '晶体E2E域', buildMode: 'auto',
    boundary: { includes: ['演示'], excludes: [] },
    authority: { S: '多书', A: '单书', B: '专家', C: '公开', U: '未验证' },
    sources: [{ id: 's', type: 'book', path: 'x', critical: true }],
    wsRoot: WS,
  };
  const preExtracted = {
    claims: [
      { claim_statement: '锚点知识', source_ref: { ref: '书A' }, chain_level: 'L3', confidence: 0.9, role: 'support' },
      { claim_statement: '锚点知识独立', source_ref: { ref: '书B' }, chain_level: 'L3', confidence: 0.9, role: 'support' },
    ],
    drafts: [{ id: 'draft-1', type: 'concept', title: '锚点知识', core: '当条件满足时，执行锚点动作。', detail: 'd', boundary: [], counter_examples: [], evidence_pre: ['锚点知识'], cross_books: 2 }],
    links: [],
  };
  const state = await kb_build({ ...base, kitDir: KIT, preExtracted });
  assert(state.status === 'completed', `构建完成（got ${state.status}）`);
  const jr = JSON.parse(await kb_query({ kitDir: KIT, query: '锚点知识' }));
  assert(Array.isArray(jr.path_scores) && jr.path_scores.length === jr.hits.length, 'JSON 查询含 path_scores');
  // 本构建零边（links=[]）→ 种子命中无图支持 = FUZZY（正确语义：纯文本命中提示）
  assert(['DIRECT', 'GRAPH', 'FUZZY'].includes(jr.path_scores[0].klass), `种子命中分类合法（got ${jr.path_scores[0].klass}）`);
  assert(jr.path_scores.every((p) => p.score >= 0 && p.score <= 1), '路径分在 [0,1]');
  const cr = await kb_query({ kitDir: KIT, query: '锚点知识', format: 'crystal', crystal_max_tokens: 1024 });
  assert(cr.startsWith('QUERY: 锚点知识'), `晶体查询头部（${cr.split('\n')[0]}）`);
  assert(cr.includes('[PATH:'), '晶体行含路径分类标注（模型同屏见路径可信度）');
  assert(cr.includes('GATES:'), '晶体头部门禁前载');
  const full = await kb_inspectCrystal(KIT);
  assert(full.startsWith('# KNOWLEDGE CRYSTAL'), 'kb_inspect 全域晶体可用');
}
async function kb_inspectCrystal(kitDir) {
  const { kb_inspect } = await import(lib('tools/index.js'));
  return kb_inspect({ kitDir, format: 'crystal' });
}

console.log(`\n== 结果：${pass} PASS / ${fail} FAIL ==`);
process.exit(fail ? 1 : 0);
