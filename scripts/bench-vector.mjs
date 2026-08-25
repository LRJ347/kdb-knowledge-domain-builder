/**
 * KDB scripts/bench-vector：向量层规模基准（v0.4 百万级接入——确定性基准）。
 * 输出：build（嵌入+训练+upsert）/ search（IVF vs BruteForce）/ recall@10（仅 100k——暴力全扫为真值上限）。
 * 用法：node scripts/bench-vector.mjs [maxN=300000]
 */
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const lib = (rel) => pathToFileURL(path.resolve(HERE, '../lib', rel)).href;
const { hashEmbed, BruteForceStore, IVFStore, LSHStore } = await import(lib('engine/vector-store.js'));

const DIM = 128;
const SCALES = [100000, 300000].filter((n) => n <= Number(process.argv[2] ?? 300000));
const round = (x) => Math.round(x * 10) / 10;

for (const N of SCALES) {
  console.log(`\n=== N=${N} (dim=${DIM}) ===`);
  const gen = [];
  for (let i = 0; i < N; i++) {
    gen.push(`概念${Math.floor(i / 100)}镜头轴线机位构图 变体${i} 场景${i % 500}`);
  }
  let t = performance.now();
  const records = gen.map((text, i) => ({ id: `doc/${i}`, embedding: hashEmbed(text, DIM) }));
  console.log('embed:', Math.round(performance.now() - t), 'ms');

  const ivf = new IVFStore({ nlist: Math.round(Math.sqrt(N)), seed: 42, iters: 3 });
  t = performance.now();
  await ivf.upsert(records);
  console.log('ivf train+upsert:', Math.round(performance.now() - t), 'ms');

  const qs = [0, 50000, 150000].filter((i) => i < N).map((i) => hashEmbed(`概念${Math.floor(i / 100)}镜头轴线机位构图 查询`, DIM));
  const ivfMs = [];
  for (const q of qs) { const a = performance.now(); await ivf.search(q, 10, 8); ivfMs.push(performance.now() - a); }
  console.log('ivf search:', round(ivfMs.reduce((a, b) => a + b, 0) / ivfMs.length), 'ms/query (nprobe=8)');

  const lsh = new LSHStore({ m: 8, radius: 1 });
  t = performance.now();
  await lsh.upsert(records);
  console.log('lsh upsert:', Math.round(performance.now() - t), 'ms（秒级建库路径）');
  const lshMs = [];
  for (const q of qs) { const a = performance.now(); await lsh.search(q, 10, 1); lshMs.push(performance.now() - a); }
  console.log('lsh search:', round(lshMs.reduce((a, b) => a + b, 0) / lshMs.length), 'ms/query (radius=1)');

  if (N <= 100000) {
    const brute = new BruteForceStore();
    await brute.upsert(records.slice(0, 50000)); // 真值采样 5 万（内存/时间预算内）
    const bruteMs = [];
    const bruteQs = qs;
    for (const q of bruteQs) { const a = performance.now(); await brute.search(q, 10); bruteMs.push(performance.now() - a); }
    console.log('brute search:', round(bruteMs.reduce((a, b) => a + b, 0) / bruteMs.length), 'ms/query（召回上限，5万真值集）');
    let ivfRecall = 0, lshRecall = 0;
    for (const q of bruteQs) {
      const truth = new Set((await brute.search(q, 10)).map((h) => h.id));
      const ivfGot = new Set((await ivf.search(q, 10, 8)).map((h) => h.id));
      const lshGot = new Set((await lsh.search(q, 10, 1)).map((h) => h.id));
      ivfRecall += [...truth].filter((id) => ivfGot.has(id)).length / 10;
      lshRecall += [...truth].filter((id) => lshGot.has(id)).length / 10;
    }
    console.log('recall@10  ivf:', round((ivfRecall / bruteQs.length) * 100) / 100, ' lsh:', round((lshRecall / bruteQs.length) * 100) / 100);
  }
}
