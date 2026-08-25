/**
 * 宿主 LLM 适配器测试：wrapHostLlm 聚合 text-delta / 跳过 reasoning / 空响应保护。
 * 运行：node tests/workflow/host-llm-client.mjs
 */
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const lib = (rel) => pathToFileURL(path.resolve(HERE, '../../lib', rel)).href;
const { wrapHostLlm } = await import(lib('adapters/host-llm-client.js'));

let pass = 0, fail = 0;
const assert = (cond, desc, detail = '') => {
  if (cond) { pass++; console.log(`PASS  ${desc}`); } else { fail++; console.log(`FAIL  ${desc} ${detail}`); }
};

async function* fakeStream(chunks) { for (const c of chunks) yield c; }

const ctx = { llm: { stream: (opts) => fakeStream([
  { type: 'block-start', index: 0, blockType: 'text' },
  { type: 'text-delta', index: 0, text: '提取结果：' },
  { type: 'reasoning-delta', index: 0, text: '思考中（应被跳过）' },
  { type: 'text-delta', index: 0, text: '宽高比 16:9' },
  { type: 'block-end', index: 0, block: { type: 'text', text: '' } },
  { type: 'usage', usage: { input: 1, output: 1 } },
  { type: 'finish', reason: 'stop' },
]) } };

const client = wrapHostLlm(ctx, { provider: 'deepseek', model: 'deepseek-v4-flash-vision-exp' });
const text = await client.complete([{ role: 'user', content: '提取' }]);
assert(text === '提取结果：宽高比 16:9', `text-delta 聚合正确（reasoning 跳过）: ${text}`);

let emptyRejected = false;
const emptyClient = wrapHostLlm({ llm: { stream: () => fakeStream([{ type: 'finish', reason: 'stop' }]) } }, {});
try { await emptyClient.complete([{ role: 'user', content: 'x' }]); } catch { emptyRejected = true; }
assert(emptyRejected, '空响应抛错（防静默失败）');

let optsCaptured;
wrapHostLlm({ llm: { stream: (o) => { optsCaptured = o; return fakeStream([{ type: 'text-delta', index: 0, text: 'x' }]); } } }, { provider: 'deepseek', model: 'm1' })
  .complete([{ role: 'system', content: 's' }, { role: 'user', content: 'u' }]);
assert(optsCaptured.provider === 'deepseek' && optsCaptured.model === 'm1', 'provider/model 透传');
assert(optsCaptured.messages.length === 2 && optsCaptured.messages[0].role === 'system', 'messages 透传（含 system）');

// v0.4 修复回归：LlmRuntime.stream 依赖 this（this.streamWithRegistration）——裸传函数引用会 this=undefined 静默失败
class ThisSensitiveLlm {
  stream(opts) {
    if (this === undefined || this === null || !this) throw new Error('LOOSE_THIS: stream 失去了接收者');
    return fakeStream([{ type: 'text-delta', index: 0, text: '绑定正确' }, { type: 'finish', reason: 'stop' }]);
  }
}
const boundClient = wrapHostLlm({ llm: new ThisSensitiveLlm() }, {});
let boundText = '';
try { boundText = await boundClient.complete([{ role: 'user', content: 'x' }]); } catch (e) { boundText = `ERR:${e.message}`; }
assert(boundText === '绑定正确', `stream 接收者绑定（修复后：got "${boundText}"）`);

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
