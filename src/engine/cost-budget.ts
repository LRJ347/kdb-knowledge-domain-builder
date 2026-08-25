/**
 * KDB engine/cost-budget：cost_budget.yaml 声明式构建预算（v0.3 四件套之一）。
 * 立场：预算不是硬编码常数（maxLlmCalls=60）——声明成域配置（cost_budget.yaml），
 *      kb_build 读取 + BudgetGuard 执行（calls/时长/成本 三护栏，超限即终止并给出结构化原因）。
 * 格式：YAML 子集（两级缩进；JSON 亦接受）——schema: schema/v1/workspace/cost-budget.schema.json。
 */
import { readFile } from 'node:fs/promises';

export interface CostBudget {
  max_llm_calls: number;
  max_seconds: number;
  /** 可选：成本护栏（calls × cost_per_call_usd_estimate > max_cost_usd → 终止） */
  max_cost_usd?: number;
  cost_per_call_usd_estimate?: number;
  /** v0.4 构建优化：并发 worker（默认 4，上限 8） */
  workers?: number;
  extractor: { per_call_timeout_ms?: number };
  note?: string;
}

export const DEFAULT_COST_BUDGET: CostBudget = { max_llm_calls: 60, max_seconds: 600, workers: 4, extractor: { per_call_timeout_ms: 60_000 } };

/** 极简 YAML 解析（两级缩进：顶级 `key: value` + `  extractor:` 下的 `    key: value`）——无依赖 */
export function parseCostBudgetYaml(text: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  let current: Record<string, unknown> | undefined;
  for (const line of text.split(/\r?\n/)) {
    const s = line.replace(/#.*$/, '').trimEnd();
    if (!s.trim() || s.trim().startsWith('#')) continue;
    // v0.4 修复：列表语法显式报错（YAML 子集只支持两级标量——设计文档 §12.7 声明）
    if (/^\s*-\s+/.test(s)) throw new Error(`cost_budget.yaml 仅支持两级标量子集（不支持列表语法）：「${s.trim()}」（如多 workers 请用 JSON，或改单一数值）`);
    const indent = s.length - s.trimStart().length;
    const m = s.trim().match(/^([A-Za-z0-9_.-]+):\s*(.*)$/);
    if (!m || m[1] === undefined) continue;
    const key = m[1];
    const raw = m[2] ?? '';
    const value = raw.trim() ? parseScalar(raw.trim()) : undefined;
    if (value === undefined) { current = (out[key] as Record<string, unknown> | undefined) ?? (out[key] = {}); }
    else if (current && indent > 0) { current[key] = value; }
    else { out[key] = value; current = undefined; }
  }
  return out;
}
function parseScalar(raw: string): string | number | boolean {
  if (/^-?\d+$/.test(raw)) return Number(raw);
  if (/^-?\d*\.\d+$/.test(raw)) return Number(raw);
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  return raw.replace(/^['"]|['"]$/g, '');
}

export async function loadCostBudget(costBudgetPath?: string): Promise<CostBudget> {
  if (!costBudgetPath) return { ...DEFAULT_COST_BUDGET };
  const text = await readFile(costBudgetPath, 'utf-8');
  const raw = costBudgetPath.endsWith('.json')
    ? JSON.parse(text) as Record<string, unknown>
    : parseCostBudgetYaml(text);
  const budget: CostBudget = {
    max_llm_calls: Number(raw.max_llm_calls ?? DEFAULT_COST_BUDGET.max_llm_calls),
    max_seconds: Number(raw.max_seconds ?? DEFAULT_COST_BUDGET.max_seconds),
    max_cost_usd: raw.max_cost_usd !== undefined ? Number(raw.max_cost_usd) : undefined,
    cost_per_call_usd_estimate: raw.cost_per_call_usd_estimate !== undefined ? Number(raw.cost_per_call_usd_estimate) : undefined,
    workers: raw.workers !== undefined ? Math.min(8, Math.max(1, Number(raw.workers))) : DEFAULT_COST_BUDGET.workers,
    extractor: { per_call_timeout_ms: Number((raw.extractor as Record<string, unknown>)?.per_call_timeout_ms ?? DEFAULT_COST_BUDGET.extractor.per_call_timeout_ms) },
    note: raw.note as string | undefined,
  };
  if (!(budget.max_llm_calls >= 1 && budget.max_seconds >= 1)) throw new Error('cost_budget 非法：max_llm_calls/max_seconds 必须 ≥1');
  return budget;
}

/** 预算守卫：调用数/时长/成本 三护栏（超限即抛——终止构建，原因结构化可审计） */
export class BudgetGuard {
  private started = Date.now();
  private calls = 0;
  constructor(private readonly budget: CostBudget) {}
  recordCall(): void { this.calls += 1; this.assert(); }
  /** 手动声明一次进展检查（长阶段无 LLM 调用也受时长护栏） */
  assert(): void {
    const el = (Date.now() - this.started) / 1000;
    const reasons: string[] = [];
    if (this.calls > this.budget.max_llm_calls) reasons.push(`LLM 调用 ${this.calls} > ${this.budget.max_llm_calls}`);
    if (el > this.budget.max_seconds) reasons.push(`时长 ${Math.round(el)}s > ${this.budget.max_seconds}s`);
    const est = this.budget.cost_per_call_usd_estimate ? this.calls * this.budget.cost_per_call_usd_estimate : 0;
    if (this.budget.max_cost_usd !== undefined && est > this.budget.max_cost_usd) reasons.push(`成本≈$${est.toFixed(3)} > $${this.budget.max_cost_usd}`);
    if (reasons.length) throw new Error(`cost_budget 预算超限：${reasons.join('；')}——终止构建（声明式护栏）`);
  }
  snapshot(): { calls: number; elapsed_s: number; est_cost_usd: number } {
    return { calls: this.calls, elapsed_s: Number(((Date.now() - this.started) / 1000).toFixed(1)), est_cost_usd: Number((this.calls * (this.budget.cost_per_call_usd_estimate ?? 0)).toFixed(3)) };
  }
}
