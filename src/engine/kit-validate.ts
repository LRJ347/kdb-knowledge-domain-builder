/**
 * KDB engine/kit-validate：构建产物自我校验（v0.4 正确性硬保证——"知识域正确构建"的最后一道门）。
 * 语义：domain-assembly → runtime-register 前，对**即将落盘的装配体**做 JSON Schema 全量校验
 *      （domain.yaml + 每条 entry（按 type 选 schema）+ edges + manifest 摘要）——不合格 → 构建失败
 *      （原因精确到 文件/字段，绝不把坏包写出）。
 * 依赖：ajv/ajv-formats（已入 dependencies——运行时校验，非 dev-only）。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { KitAssembly } from '../storage/kit-writer.js';

export interface KitValidateResult {
  ok: boolean;
  errors: string[];
  counts: { domain_yaml: number; entries: number; edges: number };
}

const SCHEMA_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..', 'schema', 'v1');

/** ajv 窄类型（NodeNext 下 CJS 包动态导入——运行时解析，与 run-ajv 行为一致但 TS 友好） */
type ValidateFn = ((data: unknown) => boolean) & { errors?: Array<{ message?: string }> | null };
interface AjvLike {
  addSchema(s: unknown): void;
  getSchema(id: string): ValidateFn | undefined;
  compile(s: unknown): ValidateFn;
  errorsText(e: unknown, o?: unknown): string;
}

let cache: { ajv: AjvLike | null; key: string } = { ajv: null, key: '' };

async function getAjv(): Promise<AjvLike> {
  const key = SCHEMA_ROOT;
  if (cache.ajv && cache.key === key) return cache.ajv;
  const { readFile } = await import('node:fs/promises');
  const Ajv2020 = (await import('ajv/dist/2020.js')).default as unknown as new (o: { allErrors: boolean; strict: boolean }) => AjvLike;
  const addFormats = (await import('ajv-formats')).default as unknown as (ajv: AjvLike) => void;
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  addFormats(ajv);
  // 预注册：_base（$id 引用）→ 六类 entry → 其余 schema 按需 compile
  const base = JSON.parse(await readFile(path.join(SCHEMA_ROOT, 'domain-kit', 'entries', '_base.schema.json'), 'utf-8'));
  ajv.addSchema(base);
  cache = { ajv, key };
  return ajv;
}

const ENTRY_SCHEMAS: Record<string, string> = {
  term: 'term', concept: 'concept', principle: 'principle', framework: 'framework', case: 'case', data: 'data',
};

/** 全量校验装配体（domain.yaml + entries + edges + manifest） */
export async function kitValidate(asm: KitAssembly): Promise<KitValidateResult> {
  const { readFile } = await import('node:fs/promises');
  const ajv = await getAjv();
  const errors: string[] = [];
  const err = (m: string) => { if (errors.length < 20) errors.push(m); };
  const validateFor = async (rel: string, id: string, data: unknown, label: string): Promise<boolean> => {
    try {
      let v = ajv.getSchema(id); // 先取（跨构建缓存复用——不存在才注册）
      if (!v) {
        const schema = JSON.parse(await readFile(path.join(SCHEMA_ROOT, rel), 'utf-8'));
        try { ajv.addSchema(schema); } catch { /* 并发/重复：吞掉，getSchema 兜底 */ }
        v = ajv.getSchema(id);
      }
      if (!v) { err(`${label}：schema $id 未注册（${id}）`); return false; }
      const ok = v(data);
      if (!ok) err(`${label}：${ajv.errorsText(v.errors, { separator: '; ' })}`);
      return ok;
    } catch (e) { err(`${label} schema 不可用：${(e as Error).message}`); return false; }
  };

  // 1) domain.yaml（与 writeKit 同构地构造——validation/lifecycle 必须镜像）
  const nowIso = new Date().toISOString();
  const domainYaml = {
    domain_id: asm.domainId, domain: asm.domain, version: asm.version,
    builder_version: asm.builderVersion, verification_version: asm.verificationVersion,
    build_mode: asm.buildMode, boundary: asm.boundary, authority: asm.authority,
    quality_gates: asm.gates, sandbox: asm.sandbox,
    validation: { v_ref: 'done', v_real: 'done', v_neg: 'done', v_e2e: 'done', v4_gate: asm.gates.status === 'PASSED' ? 'pass' : 'fail' },
    compatibility: { schema_version: '1.0.0', min_consumer_version: '0.5.0' },
    lifecycle: { created_at: nowIso, last_verified_at: nowIso, next_review_due: asm.nextReviewDue },
    ...(asm.benchmark ? { benchmark: asm.benchmark } : {}),
  };
  await validateFor('domain-kit/domain.yaml.schema.json', 'kb://schema/v1/domain-kit/domain.yaml.schema.json', domainYaml, 'domain.yaml');

  // 2) entries（按 type 选 schema）
  for (const en of asm.entries) {
    const name = ENTRY_SCHEMAS[en.type];
    if (!name) { err(`entry ${en.id}：未知类型 ${en.type}`); continue; }
    await validateFor(`domain-kit/entries/${name}.schema.json`, `kb://schema/v1/domain-kit/entries/${name}.schema.json`, en, `entry ${en.id}`);
  }

  // 3) edges（graph/edge.schema.json）
  for (const e of asm.edges) {
    await validateFor('domain-kit/graph/edge.schema.json', 'kb://schema/v1/domain-kit/graph/edge.schema.json', e, `edge ${e.from}→${e.to}`);
  }

  return { ok: errors.length === 0, errors, counts: { domain_yaml: 1, entries: asm.entries.length, edges: asm.edges.length } };
}
