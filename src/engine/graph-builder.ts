/**
 * KDB engine/graph-builder：六类边校验与冲突检测（提取后链路）。
 * 输入 = 蒸馏阶段产出的 claim_links（边声明）+ 定稿 entries/claims。
 * 职责：边合法性校验（悬挂/类型/方向）、counter-claim 冲突自动检测、
 *       六类边计数、supersedes 候选隔离（不产正式边）。
 */
import type { Entry } from '../contracts/entry-contract.js';
import type { Claim } from '../contracts/claim-contract.js';

export type EdgeType = 'uses' | 'references' | 'evidence' | 'belongs_to' | 'contradicts' | 'supersedes';

export interface Edge {
  from: string;
  to: string;
  type: EdgeType;
  conflict_id?: string;
  date?: string;
  note?: string;
}

export interface GraphResult {
  edges: Edge[];
  /** 悬挂边（引用不存在/removed 节点）：不静默丢弃——KPI 单列 dangling 计数使用（Kimi🔴1） */
  dangling: Edge[];
  supersedes_candidates: Array<{ from: string; to: string; reason: string }>;
  diagnostics: string[];
}

const ENTRY_ID_RE = /^(term|concept|principle|framework|case|data)\/[a-z0-9][a-z0-9-]*$/;

/** 边合法性校验（P9/§3.4）：节点存在 / 类型枚举 / contradicts 必须带 conflict_id / supersedes 必须带 date */
export function validateEdges(edges: Edge[], entries: Entry[]): GraphResult {
  const ids = new Set(entries.map((e) => e.id));
  const diagnostics: string[] = [];
  const valid: Edge[] = [];
  const dangling: Edge[] = [];
  for (const e of edges) {
    if (!ENTRY_ID_RE.test(e.from) || !ENTRY_ID_RE.test(e.to)) { diagnostics.push(`edge invalid id pattern: ${e.from}→${e.to}`); continue; }
    if (!ids.has(e.from) || !ids.has(e.to)) { diagnostics.push(`dangling edge: ${e.from}→${e.to}`); dangling.push(e); continue; }
    if (e.type === 'contradicts' && !e.conflict_id) { diagnostics.push(`contradicts missing conflict_id: ${e.from}→${e.to}`); continue; }
    if (e.type === 'supersedes' && !e.date) { diagnostics.push(`supersedes missing date: ${e.from}→${e.to}`); continue; }
    if (e.from === e.to) { diagnostics.push(`self edge: ${e.from}`); continue; }
    valid.push(e);
  }
  return { edges: valid, dangling, supersedes_candidates: [], diagnostics };
}

/** counter-claim 冲突自动检测：同一 claim 被不同条目以相反 role 引用 → 冲突候选 */
export function detectCounterConflicts(entries: Entry[], claims: Claim[], seed: number):
  Array<{ parties: [string, string]; description: string }> {
  const byClaim = new Map<string, Array<{ entry: string; role: string }>>();
  for (const en of entries) {
    for (const r of en.evidence_refs ?? []) {
      const list = byClaim.get(r.claim_id) ?? [];
      list.push({ entry: en.id, role: r.role ?? 'support' });
      byClaim.set(r.claim_id, list);
    }
  }
  const conflicts: Array<{ parties: [string, string]; description: string }> = [];
  for (const [cid, refs] of byClaim) {
    const supporters = refs.filter((r) => r.role === 'support').map((r) => r.entry);
    const opposers = refs.filter((r) => r.role === 'oppose' || r.role === 'counter').map((r) => r.entry);
    for (const s of supporters) {
      for (const o of opposers) {
        if (s !== o) {
          conflicts.push({
            parties: [s, o],
            description: `对 claim ${cid} 的解释立场相反（支持 vs 反对）`,
          });
        }
      }
    }
  }
  return conflicts;
}

/** 语义边拓扑剪枝（v0.5：LLM 标注的 belongs_to/references 可能成环——406 环确诊：
 *  层级/引用/替代/使用应构成 DAG；贪心去环=按边序保留，加边会成环则删（确定性、保底图）；
 *  evidence 无向共引用不参与（不计环）。 */
export function pruneSemanticCycles(edges: Edge[]): Edge[] {
  const semantics = edges.filter((e) => e.type !== 'evidence');
  const keeps: Edge[] = [];
  const adj = new Map<string, string[]>();
  const reachable = (from: string, to: string): boolean => {
    if (from === to) return true;
    const stack = [from];
    const seen = new Set<string>();
    while (stack.length) {
      const n = stack.pop()!;
      if (n === to) return true;
      if (seen.has(n)) continue;
      seen.add(n);
      for (const m of adj.get(n) ?? []) stack.push(m);
    }
    return false;
  };
  for (const e of semantics) {
    if (reachable(e.to!, e.from!)) continue; // to→from 已可达 → 加 from→to 成环 → 删
    keeps.push(e);
    const list = adj.get(e.from!) ?? [];
    list.push(e.to!);
    adj.set(e.from!, list);
  }
  return [...edges.filter((e) => e.type === 'evidence'), ...keeps];
}

/** DFS 环检测（KPI-8 正确性）：有向图上任意长度环（A→B→C→A）——M1 完整实现 */
export function detectCyclesDirect(edges: Edge[], validIds: Set<string>): number {
  const adj = new Map<string, string[]>();
  for (const e of edges) {
    if (!validIds.has(e.from) || !validIds.has(e.to)) continue;
    const list = adj.get(e.from) ?? [];
    list.push(e.to);
    adj.set(e.from, list);
  }
  let cycles = 0;
  const global = new Set<string>();
  const dfs = (node: string, path: Set<string>): boolean => {
    if (path.has(node)) return true;
    if (global.has(node)) return false;
    path.add(node);
    for (const n of adj.get(node) ?? []) {
      if (dfs(n, path)) { cycles += 1; return true; }
    }
    path.delete(node);
    global.add(node);
    return false;
  };
  for (const n of adj.keys()) { if (!global.has(n)) dfs(n, new Set()); }
  return cycles;
}

/** 图统计（DOMAIN KPI 输入）：节点计数/六类边计数/孤立率/环检测（sandbox 与 removed 排除） */
export function graphStats(edges: Edge[], entries: Entry[], sandboxIds: Set<string> = new Set()): {
  node_count: number; edge_counts: Record<EdgeType, number>; isolated_ratio: number; cycles: number;
} {
  const formal = entries.filter((e) => !sandboxIds.has(e.id) && e.lifecycle.status !== 'removed');
  const ids = new Set(formal.map((e) => e.id));
  const connected = new Set<string>();
  const edge_counts: Record<EdgeType, number> = { uses: 0, references: 0, evidence: 0, belongs_to: 0, contradicts: 0, supersedes: 0 };
  for (const e of edges) {
    if (!ids.has(e.from) || !ids.has(e.to)) continue; // 悬挂边不计入（KPI 单列 dangling）
    edge_counts[e.type] += 1;
    connected.add(e.from); connected.add(e.to);
  }
  const isolated = formal.filter((en) => !connected.has(en.id)).length;
  // 环检测：DFS（任意长度环）
  const cycles = detectCyclesDirect(edges, ids);
  return {
    node_count: formal.length,
    edge_counts,
    isolated_ratio: formal.length ? isolated / formal.length : 0,
    cycles,
  };
}
