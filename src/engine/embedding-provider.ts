/**
 * KDB engine/embedding-provider：语义嵌入提供者接口（v0.5 A 路径——语义检索主链接入）。
 * 设计（GPT 评审采纳）：本地/远程/企业自定义三态可插拔；domain-kit 永不携带模型（P10——runtime 不进包）；
 *  provider 不可用 → getEmbeddingProvider() 返回 null → 调用侧降级（hashEmbed 词面近似 / 关语义注记）。
 *  默认实现：local bge（transformers.js 纯 JS——离线企业部署；懒加载单例，load ~100MB q8）。
 */
export interface EmbeddingProvider {
  id: string;                        // 'local:bge-small-zh-v1.5' | 'hash' | 'custom:<name>'
  dimension(): number;               // 维度（bge-small-zh=512；hash=128）
  available(): Promise<boolean>;     // 模型就绪（懒加载探测）
  embed(text: string): Promise<number[]>; // L2 归一向量（语义相似度输入——与主链 classWeight 0.6 配套）
  embedBatch?(texts: string[]): Promise<number[][]>; // 批量（可选——索引构建加速）
}

/** 模块级注册（宿主/测试可注入；缺省 defaultEmbeddingProvider 懒探测） */
let current: EmbeddingProvider | null = null;
export function setEmbeddingProvider(p: EmbeddingProvider | null): void { current = p; }
export function getEmbeddingProvider(): EmbeddingProvider | null {
  if (current) return current;
  // lazy default：探测本地 bge（失败 → null——调用侧降级 hash）
  return null; // 由 ensureDefault 异步装载（同步 getter 不阻塞——性能关键路径）
}

/** 异步装载默认 provider（探测 bge；无 → null）——kb_query 首次语义调用时触发一次
 *  可关：KDB_BGE_DISABLE=1（离线/CI 强制 hash 降级——关键路径不受模型阻塞） */
export async function ensureDefaultEmbeddingProvider(): Promise<EmbeddingProvider | null> {
  if (current) return current;
  if (process.env.KDB_BGE_DISABLE === '1') return null;
  try {
    const { createLocalBgeProvider } = await import('./embedding-local-bge.js');
    const p = await createLocalBgeProvider();
    if (p) { current = p; }
    return current;
  } catch { return null; }
}
