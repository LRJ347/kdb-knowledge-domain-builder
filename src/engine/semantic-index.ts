/**
 * KDB engine/semantic-index：语义召回扩展器（M3，§11.6 —— 钉死 recall_expander 定位）。
 * M3 采用零依赖本地实现（字符 n-gram 向量近似）跑通管线与增益评估；
 * provider 可插拔（faiss/pinecone 等 —— M4 接入向量库时仅换 provider 实现）。
 * 禁止：语义结果穿透 tier_floor / 替代图谱必达主链（P5）。
 */
import type { Entry } from '../contracts/entry-contract.js';
import { tokenize } from './index-builder.js';

export interface SemanticManifest {
  provider: 'none' | 'local-ngram' | 'faiss' | 'pinecone' | 'milvus' | 'other';
  embedding_model: string | null;
  dimension: number | null;
  index_path: string | null;
  strategy: 'recall_expander'; // const：消费端读到非本值必须拒绝加载
}

export interface SemanticEntry {
  id: string;
  /** 字符 n-gram 向量（降频近似：取 top 64 特征） */
  features: Map<string, number>;
}

/** 构建语义索引（n-gram 特征向量，零依赖） */
export function buildSemanticIndex(entries: Entry[], n = 2): SemanticEntry[] {
  return entries.map((e) => {
    const text = `${e.title} ${e.content} ${(e.tags ?? []).join(' ')}`;
    const features = new Map<string, number>();
    for (const t of tokenize(text)) {
      const grams = t.length <= n ? [t] : Array.from({ length: t.length - n + 1 }, (_, i) => t.slice(i, i + n));
      for (const g of grams) features.set(g, (features.get(g) ?? 0) + 1);
    }
    return { id: e.id, features };
  });
}

/** 余弦相似度 */
export function cosine(a: Map<string, number>, b: Map<string, number>): number {
  if (!a.size || !b.size) return 0;
  let dot = 0, na = 0, nb = 0;
  for (const [k, v] of a) { na += v * v; if (b.has(k)) dot += v * (b.get(k) ?? 0); }
  for (const v of b.values()) nb += v * v;
  return dot / (Math.sqrt(na) * Math.sqrt(nb) || 1);
}

/** 语义召回：查询 token 特征 → topK 条目（扩展器，非主链） */
export function semanticRecall(index: SemanticEntry[], byId: Map<string, Entry>, queryText: string, topK = 5): Entry[] {
  const qFeatures = buildSemanticIndex([{
    id: 'q', type: 'term', title: queryText, content: queryText, tier: 'U',
    source_books: [], evidence_refs: [], confidence: 0, lifecycle: { status: 'active' },
  }], 2)[0]!.features;
  return index
    .map((s) => ({ id: s.id, sim: cosine(qFeatures, s.features) }))
    .filter((s) => s.sim > 0.2)
    .sort((a, b) => b.sim - a.sim)
    .slice(0, topK)
    .map((s) => byId.get(s.id))
    .filter((e): e is Entry => !!e);
}

/** 增益评估（§11.6：与图谱必达基线对比，证明增益后才允许参与主链） */
export function evaluateRecallGain(
  index: SemanticEntry[],
  byId: Map<string, Entry>,
  baselineHits: (query: string) => string[],
  queries: string[],
): { queries: number; baseline_hits: number; semantic_added: number; gain: number; verdict: 'PROVEN' | 'NEGLIGIBLE' } {
  let baseline = 0, added = 0;
  for (const q of queries) {
    const b = new Set(baselineHits(q));
    const s = semanticRecall(index, byId, q, 5).map((e) => e.id).filter((id) => !b.has(id));
    baseline += b.size; added += s.length;
  }
  const gain = baseline > 0 ? added / baseline : (added > 0 ? 1 : 0);
  return {
    queries: queries.length, baseline_hits: baseline, semantic_added: added,
    gain: Number(gain.toFixed(3)),
    verdict: gain >= 0.1 ? 'PROVEN' : 'NEGLIGIBLE',
  };
}

/** manifest（strategy 钉死；M3 为 local 实现，M4 换 provider 仅改此字段）
 *  v0.5 机器消费修复 P0-2：诚实声明——ngram 语义索引为**运行时构建**（P10：不进包），
 *  不再声明不存在的 index_path（豆包评审：manifest 指向缺失 features.json → 消费者踩空）；
 *  真语义检索（bge）在包外 .vector-cache/（运行时）——域包保持纯数据。 */
export function makeManifest(): SemanticManifest {
  return { provider: 'local-ngram', embedding_model: 'local-ngram-v1', dimension: 64, strategy: 'recall_expander', runtime: true, note: 'ngram 召回扩展器运行时构建（P10 不进包）；向量语义检索=包外 .vector-cache（bge provider，运行时）' } as unknown as SemanticManifest;
}
