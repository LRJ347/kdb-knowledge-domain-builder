/**
 * KDB engine/knowledge-firewall：知识污染检测器（v0.3 首个落地，GPT 建议 ★★★★★）。
 * 定位：P10 管"路径隔离"（runtime 不进包），本层管"内容安全"（错误知识不进包）。
 * 检测三维：
 *  A. 循环自证污染：entry 的证据链形成自证环（entry→claim→来源为域内条目→…→回环）
 *  B. 单源垄断：source_entropy（域级归一化熵）过低 + 主导源占比（single_source_rate）过高
 *  C. 证据失真：claim 的 source_ref 指向域内条目标题（"引用条目当外部证据"）
 * 裁定：循环命中 → FAIL（阻断出包，人工裁决）；垄断率超标 → WARN（CONDITIONAL 标注）。
 */
import type { Entry } from '../contracts/entry-contract.js';
import type { Claim } from '../contracts/claim-contract.js';
import { claimSources } from '../contracts/claim-contract.js';

export interface FirewallResult {
  circular: Array<{ path: string[]; note: string }>;
  self_referential_claims: Array<{ claim_id: string; entry: string; note: string }>;
  source_entropy: number;            // 归一化信息熵（0-1；越低越垄断）
  single_source_rate: number;        // 主导源引用占比（>0.6 单源垄断 WARN）
  verdict: 'PASS' | 'WARN' | 'FAIL';
  notes: string[];
}

/** A+C：循环自证 + 引用条目当证据（claim.source_ref.ref 命中域内条目标题） */
export function detectCircularEvidence(entries: Entry[], claims: Claim[]): { circular: FirewallResult['circular']; self_refs: FirewallResult['self_referential_claims'] } {
  const titles = new Map(entries.map((e) => [e.title, e.id]));
  const selfRefs: FirewallResult['self_referential_claims'] = [];
  // 图：entryId → 其 claim 来源中命中域内条目的 id 集（"把条目当外部证据"的边）
  const graph = new Map<string, Set<string>>();
  for (const en of entries) {
    const srcIds = new Set<string>();
    for (const ref of en.evidence_refs ?? []) {
      const claim = claims.find((c) => c.claim_id === ref.claim_id);
      if (!claim) continue;
      const srcTitle = claim.source_ref?.ref ?? '';
      // C：来源是域内条目（标题匹配）→ 引用条目当外部证据（WARN）
      if (titles.has(srcTitle)) {
        selfRefs.push({ claim_id: claim.claim_id, entry: en.id, note: `claim 来源「${srcTitle}」为域内条目（非外部证据）` });
        srcIds.add(titles.get(srcTitle)!);
      }
    }
    if (srcIds.size) graph.set(en.id, srcIds);
  }
  // A：真环检测（DFS 染色）——自证明环 → FAIL；单边自引不算环（只 WARN）
  const circular: FirewallResult['circular'] = [];
  const state = new Map<string, number>(); // 0 未访 / 1 在栈 / 2 完成
  const stack: string[] = [];
  const dfs = (id: string) => {
    state.set(id, 1); stack.push(id);
    for (const n of graph.get(id) ?? []) {
      const s = state.get(n) ?? 0;
      if (s === 1) {
        const idx = stack.indexOf(n);
        circular.push({ path: [...stack.slice(idx), n], note: `自证环：${stack.slice(idx).join(' → ')} → ${n}（条目的证据源又在域内形成闭环）` });
      } else if (s === 0) dfs(n);
    }
    stack.pop(); state.set(id, 2);
  };
  for (const id of graph.keys()) if (!(state.get(id) ?? 0)) dfs(id);
  return { circular, self_refs: selfRefs };
}

/** B：来源分布（域级聚合，不是条目级——条目级多源由 MB≥2 门禁负责）
 *  source_entropy：全部被引用 claim 的 source_ref.ref 归一化熵（1 来源 → 0；均衡 → 1）
 *  single_source_rate：主导源引用占比（>0.6 单源垄断 WARN） */
export function sourceDistribution(entries: Entry[], claims: Claim[]): { source_entropy: number; single_source_rate: number } {
  const counts = new Map<string, number>();
  for (const en of entries) {
    for (const r of en.evidence_refs ?? []) {
      const c = claims.find((cl) => cl.claim_id === r.claim_id);
      if (!c) continue;
      // v0.4 跨源共识：计入 sources 并集（多书共识 claim 的背书全入熵）
      const srcs = claimSources(c);
      for (const s of srcs) counts.set(s, (counts.get(s) ?? 0) + 1);
      if (!srcs.size) counts.set(c.source_ref?.ref ?? '?', (counts.get(c.source_ref?.ref ?? '?') ?? 0) + 1);
    }
  }
  const total = [...counts.values()].reduce((a, b) => a + b, 0);
  if (!total) return { source_entropy: 1, single_source_rate: 0 };
  let h = 0;
  for (const n of counts.values()) {
    const p = n / total;
    h -= p * Math.log(p);
  }
  const maxH = Math.log(Math.max(1, counts.size));
  const dominant = Math.max(...counts.values()) / total;
  return {
    source_entropy: counts.size <= 1 ? 0 : Number((h / maxH).toFixed(3)),
    single_source_rate: Number(dominant.toFixed(3)),
  };
}

/** 全量判定：循环 FAIL；自引/垄断 WARN；否则 PASS */
export function evaluateFirewall(entries: Entry[], claims: Claim[]): FirewallResult {
  const { circular, self_refs } = detectCircularEvidence(entries, claims);
  const { source_entropy, single_source_rate } = sourceDistribution(entries, claims);
  const notes: string[] = [];
  if (circular.length) notes.push(`循环自证 ${circular.length} 处（FAIL）`);
  if (self_refs.length) notes.push(`引用条目当证据 ${self_refs.length} 处（WARN）`);
  if (source_entropy < 0.5) notes.push(`来源熵 ${source_entropy} < 0.5（来源过于集中，WARN）`);
  if (single_source_rate > 0.6) notes.push(`单源垄断率 ${single_source_rate} > 0.6（主导来源占比过高，WARN）`);

  const verdict: FirewallResult['verdict'] = circular.length ? 'FAIL' : notes.length ? 'WARN' : 'PASS';
  return {
    circular,
    self_referential_claims: self_refs,
    source_entropy,
    single_source_rate,
    verdict,
    notes,
  };
}

/** 门禁集成：FAIL → 阻断（出包为 FAILED）；WARN → CONDITIONAL */
export function applyFirewallToGate(status: 'PASSED' | 'CONDITIONAL' | 'FAILED', firewall: FirewallResult): 'PASSED' | 'CONDITIONAL' | 'FAILED' {
  if (firewall.verdict === 'FAIL') return 'FAILED';
  if (firewall.verdict === 'WARN' && status === 'PASSED') return 'CONDITIONAL';
  return status;
}
