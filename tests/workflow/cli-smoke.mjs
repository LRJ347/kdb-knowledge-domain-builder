/**
 * CLI 冒烟（tests/workflow/cli-smoke.mjs）——§11.8 文档-现实核对补齐。
 * 覆盖：--help 列 9 命令 ｜ verify/query/inspect（--flag 与旧位置参数双风格）｜ crystal 格式输出。
 */
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(HERE, '../../lib/cli/index.js');
const lib = (rel) => pathToFileURL(path.resolve(HERE, '../../lib', rel)).href;
const { kb_build } = await import(lib('tools/index.js'));

let pass = 0, fail = 0;
const assert = (cond, desc, detail = '') => {
  if (cond) { pass++; console.log(`PASS  ${desc}`); } else { fail++; console.log(`FAIL  ${desc} ${detail}`); }
};
const cli = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf-8' });

console.log('=== 1. --help：9 命令 ===');
{
  const r = cli('--help');
  assert(r.status === 0, '--help 退出 0');
  for (const c of ['verify', 'query', 'inspect', 'gaps', 'evolve', 'archive', 'status', 'plan', 'feedback']) {
    assert(r.stdout.includes(c), `help 含 ${c}`);
  }
}

console.log('\n=== 2. 真实 kit 上的 CLI（--flag 与位置参数双风格） ===');
{
  const WS = await mkdtemp(path.join(tmpdir(), 'kb-cli-ws-'));
  const KIT = await mkdtemp(path.join(tmpdir(), 'kb-cli-kit-'));
  const st = await kb_build({
    wsRoot: WS, kitDir: KIT, domainId: 'cli-demo', domain: 'CLI域', buildMode: 'auto',
    boundary: { includes: ['演示'], excludes: [] },
    authority: { S: '多书', A: '单书', B: '专家', C: '公开', U: '未验证' },
    sources: [{ id: 's', type: 'book', path: 'x', critical: true }],
    preExtracted: {
      claims: [
        { claim_statement: 'CLI规则', source_ref: { ref: '书A' }, chain_level: 'L3', confidence: 0.8, role: 'support' },
        { claim_statement: 'CLI规则独立', source_ref: { ref: '书B' }, chain_level: 'L3', confidence: 0.8, role: 'support' },
      ],
      drafts: [{ id: 'draft-1', type: 'principle', title: 'CLI规则', core: '当条件满足时执行规则。', detail: 'd', boundary: [], counter_examples: [], evidence_pre: ['CLI规则'], cross_books: 2 }],
      links: [],
    },
  });
  assert(st.status === 'completed', '构建完成');
  const v = cli('verify', '--kitDir', KIT);
  const vj = JSON.parse(v.stdout);
  assert(v.status === 0 && vj.kitDir === KIT && (vj.status === 'CONSISTENT' || Array.isArray(vj.recomputed)), `verify（status=${vj.status}）`);
  const q = cli('query', '--kitDir', KIT, '--query', 'CLI规则');
  assert(q.status === 0 && q.stdout.includes('hits'), `query --flag（${q.stdout.slice(0, 60)}…）`);
  const c = cli('inspect', '--kitDir', KIT, '--format', 'crystal');
  assert(c.status === 0 && c.stdout.includes('KNOWLEDGE CRYSTAL'), 'inspect crystal');
  const q2 = cli('query', KIT, 'CLI规则'); // 旧位置参数兼容
  assert(q2.status === 0 && q2.stdout.includes('hits'), 'query 位置参数兼容');
  const bad = cli('nope');
  assert(bad.status !== 0 && bad.stderr.includes('未知命令'), '未知命令退出非 0');
}

console.log(`\n== 结果：${pass} PASS / ${fail} FAIL ==`);
process.exit(fail ? 1 : 0);
