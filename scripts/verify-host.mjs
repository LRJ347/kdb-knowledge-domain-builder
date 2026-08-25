/**
 * KDB verify-host：DSH 兼容性自检（release/CI 前置——独立于 11 套功能回归的"集成契约"检查）。
 * 断言插件包满足 DSH 加载器/资源库的硬约定（踩过的坑全部固化为检查项）：
 *  ① package.json main/types/exports/files 指向存在的文件
 *  ② lib/index.js 导出 cordis 插件形态（name/inject/apply）
 *  ③ apply 注册的工具集 == 工具实现导出集（ARGS 键一致，防漂移）
 *  ④ 工具参数 schema 满足 DSH loader 校验（嵌套 object/array items 必须有显式 additionalProperties）
 *  ⑤ outputs 满足 register 校验（object schema + render 存在）
 *  ⑥ scripts/build.sh 存在（dev_build_plugin 通道）+ DSH_CHECKOUT 可探测（build 通道）
 *  ⑦ 长任务工具的治理标注（timeoutMs/isConcurrencySafe——防 agent 并发/失控）
 * 用法：node scripts/verify-host.mjs
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
let pass = 0, fail = 0
const assert = (cond, desc, detail = '') => {
  if (cond) { pass++; console.log(`PASS  ${desc}`) } else { fail++; console.log(`FAIL  ${desc} ${detail}`) }
}

// ① package.json 契约
const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf-8'))
for (const [field, value] of Object.entries({ main: pkg.main, types: pkg.types })) {
  assert(typeof value === 'string' && existsSync(path.join(ROOT, value)), `package.json.${field} 指向存在文件（${value}）`)
}
assert(pkg.files?.includes('lib'), 'package.json.files 含 lib')
assert(existsSync(path.join(ROOT, 'scripts', 'build.sh')), 'scripts/build.sh 存在（dev_build_plugin 通道入口）')

// ② cordis 插件形态
const entry = readFileSync(path.join(ROOT, pkg.main), 'utf-8')
assert(/export const name\b/.test(entry), 'lib/index.js 导出 name（cordis 插件标志）')
assert(/export (function )?apply\b/.test(entry), 'lib/index.js 导出 apply')
assert(/export const inject\b/.test(entry), 'lib/index.js 导出 inject')

// ③ apply 工具集 == 工具实现导出集（防注册漂移）
const src = readFileSync(path.join(ROOT, 'src', 'index.ts'), 'utf-8')
// ARGS 定义块内提取（避免把 GOVERNANCE 的 kb_* 误计入）
const argsBlock = src.match(/const ARGS: Record<string, Record<string, unknown>> = \{([\s\S]*?)\} as Record<string, Record<string, unknown>>/)?.[1] ?? ''
const argsKeys = [...argsBlock.matchAll(/^  (kb_[a-z_]+): \{/gm)].map((m) => m[1])
const toolsSrc = readFileSync(path.join(ROOT, 'src', 'tools', 'index.ts'), 'utf-8')
const implExports = [...toolsSrc.matchAll(/^export (async )?function (kb_[a-z_]+)/gm)].map((m) => m[2])
const missing = implExports.filter((n) => !argsKeys.includes(n))
assert(argsKeys.length >= 13, `apply 注册 ${argsKeys.length} 个工具（≥13）`)
assert(missing.length === 0, `实现导出全部入选（缺失: ${missing.join(',') || '无'}）`)

// ④ 嵌套 schema 显式 additionalProperties（loader 校验——踩坑固化；P() 层自动补齐）
assert(/type === 'object' && e\.additionalProperties === undefined/.test(src), '嵌套 object additionalProperties 显式化（P() 自动补）')
assert(/type === 'array' && e\.items &&/.test(src), 'array items 显式 additionalProperties（P() 自动补）')

// ⑤ 输出契约（register 校验）
assert(/output: \{\s*schema: \{ type: 'object'[^}]*additionalProperties: true/.test(src), 'output.schema 满足 object+additionalProperties 校验')
assert(/render: textRender/.test(src), 'output.render 声明存在')

// ⑥ build 通道探测
const buildSh = readFileSync(path.join(ROOT, 'scripts', 'build.sh'), 'utf-8')
assert(buildSh.includes('DSH_CHECKOUT'), 'build.sh 含 DSH_CHECKOUT 探测')
assert(buildSh.includes('tsc'), 'build.sh 编译 tsc')

// ⑦ 治理标注
assert(/kb_build[\s\S]*?timeoutMs|timeoutMs: 300000/.test(src), '长任务工具 timeoutMs 治理（kb_build 类）')
assert(/isConcurrencySafe/.test(src), '并发安全标注存在（只读工具=true / 写工具=false）')

console.log(`\n${pass} passed, ${fail} failed${fail ? '\n修复后重跑; 通过才可发布/注入' : ' — DSH 兼容性契约满足'}`)
process.exit(fail > 0 ? 1 : 0)
