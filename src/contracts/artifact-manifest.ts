/**
 * KDB artifact-manifest：构建产物清单与可复现契约（P8）。
 * 每阶段目录内 _meta.json 的类型；阶段产物校验和与 workflow_state 联动。
 */
import { createHash } from 'node:crypto';
export interface ArtifactMeta {
  stage: string; // 如 '06-verification'
  status: 'completed' | 'failed' | 'skipped';
  artifact_hash: string; // sha256:…
  input_hashes: Record<string, string>; // 本阶段输入的校验和（溯源：产物由什么产生）
  finished_at: string; // date-time
  counts?: Record<string, number>; // 阶段统计（如 claims/entries 数）
}

/** workflow_state.json（增强版）：可回答「为何该 artifact 可信」 */
export interface WorkflowState {
  run_id: string;
  domain_id: string;
  current_stage: number; // 0-12
  status: 'running' | 'completed' | 'failed' | 'paused-gate' | 'paused-conditional';
  completed_stages: Array<{ stage: number; artifact_hash: string; finished_at: string }>;
  failed_stage: number | null;
  retry_count: number;
  started_at: string;
  updated_at: string;
}

/** cache key 五元组（DESIGN v0.2.1）：SHA256(input_hash+builder_version+schema_version+model_version+stage) */
export interface CacheKeyParts {
  input_hash: string;
  builder_version: string;
  schema_version: string;
  model_version: string;
  stage: string;
}

export function cacheKey(p: CacheKeyParts): string {
  const material = `${p.input_hash}|${p.builder_version}|${p.schema_version}|${p.model_version}|${p.stage}`;
  return 'sha256:' + createHash('sha256').update(material).digest('hex');
}

/** kit.manifest.json（产物物理包描述） */
export interface KitManifest {
  domain_id: string;
  knowledge_version: string;
  schema_version: string;
  builder_version: string;
  verification_version: string;
  file_hashes: Record<string, string>; // 相对路径 → sha256
  generated_at: string;
}
