/**
 * KDB engine/arbitration：双模型仲裁（v0.3 四件套之一）。
 * 立场：关键裁定（entry 验证等）单模型自证不牢——引入第二模型交叉质询（LLM 双重校验）。
 *      没有第二模型通道时不生效（feature-neutral——不阻塞主链路）。
 * 策略（确定性声明）：
 *   conservative（默认）：仲裁 disagree → contested（保守处置：不入验证集，人工裁决）
 *   primary-wins：仲裁 disagree → 保留主模型裁定（仅记录异议）
 * 失败语义：仲裁调用失败/超时 → 按 conservative 处置（不因仲裁故障放行存疑知识）。
 */
export type ArbitrationPolicy = 'conservative' | 'primary-wins';

export interface ArbitrationSubject {
  kind: 'entry' | 'claim' | 'view';
  ref: string;               // entry id / claim_id / perspective
  primary_verdict: string;   // 主模型裁定（如 verifyEntry 的 verdict）
  evidence: string;          // 主模型依据摘要（供仲裁者交叉质询）
  payload: Record<string, unknown>;
}

export interface Arbiter {
  id: string;
  /** 第二模型：独立裁定（agree/disagree + 理由）——与主模型不同模型/通道注入 */
  arbitrate: (subject: ArbitrationSubject, ctx: { signal?: AbortSignal }) => Promise<{ verdict: 'agree' | 'disagree'; reason: string }>;
}

export interface ArbitrationResult {
  subject: ArbitrationSubject;
  arbiter_id: string;
  agreed: boolean;
  reason: string;
  policy: ArbitrationPolicy;
  /** conservative & disagree（或仲裁故障）→ contested（保守不放行）；否则 kept */
  outcome: 'kept' | 'contested';
  note?: string;
}

export async function runArbitration(
  subject: ArbitrationSubject,
  arbiter: Arbiter,
  opts: { policy?: ArbitrationPolicy; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<ArbitrationResult> {
  const policy = opts.policy ?? 'conservative';
  try {
    const r = await withTimeout(arbiter.arbitrate(subject, { signal: opts.signal }), opts.timeoutMs ?? 60_000);
    const agreed = r.verdict === 'agree';
    const outcome = agreed || policy === 'primary-wins' ? 'kept' : 'contested';
    return { subject, arbiter_id: arbiter.id, agreed, reason: r.reason, policy, outcome, note: agreed ? undefined : policy === 'primary-wins' ? '记录异议，保留主模型裁定' : '保守处置：不入验证集（人工裁决）' };
  } catch (e) {
    return { subject, arbiter_id: arbiter.id, agreed: false, reason: `仲裁调用失败：${(e as Error).message}`, policy, outcome: 'contested', note: '仲裁故障按 conservative 处置（不因故障放行存疑知识）' };
  }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`仲裁超时（${ms}ms）`)), ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}
