/**
 * KDB engine/llm-adapter：LLM 通道接口（P1 移植版——MBDF 五类提取器/四层验证的 LLM 依赖点统一注入）。
 * P11/B 分层：LLM 是引擎外部依赖，引擎只依赖接口；DSH 环境接入时注入 client（deepseek API），
 * 测试/CI 用 NO_LLM（引擎链确定性路径仍可测）。
 */
export interface LLMMessage { role: 'system' | 'user'; content: string }

export interface LLMClient {
  /** complete 转发：signal 为可选中止（P0：工具取消/超时真正可达模型流） */
  complete(messages: LLMMessage[], signal?: AbortSignal): Promise<string>;
}

export const NO_LLM: LLMClient = {
  complete: async () => { throw new Error('NO_LLM: 未注入 LLM client（测试/CI 模式；引擎确定性路径可用）'); },
};

/** LLM JSON 提取的容错解析（提取器输出 JSON 数组；剥离 markdown 包裹） */
export function parseLlmJsonArray<T = unknown>(raw: string): T[] {
  const m = raw.match(/\[[\s\S]*\]/);
  if (!m) throw new Error('LLM output: no JSON array found');
  return JSON.parse(m[0]) as T[];
}

/** LLM 双层输出解析（{claims, entry_drafts} 对象——提取器 KDB_OUTPUT 格式；截取首个完整对象） */
export function parseLlmJsonObject<T = Record<string, unknown>>(raw: string): T {
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end < 0 || end <= start) throw new Error('LLM output: no JSON object found');
  return JSON.parse(raw.slice(start, end + 1)) as T;
}
