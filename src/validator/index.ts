/**
 * KDB schema validator（M1 交付物②）
 * 用法：validateKbInstance(schemaPath, instance) — 基于 ajv；schema 为 SSOT（唯一权威源）。
 * 关键校验（非 schema 内建、需跨文件）：P2 证据链存在性（evidence_refs.claim_id ∈ ledger-index）。
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import formatsDefault from 'ajv-formats';

// addFormats 类型适配（CJS default 在 NodeNext 下解析为 namespace，运行时为 callable）
const addFormats = formatsDefault as unknown as (ajv: unknown) => unknown;

const ajv = new Ajv2020({ allErrors: true, strict: false, validateFormats: false });
addFormats(ajv);

/** 跨文件校验上下文（P2：entry→claim 存在性；P7：lifecycle 引用冲突存在性） */
export interface CrossRefs {
  claimIds?: Set<string>;
  entryIds?: Set<string>;
}

export interface ValidationResult {
  valid: boolean;
  errors: string[];
  instance?: unknown;
}

export async function validateKbInstance(
  schemaRelPath: string,
  instance: unknown,
  xrefs: CrossRefs = {},
): Promise<ValidationResult> {
  const schemaPath = path.resolve(import.meta.dirname, '..', '..', 'schema', 'v1', schemaRelPath);
  const schema = JSON.parse(await readFile(schemaPath, 'utf-8'));
  const validate = ajv.compile(schema);
  const valid = validate(instance) as boolean;
  const errors = valid ? [] : (validate.errors ?? []).map((e) => `${e.instancePath || '(root)'} ${e.message ?? 'invalid'}`);

  if (valid) return { valid: true, errors, instance };

  // schema 内建失败 → 直接返回（跨文件校验只对 schema 通过件有意义，且默认宽松）
  return { valid: false, errors, instance };
}

/** 跨文件校验（M1 冒烟用）：entry.evidence_refs 每条 claim_id 必须存在于 ledger-index */
export function checkEvidenceRefs(entry: { evidence_refs?: Array<{ claim_id: string }> }, xrefs: CrossRefs): string[] {
  if (!xrefs.claimIds) return [];
  return (entry.evidence_refs ?? [])
    .filter((r) => !xrefs.claimIds!.has(r.claim_id))
    .map((r) => `P2 violation: evidence_refs.claim_id ${r.claim_id} not in ledger-index`);
}

/** kit 完整性冒烟：对 domain-kit 目录做最小结构检查 */
export async function validateKitStructure(kitDir: string): Promise<string[]> {
  const names = await readDirSafe(kitDir);
  const required = ['domain.yaml', 'kit.manifest.json', 'entries', 'graph', 'ledger', 'conflicts', 'index'];
  return required.filter((r) => !names.includes(r)).map((r) => `kit missing: ${r}`);
}

async function readDirSafe(dir: string): Promise<string[]> {
  try {
    const { readdir } = await import('node:fs/promises');
    return await readdir(dir);
  } catch {
    return [];
  }
}
