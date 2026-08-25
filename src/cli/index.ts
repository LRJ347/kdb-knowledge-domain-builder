#!/usr/bin/env node
/**
 * KDB CLI（src/cli/index.ts —— §11.8：仅调 tools/，非新工具面；DSH 之外/CI 场景使用）。
 * 9 命令：verify / query / inspect / gaps / evolve / archive / status / plan / feedback
 * 用法（--flag 风格，兼容旧位置参数：verify <kitDir>）：
 *   kdb verify  --kitDir <path>                        → kb_verify
 *   kdb query   --kitDir <path> --query 构图          → kb_query（--format crystal / --use_semantic vector 可选）
 *   kdb inspect --kitDir <path> [--entryId x] [--format crystal]
 *   kdb gaps    --kitDir <path> [--feedbackDir <path>]
 *   kdb evolve  --kitDir <path>
 *   kdb archive --kitDir <path> --cutDays 30
 *   kdb status  [--registryDir <path>]
 *   kdb plan    --domain 短剧导演 --boundary '{"includes":["分镜"]}'
 *   kdb feedback --feedbackDir <path> --domainHint x [--traceFile traces.jsonl]
 * 环境：无 DSH、无 key 亦可（读取/审计/查询全部本地确定性；写路径 kb_archive 亦本地）。
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const tools = await import(pathToFileURL(path.resolve(HERE, '..', 'tools', 'index.js')).href);

interface Cmd { help: string; run: (args: Record<string, string>) => Promise<string> }

function parseArgs(argv: string[]): { command: string; args: Record<string, string>; err?: string } {
  const [command, ...rest] = argv;
  if (!command) return { command: '', args: {}, err: 'no command' };
  const args: Record<string, string> = {};
  const pos: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    if (rest[i]!.startsWith('--')) {
      const key = rest[i]!.slice(2);
      const val = rest[i + 1];
      if (val === undefined || val.startsWith('--')) { args[key] = 'true'; }
      else { args[key] = val; i += 1; }
    } else {
      pos.push(rest[i]!);
    }
  }
  args._pos = JSON.stringify(pos);
  return { command, args };
}

const pos = (a: Record<string, string>, i: number): string | undefined => (JSON.parse(a._pos ?? '[]') as string[])[i];

const num = (v: string | undefined, d: number): number => (v === undefined || v === 'true' ? d : Number(v));

const COMMANDS: Record<string, Cmd> = {
  verify: { help: '--kitDir <path>', run: async (a) => tools.kb_verify({ kitDir: a.kitDir ?? pos(a, 0)! }) },
  query: {
    help: '--kitDir <path> --query <q> [--format json|crystal] [--use_semantic ngram|vector]',
    run: async (a) => tools.kb_query({
      kitDir: a.kitDir ?? pos(a, 0)!, query: a.query ?? pos(a, 1)!,
      format: a.format === 'crystal' ? 'crystal' : 'json',
      use_semantic: a.use_semantic === 'vector' ? 'vector' : a.use_semantic === 'ngram' ? 'ngram' : undefined,
      vector_top_k: a.vector_top_k ? num(a.vector_top_k, 10) : undefined,
    }),
  },
  inspect: { help: '--kitDir <path> [--entryId x] [--format crystal]', run: async (a) => tools.kb_inspect({ kitDir: a.kitDir ?? pos(a, 0)!, entryId: a.entryId ?? pos(a, 1), format: a.format === 'crystal' ? 'crystal' : 'structure' }) },
  gaps: { help: '--kitDir <path> [--feedbackDir <path>]', run: async (a) => tools.kb_gaps({ kitDir: a.kitDir ?? pos(a, 0)!, feedbackDir: a.feedbackDir ?? pos(a, 1) }) },
  evolve: { help: '--kitDir <path>', run: async (a) => tools.kb_evolve({ kitDir: a.kitDir ?? pos(a, 0)! }) },
  archive: { help: '--kitDir <path> --cutDays <n>', run: async (a) => tools.kb_archive({ kitDir: a.kitDir ?? pos(a, 0)!, cutDays: num(a.cutDays, 30) }) },
  status: { help: '[--registryDir <path>]', run: async (a) => tools.kb_status({ registryDir: a.registryDir }) },
  plan: {
    help: '--domain <名称> --boundary \'{"includes":[...]}\'',
    run: async (a) => tools.kb_plan({ domain: a.domain!, boundary: JSON.parse(a.boundary ?? pos(a, 0)!) }),
  },
  feedback: {
    help: '--feedbackDir <path> [--domainHint x] [--traceFile traces.jsonl]',
    run: async (a) => {
      const traces = a.traceFile ? (await readFile(a.traceFile, 'utf-8')).trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
        : [{ at: new Date().toISOString(), query: 'cli', hits: [], domain: a.domainHint ?? 'cli' }];
      return tools.kb_feedback({ feedbackDir: a.feedbackDir ?? pos(a, 0)!, traces, domainHint: a.domainHint ?? pos(a, 1) });
    },
  },
};

async function main(): Promise<void> {
  const { command, args, err } = parseArgs(process.argv.slice(2));
  if (err || command === '--help' || command === '-h' || command === 'help') {
    console.log('KDB CLI（§11.8：仅调 tools/）：node lib/cli/index.js <command> [--key value]');
    for (const [name, c] of Object.entries(COMMANDS)) console.log(`  ${name.padEnd(9)} ${c.help}`);
    process.exit(err ? 1 : 0);
  }
  const cmd = COMMANDS[command];
  if (!cmd) { console.error(`未知命令：${command}（--help 查看）`); process.exit(1); }
  // v0.4 修复：必填参数显式校验（--help 标注非可选的 --key）——缺失给友好错误而非把 undefined 传进工具
  const requiredKeys = [...cmd.help.matchAll(/--([a-zA-Z]+)(?![^[]*\])/g)].map((m) => m[1]!);
  const missingReq = requiredKeys.filter((k) => args[k] === undefined && pos(args, 0) === undefined);
  if (missingReq.length) {
    console.error(`缺少参数：${missingReq.map((k) => `--${k}`).join(', ')}（用法：${command} ${cmd.help}）`);
    process.exit(2);
  }
  try {
    const out = await cmd.run(args);
    process.stdout.write(out.endsWith('\n') ? out : out + '\n');
  } catch (e) {
    console.error(`CLI 执行失败：${e instanceof Error ? e.message : String(e)}（参数错误？`+ '--help 查看）');
    process.exit(1);
  }
}

main().catch((e) => { console.error('CLI 失败：', e instanceof Error ? e.message : String(e)); process.exit(1); });
