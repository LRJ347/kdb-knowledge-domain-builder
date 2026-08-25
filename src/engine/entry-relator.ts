/**
 * KDB engine/entry-relator：蒸馏后关系标注器（v0.5 图谱完整化——belongs_to/references 语义边）。
 * 设计要点（机器消费评审 P1-1 后续）：
 *  - 关系标注必须在**蒸馏后**（全量条目可见——提取期逐块只见本块 1-3 条草稿，结构性不可行）
 *  - 确定性边（evidence 共引用 / uses topic 序 / contradicts 冲突映射）走代码；语义关系走本标注器
 *  - supersedes 人工（M1 设计——作者明确陈述才标，不逼 LLM 造）
 *  - 失败不阻塞：relator 抛错/坏输出 → 注记 + 跳过（evidence/uses 主链不受影响——图健康反映）
 */
import type { Entry } from '../contracts/entry-contract.js';
import type { LLMClient } from './llm-adapter.js';
import { parseLlmJsonObject } from './llm-adapter.js';
import { llmCall, type LlmCallLogger } from './llm-call.js';

export interface RelatorLink { from: string; to: string; type: 'belongs_to' | 'references'; note?: string }

export const RELATOR_PROMPT = [
  '你是知识图谱关系标注器。给定一批条目（id/title/core 摘要），标注**明确**的关系对：',
  '- belongs_to：A 是 B 的组成部分/特殊情况（层级——如"特写镜头"属于"景别家族"）',
  '- references：A 引用/依赖 B 的概念（如"180度法则"引用"轴线"）',
  '纪律（硬性——违反即失效）：',
  '1. 只标**明确**关系，不确定不标；每批 ≤15 对',
  '2. from/to 必须是给定 id 之一；不得自指；同义/重复条目不标（已合并）',
  '3. 只输出 {"links":[{"from":"...","to":"...","type":"belongs_to|references","note":"一句话理由"}]}；无关系输出 {"links":[]}',
  '4. 输出前自查 JSON 完整闭合；note ≤ 30 字',
].join('\n');

export interface RelatorResult {
  links: RelatorLink[];
  calls: number;
  rejected: number;
  note?: string;
}

export async function entryRelator(
  entries: Entry[], llm: LLMClient | null | undefined,
  opts: { logger?: LlmCallLogger; signal?: AbortSignal; batchSize?: number; timeoutMs?: number } = {},
): Promise<RelatorResult> {
  if (!llm || !entries.length) return { links: [], calls: 0, rejected: 0 };
  const idSet = new Set(entries.map((e) => e.id));
  const batchSize = opts.batchSize ?? 80; // v0.5 批修复：120→80（批过大会拉长单次推理——60s 缺省超时确诊）
  const timeoutMs = opts.timeoutMs ?? 240_000; // v0.5 超时修复：缺省 60s 让批量标注集体超时（host-llm 信号终止）
  const out: RelatorLink[] = [];
  let calls = 0, rejected = 0;
  for (let i = 0; i < entries.length; i += batchSize) {
    const batch = entries.slice(i, i + batchSize).map((e) => ({ id: e.id, title: e.title, core: (e.content ?? '').slice(0, 40) }));
    const label = `entry-relator/b${Math.floor(i / batchSize) + 1}`;
    try {
      const raw = await llmCall(llm, RELATOR_PROMPT, JSON.stringify(batch), { label, signal: opts.signal, logger: opts.logger, timeoutMs });
      calls += 1;
      const parsed = parseLlmJsonObject<{ links?: Array<{ from?: string; to?: string; type?: string; note?: string }> }>(raw);
      for (const l of parsed.links ?? []) {
        if (!l.from || !l.to || !idSet.has(l.from) || !idSet.has(l.to) || l.from === l.to) { rejected += 1; continue; }
        if (l.type !== 'belongs_to' && l.type !== 'references') { rejected += 1; continue; }
        out.push({ from: l.from, to: l.to, type: l.type, ...(l.note ? { note: l.note } : {}) });
      }
    } catch (e) {
      rejected += 1; // 批级失败：跳过（不阻塞）
      opts.logger?.({ event: 'relator-batch-skip', label, error: (e as Error).message?.slice(0, 80) });
      if ((e as Error).message?.includes('预算超限')) throw e; // 护栏仍生效
    }
  }
  // 去重（同 from/to/type 只留一条——确定性）
  const seen = new Set<string>();
  const links = out.filter((l) => {
    const key = `${l.from}>${l.to}>${l.type}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return { links, calls, rejected };
}
