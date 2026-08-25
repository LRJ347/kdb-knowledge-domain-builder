/**
 * M1 ajv 全量回归（tests/validator/run-ajv.mjs）——权威校验器回归。
 * 覆盖策略：
 *  - valid 样例 = 每个 schema 文件内嵌 examples[]（schema/test 同源，100% schema 覆盖）
 *  - invalid 样例 = tests/schema/invalid/*.json（显式映射到 schema；期望校验失败）
 * 注：schema 预编译一次（$id 唯一性），examples 逐条验证。
 * 运行：node tests/validator/run-ajv.mjs
 */
import { readFile, readdir, access } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const schemaRoot = path.join(root, 'schema', 'v1');
const invalidDir = path.join(root, 'tests', 'schema', 'invalid');

const ajv = new Ajv2020({ allErrors: true, strict: false });
addFormats(ajv);

async function collectSchemas(dir) {
  const out = [];
  for (const name of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, name.name);
    if (name.isDirectory()) out.push(...(await collectSchemas(full)));
    else if (name.name.endsWith('.schema.json')) out.push(full);
  }
  return out;
}

/** invalid 样例 → schema（相对 schema/v1）显式映射 */
const INVALID_MAP = {
  'domain.yaml.missing-sandbox.json': 'domain-kit/domain.yaml.schema.json',
  'domain.yaml.authority-missing-U.json': 'domain-kit/domain.yaml.schema.json',
  'term.missing-evidence.json': 'domain-kit/entries/term.schema.json',
  'edge.contradicts-no-conflict-id.json': 'domain-kit/graph/edge.schema.json',
  'claim.verified-no-verified-by.json': 'domain-kit/ledger/claim.schema.json',
  'conflict.resolved-no-resolution.json': 'domain-kit/conflicts/conflict.schema.json',
  'manifest.no-sources.json': 'domain-pack/manifest.schema.json',
};

let pass = 0, fail = 0;
const failures = [];

/** schema 预编译缓存（$id 唯一性：同一 schema 只 compile 一次；外部 $ref 先 addSchema） */
const compiled = new Map();

async function getValidate(schemaFile) {
  if (compiled.has(schemaFile)) return compiled.get(schemaFile);
  const schema = JSON.parse(await readFile(schemaFile, 'utf-8'));
  // 外部 $ref 预注册：_base.schema.json 以自身 $id 注册供六类文件解析（kb://… 相对解析由 $id 处理）
  if (!ajv.getSchema('kb://schema/v1/domain-kit/entries/_base.schema.json')) {
    const baseFile = path.join(schemaRoot, 'domain-kit', 'entries', '_base.schema.json');
    const base = JSON.parse(await readFile(baseFile, 'utf-8'));
    ajv.addSchema(base);
  }
  const validate = ajv.compile(schema);
  compiled.set(schemaFile, validate);
  return validate;
}

async function expect(desc, schemaFile, instance, shouldBeValid) {
  const validate = await getValidate(schemaFile);
  const valid = !!validate(instance);
  const ok = valid === shouldBeValid;
  if (ok) { pass++; console.log(`PASS  ${desc}`); }
  else {
    fail++; failures.push(desc);
    console.log(`FAIL  ${desc}  → ${valid ? 'unexpected VALID' : (validate.errors ?? []).map((e) => `${e.instancePath} ${e.message}`).join('; ').slice(0, 120)}`);
  }
}

async function main() {
  const schemas = await collectSchemas(schemaRoot);
  // 1) 每个 schema 的 examples → valid 回归（schema 预编译）
  for (const sf of schemas) {
    const rel = path.relative(schemaRoot, sf);
    const schema = JSON.parse(await readFile(sf, 'utf-8'));
    const examples = Array.isArray(schema.examples) ? schema.examples : [];
    if (examples.length === 0) {
      console.log(`SKIP  no examples: ${rel}`);
      continue;
    }
    for (let i = 0; i < examples.length; i++) {
      await expect(`valid-example ${rel} #${i + 1}`, sf, examples[i], true);
    }
  }
  // 2) invalid 样例 → 期望失败（含 if/then 条件校验）
  for (const [file, schemaRel] of Object.entries(INVALID_MAP)) {
    const sf = path.join(schemaRoot, schemaRel);
    try { await access(sf); } catch { console.log(`SKIP  schema missing: ${schemaRel}`); continue; }
    const inst = JSON.parse(await readFile(path.join(invalidDir, file), 'utf-8'));
    await expect(`invalid ${file} [${schemaRel}]`, sf, inst, false);
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  if (failures.length) { console.log('FAILURES:\n- ' + failures.join('\n- ')); process.exit(1); }
}

main().catch((e) => { console.error(e); process.exit(1); });
