/**
 * v0.4 跨源共识聚合层冒烟（tests/workflow/cross-source.mjs）
 * 覆盖：sameKnowledge（精确/变体/无关——阈值冻结）｜ 共识合并（sources 并集/L3 升级/merged_from 审计/确定性）｜
 *      E2E 证明：跨书同知识 → 合并 claim → tripleFilter MB≥2 通过 → 管线产出条目（宿主实测的 MB 恒败正解）｜
 *      kpi 多源率与路径分 support 读 sources 并集。
 */
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const lib = (rel) => pathToFileURL(path.resolve(HERE, '../../lib', rel)).href;
const { sameKnowledge, crossSourceConsensus, mergeConsensusGroup } = await import(lib('engine/cross-source-merger.js'));
const { buildEntry, filterClaims } = await import(lib('engine/index.js'));
const { tripleFilter, v1EvidenceIndependence, mbSourceIndependence } = await import(lib('engine/mbdf-triple-filter.js'));
const { calcKpi } = await import(lib('engine/kpi-calculator.js'));
const { scoreQueryPaths } = await import(lib('engine/query-path-score.js'));
const { kb_build } = await import(lib('tools/index.js'));
const { readKit } = await import(lib('storage/kit-reader.js'));

let pass = 0, fail = 0;
const assert = (cond, desc, detail = '') => {
  if (cond) { pass++; console.log(`PASS  ${desc}`); } else { fail++; console.log(`FAIL  ${desc} ${detail}`); }
};
const rawClaim = (stmt, ref) => ({ claim_statement: stmt, source_ref: { ref }, chain_level: 'L1', confidence: 0.9, role: 'support' });

console.log('=== 1. sameKnowledge（阈值冻结） ===');
{
  assert(sameKnowledge('景别选择原则', '景别选择') === true, '精确归一（包含）');
  assert(sameKnowledge('镜头的语法：轴线', '轴线', true) === true, '模糊（LCS≥2 + 2-gram）——轴变体');
  assert(sameKnowledge('轴线原则', '轴线', true) === true, '模糊变体合并');
  assert(sameKnowledge('轴线原则', '景别选择', true) === false, '无关不合并（无共享 2-gram）');
  assert(sameKnowledge('三角机位', '轴线', true) === false, '无关短词不误并');
  assert(sameKnowledge('主线规则', '附属规则', true) === false, '共同后缀"规则"不误并（overlap 0.33 <0.5）');
  assert(sameKnowledge('景别选择', '景别选择原则', true) === true, '同根变体（overlap 1.0）');
}

console.log('\n=== 2. 共识合并（sources/L3/审计/确定性） ===');
{
  const claims = [rawClaim('轴线原则', '书A'), rawClaim('轴线', '书B'), rawClaim('轴线原则（跨越轴线）', '书C')];
  const merged = crossSourceConsensus(claims);
  assert(merged.length === 1, `跨书同知识 → 1 条共识（${merged.length}）`);
  const m = merged[0];
  assert(JSON.stringify(m.sources) === JSON.stringify(['书A', '书B', '书C']), `sources 并集（${JSON.stringify(m.sources)}）`);
  assert(m.chain_level === 'L3', `跨书 ≥2 源 → L3（got ${m.chain_level}）`);
  assert(m.consensus.member_count === 3 && m.consensus.merged_from.length === 0, 'consensus 审计（member_count=3；碎片无 claim_id 则 _from 空——filterClaims 后回填）');
  const again = crossSourceConsensus(claims);
  assert(JSON.stringify(merged) === JSON.stringify(again), '确定性（同输入同输出）');
  // 无关不并
  const mixed = crossSourceConsensus([rawClaim('轴线原则', '书A'), rawClaim('景别选择', '书B')]);
  assert(mixed.length === 2, '无关保持分离');
}

console.log('\n=== 3. E2E 证明：合并 claim → MB≥2 通过 → 条目产出 ===');
{
  const WS = await mkdtemp(path.join(tmpdir(), 'kb-cs-ws-'));
  const KIT = await mkdtemp(path.join(tmpdir(), 'kb-cs-kit-'));
  const pre = {
    claims: [
      rawClaim('轴线原则（卡茨）', 'katz-design'),
      rawClaim('轴线', 'lens-grammar'),
      rawClaim('轴线维持方向（认识电影）', 'understanding'),
      rawClaim('景别选择', 'lens-grammar'), // 无关散点（单源，不应成条目）
    ],
    drafts: [
      { id: 'draft-axis', type: 'principle', title: '轴线原则', core: '当对话建立时，机位限轴线一侧。', detail: 'd', boundary: [], counter_examples: [], evidence_pre: ['轴线'], cross_books: 3 },
    ],
    links: [],
  };
  const st = await kb_build({ wsRoot: WS, kitDir: KIT, domainId: 'cs', domain: '共识域', buildMode: 'auto', boundary: { includes: ['a'], excludes: [] }, authority: { S: 's', A: 'a', B: 'b', C: 'c', U: 'u' }, sources: [], preExtracted: pre });
  assert(st.status === 'completed', `构建完成（${st.status}）`);
  const kit = await readKit(KIT);
  assert(kit.entries.length >= 1, `共识合并 → MB≥2 通过 → 条目产出（entries=${kit.entries.length}）`);
  const kitClaims = (await import('node:fs/promises')).then ? kit.claims : kit.claims;
  const mergedClaim = kit.claims.find((c) => c.sources?.length >= 2);
  assert(mergedClaim !== undefined, `共识 claim 落账（sources=${JSON.stringify(mergedClaim?.sources)}）`);
  if (mergedClaim) {
    assert(mergedClaim.chain_level === 'L3' && mergedClaim.consensus?.member_count === 3, `L3+member_count（L=${mergedClaim.chain_level} n=${mergedClaim.consensus?.member_count}）`);
  }
}

console.log('\n=== 4. V1/MB/KPI/路径分 读 sources 并集 ===');
{
  const claims = [rawClaim('轴线', '书A'), rawClaim('轴线', '书B'), rawClaim('轴线', '书C')];
  const merged = crossSourceConsensus(claims);
  const f = filterClaims([merged], true);
  const entry = buildEntry({ draft: { id: 'draft-x', type: 'principle', title: '轴线', core: 'c', detail: '', boundary: [], counter_examples: [], evidence_pre: ['轴线'], cross_books: 3 }, claims: f.verified });
  assert(v1EvidenceIndependence(entry, f.verified).passed, 'V1 通过（sources 并集 ≥2）');
  assert(mbSourceIndependence(entry, f.verified).passed, 'MB 通过（L3 单链 × 3 源）');
  const tf = await tripleFilter(entry, f.verified, {});
  assert(tf.verdict !== 'REJECT', `tripleFilter 不拒（${tf.verdict}）`);
  const kpi = calcKpi({ entries: [entry], claims: f.verified, edges: [], boundaryIncludes: ['a'], sandboxIds: new Set() });
  assert(kpi.claim_multi_support_rate === 1, `KPI 多源率=1（got ${kpi.claim_multi_support_rate}）`);
  const ps = scoreQueryPaths([{ entry, path: [entry.id] }], [entry.id], [], 2, f.verified);
  assert(ps[0].components.support === 1, `路径分 support=1（got ${ps[0].components.support}）`);
}

console.log(`\n== 结果：${pass} PASS / ${fail} FAIL ==`);
process.exit(fail ? 1 : 0);
