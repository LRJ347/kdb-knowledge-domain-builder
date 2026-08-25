/**
 * KDB engine/feedback-analyzer：调用痕迹回流分析（M3，§5.4/§6）。
 * 输入：workspace/feedback/{domain}-{date}.jsonl（schema: workspace/feedback.record.schema.json）
 * 输出：使用率统计 / 淘汰候选（idle）/ 错误候选（thumbs_down 或未使用）/ 知识缺口（高查询低命中）。
 * P10：只分析不写包；报告写 workspace/feedback/analysis-{domain}.json。
 */
export interface FeedbackTrace {
  trace_id: string;
  timestamp: string;
  consumer_id: string;
  query: { text: string; params?: Record<string, unknown> };
  resolved_entries: string[];
  entry_hits?: Record<string, { clicked?: boolean; dwell_ms?: number; copied?: boolean; used?: boolean }>;
  user_feedback?: 'thumbs_up' | 'thumbs_down' | null;
  /** 消费期客观回放结果；仅有点击/无投诉不构成验证。 */
  runtime_case?: {
    result: 'confirmed' | 'refuted' | 'unclear';
    target_entry_ids?: string[];
    target_kids?: string[];
    observed_outcome?: string;
    evidence_ref?: string;
    quality_score?: number;
    min_quality?: number;
    evaluator?: string;
  };
}

export interface FeedbackAnalysis {
  domain_hint: string;
  generated_at: string;
  usage: Array<{
    entry_id: string;
    exposed: number;      // 被返回次数
    clicked: number;
    used_count: number;
    avg_dwell_ms: number;
    thumbs_down: number;
    usage_score: number;  // 0-1（exposed 权重 0.2 + clicked 0.3 + used 0.3 + dwel 0.2 归一）
  }>;
  idle_candidates: Array<{ entry_id: string; reason: string }>;
  error_candidates: Array<{ entry_id: string; reason: string }>;
  knowledge_gaps: Array<{ query_text: string; exposures: number; hit_rate: number; note: string }>;
}

export function analyzeFeedback(traces: FeedbackTrace[], topIdle = 5): FeedbackAnalysis {
  const now = new Date().toISOString();
  const usage = new Map<string, {
    exposed: number; clicked: number; used_count: number; dwell_sum: number; dwell_n: number; thumbs_down: number;
  }>();

  const queryStats = new Map<string, { exposures: number; hit_entries: Set<string> }>();
  for (const t of traces) {
    // 查询统计（知识缺口信号：被查询却命中少）
    const qs = queryStats.get(t.query.text) ?? { exposures: 0, hit_entries: new Set<string>() };
    qs.exposures += 1;
    for (const id of t.resolved_entries ?? []) qs.hit_entries.add(id);
    queryStats.set(t.query.text, qs);

    for (const id of t.resolved_entries ?? []) {
      const hit = t.entry_hits?.[id];
      const u = usage.get(id) ?? { exposed: 0, clicked: 0, used_count: 0, dwell_sum: 0, dwell_n: 0, thumbs_down: 0 };
      u.exposed += 1;
      if (hit) {
        if (hit.clicked) u.clicked += 1;
        if (hit.used) u.used_count += 1;
        if (hit.dwell_ms) { u.dwell_sum += hit.dwell_ms; u.dwell_n += 1; }
      }
      if (t.user_feedback === 'thumbs_down') u.thumbs_down += 1;
      usage.set(id, u);
    }
  }

  const usageList = [...usage.entries()].map(([entry_id, u]) => {
    // 权重：exposed 0.1 / clicked 0.3 / used 0.4 / dwell 0.2（used 最重——被实际采用才是核心）
    const score = Math.min(1,
      (u.exposed ? 0.1 * Math.min(1, u.exposed / 10) : 0) +
      (u.clicked ? 0.3 * Math.min(1, u.clicked / 5) : 0) +
      (u.used_count ? 0.4 * Math.min(1, u.used_count / 5) : 0) +
      (u.dwell_n ? 0.2 * Math.min(1, (u.dwell_sum / u.dwell_n) / 8000) : 0));
    return {
      entry_id, exposed: u.exposed, clicked: u.clicked, used_count: u.used_count,
      avg_dwell_ms: u.dwell_n ? Math.round(u.dwell_sum / u.dwell_n) : 0,
      thumbs_down: u.thumbs_down,
      usage_score: Number(score.toFixed(3)),
    };
  }).sort((a, b) => a.usage_score - b.usage_score);

  const idle_candidates = usageList
    .filter((u) => u.exposed > 0 && u.clicked === 0 && u.used_count === 0)
    .slice(0, topIdle)
    .map((u) => ({ entry_id: u.entry_id, reason: `暴露 ${u.exposed} 次零消费（idle）` }));
  const error_candidates = usageList
    .filter((u) => u.thumbs_down > 0 || (u.exposed >= 3 && u.clicked === 0))
    .map((u) => ({ entry_id: u.entry_id, reason: `thumbs_down=${u.thumbs_down}, 点击=${u.clicked}/${u.exposed}` }));

  const knowledge_gaps = [...queryStats.entries()]
    .map(([query_text, s]) => ({
      query_text, exposures: s.exposures,
      hit_rate: s.exposures >= 2 ? Number((s.hit_entries.size / s.exposures).toFixed(2)) : 1,
      note: '',
    }))
    .filter((g) => g.exposures >= 2 && g.hit_rate < 0.5)
    .map((g) => ({ ...g, note: `高查询低命中：${g.query_text} 暴露 ${g.exposures} 次仅命中 ${(g.hit_rate * 100).toFixed(0)}%——疑似缺口` }))
    .sort((a, b) => b.exposures - a.exposures);

  return {
    domain_hint: '/', generated_at: now,
    usage: usageList,
    idle_candidates, error_candidates, knowledge_gaps,
  };
}

/** usage_score 汇总视图（kb_status / 演化策略输入） */
export function aggregateUsage(analysis: FeedbackAnalysis): { core: number; idle: number; error: number } {
  return {
    core: analysis.usage.filter((u) => u.usage_score >= 0.5).length,
    idle: analysis.idle_candidates.length,
    error: analysis.error_candidates.length,
  };
}
