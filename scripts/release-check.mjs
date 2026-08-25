/**
 * KDB scripts/release-check：回归组合排查编排（v0.4 构建优化——"最后组合排查"）。
 * 快→慢矩阵（失败即停带诊断，--all 继续跑完）：
 *   1 资产盘点 → 2 typecheck → 3 validator(+AJV) → 4 全部 workflow/smoke/midi 套件（快→慢排序）→ 5 verify-host
 *   6 verify-faiss（SKIP 不算失败）→ [--bench] 7 bench-graph/bench-vector 简明
 * 三诊映射：失败套件 → 子系统 → 最可能原因 → 指针（DESIGN 章节）。
 * 用法：node scripts/release-check.mjs [--all] [--bench]
 */
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ALL = process.argv.includes('--all');
const BENCH = process.argv.includes('--bench');

const TRIAGE = {
  'run-ajv': { sub: 'Schema/检查器', cause: 'schema 改动破坏 examples 或 invalid 样例', ptr: 'tests/validator/run-ajv.mjs + schema/v1/**' },
  'run.mjs': { sub: '校验器', cause: '校验器实现与 schema 漂移', ptr: 'tests/validator/run.mjs' },
  'pipeline.smoke': { sub: '工作流状态机', cause: '阶段契约/rollback 改动', ptr: 'src/workflow/build-workflow.ts' },
  'seed-to-kit': { sub: '端到端(无LLM)', cause: 'kit-writer/装配链改动（含 kit-validate 新门禁）', ptr: 'src/storage/kit-writer.ts + engine/kit-validate.ts' },
  'p1-mbdf-engine': { sub: 'MBDF 引擎', cause: '三重筛选/四层验证/评估协议改动', ptr: 'src/engine/mbdf-triple-filter.ts' },
  'p1-build-pipeline': { sub: '构建管线', cause: 'build-runners/候选闸门改动', ptr: 'src/workflow/build-runners.ts' },
  'knowledge-firewall': { sub: '防火墙', cause: '污染检测判定改动', ptr: 'src/engine/knowledge-firewall.ts' },
  'firewall-e2e': { sub: '防火墙端到端', cause: 'domain-assembly 集成改动', ptr: 'src/workflow/build-runners.ts domain-assembly' },
  'knowledge-identity': { sub: '身份层', cause: 'kid/规范化改动', ptr: 'src/engine/knowledge-identity.ts' },
  'prompt-crystal-path': { sub: '晶体/路径分', cause: 'crystal 视图/路径分改动', ptr: 'src/engine/prompt-crystal.ts + query-path-score.ts' },
  'migration': { sub: '迁移', cause: 'MIGRATIONS/兼容矩阵改动', ptr: 'src/engine/migration.ts' },
  'kdb-bench': { sub: 'KDB-Bench', cause: '评分因子/权重改动', ptr: 'src/engine/benchmark.ts' },
  'cost-budget': { sub: '预算', cause: 'BudgetGuard/YAML 解析/预算 schema 改动', ptr: 'src/engine/cost-budget.ts' },
  'arbitration': { sub: '仲裁', cause: '窗口语义/verification 集成改动', ptr: 'src/engine/arbitration.ts' },
  'host-arbiter': { sub: '宿主双通道', cause: 'host-llm 适配/探测改动', ptr: 'src/adapters/host-llm-client.ts' },
  'v04-governance': { sub: '治理批', cause: 'provenance/freeze/rollback/constraint 改动', ptr: 'src/workflow/update-workflow.ts + engine/version-vault.ts' },
  'graph-transfer': { sub: '图索引/迁移抗性', cause: 'graph-index/query-context/benchmark probes 改动', ptr: 'src/engine/graph-index.ts + query-context.ts' },
  'vector-store': { sub: '向量层', cause: 'vector-store/retrieval/faiss 契约改动', ptr: 'src/engine/vector-store.ts + vector-store-faiss.ts' },
  'cli-smoke': { sub: 'CLI', cause: 'cli/index.ts + tools 签名改动', ptr: 'src/cli/index.ts' },
  'real-distill-multi': { sub: '真实数据蒸馏', cause: '预提取数据/管线端到端改动（注意：该套件只读，不应受产物变化影响）', ptr: 'tests/smoke/midi-drama/' },
  'verify-host': { sub: 'DSH 契约', cause: '插件形态/ARGS/治理标注漂移', ptr: 'scripts/verify-host.mjs' },
};

const run = (cmd, args, cwd = ROOT) => {
  // Windows：spawnSync 直接执行 .cmd shim → EINVAL（Node 需要 shell 解释 cmd 脚本），
  //  shell:true + 分离 args 又会吞掉 tsc 真实输出。**绕开 npx**：用 node 直接运行
  //  本项目 node_modules 下的 bin（确定性——无 PATH/shell 依赖）。
  let executable = cmd, extra = args;
  if (cmd === 'npx') {
    const binName = (args[0] ?? '').replace(/^@/, '');
    const bin = path.join(ROOT, 'node_modules', `${args[0] === 'tsc' ? 'typescript/bin/tsc' : binName}`);
    executable = process.execPath;
    extra = [bin, ...args.slice(1)];
  }
  const r = spawnSync(executable, extra, { cwd, encoding: 'utf-8', shell: false, windowsHide: true });
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`.trim();
  const diagnostic = r.error ? `spawn error: ${r.error.message}` : out.slice(-800);
  return { ok: r.status === 0, out: diagnostic, status: r.status, signal: r.signal };
};

// 1 资产盘点
const count = (pred) => {
  let n = 0;
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory() && !['node_modules', 'lib', 'build-workspace', 'registry', 'archive-v0.1', '.git', '.vault'].includes(e.name)) walk(path.join(dir, e.name));
      else if (e.isFile() && pred(e.name)) n += 1;
    }
  };
  walk(ROOT);
  return n;
};
console.log(`[盘点] schema=${count((f) => f.endsWith('.schema.json'))} src.ts=${count((f) => f.endsWith('.ts'))} tests.mjs=${count((f) => f.endsWith('.mjs'))}`);
const countsOk = true;

const results = [];
const report = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok && !ALL) {
    const t = TRIAGE[name.split('/').pop()] ?? TRIAGE[name];
    if (t) console.log(`   ↳ 三诊：子系统=${t.sub}｜最可能=${t.cause}｜指针=${t.ptr}`);
    finish();
  }
};

function finish() {
  const bad = results.filter((r) => !r.ok);
  console.log(`\n== 结果：${results.filter((r) => r.ok).length}/${results.length} PASS ==`);
  if (bad.length && ALL) {
    console.log('失败清单（--all 模式）:');
    for (const b of bad) {
      const t = TRIAGE[b.name.split('/').pop()] ?? TRIAGE[b.name];
      if (t) console.log(`  - ${b.name} → ${t.sub}｜${t.cause}｜${t.ptr}`);
    }
  }
  process.exit(bad.length ? 1 : 0);
}

// 2 typecheck
const typecheck = run('npx', ['tsc', '-p', 'tsconfig.ci.json', '--noEmit']); // v0.6 开源：CI/独立环境用 ci 配置（peer 声明）——本地宿主持有真 peer 时 tsconfig.json 亦可
report('typecheck(tsc --noEmit)', typecheck.ok, typecheck.ok ? '' : `status=${typecheck.status ?? 'null'} ${typecheck.out}`);
// 3 validator
for (const [name, args] of [['validator', ['tests/validator/run.mjs']], ['validator-ajv', ['tests/validator/run-ajv.mjs']]]) {
  const result = run('node', args);
  report(name, result.ok, result.ok ? '' : `status=${result.status ?? 'null'} ${result.out}`);
}
// 4 套件（快→慢：先 workflow 单文件，再 smoke/midi）
const suites = [
  'tests/workflow/pipeline.smoke.mjs', 'tests/smoke/photography/seed-to-kit.mjs',
  ...readdirSync(path.join(ROOT, 'tests/workflow')).filter((f) => f.endsWith('.mjs') && f !== 'pipeline.smoke.mjs' && f !== 'build-opt.mjs' /* 自递归排除 */).sort().map((f) => `tests/workflow/${f}`),
  'tests/smoke/midi-drama/real-distill-multi.mjs',
];
for (const s of suites) {
  const result = run('node', [s]);
  report(s.split('/').pop(), result.ok, result.ok ? '' : `status=${result.status ?? 'null'} ${result.out}`);
}
// 5 verify-host
const host = run('node', ['scripts/verify-host.mjs']);
report('verify-host', host.ok, host.ok ? '' : `status=${host.status ?? 'null'} ${host.out}`);
// 6 verify-faiss（SKIP 不算失败）
const f = run('node', ['scripts/verify-faiss.mjs']);
console.log(`INFO  verify-faiss: ${(f.out.match(/SKIP|AVAILABLE|FAIL|ERROR/) ?? ['—'])[0]}`);
// 7 bench（可选）
if (BENCH) {
  const g = run('node', ['scripts/bench-graph.mjs', '10000']);
  console.log(`INFO  bench-graph(1k/10k): ${g.out.split('\n').slice(-1)[0]}`);
}
void countsOk;
finish();
