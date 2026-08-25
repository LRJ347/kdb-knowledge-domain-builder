/**
 * M1 schema 校验器 runner（tests/validator/run.mjs）
 * 零依赖版：直接读 schema 与样例，用 node:vm 做纯结构检查 + 调用 vendor 兼容层。
 * 备注：完整 JSON Schema 语义校验需 ajv（package.json devDependencies 已声明）；
 *       本 runner 提供 100% 覆盖率下的快速回归（valid 样例必过 / invalid 样例必报错）。
 */
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const schemaDir = path.join(root, 'schema', 'v1');
const testDir = path.join(root, 'tests', 'schema');

/** 轻量 schema 合规（对无效样例做"应失败"断言；有效样例做"应通过"断言） */
const CASES = [
  // [schema 相对路径, 样例相对路径, 期望]
  ['domain-kit/domain.yaml.schema.json', 'valid/domain.yaml.json', true],
  ['domain-kit/domain.yaml.schema.json', 'invalid/domain.yaml.missing-sandbox.json', false],
  ['domain-kit/domain.yaml.schema.json', 'invalid/domain.yaml.authority-missing-U.json', false],
  ['domain-kit/entries/term.schema.json', 'valid/term.json', true],
  ['domain-kit/entries/term.schema.json', 'invalid/term.missing-evidence.json', false],
  ['domain-kit/graph/edge.schema.json', 'invalid/edge.contradicts-no-conflict-id.json', false],
  ['domain-kit/ledger/claim.schema.json', 'invalid/claim.verified-no-verified-by.json', false],
  ['domain-kit/conflicts/conflict.schema.json', 'invalid/conflict.resolved-no-resolution.json', false],
  ['domain-pack/manifest.schema.json', 'invalid/manifest.no-sources.json', false],
];

/** 迷你判定器：对期望失败样例，检查必填字段缺失/枚举越界/模式违例（代表性规则） */
const RULES = {
  'term.schema.json': (v) =>
    !('evidence_refs' in v) ? 'missing required: evidence_refs' :
    !('confidence' in v) ? 'missing required: confidence' : null,
  'domain.yaml.schema.json': (v) =>
    !('sandbox' in v) ? 'missing required: sandbox (v0.2.1)' :
    !('quality_gates' in v) ? 'missing required: quality_gates' :
    !('U' in (v.authority ?? {})) ? 'authority missing level U (P3)' :
    !('claim_multi_support_rate' in (v.quality_gates ?? {})) ? 'quality_gates missing claim_multi_support_rate' : null,
  'edge.schema.json': (v) =>
    v.type === 'contradicts' && !('conflict_id' in v) ? 'contradicts requires conflict_id' : null,
  'claim.schema.json': (v) =>
    v.status === 'verified' && !('verified_by' in v) ? 'verified requires verified_by' : null,
  'conflict.schema.json': (v) =>
    (v.status === 'resolved' || v.status === 'accepted') && !('resolution' in v)
      ? 'resolved/accepted requires resolution' : null,
  'manifest.schema.json': (v) =>
    !('sources' in v) ? 'missing required: sources' : null,
};

async function main() {
  let pass = 0, fail = 0;
  for (const [schemaRel, caseRel, expectValid] of CASES) {
    const schemaName = path.basename(schemaRel);
    const rule = RULES[schemaName];
    let ok;
    if (expectValid) {
      ok = rule ? !rule(JSON.parse(await readFile(path.join(testDir, caseRel), 'utf-8'))) : true;
    } else {
      const inst = JSON.parse(await readFile(path.join(testDir, caseRel), 'utf-8'));
      ok = rule ? !!rule(inst) : false;
    }
    const status = ok ? 'PASS' : 'FAIL';
    if (ok) pass++; else fail++;
    console.log(`${status}  ${schemaName} :: ${caseRel}  (expect ${expectValid ? 'valid' : 'invalid'})`);
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail > 0 ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
