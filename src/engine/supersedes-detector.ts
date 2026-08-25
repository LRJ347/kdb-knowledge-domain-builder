/**
 * KDB engine/supersedes-detector：消费期演化候选检测。
 * 三路信号：同 kid 跨时间版本；证据覆盖≥60%且新者置信更高；旧的同域内容相似启发式。
 * 首次构建只返回候选，不把“同一批条目”误写成演化边；runtime replay 达标后由 kb_update 正式化。
 */
import type { Entry } from '../contracts/entry-contract.js';
import { tokenize } from './index-builder.js';
import { knowledgeKid } from './knowledge-identity.js';

export interface SupersedesCandidate {
  from: string;
  to: string;
  date: string; // 替代确立日 = to 的时效起点
  reason: string;
  status?: 'suggested' | 'auto-promotable';
  signals?: string[];
  score?: number;
}

function timeOf(e: Entry): number {
  const d = (e as { collected_at?: string }).collected_at ?? e.created_at;
  return d ? Date.parse(d) : 0;
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter += 1;
  return inter / (a.size + b.size - inter);
}

function claimOverlap(a: Entry, b: Entry): number {
  const aa = new Set((a.evidence_refs ?? []).map((r) => r.claim_id));
  const bb = new Set((b.evidence_refs ?? []).map((r) => r.claim_id));
  if (!aa.size || !bb.size) return 0;
  let shared = 0;
  for (const id of aa) if (bb.has(id)) shared += 1;
  return shared / Math.min(aa.size, bb.size);
}

/** token 相似度 ≥ 阈值 + 主题同域（tags 交集）+ 时间先后 → 候选（排除 contradicts 对） */
export function detectSupersedesCandidates(
  entries: Entry[],
  edges: Array<{ from: string; to: string; type: string }>,
  opts: { similarity?: number; maxCandidates?: number } = {},
): SupersedesCandidate[] {
  const { similarity = 0.5, maxCandidates = 10 } = opts;
  const conflictPairs = new Set(
    edges.filter((e) => e.type === 'contradicts').map((e) => [e.from, e.to].sort().join('|')),
  );
  const byId = new Map(entries.map((e) => [e.id, e]));
  const tokenCache = new Map<string, Set<string>>();
  const tokensOf = (e: Entry) => {
    let t = tokenCache.get(e.id);
    if (!t) { t = new Set(tokenize(`${e.title} ${e.content}`)); tokenCache.set(e.id, t); }
    return t;
  };

  const candidates: SupersedesCandidate[] = [];
  const seen = new Set<string>();
  // 同主题对：tags 有交集（子域对齐方向：同 subdomain 允许）
  for (let i = 0; i < entries.length; i++) {
    for (let j = i + 1; j < entries.length; j++) {
      const a = entries[i]!, b = entries[j]!;
      if (a.tier === 'U' || b.tier === 'U') continue; // sandbox 不参与
      if (a.lifecycle?.status === 'removed' || b.lifecycle?.status === 'removed') continue;
      const pairKey = [a.id, b.id].sort().join('|');
      if (seen.has(pairKey) || conflictPairs.has(pairKey)) continue;
      const commonTags = (a.tags ?? []).filter((t) => (b.tags ?? []).includes(t));
      const sim = jaccard(tokensOf(a), tokensOf(b));
      // 时间先后：A 旧 B 新 → A 被 B 替代
      const ta = timeOf(a), tb = timeOf(b);
      const sameKid = (a.kid ?? knowledgeKid(a)) === (b.kid ?? knowledgeKid(b));
      const overlap = claimOverlap(a, b);
      const sameTopic = commonTags.length > 0 || (a.subdomain && a.subdomain === b.subdomain);
      // 三路信号：同 kid 跨版本；证据覆盖且新者置信更高；旧 M2 启发式（同域+内容相似）。
      const contentEvolution = overlap >= 0.6 && b.confidence > a.confidence;
      const heuristic = sameTopic && sim >= similarity;
      if (!sameKid && !contentEvolution && !heuristic) continue;
      if (!(ta > 0 && tb > 0 && ta < tb)) continue;
      seen.add(pairKey);
      const signals: string[] = [];
      if (sameKid) signals.push('same-kid');
      if (contentEvolution) signals.push(`claim-overlap=${overlap.toFixed(2)}+confidence-up`);
      if (heuristic) signals.push(`similarity=${sim.toFixed(2)}+same-topic`);
      const score = Math.min(1, (sameKid ? 0.55 : 0) + (contentEvolution ? 0.35 : 0) + (heuristic ? 0.1 : 0));
      if (ta > 0 && tb > 0 && ta < tb) {
        candidates.push({
          from: a.id, to: b.id,
          date: new Date(tb).toISOString().slice(0, 10),
          reason: `${signals.join('；')} + 时间先后（${new Date(ta).toISOString().slice(0, 10)} → ${new Date(tb).toISOString().slice(0, 10)}）`,
          status: sameKid || contentEvolution ? 'auto-promotable' : 'suggested',
          signals,
          score,
        });
      }
    }
  }
  return candidates
    .sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
    .slice(0, maxCandidates);
}
