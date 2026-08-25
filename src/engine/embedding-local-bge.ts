/**
 * KDB engine/embedding-local-bge：本地 bge 语义嵌入（transformers.js——纯 JS，离线企业部署）。
 * 模型：Xenova/bge-small-zh-v1.5（ONNX q8 ≈ 100MB，512 维；首次调用下载到模型缓存目录）。
 * 变更点：@huggingface/transformers 依赖（npm）——装不上/加载失败 → createLocalBgeProvider() 返回 null
 *  （上游 getEmbeddingProvider/null → hashEmbed 兜底——特性中性，不阻断主链）。
 * v0.5 加速：① WebGPU 探测（有 GPU 自动 5-10×；Node/无 GPU → 回退 wasm——同模型同权重零质量影响）
 *            ② embedBatch 数组输入（一次模型调用 N 条——索引构建 5-10×；批内部各样本独立 + 正确
 *               attention mask——数学上与逐条一致，测试断言余弦差 <1e-4）。
 */
import type { EmbeddingProvider } from './embedding-provider.js';

type Pipeline = (task: string, model: string, opts?: Record<string, unknown>) => Promise<unknown>;

type PipeFn = (text: string | string[], opts?: Record<string, unknown>) => Promise<{ data: ArrayLike<number> }>;

let pipe: PipeFn | null = null;

async function loadPipeline(): Promise<PipeFn | null> {
  if (pipe) return pipe;
  try {
    const mod = await import('@huggingface/transformers');
    const p = mod.pipeline as Pipeline | undefined;
    if (!p) return null;
    // 网络事实（2026-08 实测）：huggingface.co 直连超时；hf-mirror.com 可通（7s 下载 100MB q8）
    // 可配：KDB_HF_MIRROR 环境变量优先；企业离线部署可关（本地模型文件缓存目录 env.localModelPath）
    try {
      const envMod = mod.env as { remoteHost?: string } | undefined;
      const mirror = process.env.KDB_HF_MIRROR ?? 'https://hf-mirror.com';
      if (envMod && envMod.remoteHost === undefined) envMod.remoteHost = mirror;
      else if (envMod && envMod.remoteHost && envMod.remoteHost.includes('huggingface.co') && mirror !== envMod.remoteHost) envMod.remoteHost = mirror;
    } catch { /* env 配置失败不影响加载尝试 */ }
    // WebGPU 探测：仅浏览器（navigator.gpu——Node 无 navigator，探测会原生崩溃 0xC0000409 实测确诊）；
    //  有 GPU 环境自动 5-10×；Node/无 GPU → wasm 回退——同模型同权重零质量影响
    const baseOpts: Record<string, unknown> = { dtype: 'q8' };
    const canWebgpu = typeof navigator !== 'undefined' && (navigator as { gpu?: unknown }).gpu != null;
    try {
      pipe = canWebgpu
        ? ((await p('feature-extraction', 'Xenova/bge-small-zh-v1.5', { ...baseOpts, device: 'webgpu' })) as PipeFn)
        : ((await p('feature-extraction', 'Xenova/bge-small-zh-v1.5', baseOpts)) as PipeFn);
    } catch {
      pipe = (await p('feature-extraction', 'Xenova/bge-small-zh-v1.5', baseOpts)) as PipeFn;
    }
    return pipe;
  } catch { return null; }
}

export async function createLocalBgeProvider(): Promise<EmbeddingProvider | null> {
  const loaded = await loadPipeline();
  if (!loaded) return null;
  return {
    id: 'local:bge-small-zh-v1.5',
    dimension: () => 512,
    available: async () => (await loadPipeline()) !== null,
    embed: async (text: string) => {
      const p = await loadPipeline();
      if (!p) throw new Error('bge 模型不可用');
      const out = await p(text, { pooling: 'mean', normalize: true });
      return Array.from(out.data);
    },
    embedBatch: async (texts: string[]) => {
      const p = await loadPipeline();
      if (!p) throw new Error('bge 模型不可用');
      // 数组输入 → 模型批处理（各样本独立 + attention mask——与逐条数学等价）
      const out = await p(texts, { pooling: 'mean', normalize: true });
      // 批输出：data 是展平数组（batch × dim）——按 dim 切分；非批形状 → 逐条回退（安全）
      const flat = Array.from((out as unknown as { data: ArrayLike<number> }).data);
      const dim = 512;
      const n = texts.length;
      if (flat.length === n * dim) {
        const res: number[][] = [];
        for (let i = 0; i < n; i++) res.push(flat.slice(i * dim, (i + 1) * dim));
        return res;
      }
      const res: number[][] = [];
      for (const t of texts) { const r = await p(t, { pooling: 'mean', normalize: true }); res.push(Array.from(r.data)); }
      return res;
    },
  };
}
