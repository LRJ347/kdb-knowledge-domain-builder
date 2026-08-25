/**
 * KDB engine/llm-call：LLM 调用封装（P0 修复——超时/预算/日志/可观测 集中于此）。
 * 护栏语义（本次卡死事故的直接教训）：
 *  - per-call 超时（默认 60s）→ 挂起不再无限等
 *  - 调用预算（maxCalls，默认 60）→ 超预算抛错终止（防"烧到失控"）
 *  - 调用日志（view/block/duration/outChars）→ 观感"卡死 vs 烧钱"可诊断
 *  - signal（abort）→ 工具被取消时中断 LLM 流（协作超时真正可中断）
 */
import type { LLMClient, LLMMessage } from './llm-adapter.js';

export interface LlmCallLogger {
  (entry: Record<string, unknown>): void;
}

export interface LlmCallOptions {
  label: string;          // 如 `principles/block-3`
  timeoutMs?: number;     // 默认 60_000
  signal?: AbortSignal;
  logger?: LlmCallLogger;
  onProgress?: (done: number) => void; // 块级进度回调
}

export class LlmCallBudget {
  private used = 0;
  constructor(private readonly maxCalls: number) {}
  consume(): void {
    this.used += 1;
    if (this.used > this.maxCalls) {
      throw new Error(`LLM 调用预算超限（maxCalls=${this.maxCalls}，已用 ${this.used}）——终止提取（防失控护栏）`);
    }
  }
  usedCount(): number { return this.used; }
  max(): number { return this.maxCalls; }
}

export async function llmCall(client: LLMClient, system: string, user: string, opts: LlmCallOptions, budget?: LlmCallBudget): Promise<string> {
  budget?.consume();
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const started = Date.now();

  // 超时 + 信号合并
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`llm-call 超时（${timeoutMs}ms）: ${opts.label}`)), timeoutMs);
  const onSig = () => controller.abort(new Error(`llm-call 被取消: ${opts.label}`));
  opts.signal?.addEventListener('abort', onSig, { once: true });

  const messages: LLMMessage[] = [{ role: 'system', content: system }, { role: 'user', content: user }];
  try {
    const text = await client.complete(messages, controller.signal);
    const duration = Date.now() - started;
    opts.logger?.({
      event: 'llm-call', label: opts.label, duration_ms: duration,
      in_chars: system.length + user.length, out_chars: text.length, ok: true,
    });
    return text;
  } catch (e) {
    const duration = Date.now() - started;
    opts.logger?.({
      event: 'llm-call', label: opts.label, duration_ms: duration, ok: false,
      error: (e as Error).message,
    });
    throw e;
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', onSig);
  }
}
