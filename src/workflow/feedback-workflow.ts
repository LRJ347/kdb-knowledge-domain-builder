/**
 * KDB workflow/feedback-workflow：kb_feedback 编排层（B 分层，P10 只写 workspace 不进包）。
 * 流程：traces 追加落盘（jsonl）→ 回流分析 → 分析报告写 workspace。
 */
import { writeFile, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { analyzeFeedback, type FeedbackTrace } from '../engine/feedback-analyzer.js';
import type { RuntimeCase } from '../contracts/runtime-case.js';

export async function runFeedback(args: { feedbackDir: string; traces: FeedbackTrace[]; domainHint?: string }): Promise<Record<string, unknown>> {
  const { feedbackDir, traces, domainHint } = args;
  await mkdir(feedbackDir, { recursive: true });
  const outFile = path.join(feedbackDir, `${domainHint ?? 'unknown'}-${new Date().toISOString().slice(0, 10)}.jsonl`);
  let existing: FeedbackTrace[] = [];
  try {
    const content = await readFile(outFile, 'utf-8').catch(() => '');
    existing = content.trim() ? content.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  } catch { existing = []; }
  const all = [...existing, ...traces];
  await writeFile(outFile, all.map((t) => JSON.stringify(t)).join('\n') + '\n', 'utf-8');

  const analysis = analyzeFeedback(all);
  const reportFile = path.join(feedbackDir, `analysis-${domainHint ?? 'unknown'}.json`);
  await writeFile(reportFile, JSON.stringify(analysis, null, 2), 'utf-8');
  // 自循环通道：运行时案例独立存放，永不把原始调用日志塞进 domain-kit。
  const runtimeCases: RuntimeCase[] = all.flatMap((t, i) => {
    const rc = t.runtime_case;
    if (!rc) return [];
    return [{
      case_id: `runtime:${t.trace_id}:${i}`,
      occurred_at: t.timestamp,
      source: 'runtime' as const,
      target_entry_ids: rc.target_entry_ids?.length ? rc.target_entry_ids : t.resolved_entries,
      target_kids: rc.target_kids,
      query: t.query.text,
      result: rc.result,
      observed_outcome: rc.observed_outcome,
      evidence_ref: rc.evidence_ref,
      quality_score: rc.quality_score,
      min_quality: rc.min_quality,
      evaluator: rc.evaluator ?? t.consumer_id,
    } satisfies RuntimeCase];
  });
  let casesRecorded = 0;
  if (runtimeCases.length) {
    const caseDir = path.join(feedbackDir, 'runtime-cases');
    await mkdir(caseDir, { recursive: true });
    const caseFile = path.join(caseDir, `${domainHint ?? 'unknown'}.jsonl`);
    const old = (await readFile(caseFile, 'utf-8').catch(() => '')).trim().split('\n').filter(Boolean)
      .map((line) => JSON.parse(line) as RuntimeCase);
    const byId = new Map([...old, ...runtimeCases].map((c) => [c.case_id, c]));
    const allCases = [...byId.values()];
    await writeFile(caseFile, allCases.map((c) => JSON.stringify(c)).join('\n') + '\n', 'utf-8');
    casesRecorded = runtimeCases.length;
  }
  return {
    ok: true, traces_recorded: all.length, report: reportFile,
    runtime_cases_recorded: casesRecorded,
    idle: analysis.idle_candidates, errors: analysis.error_candidates, gaps: analysis.knowledge_gaps,
  };
}
