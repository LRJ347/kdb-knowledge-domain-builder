/**
 * KDB engine/anchor-extractor：术语锚定提取（v0.4 提示工程——A 路径全自动化的关键）。
 * 问题（宿主三书实测）：模型跨书对同一概念措辞异构（180度轴线/视线方向/axis line）→ 共识合并率 ~7% → MB 恒败。
 * 方案（两阶段）：
 *  ① 锚定调用：每本书一块 → 输出该书核心术语（≤10，JSON terms[]）——轻量（每书 1 call）
 *  ② 全局锚表：跨书聚合（sameKnowledge 同根去重；代表 = 最短术语——跨书叫法中选最通用形式）
 *  ③ 主提取：锚表注入系统提示【术语锚定】——claim_statement 必须以锚开头（概念锚 + 判定句）；
 *     跨书同一概念必须用同一锚（不同叫法视为同一概念时用最短代表）
 * 容错：单书锚定失败 → 无表（退回未锚定提取——feature-neutral）；预算计入共享 guard。
 */
import { createHash } from 'node:crypto';
import type { LLMClient } from './llm-adapter.js';
import type { LlmCallLogger } from './llm-call.js';
import { sameKnowledge } from './cross-source-merger.js';

export const ANCHOR_PROMPT = [
  '你是术语对齐助手。阅读书块，提取该书的核心术语/概念名（做知识点锚定的候选）：',
  '规则：①≤10 个；②必须是书中对该概念的最短常用叫法（名词短语，≤12 字）；③不含完整句子/判定（只取"名"）；',
  '④只输出 JSON：{"terms":["…","…"]}，无其他文字。',
].join('\n');

/** 锚定调用（单书）：LLM → terms[]；解析失败 → []（容错语义） */
export async function extractAnchorTerms(
  llm: LLMClient, bookText: string, label: string,
  opts: { budget?: { consume: () => void }; signal?: AbortSignal; logger?: LlmCallLogger; timeoutMs?: number } = {},
): Promise<string[]> {
  try {
    if (opts.budget?.consume) opts.budget.consume();
    const { llmCall } = await import('./llm-call.js');
    const raw = await llmCall(llm, ANCHOR_PROMPT, `书块（来源:${label}）\n${bookText.slice(0, 24000)}`,
      { label: `anchors/${label}`, timeoutMs: opts.timeoutMs ?? 90_000, signal: opts.signal, logger: opts.logger }, undefined);
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    if (start < 0 || end <= start) return [];
    const obj = JSON.parse(raw.slice(start, end + 1)) as { terms?: unknown[] };
    return (obj.terms ?? []).map(String).map((t) => t.trim()).filter((t) => t.length >= 2 && t.length <= 20);
  } catch (e) {
    opts.logger?.({ event: 'anchor-skip', label, error: (e as Error).message });
    return [];
  }
}

/** 全局锚表：跨书聚合（同根去重——代表=组内最短术语；再取跨书组优先） */
export function buildAnchorTable(perBook: Array<{ book: string; terms: string[] }>): string[] {
  const table: string[] = [];
  for (const { terms } of perBook) {
    for (const t of terms) {
      const hit = table.find((x) => sameKnowledge(x, t, true));
      if (!hit) table.push(t);
      else if (t.length < hit.length) table[table.indexOf(hit)] = t; // 最短代表
    }
  }
  // 优先级：出现在 ≥2 本书的锚排前（跨书共识锚——主提取最应锚定的）
  const counts = new Map<string, Set<string>>();
  for (const { book, terms } of perBook) {
    for (const t of terms) {
      const anchor = table.find((x) => sameKnowledge(x, t, true))!;
      const set = counts.get(anchor) ?? new Set();
      set.add(book);
      counts.set(anchor, set);
    }
  }
  return [...counts.entries()]
    .sort((a, b) => b[1].size - a[1].size || a[0].localeCompare(b[0]))
    .map(([anchor]) => anchor);
}

/** 术语锚定纪律（主提取系统提示追加块）——v6：命名规范 + 覆盖指令（锚现即产，强制跨书共现） */
export function anchorDiscipline(anchors: string[], max = 12): string {
  if (!anchors.length) return '';
  const list = anchors.slice(0, max).join(' / ');
  return [
    '',
    '【术语锚定——最高优先级】',
    `本域已对齐的核心术语：${list}。`,
    '规则：①claim_statement 必须以其中**之一**开头（概念锚 + 判定句，如「动作轴线：机位限一侧」）；',
    '②**覆盖指令**：书块中若出现某锚的概念/近义讨论，你必须为其产 1 条 claim——不允许"书里讲了却没产出"；',
    '③跨书/跨块指向同一概念时必须用**同一锚**（书中叫法不同 → 用最短的那个）；',
    '④锚未覆盖的新概念：先给最短名词短语作锚，再写判定句；不得写成整句/叙事式。',
  ].join('\n');
}

/** 锚表指纹（缓存键成分——锚定变化 → 提取缓存失效） */
export function anchorFingerprint(anchors: string[]): string {
  return 'anchors:' + createHash('sha256').update(anchors.join('|')).digest('hex').slice(0, 10);
}
