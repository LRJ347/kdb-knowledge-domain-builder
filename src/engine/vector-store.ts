/**
 * KDB engine/vector-store：向量层（百万级语义检索——M6 路线的落地，v0.4）。
 * 立场：
 *  - 消费方=模型：语义召回的用途是"候选扩展"——主链永远是图遍历（P5 钉死：语义索引永不穿透 tier_floor）。
 *  - SSOT=entry 数据（JSONL/JSON）；向量是**build 侧缓存**（workspace .vector-cache，不进包——P10）。
 *  - provider 可插拔：接口与 faiss/pgvector/weaviate 同形——本实现是**零依赖确定性版**（生产可换 provider）。
 * 组件：
 *   hashEmbed     确定性词哈希嵌入（零依赖；dim 可配；L2 归一）
 *   BruteForceStore 线性扫描基线（≤10k 够用；对称基线=召回上限）
 *   IVFStore      近似检索：k-means-lite 质心（mini-batch 采样，确定性种子）+ nprobe 分片扫描
 *  文件分片持久化    .vector-cache/{domain}/ {meta.json, centroids.json, buckets/*.jsonl}
 */
import { mkdir, readFile, writeFile, readdir, rm } from 'node:fs/promises';
import path from 'node:path';

/* ============ 嵌入（确定性零依赖） ============ */

export interface VectorRecord { id: string; embedding: number[] }

/** 确定性词哈希嵌入：token（复用 keyword tokenize）→ BOS 哈希求和 → L2 归一（零依赖；生产换 embedFn 同形） */
export function hashEmbed(text: string, dim = 128): number[] {
  const vec = new Array<number>(dim).fill(0);
  const tokens = tokenizeSimple(text);
  for (const t of tokens) {
    let h = 2166136261 >>> 0;
    for (let i = 0; i < t.length; i++) { h ^= t.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
    const idx = h % dim;
    const sign = (h >>> 31) === 1 ? 1 : -1;
    vec[idx] = (vec[idx] ?? 0) + sign * (1 + ((h >>> 16) % 100) / 100);
  }
  let norm = 0;
  for (const v of vec) norm += v * v;
  norm = Math.sqrt(norm) || 1;
  return vec.map((v) => v / norm);
}

function tokenizeSimple(s: string): string[] {
  const out: string[] = [];
  const cjk = s.match(/[\u4e00-\u9fff]+/g) ?? [];
  for (const seg of cjk) {
    out.push(seg);
    for (let i = 0; i + 2 <= seg.length; i++) out.push(seg.slice(i, i + 2));
  }
  for (const w of (s.match(/[a-zA-Z0-9][a-zA-Z0-9-]*/g) ?? [])) out.push(w.toLowerCase());
  return out;
}

export function cosine(a: number[], b: number[]): number {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb) || 1);
}

/* ============ Provider 契约 ============ */

export interface VectorStoreProvider {
  readonly kind: 'brute' | 'ivf' | 'lsh' | 'faiss';
  upsert(records: VectorRecord[]): Promise<void>;
  search(q: number[], topK: number, nprobe?: number): Promise<Array<{ id: string; score: number }>>;
  count(): Promise<number>;
  save(dir: string): Promise<void>;
  load(dir: string): Promise<void>;
}

/* ============ BruteForce（基线——召回上限） ============ */

export class BruteForceStore implements VectorStoreProvider {
  readonly kind = 'brute' as const;
  private items: VectorRecord[] = [];
  async upsert(records: VectorRecord[]): Promise<void> { this.items.push(...records); }
  async search(q: number[], topK: number): Promise<Array<{ id: string; score: number }>> {
    return this.items
      .map((r) => ({ id: r.id, score: cosine(q, r.embedding) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, topK);
  }
  async count(): Promise<number> { return this.items.length; }
  async save(dir: string): Promise<void> {
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'brute.jsonl'), this.items.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf-8');
  }
  async load(dir: string): Promise<void> {
    const f = path.join(dir, 'brute.jsonl');
    try {
      this.items = (await readFile(f, 'utf-8')).trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    } catch { this.items = []; }
  }
}

/* ============ IVF（k-means-lite + nprobe 分片扫描） ============ */

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface IvfOptions { nlist?: number; sample?: number; iters?: number; seed?: number }

export class IVFStore implements VectorStoreProvider {
  readonly kind = 'ivf' as const;
  private centroids: number[][] = [];
  private buckets: Map<number, VectorRecord[]> = new Map();
  constructor(private opts: IvfOptions = {}) {}

  async upsert(records: VectorRecord[]): Promise<void> {
    if (!this.centroids.length && records.length) this.train(records);
    for (const r of records) {
      const b = this.assign(r.embedding);
      const list = this.buckets.get(b) ?? [];
      list.push(r);
      this.buckets.set(b, list);
    }
  }

  private train(records: VectorRecord[]): void {
    const nlist = this.opts.nlist ?? Math.max(1, Math.round(Math.sqrt(records.length)));
    const sample = records.slice(0, this.opts.sample ?? 8000); // 采样训练（O(N·nlist·dim) 训练在 300k 级是分钟级——基准驱动事实）
    const rnd = mulberry32(this.opts.seed ?? 42);
    // k-means-lite：随机质心初始化 + 固定轮数迭代（确定性种子；训练只用采样集）
    const centroids: number[][] = [];
    const picked = new Set<number>();
    while (centroids.length < nlist && picked.size < sample.length) {
      const i = Math.floor(rnd() * sample.length);
      if (!picked.has(i)) { picked.add(i); centroids.push([...sample[i]!.embedding]); }
    }
    for (let it = 0; it < (this.opts.iters ?? 3); it++) {
      const dim = centroids[0]?.length ?? 0;
      const sums = centroids.map(() => new Array<number>(dim).fill(0));
      const counts = new Array<number>(centroids.length).fill(0);
      for (const rec of sample) {
        const b = nearest(rec.embedding, centroids);
        const s = sums[b]!;
        for (let d = 0; d < dim; d++) s[d]! += rec.embedding[d]!;
        counts[b]! += 1;
      }
      for (let b = 0; b < centroids.length; b++) {
        if (counts[b]! === 0) continue;
        const c = centroids[b]!;
        const s = sums[b]!;
        let norm = 0;
        for (let d = 0; d < c.length; d++) { c[d] = s[d]! / counts[b]!; norm += c[d]! * c[d]!; }
        norm = Math.sqrt(norm) || 1;
        for (let d = 0; d < c.length; d++) c[d] = c[d]! / norm;
      }
    }
    this.centroids = centroids;
  }

  private assign(v: number[]): number {
    return nearest(v, this.centroids);
  }

  async search(q: number[], topK: number, nprobe = 8): Promise<Array<{ id: string; score: number }>> {
    if (!this.centroids.length) return [];
    // 近邻质心：按 query-质心 相似度取前 nprobe 个 bucket，桶内线性扫
    const scoredBuckets = this.centroids
      .map((c, i) => ({ i, s: cosine(q, c) }))
      .sort((a, b) => b.s - a.s)
      .slice(0, Math.max(1, nprobe));
    const hits: Array<{ id: string; score: number }> = [];
    for (const { i } of scoredBuckets) {
      for (const r of this.buckets.get(i) ?? []) {
        const s = cosine(q, r.embedding);
        if (hits.length < topK || s > hits[hits.length - 1]!.score) {
          hits.push({ id: r.id, score: s });
          hits.sort((a, b) => b.score - a.score);
          if (hits.length > topK) hits.pop();
        }
      }
    }
    return hits;
  }

  async count(): Promise<number> {
    let n = 0;
    for (const list of this.buckets.values()) n += list.length;
    return n;
  }

  async save(dir: string): Promise<void> {
    await mkdir(dir, { recursive: true });
    await rm(path.join(dir, 'buckets'), { recursive: true, force: true });
    await writeFile(path.join(dir, 'centroids.json'), JSON.stringify({ nlist: this.centroids.length, centroids: this.centroids }), 'utf-8');
    for (const [b, list] of [...this.buckets.entries()].sort((x, y) => x[0] - y[0])) {
      await mkdir(path.join(dir, 'buckets'), { recursive: true });
      await writeFile(path.join(dir, 'buckets', `${String(b).padStart(6, '0')}.jsonl`), list.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf-8');
    }
  }

  async load(dir: string): Promise<void> {
    try {
      const meta = JSON.parse(await readFile(path.join(dir, 'centroids.json'), 'utf-8')) as { centroids: number[][] };
      this.centroids = meta.centroids;
      this.buckets = new Map();
      let files: string[] = [];
      try { files = await readdir(path.join(dir, 'buckets')); } catch { files = []; }
      for (const f of files.filter((x) => x.endsWith('.jsonl'))) {
        const b = Number(f.replace('.jsonl', ''));
        const lines = (await readFile(path.join(dir, 'buckets', f), 'utf-8')).trim().split('\n').filter(Boolean);
        this.buckets.set(b, lines.map((l) => JSON.parse(l)));
      }
    } catch { this.centroids = []; this.buckets = new Map(); }
  }
}

function nearest(v: number[], centroids: number[][]): number {
  let best = 0, bestS = -Infinity;
  for (let i = 0; i < centroids.length; i++) {
    const s = cosine(v, centroids[i]!);
    if (s > bestS) { bestS = s; best = i; }
  }
  return best;
}

/* ============ LSH（随机超平面分桶——300k 级建库秒级；消费 100k+ 的默认路径） ============ */

export interface LshOptions { m?: number; radius?: number; seed?: number }

export class LSHStore implements VectorStoreProvider {
  readonly kind = 'lsh' as const;
  private planes: number[][] = [];
  private buckets: Map<string, VectorRecord[]> = new Map();
  constructor(private opts: LshOptions = {}) {}

  private init(dim: number): void {
    if (this.planes.length) return;
    const m = this.opts.m ?? 8;
    const rnd = mulberry32(this.opts.seed ?? 7);
    // 随机超平面（确定性种子；向量已 L2 归一——平面法向量不必归一）
    this.planes = Array.from({ length: m }, () => Array.from({ length: dim }, () => rnd() * 2 - 1));
  }

  private bucketOf(v: number[]): string {
    let code = 0;
    for (let p = 0; p < this.planes.length; p++) {
      const pl = this.planes[p]!;
      let dot = 0;
      for (let d = 0; d < v.length; d++) dot += v[d]! * pl[d]!;
      if (dot > 0) code |= 1 << p;
    }
    return code.toString(36);
  }

  async upsert(records: VectorRecord[]): Promise<void> {
    if (!records.length) return;
    this.init(records[0]!.embedding.length);
    for (const r of records) {
      const b = this.bucketOf(r.embedding);
      const list = this.buckets.get(b) ?? [];
      list.push(r);
      this.buckets.set(b, list);
    }
  }

  async search(q: number[], topK: number, radiusOverride?: number): Promise<Array<{ id: string; score: number }>> {
    this.init(q.length);
    const m = this.planes.length;
    const radius = radiusOverride ?? this.opts.radius ?? 1;
    const qCode = parseInt(this.bucketOf(q), 36);
    const codesRead: number[] = [qCode];
    for (let bit = 0; bit < m && radius >= 1; bit++) codesRead.push(qCode ^ (1 << bit));
    if (radius >= 2) for (let b1 = 0; b1 < m; b1++) for (let b2 = b1 + 1; b2 < m; b2++) codesRead.push(qCode ^ (1 << b1) ^ (1 << b2));
    const hits: Array<{ id: string; score: number }> = [];
    for (const c of codesRead) {
      for (const r of this.buckets.get(c.toString(36)) ?? []) {
        const s = cosine(q, r.embedding);
        if (hits.length < topK || s > hits[hits.length - 1]!.score) {
          hits.push({ id: r.id, score: s });
          hits.sort((a, b) => b.score - a.score);
          if (hits.length > topK) hits.pop();
        }
      }
    }
    return hits;
  }

  async count(): Promise<number> {
    let n = 0;
    for (const list of this.buckets.values()) n += list.length;
    return n;
  }

  async save(dir: string): Promise<void> {
    await mkdir(dir, { recursive: true });
    await rm(path.join(dir, 'lsh-buckets'), { recursive: true, force: true });
    await writeFile(path.join(dir, 'lsh-planes.json'), JSON.stringify({ m: this.planes.length, planes: this.planes }), 'utf-8');
    for (const [b, list] of [...this.buckets.entries()].sort()) {
      await mkdir(path.join(dir, 'lsh-buckets'), { recursive: true });
      await writeFile(path.join(dir, 'lsh-buckets', `${b}.jsonl`), list.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf-8');
    }
  }

  async load(dir: string): Promise<void> {
    try {
      const meta = JSON.parse(await readFile(path.join(dir, 'lsh-planes.json'), 'utf-8')) as { planes: number[][] };
      this.planes = meta.planes;
      this.buckets = new Map();
      let files: string[] = [];
      try { files = await readdir(path.join(dir, 'lsh-buckets')); } catch { files = []; }
      for (const f of files.filter((x) => x.endsWith('.jsonl'))) {
        const lines = (await readFile(path.join(dir, 'lsh-buckets', f), 'utf-8')).trim().split('\n').filter(Boolean);
        this.buckets.set(f.replace('.jsonl', ''), lines.map((l) => JSON.parse(l)));
      }
    } catch { this.planes = []; this.buckets = new Map(); }
  }
}
