/**
 * KDB tools：薄 API 入口（DESIGN：tool=API 入口，workflow=状态机，engine=单功能计算，planning=规划逻辑）。
 * 本目录不允许业务逻辑实现——只做参数校验与转调（经 storage 层访问文件）。
 */
import { plan, type DomainGoal } from '../planning/planner.js';
import { assess, type SourceInventory } from '../planning/gap-analyzer.js';
import { runBuild, type BuildWorkflowOpts } from '../workflow/build-workflow.js';
import { buildDefaultRunners, type BuildInput } from '../workflow/build-runners.js';
import { runVerify } from '../workflow/verify-workflow.js';
import { runUpdate, type UpdateFlowArgs } from '../workflow/update-workflow.js';
import { runConflictAct, type ConflictActArgs } from '../workflow/conflict-workflow.js';
import { runFeedback } from '../workflow/feedback-workflow.js';
import { readKit } from '../storage/kit-reader.js';
import { calcKpi } from '../engine/kpi-calculator.js';
import { resolve, type ResolveOpts } from '../runtime/query.js';
import { applyTransition, withResolution, checkClaimWithdrawn, type ConflictAction } from '../engine/conflict-workflow.js';
import { readConflictsDir, writeConflictRecord, updateRegistry, appendSupersedesEdge } from '../storage/conflicts.js';
import { analyzeFeedback, type FeedbackTrace } from '../engine/feedback-analyzer.js';
import { evaluateFreshness, applyFreshnessToGate } from '../engine/freshness.js';
import { buildSemanticIndex, semanticRecall, evaluateRecallGain, makeManifest, type SemanticManifest } from '../engine/semantic-index.js';
import { discoverGaps } from '../engine/gap-discovery.js';
import { adviseEvolution, summarize } from '../engine/evolution-advisor.js';
import { detectSupersedesCandidates } from '../engine/supersedes-detector.js';
import { archiveClaims } from '../storage/ledger-archive.js';
import { evaluateIncrement, bumpVersion, type IncrementInput } from '../engine/incremental-update.js';
import { readRegistry, resolveRegistryDir } from '../storage/registry.js';
import { knowledgeKid, findDuplicateIdentities, scanEntriesForKid } from '../engine/knowledge-identity.js';

/* 工具级运行时绑定（P0）：DSH exec.signal（协作取消）→ kb_build 提取层 */
let currentBuildSignal: AbortSignal | undefined;
export function bindBuildSignal(s: AbortSignal | undefined): void { currentBuildSignal = s; }
export function getBuildSignal(): AbortSignal | undefined { return currentBuildSignal; }
import type { Claim } from '../contracts/claim-contract.js';
import type { Entry } from '../contracts/entry-contract.js';
import { writeFile, mkdir, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

export function kb_plan(args: DomainGoal): string {
  return JSON.stringify(plan(args), null, 2);
}

export function kb_assess(args: { drs: unknown; inventory: SourceInventory }): string {
  return JSON.stringify(assess(args.drs as Parameters<typeof assess>[0], args.inventory), null, 2);
}

export async function kb_build(args: BuildInput & { wsRoot: string; costBudgetPath?: string; arbiterModel?: string; arbiterMode?: 'suspect' | 'all' }): Promise<unknown> {
  // v0.3 声明式预算：cost_budget.yaml 装载 → maxLlmCalls 覆盖 + 共享 BudgetGuard（提取+仲裁全链路兜底）
  const { loadCostBudget, BudgetGuard, DEFAULT_COST_BUDGET } = await import('../engine/cost-budget.js');
  const budget = args.costBudgetPath ? await loadCostBudget(args.costBudgetPath) : DEFAULT_COST_BUDGET;
  const costBudget = args.costBudget ?? budget;
  const budgetGuard = new BudgetGuard(costBudget);
  // 宿主 LLM 通道（宿主机内自动 DeepSeek 提取——零 key；CLI 场景用注入 client）
  // bug 修复：preExtracted 工作台模式不注入宿主 LLM——否则 provenance.model 被误标 'llm-injected'
  if (!args.llm && !args.preExtracted) {
    try {
      const { getHostLlm } = await import('../adapters/host-llm-client.js');
      const hostLlm = getHostLlm();
      if (hostLlm) args = { ...args, llm: hostLlm };
    } catch { /* 无宿主通道：走注入 client / preExtracted */ }
  }
  // v0.3 双模型仲裁：显式注入 arbiter > 宿主第二通道（v4-pro）自动装配 —— 仲裁窗口默认 suspect（疑点才质询）
  if (!args.arbiter || args.arbiterModel) {
    try {
      const { getHostArbiter } = await import('../adapters/host-llm-client.js');
      const hostArbiter = getHostArbiter(args.arbiterModel);
      if (hostArbiter) args = { ...args, arbiter: hostArbiter };
    } catch { /* 无宿主双通道：worker 显式注入 arbiter 或特性中性 */ }
  }
  // P0：DSH 协作取消信号（exec.signal）透传提取层
  const sig = getBuildSignal();
  if (sig && !args.signal) args = { ...args, signal: sig };
  // 自循环默认不暂停：只有调用方明确选择 legacy buildMode=gate 才保留旧闸门兼容。
  // cond/auto 均直接出包，人工判断留给 runtime cases → kb_update。
  const isGatePaused = args.buildMode === 'gate' && !args.reviewEntries && (args.preExtracted?.drafts?.length ?? 0) > 0;
  const opts: BuildWorkflowOpts = {
    wsRoot: args.wsRoot,
    domainId: args.domainId,
    runners: buildDefaultRunners({ ...args, costBudget, budgetGuard, arbiterMode: args.arbiterMode ?? 'suspect', workers: args.workers ?? costBudget.workers ?? 4 }),
    stopAfter: isGatePaused ? 'entry-distill' : undefined,
  };
  return runBuild(opts);
}

/** kb_verify：薄入口 → runVerify（workflow 层：KPI+freshness+DRIFT） */
export async function kb_verify(args: { kitDir: string }): Promise<string> {
  return JSON.stringify(await runVerify(args.kitDir), null, 2);
}

/** kb_query：读包 → resolve（图遍历+过滤+预算+explain，读不写）；format=crystal 返回 Prompt Crystal 模型视图；
 *  use_semantic：true/ngram=本地 recall_expander 注记；'vector'=向量召回候选（IVF，仅候选提示——主链 P5 不变） */
export async function kb_query(args: { kitDir: string; query: string; opts?: ResolveOpts & { use_semantic?: boolean | 'vector' }; format?: 'json' | 'crystal'; crystal_max_tokens?: number; vector_top_k?: number; use_semantic?: string }): Promise<string> {
  const kit = await readKit(args.kitDir);
  // v0.4 查询上下文缓存（100k 分片工程化：byId/graph 一次构建 LRU 复用，mtime 失效）
  const { getQueryContext } = await import('../engine/query-context.js');
  const ctx = await getQueryContext(args.kitDir, kit.edges, async () => kit.entries);
  const { use_semantic: useSemanticOpt, ...opts } = args.opts ?? {};
  // v0.5 语义主链接入：默认开（'vector'——bge 语义；不可用自动降级注记；可显式 false 关闭）
  const useSemantic = useSemanticOpt ?? (args.use_semantic === 'vector' || args.use_semantic === undefined ? 'vector' : args.use_semantic === 'ngram' ? true : false);
  const semanticNote: string[] = [];
  let vectorHits: Array<{ id: string; score: number }> = [];
  let semanticSeedIds: string[] = []; // v0.5 语义候选 → resolve 主链（SEMANTIC 路径）
  if (useSemantic) {
    if (useSemantic === 'vector') {
      // v0.4 向量召回（百万级语义候选）；v0.5 起入主链（P5 保持：tier_floor/预算照常过滤；SEMANTIC 权重 0.6）
      const { vectorSearch } = await import('../engine/vector-retrieval.js');
      const { ensureDefaultEmbeddingProvider } = await import('../engine/embedding-provider.js');
      const ep = await ensureDefaultEmbeddingProvider();
      if (ep) {
        try {
          const vr = await vectorSearch(args.kitDir, kit.entries, args.query, { topK: args.vector_top_k ?? 10, embedFn: (t) => ep.embed(t), embedBatch: (ts) => (ep.embedBatch ? ep.embedBatch(ts) : Promise.all(ts.map((t) => ep.embed(t)))) });
          vectorHits = vr.hits;
          semanticSeedIds = vr.hits.map((h) => h.id);
          semanticNote.push(`语义召回（${ep.id}，向量库 ${vr.provider}${vr.provider_fallback ? `(回退:${vr.provider_fallback})` : ''}, cnt=${vr.count}, cache=${vr.from_cache}）——已入主链（SEMANTIC 路径，权重 0.6）`);
        } catch (e) {
          semanticNote.push(`语义召回失败（${(e as Error).message?.slice(0, 60) ?? '?'}）——降级词面`);
        }
      } else {
        semanticNote.push('bge 语义模型不可用（离线部署需预放置模型缓存/KDB_HF_MIRROR 镜像）——本次降级词面');
      }
    } else {
      // 本地 ngram recall_expander（M3；同上——注记不越权）
      try {
        const index = buildSemanticIndex(kit.entries);
        const extra = semanticRecall(index, new Map(kit.entries.map((e) => [e.id, e])), args.query, 5)
          .filter((e) => !kit.entries.some((x) => x.id === e.id) || true);
        const seedIds = new Set((await import('../engine/index-builder.js')).rankHits(kit.entries, kit.keywordIndex, args.query, 10).map((e) => e.id));
        const semanticOnly = extra.filter((e) => !seedIds.has(e.id));
        semanticNote.push(`语义扩展（recall_expander）：额外命中 ${semanticOnly.map((e) => e.id).join(', ') || '无'}`);
        opts.tier_floor = opts.tier_floor ?? 'B';
      } catch { semanticNote.push('语义扩展不可用'); }
    }
  }
  const r = resolve(ctx.entries, kit.edges, kit.keywordIndex, args.query, opts, kit.sandboxIds, ctx.graph, ctx.byId, semanticSeedIds);
  if (args.format === 'crystal') {
    const { buildPromptCrystal } = await import('../engine/prompt-crystal.js');
    const hitIds = new Set(r.hits.map((h) => h.entry.id));
    const annotate = new Map((r.path_scores ?? []).map((s) => [s.entry_id, `[PATH:${s.klass} s=${s.score}]`]));
    const crystal = buildPromptCrystal(kit.entries.filter((e) => hitIds.has(e.id)), kit.claims, kit.edges, kit.domainYaml, {
      max_tokens: args.crystal_max_tokens ?? 2048, sandboxIds: kit.sandboxIds, annotate,
    });
    const head = [
      `QUERY: ${r.query}`,
      `HITS: ${r.hits.length} (warnings: ${r.warnings.length})`,
      ...(vectorHits.length ? [`VECTOR-HINTS: ${vectorHits.slice(0, 5).map((h) => `${h.id}(s=${h.score.toFixed(2)})`).join(', ')} — 语义候选已入主链（SEMANTIC 路径——可能相关；图谱确认升 DIRECT/GRAPH）`] : []),
      ...r.warnings.map((w) => `! ${w}`),
      ...semanticNote.map((w) => `! ${w}`),
      '',
    ].join('\n');
    return head + crystal.text;
  }
  return JSON.stringify({
    query: r.query,
    hits: r.hits.map((h) => ({ id: h.entry.id, tier: h.tier, confidence: h.confidence, path: h.path, evidence_refs: h.entry.evidence_refs, trust: h.entry.lifecycle.status === 'deprecated' ? 'stale' : 'trusted' })),
    path_scores: r.path_scores,
    vector_hits: vectorHits,
    warnings: [...r.warnings, ...semanticNote],
    explain_path: r.explain_path,
    explain_trace: r.explain_trace,
  }, null, 2);
}

/** kb_status：registry 目录索引（路径参数化——不缓存内容、可移植）+ M6 路线图 */
export async function kb_status(args: { registryDir?: string } = {}): Promise<string> {
  const registryDir = resolveRegistryDir(args.registryDir);
  const registry = await readRegistry(registryDir);
  return JSON.stringify({
    registry_dir: registryDir,
    domains: registry.domains,
    roadmap: [
      { tool: 'kb_update', scheduled: 'M5', status: 'implemented', note: '增量蒸馏+知识域自增强（已实现）' },
      { tool: 'kb_feedback', scheduled: 'M3', status: 'implemented', note: '调用日志回流分析 + runtime cases 自动落盘（已实现）' },
      { item: 'semantic_index', scheduled: 'M3', status: 'implemented', note: 'recall_expander（local-ngram；向量库 provider M6 接入）' },
      { item: 'cross_domain_refs', scheduled: 'v0.4', status: 'format-supported', note: '跨域=生成的知识域格式支持（kit.manifest.interop + kid 引用锚点）——不建联邦编排层' },
    ],
  }, null, 2);
}

/** kb_conflict_act：薄入口 → runConflictAct（workflow 层：五态流转 + mark_superseded + 快照） */
export async function kb_conflict_act(args: ConflictActArgs): Promise<string> {
  return JSON.stringify(await runConflictAct(args), null, 2);
}

function simpleHashRemoved() { /* 搬迁至 workflow/conflict-workflow.ts */ }

/** kb_inspect：审计（entry→claim 链 + RIA++ 人读导出）；format=crystal 时返回全域 Prompt Crystal 模型视图 */
export async function kb_inspect(args: { kitDir: string; entryId?: string; format?: 'structure' | 'crystal' }): Promise<string> {
  const kit = await readKit(args.kitDir);
  if (args.format === 'crystal') {
    const { buildPromptCrystal } = await import('../engine/prompt-crystal.js');
    const crystal = buildPromptCrystal(kit.entries, kit.claims, kit.edges, kit.domainYaml, { sandboxIds: kit.sandboxIds });
    return crystal.text;
  }
  const targets = args.entryId ? kit.entries.filter((e) => e.id === args.entryId) : kit.entries.slice(0, 10);
  const claimById = new Map(kit.claims.map((c) => [c.claim_id, c]));
  const rows = targets.map((en) => ({
    id: en.id, type: en.type, tier: en.tier, confidence: en.confidence, lifecycle: en.lifecycle.status,
    kid: en.kid ?? '(旧包未烧入——按指纹重算: ' + knowledgeKid(en) + ')',
    evidence: (en.evidence_refs ?? []).map((r) => {
      const c = claimById.get(r.claim_id);
      return { claim_id: r.claim_id, role: r.role ?? 'support', status: c?.status, chain_level: c?.chain_level, source: c?.source_ref.ref };
    }),
  }));
  return JSON.stringify({ entries: rows, note: '人读 RIA++ 全格式导出为 M3 增强（当前结构化审计）' }, null, 2);
}

/** kb_identity（v0.3 知识身份层）：单域内定身——find=按 kid 定位条目（含旧包重算）/ dupes=域内重复身份——只读
 *  注意：跨域追踪（registry 全域扫描）不是本主题（单知识域构建器）——联邦追踪归 v0.4 路线。 */
export async function kb_identity(args: { kitDir: string; action?: 'find' | 'dupes'; kid?: string }): Promise<string> {
  if (!args.kitDir) return JSON.stringify({ error: 'kb_identity 需要 kitDir（单域操作）' }, null, 2);
  const kit = await readKit(args.kitDir);
  const domainId = (kit.domainYaml.domain_id as string) ?? args.kitDir;
  const action = args.action ?? 'dupes';
  if (action === 'dupes') {
    const dupes = findDuplicateIdentities(kit.entries);
    return JSON.stringify({ domain_id: domainId, dupes, note: '同 kid ≥2 条目 = 重复知识候选（同域同名同型条目）' }, null, 2);
  }
  if (!args.kid) return JSON.stringify({ error: 'find 需要 kid（kid: 前缀；从 kb_inspect 或 dupes 取值）' }, null, 2);
  const hits = scanEntriesForKid(kit.entries, args.kid);
  return JSON.stringify({
    domain_id: domainId, kitDir: args.kitDir, kid: args.kid, total_entries: kit.entries.length, hits,
    note: 'kid=type+规范化标题 的确定性哈希——单域重建/版本升级后同一知识同 kid；旧包按指纹重算命中',
  }, null, 2);
}
export async function kb_feedback(args: { feedbackDir: string; traces: FeedbackTrace[]; domainHint?: string }): Promise<string> {
  return JSON.stringify(await runFeedback(args), null, 2);
}

/** kb_gaps（M4）：自动知识缺口发现 —— 覆盖缺口/查询缺口/多源缺口 */
export async function kb_gaps(args: { kitDir: string; feedbackDir?: string }): Promise<string> {
  const kit = await readKit(args.kitDir);
  let feedback;
  if (args.feedbackDir) {
    try {
      const dir = path.join(args.feedbackDir, `analysis-${kit.domainYaml.domain_id ?? 'unknown'}.json`);
      feedback = JSON.parse(await readFile(dir, 'utf-8'));
    } catch { /* 无分析报告：仅覆盖/多源缺口 */ }
  }
  const gaps = discoverGaps(kit.entries, kit.claims,
    (kit.domainYaml.boundary as { includes: string[] })?.includes ?? [], kit.sandboxIds, feedback);
  return JSON.stringify({ gaps, note: '补料建议（影响 KPI 优先）——按缺口备料后 kb_build 增量' }, null, 2);
}

/** kb_evolve（M4）：自动更新建议 —— deprecate/refresh/replace/resolve/withdraw（只建议不执行，§11.3） */
export async function kb_evolve(args: { kitDir: string }): Promise<string> {
  const kit = await readKit(args.kitDir);
  const freshness = evaluateFreshness(kit.entries);
  const { records } = await readConflictsDir(args.kitDir);
  const detected = detectSupersedesCandidates(kit.entries, kit.edges);
  let persisted: typeof detected = [];
  try {
    const saved = JSON.parse(await readFile(path.join(args.kitDir, 'meta', 'supersedes-candidates.json'), 'utf-8')) as { candidates?: typeof detected };
    persisted = saved.candidates ?? [];
  } catch { /* 首次构建无增量候选 */ }
  const candidates = [...new Map([...detected, ...persisted].map((c) => [`${c.from}|${c.to}`, c])).values()];
  const suggestions = adviseEvolution({
    entries: kit.entries, claims: kit.claims, freshness,
    conflicts: [...records.values()],
    supersedesCandidates: candidates,
  });
  return JSON.stringify({ suggestions, summary: summarize(suggestions), note: '构建阶段不暂停；候选由 runtime cases 回放，达标后 kb_update 自动正式化' }, null, 2);
}

/** kb_archive（M4）：ledger 归档压缩（热文件保留近期，archive/*.jsonl.gz；索引同步） */
export async function kb_archive(args: { kitDir: string; cutDays: number }): Promise<string> {
  const result = await archiveClaims(args.kitDir, args.cutDays);
  return JSON.stringify({ ok: true, ...result, note: '知识语义未变（维护操作）' }, null, 2);
}

/** kb_bench（v0.3 KDB-Bench）：模型优先评测——检索保真/原子完整/抗污染/模型可用/一致性（确定性，零 LLM） */
export async function kb_bench(args: { kitDir: string }): Promise<string> {
  const kit = await readKit(args.kitDir);
  const { runBench } = await import('../engine/benchmark.js');
  return JSON.stringify(runBench(kit.entries, kit.claims, kit.edges, kit.keywordIndex, kit.domainYaml, kit.sandboxIds), null, 2);
}

/** kb_migrate（v0.3 迁移形式化）：旧包结构补齐（kid 回填首迁）——dry-run 先行；写操作需独占 */
export async function kb_migrate(args: { kitDir: string; dryRun?: boolean }): Promise<string> {
  const { migrateKit } = await import('../engine/migration.js');
  const result = await migrateKit(args.kitDir, args.dryRun ?? false);
  return JSON.stringify(result, null, 2);
}

/** kb_rollback（v0.4 知识回滚）：从 vault 恢复整包（bump 前留档）——生产必备；写操作独占 */
export async function kb_rollback(args: { kitDir: string; targetVersion?: string }): Promise<string> {
  const { restoreKit, listSnapshots } = await import('../engine/version-vault.js');
  const target = args.targetVersion ?? (await listSnapshots(args.kitDir)).sort().pop()?.version;
  if (!target) return JSON.stringify({ ok: false, error: 'vault 无快照（依赖 kb_update bump 前置留档）' }, null, 2);
  const r = await restoreKit(args.kitDir, target);
  return JSON.stringify({ ok: true, ...r, note: '回滚=整包恢复（含 domain.yaml 版本号）——回滚后可继续向前 bump（血缘链保持）' }, null, 2);
}

/** kb_update：薄入口 → runUpdate（workflow 层：增量蒸馏 + 门禁 bump + sandbox/promote） */
export async function kb_update(args: UpdateFlowArgs): Promise<string> {
  return JSON.stringify(await runUpdate(args), null, 2);
}
