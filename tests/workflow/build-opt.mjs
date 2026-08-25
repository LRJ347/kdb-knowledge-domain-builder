/**
 * v0.4 构建过程优化冒烟（tests/workflow/build-opt.mjs）
 * 覆盖：workers 1 vs 8 产物一致性（domain.yaml+entry files hash 比对——并行不改变结果）｜
 *      pre-flight（源缺失/空 boundary + 缺 authority.U → fail 带精确原因）｜
 *      kit-validate 正反例（坏 entry → errors；修好 → ok）｜ release-check 冒烟（子进程 PASS 汇总）
 *      并行 wall-time 提升记录（无 LLM 确定性路径）。
 */
import { mkdtemp, readFile, readdir, writeFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const lib = (rel) => pathToFileURL(path.resolve(HERE, '../../lib', rel)).href;
const { kb_build } = await import(lib('tools/index.js'));
const { kitValidate } = await import(lib('engine/kit-validate.js'));
const { readKit } = await import(lib('storage/kit-reader.js'));

let pass = 0, fail = 0;
const assert = (cond, desc, detail = '') => {
  if (cond) { pass++; console.log(`PASS  ${desc}`); } else { fail++; console.log(`FAIL  ${desc} ${detail}`); }
};
const sha = (s) => createHash('sha256').update(s).digest('hex').slice(0, 12);
async function kitHash(kitDir) {
  // 确定性内容 = entries + graph（排除 domain.yaml 的 created/updated 时间戳——构建元数据非知识内容）
  const parts = [];
  const walk = async (dir) => {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      if (e.isDirectory()) await walk(path.join(dir, e.name));
      else if (e.name.endsWith('.json') || e.name.endsWith('.jsonl')) {
        if (e.name === '_meta.json') continue; // 含 last_updated 时间戳（元数据非知识内容）
        const raw = await readFile(path.join(dir, e.name), 'utf-8');
        try {
          const obj = JSON.parse(raw);
          if (obj.provenance?.birth) { delete obj.provenance.birth.run; delete obj.provenance.birth.at; } // 运行元数据（非知识内容）
          if (obj.provenance?.verification) delete obj.provenance.verification.at;
          parts.push(sha(JSON.stringify(obj)));
        } catch { parts.push(sha(raw)); }
      }
    }
  };
  await walk(path.join(kitDir, 'entries'));
  await walk(path.join(kitDir, 'graph'));
  return sha(parts.join('|'));
}
const preExtracted = {
  claims: Array.from({ length: 12 }, (_, i) => ({ claim_statement: `规则${i}`, source_ref: { ref: i % 2 ? '书A' : '书B' }, chain_level: 'L3', confidence: 0.8, role: 'support' })),
  drafts: Array.from({ length: 12 }, (_, i) => ({ id: `draft-${i}`, type: i % 2 ? 'principle' : 'concept', title: `规则${i}`, core: `当条件满足时执行规则${i}。`, detail: 'd', boundary: [], counter_examples: [], evidence_pre: [`规则${i}`], cross_books: 2 })),
  links: [],
};
const base = {
  domainId: 'opt-demo', domain: '优化域', buildMode: 'auto',
  boundary: { includes: ['演示'], excludes: [] },
  authority: { S: '多书', A: '单书', B: '专家', C: '公开', U: '未验证' },
  sources: [{ id: 's', type: 'book', path: 'x', critical: true }],
};

console.log('=== 1. workers 1 vs 8 产物一致性 ===');
{
  const WS1 = await mkdtemp(path.join(tmpdir(), 'kb-opt1-ws-'));
  const K1 = await mkdtemp(path.join(tmpdir(), 'kb-opt1-kit-'));
  const t1 = Date.now();
  const s1 = await kb_build({ ...base, wsRoot: WS1, kitDir: K1, preExtracted, workers: 1 });
  const w1 = Date.now() - t1;
  const WS8 = await mkdtemp(path.join(tmpdir(), 'kb-opt8-ws-'));
  const K8 = await mkdtemp(path.join(tmpdir(), 'kb-opt8-kit-'));
  const t8 = Date.now();
  const s8 = await kb_build({ ...base, wsRoot: WS8, kitDir: K8, preExtracted, workers: 8 });
  const w8 = Date.now() - t8;
  assert(s1.status === 'completed' && s8.status === 'completed', '双构建完成');
  assert(await kitHash(K1) === await kitHash(K8), `产物 hash 一致（${await kitHash(K1)}）——并行不改变结果（顺序确定性）`);
  console.log(`INFO  wall-time：workers=1 ${w1}ms vs workers=8 ${w8}ms（含全部 13 阶段）`);
}

console.log('\n=== 2. pre-flight：快失败精确原因 ===');
{
  const WS = await mkdtemp(path.join(tmpdir(), 'kb-pf-ws-'));
  const KIT = await mkdtemp(path.join(tmpdir(), 'kb-pf-kit-'));
  // 失败路径 = 抛异常（build-workflow 契约）——catch 中验证原因
  const expectFail = async (opts, needle) => {
    try { await kb_build(opts); return `未失败（completed）`; }
    catch (e) { return e instanceof Error && e.message.includes(needle) ? null : `异常不符（${String(e.message ?? e).slice(0, 80)}）`; }
  };
  let r = await expectFail({ ...base, wsRoot: WS, kitDir: KIT, sources: [{ id: 'gone', type: 'book', path: 'D:/not-exist.txt', critical: true }], preExtracted: undefined }, 'pre-flight');
  assert(r === null, `源缺失（LLM 提取语义）→ pre-flight 快失败${r ? `：${r}` : ''}`);
  r = await expectFail({ ...base, wsRoot: WS, kitDir: KIT, preExtracted, boundary: { includes: [], excludes: [] } }, 'pre-flight');
  assert(r === null, `空 boundary → pre-flight 快失败${r ? `：${r}` : ''}`);
  r = await expectFail({ ...base, wsRoot: WS, kitDir: KIT, preExtracted, authority: { S: 'x', A: 'x', B: 'x', C: 'x' } }, 'pre-flight');
  assert(r === null, `authority 缺 U → pre-flight 快失败${r ? `：${r}` : ''}`);
}

console.log('\n=== 3. kit-validate 正反例 ===');
{
  const WS = await mkdtemp(path.join(tmpdir(), 'kb-kv-ws-'));
  const KIT = await mkdtemp(path.join(tmpdir(), 'kb-kv-kit-'));
  const st = await kb_build({ ...base, wsRoot: WS, kitDir: KIT, preExtracted, workers: 4 });
  const kvKit = await readKit(KIT);
  assert(st.status === 'completed' && kvKit.entries.length === 12, `构建产物过校验（门禁未阻断，entries=${kvKit.entries.length}）`);
  // 反例：坏 entry（缺 lifecycle.status 的必填字段）
  const badAsm = {
    domainId: 'bad', domain: '坏域', version: '1.0.0', builderVersion: '0.6.0', verificationVersion: '1.1.7',
    boundary: { includes: ['a'], excludes: [] }, authority: { S: 's', A: 'a', B: 'b', C: 'c', U: 'u' },
    buildMode: 'auto', nextReviewDue: new Date().toISOString(), sandbox: { enabled: true, entry_count: 0, max_sandbox_age_days: 30 },
    entries: [{ id: 'concept/bad', type: 'concept', title: '坏条目', content: '内容', tier: 'A', source_books: [{ ref: '书A' }], evidence_refs: [], confidence: 0.8, lifecycle: {} }],
    sandboxIds: new Set(), claims: [], edges: [], conflicts: [],
    gates: { traceability_rate: 1, tier_sa_ratio: 0.6, verification_pass_rate: 1, conflict_explicit_rate: 1, coverage_rate: 1, dangling_rate: 0, claim_multi_support_rate: 0.7, graph_health: { isolated_ratio: 0, dangling_edges: 0, cycles: 0 }, status: 'PASSED' },
    keywordIndex: { format: 'inverted', updated_at: 'now', entries: {} }, semanticManifest: {}, buildInfo: {},
  };
  const bad = await kitValidate(badAsm);
  assert(bad.ok === false && bad.errors.some((e) => e.includes('concept/bad')), `坏条目检出（${bad.errors[0] ?? ''}）`);
  const good = await kitValidate({ ...badAsm, entries: [{ ...badAsm.entries[0], lifecycle: { status: 'active' }, evidence_refs: [{ claim_id: 'ledger:x' }] }] });
  assert(good.ok === true, '修好 → ok（证据必须存在——P2 先账后录）');
}

console.log('\n=== 4. release-check 冒烟（子进程） ===');
{
  const r = spawnSync(process.execPath, ['scripts/release-check.mjs'], { cwd: path.resolve(HERE, '../..'), encoding: 'utf-8', timeout: 600_000 });
  assert(r.status === 0, `release-check PASS（exit=${r.status}）`);
  assert(r.stdout.includes('== 结果：'), '含汇总行');
  const m = r.stdout.match(/== 结果：(\d+)\/(\d+) PASS ==/);
  assert(m && Number(m[1]) >= 20, `汇总 ${m?.[1]}/${m?.[2]}`);
}

console.log(`\n== 结果：${pass} PASS / ${fail} FAIL ==`);
process.exit(fail ? 1 : 0);
