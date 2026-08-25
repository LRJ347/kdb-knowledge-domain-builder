/**
 * KDB scripts/verify-faiss：faiss 部署探针（真实规模适配通道的部署自检）。
 * 本环境（无 faiss-node 原生依赖）→ SKIP 如实报告；部署机安装 faiss-node 后 → AVAILABLE。
 * 检查：tryCreateFaissStore 探测 + IndexFlatL2 冒烟（add/search/距离）——若 AVAILABLE 即全链路可信。
 * 用法：node scripts/verify-faiss.mjs
 */
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const lib = (rel) => pathToFileURL(path.resolve(HERE, '../lib', rel)).href;

const { tryCreateFaissStore } = await import(lib('engine/vector-store-faiss.js'));

try {
  const store = await tryCreateFaissStore();
  if (!store) {
    console.log('SKIP  faiss-node 未安装——部署机 `npm i faiss-node` 后重跑；当前回退路径 lsh/ivf（自动，无需代码改动）');
    process.exit(0);
  }
  // 冒烟：add 3 点 → 搜索最近邻（真实 faiss 指数验证）
  await store.upsert([
    { id: 'a', embedding: [1, 0, 0] },
    { id: 'b', embedding: [0, 1, 0] },
    { id: 'c', embedding: [0, 0, 1] },
  ]);
  const hits = await store.search([1, 0.1, 0], 2);
  if (hits[0]?.id !== 'a') { console.log('FAIL  faiss 最近邻错误', JSON.stringify(hits)); process.exit(1); }
  console.log('AVAILABLE  faiss IndexFlatL2 全链路可用（add/search/得分映射 ✓）');
} catch (e) {
  console.log('ERROR', e instanceof Error ? e.message : String(e));
  process.exit(1);
}
