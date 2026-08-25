/**
 * KDB engine stubs：核心引擎签名（P11 领域无感——本目录零领域词汇）。
 * 各引擎实现：M1 提供签名 + 最小实现；算法本体继承 MBDF-FLV（SSOT 见 EVALUATION_PROTOCOL.md）。
 */
import { createHash } from 'node:crypto';
import type { Claim, ChainLevel } from '../contracts/claim-contract.js';
import { claimSources, isIndependentChain } from '../contracts/claim-contract.js';
import { defaultConfidence } from './kpi-calculator.js';
import type { Entry, EntryType } from '../contracts/entry-contract.js';

/* ---------- claim-extractor：提取器注册表（book×5 视角 / case / expert / data） ---------- */
export type SourceKind = 'book' | 'case' | 'expert' | 'data';

export interface ExtractOutput {
  claims: Array<Omit<Claim, 'confidence_history' | 'current_confidence' | 'status' | 'date'> & {
    confidence: number; chain_level: ChainLevel; role: 'support' | 'oppose' | 'counter';
  }>;
  entry_drafts: Array<{
    id?: string; // 显式候选 id（draft-xxx —— 入库 id 稳定锚；无则 slug 兜底）
    type: EntryType; title: string; core: string; detail: string;
    boundary: string[]; counter_examples: string[];
    evidence_pre: string[]; cross_books: number;
    subdomain?: string; tags?: string[]; // 领域归属（coverage/belongs 判据——由源数据声明，引擎不猜）
  }>;
}

export interface Extractor {
  kind: SourceKind;
  perspective: string[]; // 视角（术语/概念/原则/框架/案例/边界反例…）
  extract(sourcePath: string, sourceMeta: unknown): Promise<ExtractOutput>;
}

export async function extractClaims(
  extractors: Extractor[],
  sources: Array<{ id: string; type: SourceKind; path: string; meta: unknown }>,
): Promise<ExtractOutput[]> {
  // M1 stub：按源类型路由到对应 extractor；实际实现为并行 sub-agent（MBDF-FLV 五类提取器思路）
  const out: ExtractOutput[] = [];
  for (const s of sources) {
    const ex = extractors.find((e) => e.kind === s.type);
    if (ex) out.push(await ex.extract(s.path, s.meta));
  }
  return out;
}

/* ---------- claim-filter：来源可追溯 + 独立链判定（协议 §1） ---------- */
export interface FilterResult {
  verified: Claim[];
  rejected: Claim[];
  diagnostics: string[];
}

/** 确定性 claim_id（P8 可复现：相同内容+来源 → 相同 id；冲突时追加序号） */
export function deterministicClaimId(statement: string, sourceRef: string, salt = ''): string {
  return 'ledger:' + createHash('sha256').update(`${statement}|${sourceRef}|${salt}`).digest('hex').slice(0, 12);
}

export function filterClaims(raw: ExtractOutput['claims'][], chainLevelDeclared: boolean): FilterResult {
  // M1 stub：核心实现 = L0-L4 判定 + 传播链（wording>60% / explicit_citation / shared_primary_source 默认独立）
  const all: FilterResult['verified'] = [];
  const rejected: FilterResult['verified'] = [];
  const diagnostics: string[] = [];
  const usedIds = new Map<string, number>();
  for (const group of raw) {
    for (const c of group) {
      if (!c.source_ref?.ref) {
        rejected.push(c as unknown as Claim);
        diagnostics.push(`claim rejected: missing source_ref (${JSON.stringify(c).slice(0, 60)}…)`);
      } else {
        const base = deterministicClaimId(c.claim_statement, c.source_ref.ref);
        const n = usedIds.get(base) ?? 0;
        usedIds.set(base, n + 1);
        const claim_id = n === 0 ? base : `${base}-${n}`;
        all.push({
          claim_id,
          claim_statement: c.claim_statement,
          source_ref: c.source_ref,
          chain_level: c.chain_level ?? 'L1',
          confidence_history: [{ stage: 'extract', value: c.confidence, at: new Date().toISOString() }],
          current_confidence: c.confidence,
          status: 'candidate',
          date: new Date().toISOString(),
          // v0.6 confidence/authority 修复：提取器若提供来源分级，不能在过滤层丢弃；
          // 缺省仍由 confidenceComponents 保守回落 B，不改变旧夹具语义。
          ...(c.tier_candidate ? { tier_candidate: c.tier_candidate } : {}),
          // v0.4 跨源共识透传（否则合并层毁于过滤层——sources 丢弃 → MB 恒败）
          ...(Array.isArray(c.sources) && c.sources.length ? { sources: c.sources as string[] } : {}),
          ...(c.consensus ? { consensus: c.consensus as Claim['consensus'] } : {}),
          // v0.5 原子化透传（condition/topic——主题槽是 evidence 精确绑定的通道）
          ...(c.condition ? { condition: c.condition as string } : {}),
          ...(c.topic ? { topic: c.topic as string } : {}),
        });
      }
    }
  }
  return { verified: all, rejected: rejected as unknown as Claim[], diagnostics };
}

/* ---------- entry-builder：RIA++ 思想 → 六类条目（§3.3） ---------- */
export interface EntryBuildInput {
  draft: ExtractOutput['entry_drafts'][number];
  claims: Claim[]; // 已 verified
}

export function buildEntry(input: EntryBuildInput): Entry {
  // RIA++ 映射（principle=I 自述+B 边界；framework=+steps；case=A1+可迁移要点…）。
  // id 规则：候选草案显式 ASCII id 优先（draft-frame-window → term/frame-window——links/图谱引用稳定）；
  //         无显式 id 时 slug 兜底（支持 Unicode——中文标题不再塌缩为 entry）。
  const draft = input.draft;
  // 独立自洽：无 claim_id 的 raw claim 先赋确定性 id（与 filterClaims 同源——否则 evidence_refs
  // undefined 回查命中首条（undefined===undefined），单书/多书证据数恒为 1）
  const claims = input.claims.map((c) => (c.claim_id ? c : { ...c, claim_id: deterministicClaimId(c.claim_statement, c.source_ref?.ref ?? '') }));
  // v0.5 id 规则修正：显式 draft.id 也须 ASCII（schema pattern ^[a-z0-9][a-z0-9-]*$——真实实验：
  //  v8 纪律下 LLM 偶发中文 draft-id（'推轨方向倒转-停住补偿'）→ kit-validate 拒 2 条）；
  //  非 ASCII → slug 兜底（slug 保留 Unicode 中文——同样不符合 pattern → 已改 slug 对非 ASCII 塌缩 entry-hash）
  const rawId = /^[a-z0-9][a-z0-9-]*$/i.test(draft.id ?? '') ? draft.id! : slug(draft.title);
  // v0.4 bug 修复：证据按 evidence_pre **匹配** claim_statement（此前全局 slice(0,2) 贪婪绑定——
  // 术语视角前两条同书 → 全体条目单源 REJECT；真实 LLM 路径暴露，预提取夹具掩盖）
  // v0.5 语义绑定收紧（真实实验：67 条"语义错配"= claim 挂错条目：
  //  LLM 的 evidence_pre 写入多主题关键词（如'轴线'条目写'景别'）+ 2-gram 共享≥1 过宽 → 跨主题误绑）
  //  ①匹配集 = evidence_pre + title + core 前缀（claims 必须与条目主题词面相关）
  //  ②claimMatches 共享 2-gram ≥2（'轴线'单词不再触发；共享≥2 = 至少两元词根重合）
  const anchorTerms = [...(draft.evidence_pre ?? []).map(String), draft.title, (draft.core ?? '').slice(0, 20)].filter(Boolean);
  const norm = (s: string) => s.replace(/\s+/g, '');
  // v0.5 绑定主键化：topic **精确**命中优先（'过肩'=topic ↔ 条目 anchor 含'过肩'——LLM 声明的主题语义对齐），
  //   statement 词面匹配兜底——此前 topic includes 双向把泛化 topic（'镜头'/'画幅'）绑进无关条目（v25 错配 23 条确诊）
  const normT = norm(draft.title);
  // v0.5 绑定主键化（v26 残余定性：LLM 自标 topic/evidence_pre 可错——topic 通道与**条目 title** 一致性校验：
  //   '过肩'⊂'过肩镜头' 绑 ✓；topic='镜头' vs title='镜流' 不绑 ✗——LLM 自标错词由 title 锚自纠）
  const topicHits = claims.filter((c) => {
    const t = norm(c.topic ?? '');
    return t && (t === normT || normT.includes(t) || t.includes(normT));
  });
  const mergedSet = new Set(topicHits);
  // v0.5 兜底终案：只与 title/core 匹配（evidence_pre 是 LLM 自标可错——v26/27 错配主源，退出匹配）；
  //  长句强门槛 + includes 短方≥4（'镜头' 2 字前缀不再命中长 claim）；仅补足至 4 条
  const baseTerms = [draft.title, (draft.core ?? '').slice(0, 20)].filter(Boolean);
  const need = Math.max(0, 4 - topicHits.length);
  const stmtHits = claims.filter((c) => !mergedSet.has(c) && baseTerms.some((e) => claimMatchesStrong(e, c.claim_statement))).slice(0, need);
  let matched = baseTerms.length ? (topicHits.length ? [...topicHits, ...stmtHits] : stmtHits) : claims.slice(0, 2);
  // v0.5 末档兜底：零命中时以 evidence_pre×普通匹配补足（保证 evidence_refs 非空——AJV 必存；
  //  仅无更高精度证据时启用；旧夹具（无 topic 短句）兼容——真实 v10 条目 topic 命中为主不受影响）
  if (!matched.length && (draft.evidence_pre ?? []).length) {
    const evTerms = (draft.evidence_pre ?? []).map(String).filter(Boolean);
    matched = claims.filter((c) => evTerms.some((e) => claimMatches(e, c.claim_statement))).slice(0, 4);
  }
  const matchedList = matched.slice(0, 4).map((c) => ({ claim_id: c.claim_id, role: 'support' as const }));  // v0.5 schema 归一（kit-validate 拦截的真实缺口）：LLM draft 常缺 type 特化字段
  //  framework.steps（必填 minItems 1）/ case.source_case（必填非空）——诚实处理不编造：
  //  ①framework 无 steps → 降级 concept（无步骤的方法论=概念/原则——不冒充框架）
  //  ②case 无 source_case → 回填匹配 claim 的书 ref（案例出处=书本身，非编造）；仍无 → 降级 concept
  let outType = draft.type;
  let steps: string[] | undefined;
  let sourceCase: string | undefined;
  // v0.5 type 归一：LLM 偶发自创类型（'technique'/'critical_view'——真实实验 3 条）→ 诚实降级 concept
  const VALID_TYPES = new Set(['term', 'concept', 'principle', 'framework', 'case', 'data']);
  if (!VALID_TYPES.has(outType as string)) outType = 'concept';
  if (outType === 'framework') {
    const rawSteps = (draft as { steps?: unknown }).steps;
    const s = Array.isArray(rawSteps) ? (rawSteps as unknown[]).filter((x): x is string => typeof x === 'string' && x.trim().length > 0) : [];
    if (s.length) steps = s; else outType = 'concept';
  }
  if (outType === 'case') {
    const rawSc = (draft as { source_case?: unknown }).source_case;
    const sc = typeof rawSc === 'string' && rawSc.trim() ? rawSc.trim() : (matched[0]?.source_ref?.ref ?? '');
    if (sc) sourceCase = sc; else outType = 'concept';
  }
  // v0.5 分级门禁实测化：tier 与 MB **同口径且同集合**（独立链 L3/L4 的源并集，且只用 evidence_refs
  //  前 4 条——真实实验破案：matched 全集含 L3 链（第 5+ 位）→ tier=S；MB 只看前 4 条 → 0 链 →
  //  63 条核心知识（景别/视点/轴线）被误拒；共识合并的 L3 claim 或两条 L3 独立书证 → S；L1 → A）
  const m4 = matched.slice(0, 4);
  const chainSources = new Set<string>();
  for (const c of m4) {
    if (isIndependentChain(c.chain_level)) for (const s of claimSources(c)) chainSources.add(s);
  }
  // v0.4 分级门禁：单书背书 confidence 按冻结公式计算（evidence 0.8/0.6 折扣——与 freeze 检查/晶体 CONSTRAINT 同源
  // 原硬编码 0.7：多书与单书同分——违背"A=单书经典（较弱背书）"的权威语义）
  const entry: Entry = {
    id: `${outType}/${rawId.replace(/^draft-/, '')}`,
    type: outType,
    title: draft.title,
    content: draft.core + (draft.detail ? `\n${draft.detail}` : ''),
    tier: chainSources.size >= 2 ? 'S' : 'A', // 与 MB 同口径：仅独立链源并集 ≥2 → S
    source_books: [{ ref: 'distill-candidate' }],
    evidence_refs: matchedList,
    confidence: 0.7,
    lifecycle: { status: 'active' },
    version: '1.0',
    ...(steps ? { steps } : {}),
    ...(sourceCase ? { source_case: sourceCase } : {}),
    ...(draft.subdomain ? { subdomain: draft.subdomain } : {}),
    ...(draft.tags ? { tags: draft.tags } : {}),
  } as Entry;
  // v0.6 连续 confidence：保留 3 位小数，避免写盘时把相邻条目重新压回同一档。
  entry.confidence = round3(Math.min(0.99, defaultConfidence(entry, claims)));
  return entry;
}

function round3(n: number): number { return Math.round(n * 1000) / 1000; }

function slug(s: string): string {
  // Unicode 字母/数字保留（中文标题可用）；标点与空白折叠为 '-'；空回落 'entry'
  // v0.5：schema id pattern（^[a-z0-9][a-z0-9-]*$）只认 ASCII——中文 slug 塌缩为 entry-<hash8>
  // （可复现；标题保留在 title 字段；真实实验：LLM 中文 draft-id 触发 kit-validate 拒）
  const base = s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '') || 'entry';
  return /^[a-z0-9][a-z0-9-]*$/.test(base) ? base : 'entry-' + createHash('sha256').update(s).digest('hex').slice(0, 8);
}

/** 证据匹配：双向包含 或 2-gram 同根（共享 ≥2 个 2-gram 且最长公共子串 ≥2）——
 *  v0.5 收紧：共享 ≥1 过宽（'轴线'单词 + 景别 claims 跨主题误绑——真实实验 67 条语义错配确诊）；
 *  共享 ≥2（如 '180度法则'↔'180°法则' 或 '景别选择'↔'景别原则' 同根）仍保留召回 */
export function claimMatches(rawEv: string, rawStmt: string): boolean {
  // 数字归一：'规则0'↔'规则1' / '180度法则'↔'185度法则' 同根（排序编号/版本变体≠异知识——跨源合并代表语句可能取任一条）
  const norm = (s: string) => s.replace(/\d+/gu, 'N');
  const a = norm(rawEv).replace(/\s+/g, '');
  const b = norm(rawStmt).replace(/\s+/g, '');
  if (a.includes(b) || b.includes(a)) return true;
  if (a.length < 2 || b.length < 2) return false;
  const grams = new Set(Array.from({ length: a.length - 1 }, (_, i) => a.slice(i, i + 2)));
  const shared = Array.from({ length: b.length - 1 }, (_, i) => b.slice(i, i + 2)).filter((g) => grams.has(g));
  if (shared.length < 2) return false;
  // 最长公共子串 ≥2（2-gram 命中即成立——此处再检查连续段）
  let best = 0;
  for (let i = 0; i < b.length; i++) {
    for (let j = i + 1; j <= b.length && j - i <= a.length; j++) {
      if (a.includes(b.slice(i, j))) best = Math.max(best, j - i);
    }
  }
  return best >= 2;
}

/** 强词面匹配（v0.5 兜底专用）：双向包含 或（普通门槛：共享≥2 2-gram 且 公共子串≥2；
 *  **长句（>20 字）额外要求 共享≥3 或 公共子串≥4**——防'镜头：摄影机捕捉…'类长泛化句的单词面撞入；
 *  短句（'景别原则'↔'景别选择原则'）不受累） */
export function claimMatchesStrong(rawEv: string, rawStmt: string): boolean {
  const normS = (s: string) => s.replace(/\d+/gu, 'N').replace(/\s+/g, '');
  const a = normS(rawEv);
  const b = normS(rawStmt);
  if ((a.includes(b) || b.includes(a)) && Math.min(a.length, b.length) >= 4) return true; // 短方言中≥4 字——'镜头' 2 字前缀不触发
  if (a.length < 2 || b.length < 2) return false;
  const grams = new Set(Array.from({ length: a.length - 1 }, (_, i) => a.slice(i, i + 2)));
  const shared = Array.from({ length: b.length - 1 }, (_, i) => b.slice(i, i + 2)).filter((g) => grams.has(g));
  if (shared.length < 2) return false;
  let best = 0;
  for (let i = 0; i < b.length; i++) {
    for (let j = i + 1; j <= b.length && j - i <= a.length; j++) {
      if (a.includes(b.slice(i, j))) best = Math.max(best, j - i);
    }
  }
  if (best < 2) return false;
  if (Math.max(a.length, b.length) > 20 && !(shared.length >= 3 || best >= 4)) return false;
  return true;
}

/* ---------- verifier：Verification Orchestrator（SSOT threshold_ref） ---------- */
export interface VerificationResult {
  claim: Claim;
  layers: Array<{ id: 'V-REF' | 'V-REAL' | 'V-NEG' | 'V-E2E' | 'V4-GATE'; status: 'pass' | 'fail' | 'na' | 'conditional'; detail: string }>;
  verdict: 'verified' | 'rejected' | 'conditional';
}

export function verifyClaim(claim: Claim, resources: Record<string, unknown>): VerificationResult {
  // M1 stub：实现挂 adapter/verifier-registry（V-REF 权威对照 / V-REAL 真实案例 / V-NEG 反例 / V-E2E / V4 语义不变量）
  return {
    claim,
    layers: [
      { id: 'V-REF', status: 'pass', detail: 'stub' },
      { id: 'V-REAL', status: resources.real_cases ? 'pass' : 'na', detail: 'stub' },
      { id: 'V-NEG', status: 'pass', detail: 'stub' },
      { id: 'V-E2E', status: 'pass', detail: 'stub' },
      { id: 'V4-GATE', status: 'pass', detail: 'stub' },
    ],
    verdict: 'verified',
  };
}

/* ---------- 其余引擎：签名占位（M2 实现） ---------- */
export function detectConflicts(entries: Entry[]): unknown[] { return []; }
export function buildGraph(entries: Entry[]): unknown[] { return []; } // M1：六类边归纳；supersedes→candidates
export function buildKeywordIndex(entries: Entry[]): Record<string, unknown> { return {}; }
export function assembleDomain(artifacts: Record<string, unknown>): unknown { return {}; }
export function calcKpi(stats: Record<string, number>): Record<string, unknown> { return {}; }
