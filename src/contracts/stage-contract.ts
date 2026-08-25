/**
 * KDB stage-contract：13 阶段构建管道的机械约束（DESIGN §5.2）。
 * P9 阶段隔离：任意 stage 输出只能被下一合法 stage 消费。
 */
export type FailureClass = 'source-critical' | 'source-degraded' | 'claim' | 'entry' | 'architecture' | 'none';
export type StageId =
  | 'manifest-validate' | 'source-check' | 'domain-skeleton' | 'claim-extract'
  | 'claim-filter' | 'entry-distill' | 'verification' | 'conflict-detect'
  | 'graph-build' | 'index-build' | 'domain-assembly' | 'quality-report' | 'runtime-register';

export interface StageContract {
  id: StageId;
  /** artifacts 目录编号（00-12） */
  slot: string;
  input: string;
  output: string;
  /** 机械保证（validator 按 guarantee 检查产物） */
  guarantee: string;
  failure_class: FailureClass;
  /** 失败回退目标（-1 = 中止/人工） */
  retry_to: number;
  /** 自动重试或人工裁决（architecture 级严禁自动重试） */
  retryable: boolean;
}

export const BUILD_STAGES: StageContract[] = [
  { id: 'manifest-validate', slot: '00', input: 'domain-pack', output: '域壳草稿', guarantee: 'schema 合规', failure_class: 'architecture', retry_to: -1, retryable: false },
  { id: 'source-check', slot: '01', input: 'sources', output: '分级门禁报告', guarantee: 'critical→FAIL / degraded→CONDITIONAL', failure_class: 'source-critical', retry_to: -1, retryable: false },
  { id: 'domain-skeleton', slot: '02', input: '通过源', output: 'DOMAIN_OVERVIEW', guarantee: '闸门模式 gate|auto|cond 执行', failure_class: 'architecture', retry_to: -1, retryable: false },
  { id: 'claim-extract', slot: '03', input: '已验证源', output: 'ledger claims', guarantee: '100% claim 有 source_ref+chain_level', failure_class: 'claim', retry_to: 3, retryable: true },
  { id: 'claim-filter', slot: '04', input: 'claims', output: 'verified claims', guarantee: '来源可追溯/独立链判定/去重', failure_class: 'claim', retry_to: 3, retryable: true },
  { id: 'entry-distill', slot: '05', input: 'verified claims', output: 'entries + MB≥2 记录', guarantee: '知识单元级多书交叉；RIA++ 精修', failure_class: 'entry', retry_to: 4, retryable: true },
  { id: 'verification', slot: '06', input: 'entries+claims', output: '验证报告 + V4 Gate', guarantee: 'SSOT 阈值（EVALUATION_PROTOCOL）', failure_class: 'entry', retry_to: 4, retryable: true },
  { id: 'conflict-detect', slot: '07', input: '通过条目(+shadow: rejected)', output: 'conflicts pending + ignored_candidates', guarantee: '只对 V4 通过条目检测', failure_class: 'entry', retry_to: 5, retryable: true },
  { id: 'graph-build', slot: '08', input: '定稿条目', output: '六类边（单次构建不假造 supersedes；增量由 runtime replay 生成候选）', guarantee: '无悬挂边（removed 归档）', failure_class: 'entry', retry_to: 5, retryable: true },
  { id: 'index-build', slot: '09', input: '条目', output: 'keyword + semantic 占位', guarantee: '索引完整', failure_class: 'entry', retry_to: 5, retryable: true },
  { id: 'domain-assembly', slot: '10', input: '全产物', output: 'domain.yaml 终版', guarantee: '8 项 KPI→status→四元版本', failure_class: 'architecture', retry_to: -1, retryable: false },
  { id: 'quality-report', slot: '11', input: '统计', output: 'QUALITY_REPORT.md', guarantee: '与 quality_gates 一致', failure_class: 'entry', retry_to: 9, retryable: true },
  // v0.4 修复：runtime-register 失败=落盘校验失败（kit-validate）——不可自动重试（retryable:false 与 retry_to:-1 语义一致；架构级报告）
  { id: 'runtime-register', slot: '12', input: 'domain-kit', output: '领域壳插件 + registry 目录项', guarantee: '壳可加载', failure_class: 'architecture', retry_to: -1, retryable: false }
];

/** 回退统一规则：回退到 N → 删除 artifacts/(N+1)-* 及之后（DESIGN §5.3） */
export function rollbackSlots(fromSlot: number): string[] {
  return BUILD_STAGES.filter((s) => Number(s.slot) > fromSlot).map((s) => s.slot);
}

export function stageById(id: StageId): StageContract | undefined {
  return BUILD_STAGES.find((s) => s.id === id);
}
