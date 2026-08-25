/**
 * KDB engine/knowledge-identity：知识身份层（v0.3 第二落地，GPT 路标）。
 * 定位：entry 的"本地 id"（如 concept/axis）随构建/命名漂移，跨版本/跨域不可追踪；
 *      本层给每条知识一个**语义指纹全局 ID（kid）**——只由 type + 规范化标题决定，
 *      与 id/内容/域/构建时间无关 → 同一知识跨域同 kid；内容演化不换 kid（版本换，身份不换）。
 * 注意：指纹只锚定"名称+类别"（同词形=同知识假设），语义歧义由冲突治理（contradicts）区分——
 *      这正是知识治理的分层：身份层回答"是何物"，冲突层回答"是否同一立场"。
 */
import { createHash } from 'node:crypto';
import type { Entry, EntryType } from '../contracts/entry-contract.js';

export interface KnowledgeIdentity {
  /** 全局知识 ID：kid:sha256(fingerprint) 前 12 字节 hex（24 字符） */
  kid: string;
  /** 语义指纹 = type:canonicalTitle（NFKC + 小写 + 去空白/标点） */
  fingerprint: string;
}

/** 规范化标题：NFKC（全角→半角）→ 小写 → 去所有非"字母数字/汉字"字符 → 空白折叠 */
export function normalizeCanonical(title: string): string {
  return title
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '')
    .trim();
}

/** 语义指纹：type + 规范化标题（身份锚点，不含域/id/内容） */
export function knowledgeFingerprint(entry: Pick<Entry, 'type' | 'title'>): string {
  return `${entry.type}:${normalizeCanonical(entry.title) || entry.title.trim().toLowerCase()}`;
}

/** 全局知识 ID：确定性哈希（跨运行/跨机器稳定） */
export function knowledgeKid(entry: Pick<Entry, 'type' | 'title'>): string {
  return 'kid:' + createHash('sha256').update(knowledgeFingerprint(entry)).digest('hex').slice(0, 24);
}

/** 附加身份（返回新数组，不修改入参）：entry.kid/fingerprint 烧入（旧包无字段 → 兼容） */
export function attachIdentity<T extends Entry>(entries: T[]): Array<T & { kid: string; fingerprint: string }> {
  return entries.map((en) => ({ ...en, kid: knowledgeKid(en), fingerprint: knowledgeFingerprint(en) }));
}

/** 身份索引：kid → 命中 entry id 列表（同域重复身份检测） */
export function buildIdentityIndex(entries: Pick<Entry, 'id' | 'type' | 'title' | 'kid' | 'fingerprint'>[]): Map<string, string[]> {
  const idx = new Map<string, string[]>();
  for (const en of entries) {
    const kid = en.kid ?? knowledgeKid(en);
    const list = idx.get(kid) ?? [];
    list.push(en.id);
    idx.set(kid, list);
  }
  return idx;
}

/** 域内重复身份（同 kid ≥2 条目 → 重复知识候选；返回条目级明细） */
export function findDuplicateIdentities<T extends { id: string; type: EntryType; title: string; kid?: string }>(entries: T[]): Array<{ kid: string; entries: Array<{ id: string; title: string }> }> {
  const idx = buildIdentityIndex(entries);
  return [...idx.entries()]
    .filter(([, ids]) => ids.length >= 2)
    .map(([kid, ids]) => ({ kid, entries: ids.map((id) => ({ id, title: entries.find((e) => e.id === id)?.title ?? id })) }));
}

/** 跨域追踪：给定 kid → 在条目列表内匹配（旧包无 kid 字段 → 按指纹重算命中，stored_kid=false） */
export function scanEntriesForKid(
  entries: Array<Pick<Entry, 'id' | 'type' | 'title' | 'kid' | 'fingerprint'>>,
  targetKid: string,
): Array<{ entry_id: string; title: string; type: EntryType; stored_kid: boolean; note?: string }> {
  const hits: Array<{ entry_id: string; title: string; type: EntryType; stored_kid: boolean; note?: string }> = [];
  for (const en of entries) {
    const kid = en.kid ?? knowledgeKid(en);
    if (kid === targetKid) {
      hits.push({ entry_id: en.id, title: en.title, type: en.type, stored_kid: Boolean(en.kid), note: en.kid ? undefined : '旧包无 kid 字段——按指纹重算命中' });
    }
  }
  return hits;
}
