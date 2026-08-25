/**
 * KDB engine/vector-store-faiss：faiss 适配通道（百万级触发器就绪——v0.4）。
 * 立场：
 *  - 接口冻结（VectorStoreProvider 同形）——faiss 只是后端；上层零改动。
 *  - faiss-node 是原生依赖（本环境无）：**动态探测**，缺失/失败 → 回退 LSH（meta 标注 provider_fallback）。
 *  - 契约按 faiss-node IndexFlatL2 同形（add/search/write——窄而真；部署时由 verify-faiss 探针实测）。
 *  - 得分语义：faiss 返回 L2 距离 → 映射 score = 1/(1+d)（单调递减，消费者只比较大小）。
 */
import type { VectorRecord, VectorStoreProvider } from './vector-store.js';

/** faiss 后端窄契约（与 faiss-node IndexFlatL2 同形；mock/真实实现皆可注入） */
export interface FaissClientLike {
  dim: number;
  add(vecs: Float32Array[]): void;
  search(q: Float32Array, k: number): Promise<{ labels: number[]; distances: number[] }>;
  write(path: string): void;
}

export class FaissStore implements VectorStoreProvider {
  readonly kind = 'faiss' as const;
  private records: VectorRecord[] = [];
  constructor(private client: FaissClientLike) {}

  async upsert(records: VectorRecord[]): Promise<void> {
    if (records.length) this.client.add(records.map((r) => new Float32Array(r.embedding)));
    this.records.push(...records);
  }

  async search(q: number[], topK: number): Promise<Array<{ id: string; score: number }>> {
    const { labels, distances } = await this.client.search(new Float32Array(q), topK);
    const out: Array<{ id: string; score: number }> = [];
    for (let i = 0; i < labels.length; i++) {
      const rec = this.records[labels[i]!];
      if (!rec) continue;
      out.push({ id: rec.id, score: Number((1 / (1 + distances[i]!)).toFixed(6)) }); // L2 距离 → 单调得分
    }
    return out;
  }

  async count(): Promise<number> { return this.records.length; }

  async save(dir: string): Promise<void> {
    const { writeFile, mkdir } = await import('node:fs/promises');
    await mkdir(dir, { recursive: true });
    this.client.write(dir + '/faiss.index');
    await writeFile(dir + '/records.jsonl', this.records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf-8');
  }

  async load(dir: string): Promise<void> {
    const { readFile } = await import('node:fs/promises');
    try {
      this.records = (await readFile(dir + '/records.jsonl', 'utf-8')).trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
      // 索引重建：记录镜像含嵌入 → 向注入 client 重放（部署方也可先 readIndex 注入——本层保证可恢复）
      if (this.records.length) this.client.add(this.records.map((r) => new Float32Array(r.embedding)));
    } catch { this.records = []; }
  }
}

/** faiss-node 动态探测（本环境缺失 → undefined；部署机安装后自动生效） */
export async function tryCreateFaissStore(): Promise<FaissStore | null> {
  try {
    const spec = 'faiss-node';
    const mod = (await import(spec)) as { default?: { IndexFlatL2?: unknown }; IndexFlatL2?: unknown };
    const Ctor = (mod.default ?? mod) as { IndexFlatL2?: new (dim: number) => unknown };
    if (typeof Ctor.IndexFlatL2 !== 'function') return null;
    return new FaissStore(makeClientLegacy(Ctor.IndexFlatL2 as new (dim: number) => unknown));
  } catch {
    return null; // 未安装/加载失败 → 调用方回退 lsh/ivf
  }
}

type LegacyFlat = { add(v: Float32Array[]): void; search(q: Float32Array, k: number): { labels: number[]; distances: number[] }; write(p: string): void };
function makeClientLegacy(Ctor: new (dim: number) => unknown): FaissClientLike {
  let idx: LegacyFlat | null = null;
  let dim = 0;
  const ensure = (d: number): LegacyFlat => {
    if (!idx || dim !== d) { dim = d; idx = new Ctor(d) as LegacyFlat; }
    return idx;
  };
  const self: FaissClientLike = {
    get dim() { return dim; },
    add(vecs) { ensure((self.dim || vecs[0]?.length) ?? 0).add(vecs); },
    search(q, k) { return Promise.resolve(ensure(q.length).search(q, k)); },
    write(p) { ensure(dim).write(p); },
  };
  return self;
}
