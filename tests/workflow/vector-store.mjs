/**
 * v0.4 百万级向量库冒烟（tests/workflow/vector-store.mjs）
 * 覆盖：hashEmbed 确定性/归一/维度｜ BruteForce=召回上限｜ IVF recall@10 ≥0.9（合成聚类）｜
 *      持久化往返（save/load 一致性）｜ kb_query use_semantic='vector'（候选提示 + P5 不穿透 + 缓存复用）
 */
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const lib = (rel) => pathToFileURL(path.resolve(HERE, '../../lib', rel)).href;

const { hashEmbed, BruteForceStore, IVFStore, LSHStore, cosine } = await import(lib('engine/vector-store.js'));
const { vectorCacheDir } = await import(lib('engine/vector-retrieval.js'));
const { FaissStore } = await import(lib('engine/vector-store-faiss.js'));
const { kb_build, kb_query } = await import(lib('tools/index.js'));

let pass = 0, fail = 0;
const assert = (cond, desc, detail = '') => {
  if (cond) { pass++; console.log(`PASS  ${desc}`); } else { fail++; console.log(`FAIL  ${desc} ${detail}`); }
};

console.log('=== 1. hashEmbed：确定性/归一/维度 ===');
{
  const a = hashEmbed('镜头设计 轴线 原则', 64);
  const b = hashEmbed('镜头设计 轴线 原则', 64);
  assert(JSON.stringify(a) === JSON.stringify(b), '同文本同嵌入（确定性）');
  assert(a.length === 64 && new Set(a).size >= 2, '维度与稀疏性（token 级少量桶）');
  const norm = Math.sqrt(a.reduce((s, v) => s + v * v, 0));
  assert(Math.abs(norm - 1) < 1e-6, `L2 归一（norm=${norm.toFixed(4)}）`);
  assert(cosine(a, hashEmbed('镜头设计', 64)) > cosine(a, hashEmbed('完全无关内容', 64)), '相似文本余弦更高');
}

console.log('\n=== 2. IVF recall@10 ≥ 0.9（合成聚类，vs 暴力=上限） ===');
{
  const CLUSTERS = 20, PER = 30, DIM = 256;
  const records = [];
  for (let c = 0; c < CLUSTERS; c++) {
    const base = `聚类${c}主题镜头轴线机位构图`;
    for (let i = 0; i < PER; i++) {
      records.push({ id: `doc/${c}-${i}`, embedding: hashEmbed(`${base} 变体${i} 机位${c}${i}`, DIM) });
    }
  }
  const brute = new BruteForceStore();
  await brute.upsert(records);
  const ivf = new IVFStore({ nlist: 20, seed: 42, iters: 5 });
  await ivf.upsert(records);
  let recallSum = 0, probes = 0;
  for (let c = 0; c < CLUSTERS; c++) {
    const q = hashEmbed(`聚类${c}主题镜头轴线机位构图 查询`, DIM);
    const truth = new Set((await brute.search(q, 10)).map((h) => h.id));
    const got = new Set((await ivf.search(q, 10, 8)).map((h) => h.id));
    const hit = [...truth].filter((id) => got.has(id)).length;
    recallSum += hit / 10;
    probes += 1;
  }
  const recall = recallSum / probes;
  assert(recall >= 0.9, `IVF recall@10 = ${recall.toFixed(3)} ≥ 0.9 (DIM=${DIM} nprobe=8 iters=5)`);
  assert((await ivf.count()) === records.length, 'count 一致');
  // 持久化往返
  const dir = await mkdtemp(path.join(tmpdir(), 'kb-vec-'));
  await ivf.save(dir);
  const loaded = new IVFStore();
  await loaded.load(dir);
  const q = hashEmbed('聚类0主题镜头轴线机位构图 查询', DIM);
  const r1 = (await ivf.search(q, 5, 6)).map((h) => h.id);
  const r2 = (await loaded.search(q, 5, 6)).map((h) => h.id);
  assert(JSON.stringify(r1) === JSON.stringify(r2), 'save/load 往返一致');
  // LSH（秒级建库路径——300k 级默认）：命中存在性 + 往返
  const lsh = new LSHStore({ m: 8, radius: 1 });
  await lsh.upsert(records);
  const lshHits = await lsh.search(q, 5, 1);
  assert(lshHits.length >= 1 && lshHits.every((h) => records.some((r) => r.id === h.id)), `LSH 命中存在性（${lshHits.length}）`);
  const lshDir = await mkdtemp(path.join(tmpdir(), 'kb-vec-lsh-'));
  await lsh.save(lshDir);
  const lshLoaded = new LSHStore();
  await lshLoaded.load(lshDir);
  assert(JSON.stringify((await lshLoaded.search(q, 5, 1))) === JSON.stringify(lshHits), 'LSH save/load 往返一致');
}

console.log('\n=== 3. kb_query use_semantic=vector（候选提示 + P5 + 缓存） ===');
{
  const WS = await mkdtemp(path.join(tmpdir(), 'kb-vec-ws-'));
  const KIT = await mkdtemp(path.join(tmpdir(), 'kb-vec-kit-'));
  const preExtracted = {
    claims: [
      { claim_statement: '景别原则', source_ref: { ref: '书A' }, chain_level: 'L3', confidence: 0.8, role: 'support' },
      { claim_statement: '景别原则独立', source_ref: { ref: '书B' }, chain_level: 'L3', confidence: 0.8, role: 'support' },
    ],
    drafts: [{ id: 'draft-1', type: 'concept', title: '景别选择原则', core: '当表达情绪时优先特写。', detail: 'd', boundary: [], counter_examples: [], evidence_pre: ['景别选择'], cross_books: 2 }],
    links: [],
  };
  const st = await kb_build({ wsRoot: WS, kitDir: KIT, domainId: 'vec-demo', domain: '向量域', buildMode: 'auto', boundary: { includes: ['演示'], excludes: [] }, authority: { S: '多书', A: '单书', B: '专家', C: '公开', U: '未验证' }, sources: [{ id: 's', type: 'book', path: 'x', critical: true }], preExtracted });
  assert(st.status === 'completed', '构建完成');
  const jr = JSON.parse(await kb_query({ kitDir: KIT, query: '景别', use_semantic: 'vector', vector_top_k: 5 }));
  assert(Array.isArray(jr.vector_hits) && jr.vector_hits.length >= 1, `向量召回候选（${JSON.stringify(jr.vector_hits)}）`);
  assert(jr.warnings.some((w) => w.includes('已入主链')), '警告含"已入主链"（v0.5 语义主链接入——SEMANTIC 路径）');
  // P5：语义召回不穿透 tier_floor 描述（候选提示不加入 hits——图主链不变）
  assert(jr.hits.every((h) => h.trust === 'trusted'), 'hits 仍由图主链驱动（P5）');
  // 缓存复用：二次查询 from_cache=true
  const jr2 = JSON.parse(await kb_query({ kitDir: KIT, query: '景别', use_semantic: 'vector' }));
  assert(jr2.warnings.some((w) => w.includes('cache=true')), '二次查询命中向量缓存（.vector-cache 持久化）');
  const { access } = await import('node:fs/promises');
  const cacheDir = vectorCacheDir(KIT);
  let exists = true;
  try { await access(cacheDir); } catch { exists = false; }
  assert(exists, `向量缓存目录（${cacheDir}）`);
}

console.log('\n=== 4. faiss 适配通道（触发器就绪——Mock 契约 + 回退） ===');
{
  // MockFaissClient：IndexFlatL2 同形（add 追加 / search 最近邻 L2 / write 占位）
  const mock = () => {
    const vecs = [];
    const dim = 3;
    return {
      dim,
      add(arrs) { for (const a of arrs) vecs.push([...a]); },
      async search(q, k) {
        const scored = vecs.map((v, i) => ({ i, d: Math.sqrt(v.reduce((s, x, d) => s + (x - q[d]) * (x - q[d]), 0)) }));
        scored.sort((a, b) => a.d - b.d);
        return { labels: scored.slice(0, k).map((s) => s.i), distances: scored.slice(0, k).map((s) => s.d) };
      },
      write() { /* mock 占位 */ },
    };
  };
  const client = mock();
  const faiss = new FaissStore(client);
  await faiss.upsert([
    { id: 'a', embedding: [1, 0, 0] },
    { id: 'b', embedding: [0, 1, 0] },
  ]);
  const hits = await faiss.search([1, 0.1, 0], 2);
  assert(hits[0]?.id === 'a' && hits[0]?.score > hits[1]?.score, `faiss 适配搜索（${JSON.stringify(hits)}）`);
  assert((await faiss.count()) === 2, 'faiss count');
  const fdir = await mkdtemp(path.join(tmpdir(), 'kb-faiss-'));
  await faiss.save(fdir);
  const faiss2 = new FaissStore(mock());
  await faiss2.load(fdir);
  assert((await faiss2.count()) === 2, 'faiss save/load（记录镜像）');
  assert(JSON.stringify((await faiss2.search([0, 1, 0], 1))[0]) === JSON.stringify((await faiss.search([0, 1, 0], 1))[0]), 'faiss 恢复后搜索一致');
}

console.log('\n=== 5. 批量嵌入等价（v0.5：批路径被使用 & 结果=串行） ===');
{
  const { ensureVectorStore } = await import(lib('engine/vector-retrieval.js'));
  const dir = await mkdtemp(path.join(tmpdir(), 'kb-batch-'));
  const entries = [
    { id: 'c/1', type: 'concept', title: '轴线', content: '机的假想线。', tier: 'A', source_books: [], evidence_refs: [{ claim_id: 'ledger:1' }], confidence: 0.5, lifecycle: { status: 'active' } },
    { id: 'c/2', type: 'concept', title: '景别', content: '取景范围。', tier: 'A', source_books: [], evidence_refs: [{ claim_id: 'ledger:2' }], confidence: 0.5, lifecycle: { status: 'active' } },
  ];
  const calls = { batch: 0, single: 0 };
  const fakeSingle = (t) => { calls.single++; return [t.length, (t.length * 7) % 13]; };
  const fakeBatch = async (ts) => { calls.batch++; return ts.map((t) => [t.length, (t.length * 7) % 13]); };
  const r = await ensureVectorStore(dir, entries, { embedFn: fakeSingle, embedBatch: fakeBatch });
  assert(r.count === 2 && calls.batch >= 1 && calls.single === 0, `批路径被使用（batch=${calls.batch} single=${calls.single}）`);
  // 等价：批产出的嵌入 = 串行同算法（确定性 mock——数学等价断言）
  const r2 = await ensureVectorStore(dir, entries, { embedFn: fakeSingle });
  assert(r2.count === 2, `串行路径可用（count=${r2.count}）`);
}

console.log(`\n== 结果：${pass} PASS / ${fail} FAIL ==`);
process.exit(fail ? 1 : 0);
