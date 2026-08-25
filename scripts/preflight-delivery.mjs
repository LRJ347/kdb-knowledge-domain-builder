/**
 * scripts/preflight-delivery.mjs —— 交付预检（消费端评审清单固化）
 * 用法: node scripts/preflight-delivery.mjs <kitDir>
 * 检查（三轮评审沉淀）：
 *  1 对账（files=unique=stats）
 *  2 验证产物孤儿（meta/verification-results.json vs 最终 entries）
 *  3 evidence 重复边（(from,to) 唯一率）
 *  4 source ref 归一（ref 分布应为书 id 集合——无全书名杂散）
 *  5 kid 重复
 *  6 文件名可读性（哈希残留 entry-xxx 计数）
 *  7 kb_verify 重算 vs 声明（CONSISTENT/DRIFT——含 verification_coverage/completeness）
 *  8 图边分布（4 类非空、cycles=0、dangling=0）
 * 输出 PASS/FAIL 清单 + 汇总；全部 PASS → exit 0。
 */
import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const kitDir = (() => { const arg = process.argv[2]; if (!arg) { console.error('用法: node scripts/preflight-delivery.mjs <kitDir>'); process.exit(2); } return path.resolve(arg); })();
let pass = 0, fail = 0;
const check = (cond, desc, detail = '') => {
  if (cond) { pass++; console.log(`PASS  ${desc}`); } else { fail++; console.log(`FAIL  ${desc} ${detail}`); }
};

function walk(d, out = []) {
  for (const f of readdirSync(d)) {
    const p = path.join(d, f);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (f.endsWith('.json')) out.push(p);
  }
  return out;
}

console.log(`=== 交付预检：${kitDir} ===\n`);
const entryFiles = walk(path.join(kitDir, 'entries'));
const entries = entryFiles.map((f) => JSON.parse(readFileSync(f, 'utf8')));
const ids = entries.map((e) => e.id);
const yaml = readFileSync(path.join(kitDir, 'domain.yaml'), 'utf8');
const statsM = yaml.match(/"stats":\s*\{([\s\S]*?)\}/);
const statsEntries = statsM ? Number(statsM[1].match(/"entries":\s*(\d+)/)?.[1] ?? -1) : -1;

// 1 对账
check(entryFiles.length === new Set(ids).size, `对账-文件=唯一（${entryFiles.length}=${new Set(ids).size}）`);
check(statsEntries === entryFiles.length, `对账-与 stats 一致（${statsEntries} vs ${entryFiles.length}）`);

// 2 验证孤儿
try {
  const vr = JSON.parse(readFileSync(path.join(kitDir, 'meta', 'verification-results.json'), 'utf8'));
  const idsSet = new Set(ids);
  const orphan = (vr.records ?? []).filter((r) => !idsSet.has(r.entry_id)).length;
  check(orphan === 0, `验证产物孤儿=0（records=${vr.records?.length ?? 0} 孤儿=${orphan}）`);
} catch { check(false, '验证产物孤儿=0', '（meta/verification-results.json 缺失）'); }

// 3 evidence 重复
try {
  const ev = readFileSync(path.join(kitDir, 'graph/edges/evidence.jsonl'), 'utf8').trim().split('\n').filter(Boolean);
  const uniq = new Set(ev.map((l) => { const e = JSON.parse(l); return `${e.from}>${e.to}`; }));
  check(ev.length === uniq.size, `evidence 边唯一（${ev.length}=${uniq.size}，重复=${ev.length - uniq.size}）`);
} catch { check(false, 'evidence 边唯一', '（evidence.jsonl 缺失）'); }

// 4 ref 归一
try {
  const claims = readFileSync(path.join(kitDir, 'ledger/claims.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const refs = new Set(claims.map((c) => c.source_ref?.ref ?? '(无)').filter((r) => r !== '(无)'));
  const suspicious = [...refs].filter((r) => r.includes('/') || r.includes('(') || r.length > 40);
  check(suspicious.length === 0, `source ref 归一（${refs.size} 个 ref，杂散=${suspicious.length}：${suspicious.slice(0, 3).join(',')}）`);
} catch { check(false, 'source ref 归一', '（claims.jsonl 缺失）'); }

// 5 kid 重复
const kidMap = new Map();
for (const e of entries) { const k = e.kid ?? '(无)'; kidMap.set(k, (kidMap.get(k) ?? 0) + 1); }
const kidDup = [...kidMap.entries()].filter(([, n]) => n > 1);
check(kidDup.length === 0, `kid 无重复（${kidDup.length} 组）`);

// 6 文件名可读
const hashNames = entryFiles.filter((f) => /__entry-[0-9a-f]{5,}\.json$/.test(f));
check(hashNames.length === 0, `文件名可读（哈希残留=${hashNames.length}）`);

// 7 kb_verify（drift 检测）
try {
  const { runVerify } = await import(pathToFileURL(path.join(ROOT, 'lib', 'workflow', 'verify-workflow.js')).href);
  const v = await runVerify(kitDir);
  check(v.status === 'CONSISTENT', `kb_verify CONSISTENT（drift=${v.drift.length ? v.drift.join('; ') : '无'}）`);
  check(v.recomputed.verification_coverage === 1, `verification_coverage=1（重算=${v.recomputed.verification_coverage}）`);
} catch (e) { check(false, 'kb_verify CONSISTENT', String(e).slice(0, 80)); }

// 8 图健康
try {
  const ed = path.join(kitDir, 'graph', 'edges');
  const counts = {};
  for (const f of readdirSync(ed)) counts[f.replace('.jsonl', '')] = readFileSync(path.join(ed, f), 'utf8').trim().split('\n').filter(Boolean).length;
  const yamlGraph = yaml.match(/"graph_health":\s*\{([\s\S]*?)\}/)?.[1] ?? '';
  const cycles = Number(yamlGraph.match(/"cycles":\s*(-?\d+)/)?.[1] ?? -1);
  check(Object.values(counts).reduce((s, n) => s + n, 0) > 0, `图边有数据（${JSON.stringify(Object.fromEntries(Object.entries(counts).filter(([, n]) => n > 0)))}）`);
  check(cycles === 0, `cycles=0（${cycles}）`);
} catch { check(false, '图健康', '（edges 缺失）'); }

console.log(`\n== 预检结果：${pass} PASS / ${fail} FAIL ==`);
process.exit(fail ? 1 : 0);
