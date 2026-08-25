/**
 * KDB engine/cross-source-merger：跨源共识聚合层（v0.4 立项——MB≥2 多书真实化）。
 * 问题（宿主实测确诊）：三本书对同一知识点的表述不同 → 各书 claims 独立、单源 → MB≥2 恒败 → 零条目。
 * 答案：提取碎片层之上做**共识归并**——
 *  ① 归一指纹（NFKC/空白剥离/小写——复用知识身份规范化精神）
 *  ② 相似聚类（双向包含 or 2-gram 重叠：最长公共子串≥2 且共享 2-gram ≥1——确定性，阈值冻结）
 *  ③ 群组 → 一条**共识 claim**：representative 文本（置信最高→字典序）；sources[]（全部独立源）；
 *     跨书源 ≥2 → chain_level 升 L3（独立证据链）；consensus 审计（member_count/merged_from）
 * 设计裁决：**合并取代**原碎片（claim=原子事实+其证据链；多源=该事实的多书背书）——碎片仍存于 merged_from
 * 审计；确定性：稳定排序 + 固定阈值（同输入同输出）。
 */
import { createHash } from 'node:crypto';
import type { Claim } from '../contracts/claim-contract.js';

export interface CrossSourceOptions {
  /** 2-gram 模糊匹配开关（默认开——'景别选择'↔'景别原则' 同根合并） */
  fuzzy?: boolean;
}

/** 归一指纹：NFKC + 去空白/标点 + 小写 */
export function claimNormalized(s: string): string {
  return s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

/** 最长公共子串长度（O(n·m·k) 朴素；claim 短文本——足够） */
export function longestCommonSubstring(a: string, b: string): number {
  let best = 0;
  for (let i = 0; i < a.length; i++) {
    for (let j = 0; j < b.length; j++) {
      let k = 0;
      while (i + k < a.length && j + k < b.length && a[i + k] === b[j + k]) k += 1;
      if (k > best) best = k;
    }
  }
  return best;
}

/** 同根判定：精确归一相同 或（最长公共子串 ≥2 且 重叠系数 ≥0.6——较短方 2-gram 绝大多数被长方言中）
 *  过并防护：'主线规则'↔'附属规则'（1/3 不并）；'规则甲'↔'规则乙'（1/2=0.5 <0.6 不并——仅共享双字前缀不是同知识）；
 *  '规则甲'↔'规则甲独立'（2/2=1.0 并）；'景别选择'↔'景别选择原则'（3/3 并）。
 *  v0.5 收紧（0.5→0.6）：旧阈值下'规则甲/规则乙'被过并成一条 → 条目证据绑定错位（真实实验 67 语义错配的部分成因） */
export function sameKnowledge(a: string, b: string, fuzzy = true): boolean {
  const na = claimNormalized(a);
  const nb = claimNormalized(b);
  if (na === nb) return true;
  if (!fuzzy || na.length < 2 || nb.length < 2) return false;
  if (longestCommonSubstring(na, nb) < 2) return false;
  const short = na.length <= nb.length ? na : nb;
  const long = na.length <= nb.length ? nb : na;
  const grams = new Set(Array.from({ length: long.length - 1 }, (_, i) => long.slice(i, i + 2)));
  const shared = Array.from({ length: short.length - 1 }, (_, i) => short.slice(i, i + 2)).filter((g) => grams.has(g)).length;
  return shared / Math.max(1, short.length - 1) >= 0.6;
}

/** 群组：确定性顺序遍历 + 首见即代表 */
export function groupByConsensus(claims: Array<Record<string, unknown>>, opts: CrossSourceOptions = {}): Array<Array<Record<string, unknown>>> {
  const groups: Array<Array<Record<string, unknown>>> = [];
  for (const c of claims) {
    const stmt = String(c.claim_statement ?? '');
    let hit = groups.find((g) => sameKnowledge(stmt, String(g[0]!.claim_statement ?? ''), opts.fuzzy !== false) && sameKnowledge(stmt, String(g[0]!.claim_statement ?? ''), true));
    if (!hit) {
      // 组内任一成员同根即并入（代表判定之外——防代表偏倚漏并）
      for (const g of groups) {
        if (g.some((m) => sameKnowledge(stmt, String(m.claim_statement ?? ''), opts.fuzzy !== false))) { hit = g; break; }
      }
    }
    if (hit) hit.push(c);
    else groups.push([c]);
  }
  return groups;
}

/** 共识合并：群组 → 单条共识 claim（合并取代 + 审计） */
export function mergeConsensusGroup(group: Array<Record<string, unknown>>, sourceBookIds: Set<string> | null = null): Record<string, unknown> {
  const representative = [...group].sort((a, b) => {
    const ca = Number(a.confidence ?? 0); const cb = Number(b.confidence ?? 0);
    if (cb !== ca) return cb - ca;
    return String(b.claim_statement ?? '').localeCompare(String(a.claim_statement ?? ''));
  })[0]!;
  const sources = new Set<string>();
  const mergedFrom: string[] = [];
  const bookIds = new Set<string>();
  for (const c of group) {
    const ref = String((c as { source_ref?: { ref?: unknown } }).source_ref?.ref ?? '?');
    if (ref && ref !== '?') sources.add(ref);
    for (const s of Array.isArray((c as { sources?: unknown }).sources) ? (c as { sources: string[] }).sources : []) sources.add(String(s));
    if (c.claim_id) mergedFrom.push(String(c.claim_id));
    for (const bid of (c as { book_ids?: string[] }).book_ids ?? []) bookIds.add(String(bid));
  }
  if (sourceBookIds) for (const bid of sourceBookIds) bookIds.add(bid);
  // 跨书源判定：distinct 源 ≥2（含 unknown 源不参与）或 book_ids ≥2
  const crossBook = sources.size >= 2 || bookIds.size >= 2;
  // claim_id：以代表语句+排序源生成确定性 id（跨运行稳定）
  const base = 'ledger:consensus-' + createHash('sha256').update(claimNormalized(String(representative.claim_statement ?? ''))).digest('hex').slice(0, 12);
  return {
    ...representative,
    claim_id: base,
    claim_statement: representative.claim_statement,
    source_ref: representative.source_ref,
    sources: [...sources].sort(),
    chain_level: crossBook ? 'L3' : (representative.chain_level ?? 'L1'),
    consensus: { member_count: group.length, merged_from: mergedFrom.sort() },
  };
}

/** 入口：跨源聚合（原始 claim 列表 → 共识 claim 列表） */
export function crossSourceConsensus(claims: Array<Record<string, unknown>>, opts: CrossSourceOptions = {}): Array<Record<string, unknown>> {
  const groups = groupByConsensus(claims, opts);
  return groups.map((g) => mergeConsensusGroup(g, null));
}
