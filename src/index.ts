/**
 * KDB 插件入口（cordis 插件形态 —— DSH 加载约定：export { name, inject, apply }）。
 * 工具注册（M1-M5+P1+v0.3/v0.6）：构建、查询、验证、反馈与自循环更新均从此处声明；
 * 工具实现位于 src/tools/index.js（薄入口层）。
 */
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-tools'
import * as tools from './tools/index.js'
import { installHostLlm, type HostLlmConfig } from './adapters/host-llm-client.js'

export const name = 'kb-builder'
export const inject = ['tools', 'llm']

/** 插件配置（可选）：宿主 LLM 通道的 provider/model（默认 deepseek-official + 宿主当前模型） */
export interface Config extends HostLlmConfig {}

/** 统一参数片段（DSH 工具 schema 惯例：key: {type, required}；对象/数组 items 必须有显式 additionalProperties） */
const P = (type: string, required = true, description = '', extra: Record<string, unknown> = {}): Record<string, unknown> => {
  const e = { ...extra }
  if (type === 'object' && e.additionalProperties === undefined) e.additionalProperties = true
  if (type === 'array' && e.items && (e.items as Record<string, unknown>).type === 'object' && (e.items as Record<string, unknown>).additionalProperties === undefined) {
    (e.items as Record<string, unknown>).additionalProperties = true
  }
  return { type, ...(required ? { required: true } : {}), ...(description ? { description } : {}), ...e }
}

const ARGS: Record<string, Record<string, unknown>> = {
  kb_build: {
    wsRoot: P('string'), domainId: P('string'), domain: P('string'), buildMode: P('string'),
    boundary: P('object', true, '', { properties: { includes: { type: 'array', items: { type: 'string' } }, excludes: { type: 'array', items: { type: 'string' } } } }),
    sources: P('array', true, '', { items: { type: 'object', additionalProperties: true } }),
    kitDir: P('string', false), registryDir: P('string', false), nextReviewDue: P('string', false),
    costBudgetPath: P('string', false), arbiterModel: P('string', false), arbiterMode: P('string', false), verifyResources: P('object', false),
  },
  kb_plan: { boundary: P('object'), domain: P('string') },
  kb_assess: { drs: P('object'), inventory: P('object') },
  kb_verify: { kitDir: P('string') },
  kb_query: { kitDir: P('string'), query: P('string'), format: P('string', false), crystal_max_tokens: P('number', false), use_semantic: P('string', false), vector_top_k: P('number', false) },
  kb_status: { registryDir: P('string', false) },
  kb_conflict_act: { kitDir: P('string'), action: P('string'), by: P('string'), conflict_id: P('string', false) },
  kb_inspect: { kitDir: P('string'), entryId: P('string', false), format: P('string', false) },
  kb_feedback: { feedbackDir: P('string'), domainHint: P('string', false), traces: P('array', true, '', { items: { type: 'object' } }) },
  kb_gaps: { kitDir: P('string'), feedbackDir: P('string', false) },
  kb_evolve: { kitDir: P('string') },
  kb_archive: { kitDir: P('string'), cutDays: P('number') },
  kb_update: { kitDir: P('string'), newClaims: P('array', false), newEntries: P('array', false), newEdges: P('array', false), runtimeCases: P('array', false), feedbackDir: P('string', false), fromDecisionLogs: P('boolean', false), promote: P('boolean', false), freeze: P('array', false), unfreeze: P('array', false) },
  kb_rollback: { kitDir: P('string'), targetVersion: P('string', false) },
  kb_identity: { kitDir: P('string'), action: P('string', false), kid: P('string', false) },
  kb_migrate: { kitDir: P('string'), dryRun: P('boolean', false) },
  kb_bench: { kitDir: P('string') },
} as Record<string, Record<string, unknown>>

const DESCRIPTIONS: Record<string, string> = {
  kb_build: '知识域构建：领域数据包 → 蒸馏管线 → domain-kit（宿主双通道：flash 提取 + v4-pro 仲裁；costBudgetPath 声明式预算）',
  kb_plan: '备料向导：目标域声明 → 数据需求规格 DRS（书/案例/专家/数据数量模型与质量投影）',
  kb_assess: '缺口分析：已有数据 vs DRS → gap 清单与 KPI 风险',
  kb_verify: '验证：KPI 重算 + freshness 门禁 → 与 domain.yaml 对比（DRIFT 检测）',
  kb_query: '查询：图谱必达 + tier 过滤 + 预算截断 + 路径分 + explain（format=crystal 返回 Prompt Crystal 模型视图）',
  kb_status: '域目录：registry 索引 + 路线图（路径可配置）',
  kb_conflict_act: '冲突治理：五态流转（review/resolve/accept/stale）+ mark_superseded',
  kb_inspect: '审计：entry→claim 证据链 + 类型/置信度/生命周期/kid（format=crystal 返回全域晶体视图）',
  kb_feedback: '调用日志落盘 + 回流分析（使用率/闲置/错误候选/知识缺口，P10 不进包）',
  kb_gaps: '知识缺口发现：覆盖/查询/多源三类（M4）',
  kb_evolve: '演进建议：deprecate/refresh/replace/resolve/withdraw（只建议不执行，§11.3）',
  kb_archive: 'ledger 归档压缩：archive/*.jsonl.gz + 索引重建（幂等）',
  kb_update: '增量蒸馏/知识域自增强：候选 + runtime cases 自动回放；达标自动 supersedes，否则保留 suggested；freeze/unfreeze 治理动作',
  kb_rollback: '知识回滚：从 vault 快照恢复整包（bump 前留档；v0.4 生产必备）',
  kb_identity: '知识身份：单域定身——find 按 kid 定位 / dupes 域内重复检测（只读，v0.3）',
  kb_migrate: '迁移形式化：旧包结构补齐（kid 回填首迁）——dry-run 先行，只回填不改语义（v0.3）',
  kb_bench: 'KDB-Bench：模型优先评测——检索保真/原子完整/抗污染/模型可用/一致性（确定性零 LLM，v0.3）',
}

const textRender = (args: unknown, value: JsonValue): Array<{ type: 'text'; text: string }> => [
  { type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) },
]

/** 工具治理标注（verify-host 检查项⑦）：只读=可并发；写/长任务=独占 + 超时预算 */
const GOVERNANCE: Record<string, { timeoutMs?: number; concurrencySafe?: boolean }> = {
  kb_build: { timeoutMs: 300_000, concurrencySafe: false },
  kb_plan: { concurrencySafe: true },
  kb_assess: { concurrencySafe: true },
  kb_verify: { concurrencySafe: true },
  kb_query: { concurrencySafe: true },
  kb_status: { concurrencySafe: true },
  kb_conflict_act: { timeoutMs: 60_000, concurrencySafe: false },
  kb_inspect: { concurrencySafe: true },
  kb_feedback: { timeoutMs: 60_000, concurrencySafe: false },
  kb_gaps: { concurrencySafe: true },
  kb_evolve: { concurrencySafe: true },
  kb_archive: { timeoutMs: 120_000, concurrencySafe: false },
  kb_update: { timeoutMs: 120_000, concurrencySafe: false },
  kb_rollback: { timeoutMs: 120_000, concurrencySafe: false },
  kb_identity: { concurrencySafe: true },
  kb_migrate: { timeoutMs: 60_000, concurrencySafe: false },
  kb_bench: { concurrencySafe: true },
}

export function apply(ctx: Context, config: Config = {}): void {
  // 宿主双通道安装：kb_build 缺省用 DeepSeek flash 提取 + v4-pro 仲裁（双模型，宿主机内零 key）
  try {
    installHostLlm(ctx as unknown as { llm: { stream: (opts: unknown) => AsyncIterable<unknown> } }, config);
  } catch (e) {
    // llm 服务不可用（CLI/精简装配）：kb_build 走注入 client（不阻塞工具注册）
    ctx.logger?.warn?.(`kb-builder: host llm 安装失败（${(e as Error).message}）——kb_build 需注入 llm client`);
  }
  for (const [toolName, fn] of Object.entries(tools)) {
    if (!(toolName in ARGS)) continue
    const gov = GOVERNANCE[toolName] ?? {}
    ctx.tools.register(defineTool({
      name: toolName,
      description: DESCRIPTIONS[toolName] ?? toolName,
      ...(gov.timeoutMs !== undefined ? { timeoutMs: gov.timeoutMs } : {}),
      ...(gov.concurrencySafe !== undefined ? { isConcurrencySafe: () => !!gov.concurrencySafe } : {}),
      parameters: ARGS[toolName]! as never,
      output: {
        schema: { type: 'object', additionalProperties: true, properties: { content: { type: 'string' } } } as never,
        render: textRender as never,
      },
      execute: (async (args: Record<string, unknown>, exec: { signal?: AbortSignal; concludeTurn?: () => void }) => {
        // P0：协作取消信号透传（kb_build 等长任务——tools.execute 的 exec.signal 是正牌取消通道）
        if (toolName === 'kb_build' && exec?.signal) {
          const { bindBuildSignal } = await import('./tools/index.js')
          bindBuildSignal(exec.signal)
        }
        const result = await (fn as (a: unknown) => unknown)(args)
        return { content: typeof result === 'string' ? result : JSON.stringify(result) }
      }) as never,
    }))
  }
}
