/**
 * KDB engine/graph-index：图索引加速层（v0.4 二批——JSONL 仍是 SSOT，本层是读侧加速缓存）。
 * 现状（P5 完成前的真实成本）：resolve 每次调用现建 adjacency（O(E) 每次查询）。
 * 本层：buildGraphIndex 一次预建 → resolve 复用（opts.graphIndex）。
 * 语义与 resolve 内部完全一致（正确性对齐测试保证）；边数据不变——只是索引反规范化。
 */
import type { Edge } from './graph-builder.js';

export interface GraphIndex {
  /** 正向：from → edges（uses/references/evidence/belongs_to 可遍历类） */
  adjacency: Map<string, Edge[]>;
  /** 反向 belongs_to：to → froms（语义双向——概念↔术语） */
  reverseBelongsTo: Map<string, string[]>;
  /** 节点 → 全部相关联边（含 contradicts/supersedes——路径分 hasEdges 判定） */
  byNode: Map<string, Edge[]>;
}

const EDGE_TYPES: Record<Edge['type'], boolean> = {
  uses: true, references: true, evidence: true, belongs_to: true, contradicts: false, supersedes: false,
};

export function buildGraphIndex(edges: Edge[]): GraphIndex {
  const adjacency = new Map<string, Edge[]>();
  const reverseBelongsTo = new Map<string, string[]>();
  const byNode = new Map<string, Edge[]>();
  for (const e of edges) {
    // byNode：全部边（含 contradicts/supersedes——路径分/标注用）
    for (const n of [e.from, e.to]) {
      const list = byNode.get(n) ?? [];
      list.push(e);
      byNode.set(n, list);
    }
    if (e.type === 'belongs_to') {
      const list = reverseBelongsTo.get(e.to) ?? [];
      if (!list.includes(e.from)) list.push(e.from);
      reverseBelongsTo.set(e.to, list);
    }
    if (!EDGE_TYPES[e.type]) continue;
    const list = adjacency.get(e.from) ?? [];
    list.push(e);
    adjacency.set(e.from, list);
  }
  return { adjacency, reverseBelongsTo, byNode };
}

/** 节点是否参与图（有任意边——路径分 DIRECT/FUZZY 判定用） */
export function hasGraphSupport(idx: GraphIndex, nodeId: string): boolean {
  return (idx.byNode.get(nodeId)?.length ?? 0) > 0;
}
