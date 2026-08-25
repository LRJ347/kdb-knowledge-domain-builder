/**
 * KDB workflow/extractor-pool：并行提取器组（P0 修复——MBDF 对齐：5 视角并行 spawn，非串行 45 次）。
 * 结构：5 路并行（视角级）× 每路块级串行（同视角连续上下文）
 *   → 每视角末段"聚合去重"（跨块合并同知识点）
 *   → 缓存（cache 五元组：源 hash+视角）——gate 审阅后 resume / 重跑 不重复提取
 * 护栏：llm-call 预算/超时/日志；单视角失败隔离（其余照常）。
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import type { LLMClient } from '../engine/llm-adapter.js';
import { parseLlmJsonObject } from '../engine/llm-adapter.js';
import { EXTRACTOR_PROMPTS, chunkText, type ExtractPrompt } from '../engine/extractor-prompts.js';
import { CRYSTAL_WRITING_DISCIPLINE, INJECTION_HARDENING } from '../engine/prompt-crystal.js';
import { anchorDiscipline as ANCHOR_DISC } from '../engine/anchor-extractor.js';
import { llmCall, LlmCallBudget, type LlmCallLogger } from '../engine/llm-call.js';
import type { EntryDraft } from '../engine/candidate-review.js';

export interface ExtractorPoolResult {
  claims: Array<Record<string, unknown>>;
  drafts: EntryDraft[];
  calls: number;
  cached_views: number;
  per_view: Array<{ perspective: string; claims: number; drafts: number; calls: number; cached: boolean; ok: boolean }>;
}

export interface ExtractorPoolOpts {
  llm: LLMClient;
  sources: Array<{ id: string; path: string }>;
  cacheDir: string;            // build-workspace/cache/extract
  builderVersion: string;
  schemaVersion: string;
  modelVersion: string;
  maxCalls?: number;           // 预算（默认 60）
  perCallTimeoutMs?: number;   // 默认 60s
  costBudget?: import('../engine/cost-budget.js').CostBudget; // v0.3 声明式预算（calls/时长/成本 三护栏）
  guard?: import('../engine/cost-budget.js').BudgetGuard;     // 显式注入守卫（默认由 costBudget 建）
  signal?: AbortSignal;
  logger?: LlmCallLogger;
  // v0.5 域归属口径：boundary.includes 注入——subdomain 必须从中选择（真实实验：LLM 自由填
  //  '动作轴线'/'景别' → coverage=0 且域边界口径不对齐——P8 提取质量缺口）
  boundaryIncludes?: string[];
}

/** cache key 五元组（DESIGN §5.4）：input_hash+builder+schema+model+stage：perspective */
function cacheKey(inputHash: string, b: string, s: string, m: string, stage: string): string {
  return 'sha256:' + createHash('sha256').update(`${inputHash}|${b}|${s}|${m}|${stage}`).digest('hex');
}

/** 提取提示词版本（加入 cache key——提示变则缓存失效） */
const PROMPT_REV = 'v10-atomic';

/** 聚合去重：同视角多块产出 → 合并 claims（同 claim_statement 去重）、drafts（同 id 去重） */
function aggregate(outputs: Array<{ claims: Array<Record<string, unknown>>; drafts: EntryDraft[] }>): { claims: Array<Record<string, unknown>>; drafts: EntryDraft[] } {
  const claims = new Map<string, Record<string, unknown>>();
  const drafts = new Map<string, EntryDraft>();
  for (const o of outputs) {
    for (const c of o.claims ?? []) {
      const key = String(c.claim_statement ?? '').trim();
      if (key && !claims.has(key)) claims.set(key, c);
    }
    for (const d of o.drafts ?? []) if (d.id && !drafts.has(d.id)) drafts.set(d.id, d);
  }
  return { claims: [...claims.values()], drafts: [...drafts.values()] };
}

export async function runExtractorPool(opts: ExtractorPoolOpts): Promise<ExtractorPoolResult> {
  const budget = new LlmCallBudget(opts.maxCalls ?? 60);
  const { BudgetGuard } = await import('../engine/cost-budget.js');
  const guard = opts.guard ?? (opts.costBudget ? new BudgetGuard(opts.costBudget) : undefined);
  const views: ExtractPrompt[] = EXTRACTOR_PROMPTS;
  const stage = 'claim-extract';

  /* v0.4 阶段①术语锚定（A 路径全自动关键）：每书轻量锚定 → 全局锚表 → 主提取注入【术语锚定】
   * 容错：锚定失败/无表 → 退回未锚定（feature-neutral）；锚定调用计入 guard */
  let anchors: string[] = [];
  if (opts.llm && opts.sources.length) {
    try {
      const { extractAnchorTerms, buildAnchorTable, anchorFingerprint } = await import('../engine/anchor-extractor.js');
      const list = [];
      for (const src of opts.sources) {
        const text = await readFile(src.path, 'utf-8');
        guard?.recordCall();
        list.push({ book: src.id, terms: await extractAnchorTerms(opts.llm, text, src.id, { signal: opts.signal, logger: opts.logger }) });
      }
      anchors = buildAnchorTable(list);
      opts.logger?.({ event: 'anchors', count: anchors.length, list: anchors.slice(0, 12), fp: anchorFingerprint(anchors) });
    } catch { anchors = []; }
  }

  const perViewResults = await Promise.all(views.map(async (spec) => {
    const viewLogger: LlmCallLogger = (entry) => opts.logger?.({ ...entry, perspective: spec.perspective });
    const outputs: Array<{ claims: Array<Record<string, unknown>>; drafts: EntryDraft[] }> = [];
    let calls = 0;
    let failures = 0; // 块级失败计数（诊断/统计）
    // 缓存检查（按视角，源文本整体 hash）
    const sourceHashes: string[] = [];
    const texts: string[] = [];
    for (const src of opts.sources) {
      const text = await readFile(src.path, 'utf-8');
      texts.push(text);
      sourceHashes.push(createHash('sha256').update(text).digest('hex'));
    }
    const inputHash = sourceHashes.join('|');
    // v0.4 修复：提示词版本入 cache key（提取纪律/来源纪律变更 → 缓存失效；否则旧 bad-refs 永久回放）
    // v0.5 修复：**块级**缓存（原视角级粒度死穴——一块失败整视角不写，进程死亡/重跑时成功块全蒸发；
    //   块成功立即落盘 → 中断/重跑只补坏块；空块（合法判定无候选）也如实写——块级区分"空"与"失败"）
    const blockKey = (ci: number, srcId: string) => cacheKey(inputHash, opts.builderVersion, opts.schemaVersion, opts.modelVersion, `${stage}:${spec.perspective}:${PROMPT_REV}:b${ci}:${srcId}`);
    // v0.5 修复：缓存文件名冒号→连字符（'sha256:xxx' 是 Windows **非法文件名**——每次写抛错 → 块被
    //  误标失败重试（双倍调用）且缓存永不留存——真实实验 29 分钟含大量重试、0 缓存文件确诊）
    const blockCacheFile = (ci: number, srcId: string) => path.join(opts.cacheDir, `${blockKey(ci, srcId).replace('sha256:', 'sha256-')}.json`);
    const readBlockCache = async (ci: number, srcId: string): Promise<{ claims: Array<Record<string, unknown>>; drafts: EntryDraft[] } | null> => {
      try {
        const { access } = await import('node:fs/promises');
        await access(blockCacheFile(ci, srcId));
        const hit = JSON.parse(await readFile(blockCacheFile(ci, srcId), 'utf-8')) as { claims: Array<Record<string, unknown>>; drafts: EntryDraft[] };
        viewLogger({ event: 'extract-block-cache-hit', label: `${spec.perspective}/b${ci + 1}:${srcId}` });
        return hit;
      } catch { return null; }
    };

    for (let si = 0; si < texts.length; si++) {
      const chunks = chunkText(texts[si]!);
      const srcId = opts.sources[si]?.id ?? `src${si + 1}`; // 书身份下传（v0.4 bug 修复：无书 id → 跨书 claims 同 ref → V1 单场景全拒）
      for (let ci = 0; ci < chunks.length; ci++) {
        // 块级缓存命中 → 直接收编（聚合/图谱随视角完成统一处理）
        const hit = await readBlockCache(ci, srcId);
        if (hit) { outputs.push(hit); continue; }
        // v0.4 修复：失败（超时截断/格式错误）重试一次（预算计入）——240s 截断是生成量与时限竞争，
        // 重试常产出完整 JSON；预算超限除外（护栏必须生效）
        let blockDone = false;
        for (let attempt = 0; attempt < 2 && !blockDone; attempt++) {
          try {
            const raw = await llmCall(opts.llm, `${spec.prompt}\n\n${CRYSTAL_WRITING_DISCIPLINE}\n\n${INJECTION_HARDENING}\n\n${ANCHOR_DISC(anchors)}\n\n【来源纪律】claim 的 source_ref.ref 必须写当前来源 id「${srcId}」；不同来源不得共用同一 ref；claim 只描述当前来源内容，不引用其它来源。【链级纪律】跨书可验证/金标准级主张 chain_level=L3；书内单一表述 chain_level=L1；不得省略。${opts.boundaryIncludes?.length ? `\n\n【域归属纪律】entry_drafts 的 subdomain 必须从 boundary.includes 中选：${opts.boundaryIncludes.join('、')}（选最贴近的；无贴近者省略 subdomain 字段——归 _shared）` : ''}`,
              `书块 ${ci + 1}/${chunks.length}（来源:${srcId}）\n${chunks[ci]}`,
              { label: `${spec.perspective}/b${ci + 1}`, timeoutMs: opts.perCallTimeoutMs, signal: opts.signal, logger: viewLogger },
              budget,
            );
            calls += 1;
            opts.guard?.recordCall(); // v0.3 声明式预算：calls/时长/成本 三护栏（超限抛——向上终止）
            const parsed = parseLlmJsonObject<{ claims?: Array<Record<string, unknown>>; entry_drafts?: EntryDraft[] }>(raw);
            const blockOut = { claims: parsed.claims ?? [], drafts: parsed.entry_drafts ?? [] };
            outputs.push(blockOut);
            // 块成功 → 立即落盘（含合法空块：模型判定无候选 ≠ 失败）
            await mkdir(opts.cacheDir, { recursive: true });
            await writeFile(blockCacheFile(ci, srcId), JSON.stringify(blockOut), 'utf-8');
            blockDone = true;
          } catch (e) {
            // 视角内单块失败：跳过继续（块级隔离）；预算超限除外（向上抛——护栏必须生效）
            if ((e as Error).message?.includes('预算超限')) throw e;
            if (attempt === 0) {
              viewLogger({ event: 'extract-block-retry', label: `${spec.perspective}/b${ci + 1}`, error: (e as Error).message });
            } else {
              failures += 1;
              viewLogger({ event: 'extract-block-skip', label: `${spec.perspective}/b${ci + 1}`, error: (e as Error).message });
            }
          }
        }
      }
    }
    const merged = aggregate(outputs);
    // 视角级 cached 标志仅作展示（块级命中已逐块入 outputs + 日志）；calls 反映真实 LLM 调用数
    return { perspective: spec.perspective, ...merged, calls, cached: calls === 0, ok: true };
  }));

  const claims: Array<Record<string, unknown>> = [];
  const drafts: EntryDraft[] = [];
  const per_view = perViewResults.map((r) => {
    claims.push(...r.claims);
    drafts.push(...r.drafts);
    return { perspective: r.perspective, claims: r.claims.length, drafts: r.drafts.length, calls: r.calls, cached: r.cached, ok: r.ok };
  });
  return { claims, drafts, calls: budget.usedCount(), cached_views: per_view.filter((v) => v.cached).length, per_view };
}
