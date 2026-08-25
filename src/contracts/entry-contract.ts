/**
 * KDB entry-contract：知识域条目（解释层）的代码实体。
 * 来源：schema/v1/domain-kit/entries/*.schema.json（JSON Schema = SSOT；本文件为超集，CI 校验）。
 */
export type EntryType = 'term' | 'concept' | 'principle' | 'framework' | 'case' | 'data';
export type Tier = 'S' | 'A' | 'B' | 'C' | 'U';
/**
 * evidence_refs 的 role 语义（§2.2）：
 *  support = 该 claim 支持本条目立场
 *  oppose  = 本条目直接反对该 claim（触发冲突检测）
 *  counter = 本条目引该 claim 作为反驳性反例（同样触发冲突检测——与 content 中 B 段"边界反例"不同维度）
 */
export type EvidenceRole = 'support' | 'oppose' | 'counter';
export type LifecycleStatus = 'active' | 'deprecated' | 'removed';

export interface SourceBook {
  book_id?: string;
  ref: string;
  chapter?: string;
  pages?: string;
}

export interface EvidenceRef {
  claim_id: string; // pattern: ^ledger:[a-zA-Z0-9-]+$
  role?: EvidenceRole;
}

export interface EntryLifecycle {
  status: LifecycleStatus;
  deprecated_at?: string;
  reason?: string; // 引用 conflicts/ 的 conflict_id 或手动说明
  replaced_by?: string;
}

/** 统一必填 9 字段（P2：evidence_refs 每条必须存在于 ledger-index） */
export interface EntryBase {
  id: string; // pattern: ^(term|concept|principle|framework|case|data)/[a-z0-9][a-z0-9-]*$
  type: EntryType;
  title: string;
  content: string;
  tier: Tier;
  source_books: SourceBook[]; // 宏观出处（书目级）
  evidence_refs: EvidenceRef[]; // 微观证据（claim 级）
  confidence: number; // 0-1
  /** 消费期 runtime replay 的验证调制；缺省=1（兼容构建期条目）。 */
  verification_factor?: number;
  lifecycle: EntryLifecycle;
  // 可选
  version?: string;
  tags?: string[];
  subdomain?: string; // 必须在 domain.yaml.boundary.includes 内或 _shared
  created_at?: string;
  semantic_invariants?: string[]; // principle/framework 的 V4 审计材料
  /** v0.3 知识身份层：全局知识 ID（type+规范化标题的确定性哈希，跨域/跨版本稳定；旧包可缺省） */
  kid?: string;
  /** v0.3 知识身份层：语义指纹（type:canonicalTitle，kid 的输入） */
  fingerprint?: string;
  /** v0.4 知识签名链：条目级 provenance（birth=谁产生/verification=谁验证）——回答"这条知识为什么存在" */
  provenance?: EntryProvenance;
  /** v0.4 冻结协议：存在即冻结（kb_update 拒绝修改冻结条目；只能 supersedes + 新版本） */
  frozen?: { at: string; reason: string };
}

/** v0.4 Provenance：模型升级时回答"这条知识是不是旧模型幻觉产生的" */
export interface EntryProvenance {
  birth: { run: string; extractor: string; model: string; prompt: string; at: string };
  verification?: { protocol: string; passed: boolean; at: string };
}

export interface FrameworkEntry extends EntryBase {
  type: 'framework';
  steps: string[]; // E 段步骤化（每步可判断完成标准）
}

export interface CaseEntry extends EntryBase {
  type: 'case';
  source_case: string; // A1 实例来源
}

export interface DataEntry extends EntryBase {
  type: 'data';
  collected_at: string; // 时效即权威（freshness 读取）
}

/** 判别联合（Kimi #6 债务已清）：type 判别后编译器可访问专有字段（steps/source_case/collected_at） */
export type Entry = EntryBase | FrameworkEntry | CaseEntry | DataEntry;

/** 类型专有必填判定（framework.steps / case.source_case / data.collected_at） */
export function entryTypeRequired(type: EntryType): string[] {
  switch (type) {
    case 'framework': return ['steps'];
    case 'case': return ['source_case'];
    case 'data': return ['collected_at'];
    default: return [];
  }
}

/** 生命周期软删除规则（P7）：removed 边归档不计悬挂；deprecated 计入 */
export function isConsumable(e: Entry): boolean {
  return e.lifecycle.status === 'active';
}
