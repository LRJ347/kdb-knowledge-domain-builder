/**
 * KDB workflow/build-runners：默认 13 阶段 runner 组（P1 ⑦ —— engine 链接入 workflow，kb_build 真身）。
 * 阶段间数据经共享 PipelineContext（顺序执行）；每阶段同时落 artifacts（审计）。
 * mode=gate：entry-distill 前候选闸门暂停（stopAfter，kb_review 审阅后 resume 重跑）；
 * mode=auto：全自动。
 * LLM/预提取/验证资源均为注入点：无 LLM 时 preExtracted（候选 JSON）驱动——工作台模式。
 */
import path from 'node:path';
import type { StageContract } from '../contracts/stage-contract.js';
import type { WorkflowState } from '../contracts/artifact-manifest.js';
import type { WorkspaceCtx } from '../storage/workspace.js';
import type { Entry } from '../contracts/entry-contract.js';
import type { Claim } from '../contracts/claim-contract.js';
import type { Edge } from '../engine/graph-builder.js';
import type { VerifyResources } from '../engine/verifier.js';
import type { LLMClient } from '../engine/llm-adapter.js';
import type { EntryDraft, ReviewEntry } from '../engine/candidate-review.js';
import { EXTRACTOR_PROMPTS, chunkText } from '../engine/extractor-prompts.js';
import { parseLlmJsonArray, parseLlmJsonObject } from '../engine/llm-adapter.js';
import { filterClaims } from '../engine/index.js';
import { tripleFilter } from '../engine/mbdf-triple-filter.js';
import { verifyEntry, type EntryVerificationRecord } from '../engine/verifier.js';
import { detectCounterConflicts, validateEdges } from '../engine/graph-builder.js';
import { calcKpi } from '../engine/kpi-calculator.js';
import { evaluateFirewall, applyFirewallToGate } from '../engine/knowledge-firewall.js';
import { attachIdentity } from '../engine/knowledge-identity.js';
import { buildKeywordIndex } from '../engine/index-builder.js';
import { makeManifest } from '../engine/semantic-index.js';
import { writeKit, type KitAssembly } from '../storage/kit-writer.js';
import { upsertDomain } from '../storage/registry.js';
import { logLine } from '../storage/workspace.js';
import { approvedDrafts, resolveDraft, type ReviewEntry as RE } from '../engine/candidate-review.js';
import { buildEntry } from '../engine/index.js';

export interface BuildInput {
  domainId: string;
  domain: string;
  boundary: { includes: string[]; excludes: string[] };
  authority: Record<string, string>;
  sources: Array<{ id: string; type: 'book' | 'case' | 'expert' | 'data'; path: string; critical?: boolean }>;
  /** auto/cond 为默认无人值守构建；gate 仅为旧调用方保留的显式兼容闸门。 */
  buildMode: 'gate' | 'auto' | 'cond';
  llm?: LLMClient;
  /** 提取预算/P0 护栏：最大 LLM 调用数（默认 60） */
  maxLlmCalls?: number;
  /** v0.3 声明式预算（cost_budget.yaml 装载后注入）——calls/时长/成本三护栏 */
  costBudget?: import('../engine/cost-budget.js').CostBudget;
  /** v0.4 构建优化：并发 worker（entry-distill/verification 并行上限；默认 4，cost_budget.workers 可配，≤8） */
  workers?: number;
  /** v0.3 共享预算守卫（kb_build 装配——提取+仲裁全链路计数） */
  budgetGuard?: import('../engine/cost-budget.js').BudgetGuard;
  /** v0.3 双模型仲裁：第二模型交叉质询 key 裁定（无注入 = 特性中性） */
  arbiter?: import('../engine/arbitration.js').Arbiter;
  arbitrationPolicy?: 'conservative' | 'primary-wins';
  /** 仲裁窗口：suspect=主模型非全通过条目才质询（省调用）；all=每条都质询 */
  arbiterMode?: 'suspect' | 'all';
  /** v0.4 迁移抗性探针（域声明——P11 领域无感；写入 domain.yaml.benchmark） */
  benchmark?: { probes: Array<{ query: string; expected: string[] }> };
  /** P0：协作取消信号（DSH exec.signal 透传） */
  signal?: AbortSignal;
  /** 预提取候选（工作台模式） + 蒸馏边声明（links） */
  preExtracted?: { claims: Array<Record<string, unknown>>; drafts: EntryDraft[]; links?: Edge[] };
  /** 候选审阅结果（gate 模式 resume 时注入） */
  reviewEntries?: RE[];
  verifyResources?: VerifyResources;
  kitDir?: string;
  registryDir?: string;
  nextReviewDue?: string;
}

export interface PipelineContext {
  input: BuildInput;
  /** v0.4 修复：提取源 raw claims（LLM 池与 preExtracted 统一落此——claim-filter 从 p 取，而非只读 input.preExtracted） */
  rawClaims: Array<Record<string, unknown>>;
  pendingClaims: Claim[];
  verifiedClaims: Claim[];
  drafts: EntryDraft[];
  reviewEntries: ReviewEntry[];
  entries: Entry[];
  verifiedEntries: Entry[];
  verificationResults: EntryVerificationRecord[];
  rejected: Array<{ entryId: string; verdict: string }>;
  edges: Edge[];
  conflicts: Array<{ parties: [string, string]; description: string }>;
  gates?: ReturnType<typeof calcKpi>;
  /** v0.3 Firewall：内容安全检测结果（domain-assembly 后可用） */
  firewall?: ReturnType<typeof evaluateFirewall>;
  assembly?: KitAssembly;
}

/** v0.4 构建优化：并发 map（顺序确定性——结果按下标占位，输出顺序与输入一致） */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]!);
    }
  });
  await Promise.all(workers);
  return results;
}

export function buildDefaultRunners(input: BuildInput): Record<StageContract['id'], (ctx: WorkspaceCtx, stage: StageContract, state: WorkflowState) => Promise<unknown>> {
  const p: PipelineContext = {
    input, drafts: [], reviewEntries: input.reviewEntries ?? [], entries: [],
    verifiedEntries: [], verificationResults: [], rejected: [], edges: [], conflicts: [], pendingClaims: [], verifiedClaims: [], rawClaims: input.preExtracted?.claims ?? [],
  };
  const workers = input.workers ?? 4;

  return {
    'manifest-validate': async () => ({ domain_shell: { domain_id: input.domainId, domain: input.domain, boundary: input.boundary }, manifest_ok: true }),
    /** v0.4 pre-flight：快失败——（LLM 提取模式）源存在/可读 + boundary/authority 完整性（原因精确，不烧 LLM 预算）
     *  注意：preExtracted 工作台模式下源路径是占位符（fixtures 才真读）——此时不做文件检查 */
    'source-check': async () => {
      const problems: string[] = [];
      if (!input.preExtracted) {
        for (const s of input.sources) {
          try {
            const st = await import('node:fs/promises').then((m) => m.stat(s.path));
            if (st.size === 0) problems.push(`源「${s.id}」为空文件（${s.path}）`);
          } catch {
            problems.push(`源「${s.id}」不可读（${s.path}）`);
          }
        }
      }
      if (!input.boundary?.includes?.length) problems.push('boundary.includes 为空（需 ≥1 子域声明）');
      for (const t of ['S', 'A', 'B', 'C', 'U']) {
        if (!input.authority?.[t]) problems.push(`authority.${t} 未声明（权威五级必须完整）`);
      }
      if (problems.length) {
        throw new Error(`pre-flight 失败（快失败，不烧 LLM 预算）：\n  - ${problems.join('\n  - ')}`);
      }
      return {
        critical_sources: input.sources.filter((s) => s.critical !== false).map((s) => s.id),
        degraded: input.sources.filter((s) => s.critical === false).map((s) => s.id),
        gate: 'ok', problems: [],
      };
    },
    'domain-skeleton': async () => ({ subdomains: input.boundary.includes, authority: input.authority }),

    'claim-extract': async (ctx: WorkspaceCtx) => {
      const out: { claims: Array<Record<string, unknown>>; drafts: EntryDraft[]; calls?: number; cached_views?: number; per_view?: unknown[]; estimate?: Record<string, number> } = { claims: [], drafts: [] };
      if (input.preExtracted) {
        out.claims = input.preExtracted.claims;
        out.drafts = input.preExtracted.drafts;
      } else if (input.llm) {
        // P0：并行提取器组（MBDF 对齐：5 视角并行 + 缓存 + 预算 + 日志）
        const { runExtractorPool } = await import('./extractor-pool.js');
        const pool = await runExtractorPool({
          llm: input.llm,
          sources: input.sources.filter((s) => s.type === 'book').map((s) => ({ id: s.id, path: s.path })),
          cacheDir: path.join(ctx.runDir, '..', '..', 'cache', 'extract'),
          builderVersion: '0.6.0',
          schemaVersion: '1.0.0',
          modelVersion: 'deepseek-4-vision',
          maxCalls: input.costBudget?.max_llm_calls ?? input.maxLlmCalls ?? 60, // v0.5 修复：costBudget 声明的调用预算必须到达池（此前默认 60 兜底——11 本 2600 预算被 60 卡死，real 实验反复 rollback 确诊）
          perCallTimeoutMs: input.costBudget?.extractor?.per_call_timeout_ms ?? 60_000, // v0.4 修复：预算声明的 per-call 超时必须到达池（此前漏接线→全本 reasoning>60s 全超时）
          costBudget: input.costBudget,
          guard: input.budgetGuard,
          signal: input.signal,
          logger: (entry) => { void logLine(ctx, 'llm', entry).catch(() => {}); },
          boundaryIncludes: input.boundary.includes, // v0.5 域归属口径（v9 prompt：subdomain 必须从 includes 选）
        });
        out.claims = pool.claims;
        out.drafts = pool.drafts;
        out.calls = pool.calls;
        out.cached_views = pool.cached_views;
        out.per_view = pool.per_view;
      }
      p.rawClaims = out.claims;
      p.drafts = out.drafts ?? [];
      return {
        claims_extracted: out.claims.length, drafts: p.drafts.length,
        mode: input.llm ? 'llm-pool' : input.preExtracted ? 'preExtracted' : 'empty',
        llm_calls: out.calls ?? 0, cached_views: out.cached_views ?? 0, per_view: out.per_view ?? [],
      };
    },

    'claim-filter': async () => {
      // v0.4 跨源共识聚合层：提取碎片 → 共识归并（跨书同知识点合并 → chain_level 升 L3 + 多源背书）
      // ——MB≥2 多书真实化的正解（宿主三书实测确诊：表述不同→单源恒败）
      const { crossSourceConsensus } = await import('../engine/cross-source-merger.js');
      const merged = crossSourceConsensus(p.rawClaims ?? []);
      const rawClaims = merged as unknown as Parameters<typeof filterClaims>[0][number];
      const res = filterClaims([rawClaims], true);
      p.pendingClaims = res.verified;
      p.verifiedClaims = p.pendingClaims.filter((c) => c.status !== 'rejected');
      // v0.5 评审修复：source_ref.ref 规范化（LLM 偶发全书名/路径式 ref（20 条确诊）→
      //  与书 id 不一致 → 跨书合并/MB 独立源误判；按 sources 的书 id+文件名关键词归一）
      {
        const bookAliases: Array<{ id: string; keys: string[] }> = input.sources
          .filter((s) => s.type === 'book')
          .map((s) => ({ id: s.id, keys: [s.id, path.basename(s.path).replace(/\.\w+$/, '').slice(0, 12)] }));
        for (const c of p.verifiedClaims) {
          const ref = c.source_ref?.ref ?? '';
          if (!ref || ref === '?') continue;
          const hit = bookAliases.find((b) => b.keys.some((k) => k.length > 2 && ref.includes(k) && ref !== b.id));
          if (hit) c.source_ref.ref = hit.id;
        }
      }
      return { verified_claims: p.verifiedClaims.length, diagnostics: res.diagnostics, consensus: { raw: p.rawClaims.length, merged: merged.length } };
    },

    'entry-distill': async () => {
      // legacy gate 模式且无审阅结果 → 闸门；cond/auto 走无人工自循环路径。
      if (input.buildMode === 'gate' && p.reviewEntries.length === 0 && p.drafts.length > 0) {
        return { gate_paused: true, drafts_pending: p.drafts.length, reason: '候选审阅闸门（kb_review 后 resume）' };
      }
      const decisions = p.reviewEntries.length ? approvedDrafts(p.reviewEntries) : p.drafts.map((d) => ({ draft_id: d.id, decision: 'approved' as const }));
      // v0.4 构建优化：并发蒸馏（workers 上限；顺序保持确定性——按下标回填）
      const rejectedDetails: Array<{ entryId: string; tier: string; checks: string }> = [];
      const distilled = await mapLimit(decisions, workers, async (review) => {
        const original = p.drafts.find((d) => d.id === review.draft_id);
        if (!original) return { type: 'skip' as const };
        const draft = resolveDraft(review, original);
        const entry = buildEntry({ draft, claims: p.verifiedClaims });
        // v0.5 无证据条目提前拦（P2 先账后录：零证据知识不入域——否则 runtime-register 的
        //  AJV evidence_refs minItems 1 会整包失败——真实实验 4 书 1 条确诊）
        if (!entry.evidence_refs?.length) return { type: 'reject' as const, entryId: entry.id, checks: 'NO-EVIDENCE', tier: entry.tier };
        const tf = await tripleFilter(entry, p.verifiedClaims, {});
        if (tf.verdict === 'REJECT') return { type: 'reject' as const, entryId: entry.id, checks: tf.checks.map((c) => `${c.id}:${c.passed ? 'pass' : 'fail'}:${c.note}`).join(' | '), tier: entry.tier };
        return { type: 'ok' as const, entry };
      });
      for (const r of distilled) {
        if (r.type === 'ok') p.entries.push(r.entry);
        else if (r.type === 'reject') {
          p.rejected.push({ entryId: r.entryId, verdict: 'triple-filter-reject' });
          // v0.5 审计：拒绝明细（tier + 哪个 check fail——此前只计数，无法判断 63 拒是误拒还是合理）
          rejectedDetails.push({ entryId: r.entryId, tier: r.tier, checks: r.checks });
        }
      }
      // v0.5 修复①：同 id 去重（LLM 多视角同题 draft → slug 同 id → 写盘覆盖 & stats 虚高——真实实验 106 vs 79）
      //          + 修复③确定性地基：subdomain 必须 ∈ boundary.includes（否则删字段归 _shared——coverage 口径一致）
      const seenEntries = new Map<string, Entry>();
      const dupIds: string[] = [];
      for (const en of p.entries) {
        if (seenEntries.has(en.id)) { dupIds.push(en.id); continue; }
        if (en.subdomain && !input.boundary.includes.includes(en.subdomain)) delete en.subdomain;
        seenEntries.set(en.id, en);
      }
      if (dupIds.length) p.entries = [...seenEntries.values()];
      // 诊断：证据匹配分布（0/1/2+ 条 matched claim）——真实 LLM 路径排障
      const matchStats = { zero: 0, one: 0, two_plus: 0 };
      for (const d of decisions) {
        const ev = (p.drafts.find((x) => x.id === d.draft_id)?.evidence_pre ?? []).map(String).filter(Boolean);
        const n = ev.length ? p.verifiedClaims.filter((c) => ev.some((e) => c.claim_statement.includes(e) || e.includes(c.claim_statement))).length : 2;
        if (n === 0) matchStats.zero += 1; else if (n === 1) matchStats.one += 1; else matchStats.two_plus += 1;
      }
      return { entries: p.entries.length, filter_notes: p.rejected.length, rejected_details: rejectedDetails, dup_collapsed: dupIds.length, match_stats: matchStats };
    },

    'verification': async (ctx: WorkspaceCtx) => {
      // v0.5 长跑支撑：验证缓存（workspace/cache/verify/{domainId}.json——跨 run 共享；
      //  宿主 22min 崩溃/重跑只补未验证条目——11 本 5-6h 实验的生命线）
      const { readFile: _rf, writeFile: _wf } = await import('node:fs/promises');
      const verifyCachePath = path.join(ctx.runDir, '..', '..', 'cache', 'verify', `${input.domainId}.json`);
      let verifyCache: Record<string, { verdict: string; primary: string; arbitrated: boolean; arbAgreed?: boolean; arbReason?: string }> = {};
      try { verifyCache = JSON.parse(await _rf(verifyCachePath, 'utf-8')); } catch { /* 无缓存 → 全新 */ }
      // v0.4 构建优化：并发验证（workers 上限；条目不重排——结果按序回填）
      const results = await mapLimit(p.entries, workers, async (en) => {
        const cached = verifyCache[en.id];
        if (cached) {
          // 缓存命中：不入账预算/LLM——直接按缓存判定
          return { entry: en, verdict: cached.verdict as 'verified' | 'rejected' | `arbitration-contested:${string}`, out: { verdict: cached.primary as 'verified' | 'rejected' | 'conditional', layers: [] }, arbitrated: cached.arbitrated, arbReason: cached.arbReason, arbAgreed: cached.arbAgreed };
        }
        const out = await verifyEntry(en, p.verifiedClaims, input.verifyResources ?? {});
        if (out.verdict === 'rejected') {
          verifyCache[en.id] = { verdict: 'rejected', primary: 'rejected', arbitrated: false };
          return { entry: en, verdict: 'rejected' as const, out };
        }
        // v0.3 双模型仲裁：第二模型交叉质询主模型裁定——contest → 保守不入验证集
        // 窗口（省调用）：suspect = 主模型非全通过（conditional/PARTIALLY-VERIFIED）条目；all = 全质询
        const outVerdict = String(out.verdict ?? 'conditional');
        const inWindow = input.arbiter && (input.arbiterMode ?? 'suspect') === 'all' ? true : input.arbiter && outVerdict !== 'pass';
        if (inWindow && input.arbiter) {
          input.budgetGuard?.recordCall(); // 共享预算：仲裁调用也计入 cost_budget
          const { runArbitration } = await import('../engine/arbitration.js');
          // v0.5 取证修复：subject 增强——携带 claim 原文（前 2 条）供"语义对齐"判断 + V4 免检语境
          // （此前只有层状态串——仲裁器看不到 claim 原文，只能凭"V4-GATE:pass"误判为"通过验证"）
          const claimTxts = (en.evidence_refs ?? []).slice(0, 2).map((r) => p.verifiedClaims.find((c) => c.claim_id === r.claim_id)?.claim_statement ?? '').filter(Boolean);
          const v4Note = (out.layers ?? []).some((l) => l.id === 'V4-GATE' && l.status === 'pass') && !Array.isArray((en as { semantic_invariants?: unknown }).semantic_invariants)
            ? ' | NOTE: V4-GATE pass 对 term/concept 为免检（无 invariants），不代表验证通过——不得据此判伪确认'
            : '';
          const ar = await runArbitration({
            kind: 'entry', ref: en.id,
            primary_verdict: outVerdict,
            evidence: (out.layers ?? []).map((l) => `${l.id}:${l.status}`).join('; ') + (claimTxts.length ? ` | CLAIMS: ${claimTxts.join(' || ')}` : '') + v4Note,
            payload: { tier: en.tier, confidence: en.confidence, title: en.title, claim_count: (en.evidence_refs ?? []).length },
          }, input.arbiter, { policy: input.arbitrationPolicy ?? 'conservative', signal: input.signal, timeoutMs: 240_000 }); // v0.5 修复：60s 缺省会误杀深度仲裁（jump-cut 超时确诊）→ 240s 与提取同档
          if (ar.outcome === 'contested') {
            verifyCache[en.id] = { verdict: `arbitration-contested:${ar.arbiter_id}`, primary: outVerdict, arbitrated: true, arbAgreed: false, arbReason: ar.reason };
            return { entry: en, verdict: `arbitration-contested:${ar.arbiter_id}` as const, out, arbitrated: true, arbReason: ar.reason, arbAgreed: false };
          }
          verifyCache[en.id] = { verdict: 'verified', primary: outVerdict, arbitrated: true, arbAgreed: true, arbReason: ar.reason };
          return { entry: en, verdict: 'verified' as const, out, arbitrated: true, arbReason: ar.reason, arbAgreed: true };
        }
        verifyCache[en.id] = { verdict: 'verified', primary: outVerdict, arbitrated: false };
        return { entry: en, verdict: 'verified' as const, out, arbitrated: false };
      });
      try { await _wf(verifyCachePath, JSON.stringify(verifyCache), 'utf-8'); } catch { /* 缓存写失败不阻断 */ }
      let contested = 0, arbitrated = 0;
      const arbitrationDetails: Array<{ entryId: string; agreed: boolean; reason: string; primary: string }> = [];
      for (const r of results) {
        p.verificationResults.push({
          entry_id: r.entry.id,
          verdict: r.verdict.startsWith('arbitration-contested') || r.verdict === 'rejected' ? 'rejected' : r.out.verdict,
          layers: r.out.layers,
          verified_at: new Date().toISOString(),
        });
        if (r.arbitrated) arbitrated += 1;
        if (r.verdict === 'rejected') { p.rejected.push({ entryId: r.entry.id, verdict: 'rejected' }); continue; }
        if (r.verdict.startsWith('arbitration-contested')) {
          contested += 1; p.rejected.push({ entryId: r.entry.id, verdict: r.verdict });
          continue;
        }
        p.verifiedEntries.push(r.entry);
      }
      // v0.5 机器消费修复 P1-2：claim status 回写（此前 1077 全 candidate——机器消费者无法区分验证状态）
      //  被验证条目引用的 claim → verified（验证时已引用——构建器级状态）；被拦条目 → filtered
      const verifiedClaimIds = new Set<string>();
      for (const en of p.verifiedEntries) for (const r of en.evidence_refs ?? []) verifiedClaimIds.add(r.claim_id);
      for (const c of p.verifiedClaims) {
        if (verifiedClaimIds.has(c.claim_id)) { c.status = 'verified'; c.verified_by = 'V-REF'; }
        else if (c.status === 'candidate') c.status = 'filtered';
      }
      // v0.5 机器消费修复 P0-1（正确接点）：kid 合并（attachIdentity 先跑 → 按 kid 合并同义条目 →
      //  图/冲突/组装用合并后的集合；证据 union（≤4）+ 保高置信 + title 保最短）
      const withKid = attachIdentity(p.verifiedEntries);
      const kidGroups = new Map<string, typeof withKid>();
      for (const en of withKid) {
        const g = kidGroups.get(en.kid!) ?? [];
        g.push(en); kidGroups.set(en.kid!, g);
      }
      let kidCollapsed = 0;
      if (kidGroups.size < withKid.length) {
        const merged: typeof withKid = [];
        for (const group of kidGroups.values()) {
          if (group.length === 1) { merged.push(group[0]!); continue; }
          const keep = [...group].sort((a, b) => b.confidence - a.confidence)[0]!;
          for (const other of group) {
            if (other === keep) continue;
            kidCollapsed += 1;
            for (const r of other.evidence_refs ?? []) {
              if (!keep.evidence_refs.some((x) => x.claim_id === r.claim_id) && keep.evidence_refs.length < 4) keep.evidence_refs.push(r);
            }
            if (other.title.length < keep.title.length) keep.title = other.title;
          }
          merged.push(keep);
        }
        p.verifiedEntries = merged;
      }
      // v0.5 仲裁取证：reason 落盘（此前只计数——82% disagree 的理由完全不可见，无法定案"拦得对 vs prompt 歧义"）
      for (const r of (results as Array<{ entry: { id: string }; out: { verdict: string }; arbitrated: boolean; arbReason?: string; arbAgreed?: boolean }>)) {
        if (r.arbitrated) arbitrationDetails.push({ entryId: r.entry.id, agreed: r.arbAgreed ?? false, reason: r.arbReason ?? '(未落盘)', primary: String(r.out?.verdict ?? '?') });
      }
      return { verified: p.verifiedEntries.length, rejected: p.rejected.length, verification_results: p.verificationResults.length, arbitration_contested: contested, arbitrated, kid_collapsed: kidCollapsed, arbitration_details: arbitrationDetails };
    },

    'conflict-detect': async () => {
      p.conflicts = detectCounterConflicts(p.verifiedEntries, p.verifiedClaims, Date.now());
      return { conflicts: p.conflicts.length };
    },

    'graph-build': async (ctx: WorkspaceCtx) => {
      // 边声明来源：preExtracted.links（蒸馏产物）——确定性校验；无 links 时边为空（图健康反映）
      const claimsBy = new Map(p.verifiedClaims.map((c) => [c.claim_id, c]));
      const rawEdges: Edge[] = [...(input.preExtracted?.links ?? [])];
      // v0.5 图谱完整化①：蒸馏后关系标注器（belongs_to/references——语义边；B 路径已有 links 跳过；
      //  LLM 失败 → 注记不阻塞（evidence/uses/contradicts 主链照常）
      let relatorInfo: { calls: number; links: number; rejected: number } = { calls: 0, links: 0, rejected: 0 };
      if (input.llm && !input.preExtracted) {
        const { entryRelator } = await import('../engine/entry-relator.js');
        const rel = await entryRelator(p.verifiedEntries, input.llm, {
          logger: (entry) => { void logLine(ctx, 'llm', entry).catch(() => {}); },
        });
        input.budgetGuard?.recordCall();
        relatorInfo = { calls: rel.calls, links: rel.links.length, rejected: rel.rejected };
        rawEdges.push(...rel.links);
      }
      // v0.5 图谱完整化②：contradicts 边（07 冲突映射——validateEdges 的 conflict_id 要求；
      //  此前只有 evidence/uses 有数据——机器消费评审"语义边缺失"的确定性部分）
      {
        const cfDate = new Date().toISOString().slice(0, 10).replaceAll('-', '');
        for (let i = 0; i < p.conflicts.length; i++) {
          const c = p.conflicts[i]!;
          rawEdges.push({ from: c.parties[0]!, to: c.parties[1]!, type: 'contradicts', conflict_id: `cf-${cfDate}-${String(i + 1).padStart(3, '0')}` });
        }
      }
      // 证据边：framework/principle 类经 claim 共引用弱连接（原型级；正式 links 由蒸馏阶段提供）
      for (const e of p.verifiedEntries.filter((x) => x.type === 'principle')) {
        const shared = p.verifiedEntries.find((x) => x.type === 'framework' &&
          (x.evidence_refs ?? []).some((r) => (e.evidence_refs ?? []).some((r2) => r2.claim_id === r.claim_id)));
        if (shared) rawEdges.push({ from: shared.id, to: e.id, type: 'uses' });
      }
      // v0.5 修复②：证据共引用边（A 路径无 links 时图非空——P5 图谱主链的确定性来源）：
      //  任意两 entry 共享 ≥1 evidence claim → evidence 边（同一来源知识相互关联——查询图谱主链）
      const byClaim = new Map<string, Array<{ id: string }>>();
      for (const e of p.verifiedEntries) for (const r of e.evidence_refs ?? []) {
        const arr = byClaim.get(r.claim_id) ?? [];
        arr.push(e); byClaim.set(r.claim_id, arr);
      }
      for (const group of byClaim.values()) {
        for (let i = 0; i < group.length; i++) for (let j = i + 1; j < group.length; j++) {
          if (group[i]!.id !== group[j]!.id) rawEdges.push({ from: group[i]!.id, to: group[j]!.id, type: 'evidence' });
        }
      }
      // v0.5 机器消费修复 P1-1：uses 边（同 topic 条目跨类型序——topic 槽为确定性关系源；
      //  方向=高序使用低序（principle uses concept）；豆包评审：6 类边仅 evidence 有数据）
      const TYPE_ORDER: Record<string, number> = { term: 0, concept: 1, principle: 2, framework: 3, case: 4, data: 5 };
      const topicOfEntry = new Map<string, Set<string>>();
      for (const e of p.verifiedEntries) {
        const ts = new Set<string>();
        for (const r of e.evidence_refs ?? []) { const c = claimsBy.get(r.claim_id); if (c?.topic) ts.add(c.topic); }
        if (ts.size) topicOfEntry.set(e.id, ts);
      }
      const byTopicGroup = new Map<string, Array<{ id: string; type: string }>>();
      for (const [id, ts] of topicOfEntry) for (const tp of ts) {
        const arr = byTopicGroup.get(tp) ?? [];
        arr.push({ id, type: p.verifiedEntries.find((e) => e.id === id)!.type });
        byTopicGroup.set(tp, arr);
      }
      for (const group of byTopicGroup.values()) {
        for (let i = 0; i < group.length; i++) for (let j = i + 1; j < group.length; j++) {
          const a = group[i]!, b = group[j]!;
          if (a.id === b.id) continue;
          if ((TYPE_ORDER[a.type] ?? 9) > (TYPE_ORDER[b.type] ?? 9)) rawEdges.push({ from: a.id, to: b.id, type: 'uses' });
          else if ((TYPE_ORDER[a.type] ?? 9) < (TYPE_ORDER[b.type] ?? 9)) rawEdges.push({ from: b.id, to: a.id, type: 'uses' });
        }
      }
      // 语义边拓扑剪枝（v0.5：LLM 标注环 406 确诊——belongs_to/references 应成 DAG；evidence 不参与）
      const { pruneSemanticCycles } = await import('../engine/graph-builder.js');
      // v0.5 图质量评审修复：evidence 按 (from,to) 去重（同一对多 claim 重复边 2333 条——评审 P1；
      //  查询只用连通性——重复边无信息增量且稀释边/节点比）
      {
        const seenPair = new Set<string>();
        const deduped: Edge[] = [];
        for (const e of rawEdges) {
          if (e.type === 'evidence') {
            const key = `${e.from}>${e.to}`;
            if (seenPair.has(key)) continue;
            seenPair.add(key);
          }
          deduped.push(e);
        }
        rawEdges.length = 0;
        rawEdges.push(...deduped);
      }
      const pruned = pruneSemanticCycles(rawEdges);
      const relatorPruned = rawEdges.length - pruned.length;
      p.edges = validateEdges(pruned, p.verifiedEntries).edges;
      return { edges: p.edges.length, supersedes_candidates: 0, relator: { ...relatorInfo, pruned_cycles: relatorPruned } };
    },

    'index-build': async () => ({ semantic: makeManifest() }),

    'domain-assembly': async (ctx: WorkspaceCtx) => {
      const sandboxIds = new Set(p.verifiedEntries.filter((e) => e.tier === 'U').map((e) => e.id));
      const gates = calcKpi({
        entries: p.verifiedEntries, claims: p.verifiedClaims, edges: p.edges,
        detectedConflicts: p.conflicts.length, registeredConflicts: p.conflicts.length,
        boundaryIncludes: input.boundary.includes, sandboxIds, verificationResults: p.verificationResults,
      });
      // v0.3 Firewall：内容安全判定（循环自证 FAIL 阻断；垄断/自引 WARN → CONDITIONAL）
      const firewall = evaluateFirewall(p.verifiedEntries, p.verifiedClaims);
      gates.source_entropy = firewall.source_entropy;
      gates.firewall_verdict = firewall.verdict;
      gates.status = applyFirewallToGate(gates.status, firewall);
      p.gates = gates;
      p.firewall = firewall;
      // v0.3 知识身份层：为每条 entry 烧入全局知识 ID（kid/fingerprint）——跨域/跨版本追踪的地基
      // v0.4 知识签名链：条目级 provenance（birth + verification）——回答"这条知识为什么存在"
      const now = new Date().toISOString();
      const provenance = {
        birth: {
          run: path.basename(ctx.runDir),
          extractor: 'extractor-pool-v0.6.0',
          model: input.llm ? 'llm-injected' : 'pre-extracted',
          prompt: 'extractor-v1+crystal-C1-C6',
          at: now,
        },
        verification: { protocol: '1.1.7', passed: true, at: now },
      };
      const assembledEntries = attachIdentity(p.verifiedEntries).map((en) => ({ ...en, provenance: { ...provenance } }));
      p.assembly = {
        domainId: input.domainId, domain: input.domain, version: '1.0.0',
        builderVersion: '0.6.0', verificationVersion: '1.1.7',
        boundary: input.boundary, authority: input.authority, buildMode: input.buildMode,
        nextReviewDue: input.nextReviewDue ?? new Date(Date.now() + 30 * 86400000).toISOString(),
        sandbox: { enabled: true, entry_count: sandboxIds.size, max_sandbox_age_days: 30 },
        entries: assembledEntries, sandboxIds,
        claims: p.verifiedClaims, edges: p.edges,
        verificationResults: p.verificationResults,
        conflicts: p.conflicts.map((c, i) => ({
          conflict_id: `cf-${new Date().toISOString().slice(0, 10).replaceAll('-', '')}-${String(i + 1).padStart(3, '0')}`,
          type: 'contradiction' as const, parties: [...c.parties], description: c.description,
          status: 'pending' as const, detected_at: new Date().toISOString(), detected_by: 'auto-verifier',
          history: [{ status: 'pending' as const, at: new Date().toISOString(), by: 'auto-verifier' }],
        })),
        gates,
        keywordIndex: buildKeywordIndex(p.verifiedEntries),
        semanticManifest: makeManifest() as unknown as Record<string, unknown>,
        ...(input.benchmark ? { benchmark: input.benchmark } : {}),
        buildInfo: { builder_version: '0.6.0', commit: 'p1-runners', runtime: { node: process.version, platform: process.platform, arch: process.arch }, build_time: new Date().toISOString(), llm_calls: input.llm ? 1 : 0 },
      };
      return { gates_status: gates.status, firewall: { verdict: firewall.verdict, source_entropy: firewall.source_entropy, single_source_rate: firewall.single_source_rate, circular: firewall.circular.length, self_refs: firewall.self_referential_claims.length } };
    },

    'quality-report': async () => ({ report: `QUALITY_REPORT: ${p.gates?.status} (entries=${p.verifiedEntries.length}, conflicts=${p.conflicts.length}, gate=${input.buildMode})` }),

    'runtime-register': async () => {
      if (!p.assembly) throw new Error('assembly missing');
      // v0.4 正确性硬保证：落盘前 JSON Schema 全量校验（domain.yaml+entries+edges）——坏包绝不写出
      const { kitValidate } = await import('../engine/kit-validate.js');
      const vld = await kitValidate(p.assembly);
      if (!vld.ok) {
        throw new Error(`构建产物校验失败（${vld.errors.length} 处）：\n` + vld.errors.slice(0, 10).map((e) => `  - ${e}`).join('\n'));
      }
      const kitDir = input.kitDir ?? path.join(process.cwd(), 'domain-kit', input.domainId);
      await writeKit(kitDir, p.assembly);
      if (input.registryDir) {
        await upsertDomain(input.registryDir, {
          domain_id: input.domainId, kit_path: kitDir, knowledge_version: p.assembly.version,
          builder_version: p.assembly.builderVersion, last_build_at: new Date().toISOString(),
        });
      }
      return { kit_dir: kitDir, registered: !!input.registryDir, validated: { ...vld.counts, errors: vld.errors.length } };
    },
  };
}
