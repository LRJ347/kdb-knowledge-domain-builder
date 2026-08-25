/**
 * KDB adapters/host-llm-client：宿主 LLM 通道（DSH ctx.llm → LLMClient 适配）。
 * 宿主机内 kb_build 缺省用此通道（DeepSeek——宿主默认模型），无需 API key；
 * CLI/独立进程场景仍走注入（env/外部 client）。
 * P11/B 分层：仅此文件感知 DSH LLM；engine 只依赖 LLMClient 接口。
 * v0.3 双通道：主模型 = provider:deepseek-official model:deepseek-v4-flash-vision-exp（提取/构建）；
 *              仲裁模型 = deepseek-v4-pro（双模型仲裁——用户裁定：flash 主 + pro 仲裁，同 provider 两模型）。
 *
 * 宿主契约（dsh-llm）注意点：
 *  - provider 名以 llm-deepseek 插件注册为准：'deepseek-official'（不是 'deepseek'）；
 *  - Message.content 必须是 ContentBlock[]（[{type:'text',text}]），纯字符串会触发 adapter 报错；
 *  - adapter 异常被规范化为 finish{reason:{kind:'error',failure}} chunk，不会被抛出——
 *    必须透传 failure.message，否则会被误报成「空响应」。
 */
import type { LLMClient } from '../engine/llm-adapter.js';
import type { Arbiter, ArbitrationSubject } from '../engine/arbitration.js';

export interface HostLlmConfig {
  provider?: string;
  model?: string;
  /** 仲裁模型（双通道：主=flash 提取；仲裁=pro）——默认 deepseek-v4-pro */
  arbiterModel?: string;
  /** 宿主内自动仲裁开关（默认开；false = 仅显式注入 arbiter 时仲裁） */
  arbiterEnabled?: boolean;
}

type HostStream = (opts: unknown) => AsyncIterable<unknown>;

/** 单次流式文本调用（provider/model/content/signal/timeout；finish-error 透传）
 *  v0.4 修复（全本 A 路径"整批空响应"根因）：外部 signal 已携带 deadline（llm-call 层按
 *  cost_budget per_call_timeout_ms 设定，如 240s）时**不设内部 timer**——否则内部 60s 抢先
 *  abort（reasoning 未产出 text → 误报"空响应"）；双 controller 竞争，谁创建谁管 deadline。
 *  仅无外部 signal 的裸路径（仲裁等）用默认保底。 */
async function streamComplete(hllm: HostStream, opts: {
  provider: string; model: string;
  messages: Array<{ role: string; content: string }>;
  signal?: AbortSignal; timeoutMs?: number;
}): Promise<string> {
  const controller = new AbortController();
  const timer = opts.signal ? null : setTimeout(() => controller.abort(), opts.timeoutMs ?? 60_000);
  const onSig = () => controller.abort();
  opts.signal?.addEventListener('abort', onSig, { once: true });
  let text = '';
  let finishError: string | null = null;
  const chunkTypes: string[] = [];
  try {
    const stream = hllm({
      provider: opts.provider,
      model: opts.model,
      messages: opts.messages.map((m) => ({
        role: m.role,
        content: [{ type: 'text', text: m.content }],
      })),
      signal: controller.signal,
    });
    for await (const chunk of stream) {
      const c = chunk as { type?: string; text?: string; reason?: { kind?: string; failure?: { message?: string } } };
      if (chunkTypes.length < 12) chunkTypes.push(String(c.type ?? '?') + (c.reason?.kind ? `:${c.reason.kind}` : ''));
      if (c.type === 'text-delta' && typeof c.text === 'string') text += c.text;
      else if (c.type === 'finish' && c.reason?.kind === 'error') {
        finishError = c.reason.failure?.message ?? 'unknown failure';
      }
    }
  } finally {
    if (timer) clearTimeout(timer);
    opts.signal?.removeEventListener('abort', onSig);
  }
  if (finishError) throw new Error(`host-llm: 模型调用失败（${finishError}）`);
  if (!text) {
    if (opts.signal?.aborted) throw new Error(`host-llm: 调用被外部信号终止（超时/取消——非空响应）`);
    throw new Error(`host-llm: 空响应（模型/provider 路由，chunks=${chunkTypes.join(',') || '无'}）`);
  }
  return text;
}

/** stream 聚合（text-delta → 文本；reasoning 跳过；finish-error 透传为诊断错误）
 *  v0.4 修复：LlmRuntime.stream 内部依赖 this（this.streamWithRegistration）——
 *  必须以 ctx.llm 为接收者调用（传裸函数引用会 this=undefined → 静默空响应） */
export function wrapHostLlm(ctx: { llm: { stream: HostStream } }, config: HostLlmConfig): LLMClient {
  const provider = config.provider ?? 'deepseek-official';
  const model = config.model ?? 'deepseek-v4-flash-vision-exp';
  const streamBound: HostStream = (opts) => ctx.llm.stream(opts);
  return {
    async complete(messages, signal) {
      return streamComplete(streamBound, {
        provider, model,
        messages: messages.map((m) => ({ role: m.role, content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content) })),
        signal, timeoutMs: 60_000,
      });
    },
  };
}

/* ============ v0.3 双模型仲裁：第二通道（deepseek-v4-pro） ============ */

export const ARBITRATION_PROMPT = [
  '你是独立仲裁模型（不参与原提取/验证）。对主模型对条目知识可信度的裁定做交叉质询。',
  '判定准则（先分职权，再判断——防止"证据强度"与"可信度污染"混淆）：\n' +
  '  0. 主模型 verdict=conditional 表示它**已诚实标注**"资源缺失/单源/部分验证"——这是正确行为，' +
  '     **不是**"把未验证当已验证"。证据强度/单源不足应由条目 tier 与 confidence 表达（域状态 CONDITIONAL 会显式反映），不属于你拦的范围：' +
  '      → 此类一律 agree（维持主模型裁定），不得以"证据不足/不足以支撑断言"为由 disagree。\n' +
  '  1. 你在意的只三类"可信度污染"：\n' +
  '     a) 语义错配：claim 与断言语义不对齐（claim 说的和条目标题/断言不是一回事/相距甚远）；\n' +
  '     b) 自证环：条目引用"求证它的 claim"当证据，或证据链自指；\n' +
  '     c) 单源垄断污染：全部证据来自同一作者同一本书的同一段（非独立交叉）却被标成多书共识。\n' +
  '  2. V4-GATE 对 term/concept 免检（无 semantic_invariants → pass = 不适用，**不代表**"通过了验证"）——' +
  '     不得把 V4-GATE:pass 当作"其余验证通过"的证据，也不得以"V4-GATE 通过"为由 argue 伪确认。\n' +
  '  3. 只有命中 1a/1b/1c 才 disagree（保守拦截）；命中 0（诚实 conditional）或全未命中 → agree。',
  '结论二选一：{"verdict":"agree"或"disagree","reason":"一句话理由（注明命中哪类：语义错配/自证环/单源垄断——或"诚实标注，维持"）"}，无其他文字。',
].join('\n');

function parseArbitration(text: string): { verdict: 'agree' | 'disagree'; reason: string } {
  // v0.4 修复：多 {} 候选时优先取"含 verdict 键"的对象（叙述/代码块不干扰）
  let candidate: { verdict?: string; reason?: string } | undefined;
  for (const m of text.matchAll(/\{[\s\S]*?\}/g)) {
    try {
      const obj = JSON.parse(m[0]) as { verdict?: string; reason?: string };
      if (obj.verdict === 'agree' || obj.verdict === 'disagree') { candidate = obj; break; }
      candidate = candidate ?? obj;
    } catch { /* 非 JSON 片段跳过 */ }
  }
  if (!candidate) throw new Error('仲裁输出无法解析（非 JSON 对象）');
  if (candidate.verdict !== 'agree' && candidate.verdict !== 'disagree') throw new Error(`仲裁 verdict 非法：${candidate.verdict}`);
  return { verdict: candidate.verdict, reason: candidate.reason ?? '' };
}

/** 宿主第二通道仲裁器：provider 与主通道同，model=deepseek-v4-pro（默认） */
export function createHostArbiter(ctx: { llm: { stream: HostStream } }, config: HostLlmConfig): Arbiter {
  const provider = config.provider ?? 'deepseek-official';
  const model = config.arbiterModel ?? 'deepseek-v4-pro';
  const streamBound: HostStream = (opts) => ctx.llm.stream(opts);
  return {
    id: `host-arbiter:${model}`,
    async arbitrate(subject: ArbitrationSubject, { signal } = {}) {
      const text = await streamComplete(streamBound, {
        provider, model, signal, timeoutMs: 60_000,
        messages: [
          { role: 'system', content: ARBITRATION_PROMPT },
          { role: 'user', content: JSON.stringify({ subject: { kind: subject.kind, ref: subject.ref, primary_verdict: subject.primary_verdict, evidence: subject.evidence }, payload: subject.payload }) },
        ],
      });
      return parseArbitration(text);
    },
  };
}

/* 模块级注册：apply() 安装，kb_build 缺省取用（宿主内自动 DeepSeek 提取 + 自动仲裁） */
let hostClient: LLMClient | null = null;
let hostCtx: { llm: { stream: HostStream } } | null = null;
let hostCfg: HostLlmConfig = {};

export function installHostLlm(ctx: { llm: { stream: HostStream } }, config: HostLlmConfig = {}): void {
  hostCtx = ctx;
  hostCfg = config;
  hostClient = wrapHostLlm(ctx, config);
}
export function setHostLlm(client: LLMClient | null): void { hostClient = client; hostCtx = null; }
export function getHostLlm(): LLMClient | null { return hostClient; }

/** 宿主仲裁器（无宿主通道 / arbiterEnabled=false → null——特性中性） */
export function getHostArbiter(modelOverride?: string): Arbiter | null {
  if (!hostCtx || hostCfg.arbiterEnabled === false) return null;
  return createHostArbiter(hostCtx, { provider: hostCfg.provider, ...(modelOverride ? { arbiterModel: modelOverride } : {}) });
}
