/**
 * M3 冒烟：feedback 回流分析 / freshness 门禁 / semantic recall_expander 评估（tests/workflow/m3-feedback-freshness-semantic.mjs）
 */
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const lib = (rel) => pathToFileURL(path.resolve(HERE, '../../lib', rel)).href;
const KIT = path.resolve(HERE, '../smoke/photography/out');

const { analyzeFeedback, aggregateUsage } = await import(lib('engine/feedback-analyzer.js'));
const { evaluateFreshness, applyFreshnessToGate, freshnessOf } = await import(lib('engine/freshness.js'));
const { buildSemanticIndex, semanticRecall, evaluateRecallGain, makeManifest } = await import(lib('engine/semantic-index.js'));
const { rankHits } = await import(lib('engine/index-builder.js'));
const { readKit } = await import(lib('storage/kit-reader.js'));

let pass = 0, fail = 0;
const assert = (cond, desc, detail = '') => {
  if (cond) { pass++; console.log(`PASS  ${desc}`); } else { fail++; console.log(`FAIL  ${desc} ${detail}`); }
};

console.log('=== 1. feedback 回流分析 ===');
const traces = [
  // 高频使用条目
  { trace_id: 't-1', timestamp: '2026-08-22T10:00:00Z', consumer_id: 'c1', query: { text: '轴线规则' }, resolved_entries: ['concept/axis-180', 'term/over-the-shoulder'], entry_hits: { 'concept/axis-180': { clicked: true, dwell_ms: 9000, used: true }, 'term/over-the-shoulder': { clicked: true, dwell_ms: 3000, used: false } } },
  { trace_id: 't-2', timestamp: '2026-08-22T10:05:00Z', consumer_id: 'c1', query: { text: '轴线规则' }, resolved_entries: ['concept/axis-180'], entry_hits: { 'concept/axis-180': { clicked: true, dwell_ms: 7000, used: true } } },
  { trace_id: 't-3', timestamp: '2026-08-22T10:10:00Z', consumer_id: 'c2', query: { text: '分镜流程' }, resolved_entries: ['framework/storyboard-flow'], entry_hits: { 'framework/storyboard-flow': { clicked: true, dwell_ms: 5000, used: true } } },
  // 闲置条目（暴露但零消费）
  { trace_id: 't-4', timestamp: '2026-08-22T10:15:00Z', consumer_id: 'c2', query: { text: '角度' }, resolved_entries: ['principle/low-angle-authority'], entry_hits: {} },
  { trace_id: 't-5', timestamp: '2026-08-22T10:20:00Z', consumer_id: 'c2', query: { text: '角度' }, resolved_entries: ['principle/low-angle-authority'], entry_hits: {} },
  // 负面反馈
  { trace_id: 't-6', timestamp: '2026-08-22T10:25:00Z', consumer_id: 'c1', query: { text: '景别' }, resolved_entries: ['principle/shot-emotion-mapping'], entry_hits: { 'principle/shot-emotion-mapping': { clicked: true, used: false } }, user_feedback: 'thumbs_down' },
  // 知识缺口信号：高查询低命中
  { trace_id: 't-7', timestamp: '2026-08-22T10:30:00Z', consumer_id: 'c3', query: { text: '黑泽明调度' }, resolved_entries: [] },
  { trace_id: 't-8', timestamp: '2026-08-22T10:35:00Z', consumer_id: 'c3', query: { text: '黑泽明调度' }, resolved_entries: [] },
];
const analysis = analyzeFeedback(traces);
assert(analysis.usage.some((u) => u.entry_id === 'concept/axis-180' && u.usage_score >= 0.5), '高频条目 usage_score 高（concept/axis-180）');
assert(analysis.idle_candidates.some((i) => i.entry_id === 'principle/low-angle-authority'), '闲置候选（暴露 2 次零消费）');
assert(analysis.error_candidates.some((e) => e.entry_id === 'principle/shot-emotion-mapping'), '错误候选（thumbs_down）');
assert(analysis.knowledge_gaps.some((g) => g.query_text === '黑泽明调度' && g.hit_rate < 0.5), '知识缺口（黑泽明调度：2 次暴露 0 命中）');
assert(aggregateUsage(analysis).core >= 1, '核心数聚合正确');

console.log('\n=== 2. freshness 参与门禁 ===');
const now = new Date('2026-08-22T12:00:00Z');
const freshData = { id: 'data/fresh', type: 'data', title: '新数据', content: 'x', collected_at: '2026-08-20T00:00:00Z', tier: 'C', source_books: [], evidence_refs: [], confidence: 0.7, lifecycle: { status: 'active' } };
const staleData = { id: 'data/stale', type: 'data', title: '旧数据', content: 'y', collected_at: '2026-01-01T00:00:00Z', tier: 'C', source_books: [], evidence_refs: [], confidence: 0.7, lifecycle: { status: 'active' } };
const fres = evaluateFreshness([freshData, staleData], now);
assert(fres.degraded_entries.length === 1 && fres.degraded_entries[0].id === 'data/stale', '过期数据条目被标降级');
assert(fres.domain_score < 1, `域级分数衰减（${fres.domain_score}）`);
assert(applyFreshnessToGate('PASSED', fres) === 'CONDITIONAL', 'freshness 风险 → 门禁 CONDITIONAL');
assert(applyFreshnessToGate('PASSED', evaluateFreshness([freshData], now)) === 'PASSED', '新鲜数据保持 PASSED');
const f = freshnessOf(staleData, now);
assert(f && f.age_days > 200 && f.score < 0.05, `衰减模型正确（age=${f?.age_days}d score=${f?.score}）`);

console.log('\n=== 3. semantic recall_expander（评估 + 扩展 + 钉死约束） ===');
const kit = await readKit(KIT);
const semIndex = buildSemanticIndex(kit.entries);
const byId = new Map(kit.entries.map((e) => [e.id, e]));
// 扩展：查询含关键词同义词（"180度线"——keyword 命中"轴线"下概念）——语义召回补充命中
const rec = semanticRecall(semIndex, byId, '轴线 机位 空间方向 半圆', 5);
assert(rec.length > 0, `语义召回有结果（${rec.map((e) => e.id).slice(0, 2).join(', ')}）`);
// 增益评估：基线（keyword） vs +语义
const evalResult = evaluateRecallGain(semIndex, byId, (q) => rankHits(kit.entries, kit.keywordIndex, q, 10).map((e) => e.id), ['轴线 机位', '景别 情绪', '对话 镜头 剪辑']);
assert(Number.isFinite(evalResult.gain), `增益可计算（gain=${evalResult.gain} verdict=${evalResult.verdict}）`);
assert(evalResult.verdict === 'PROVEN' || evalResult.verdict === 'NEGLIGIBLE', '评估结论二选一（PROVEN 才允许参与主链）');
const manifest = makeManifest();
assert(manifest.strategy === 'recall_expander' && manifest.provider === 'local-ngram', 'strategy 钉死 + provider 本地实现');

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
