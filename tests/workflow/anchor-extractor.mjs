/**
 * v0.4 术语锚定冒烟（tests/workflow/anchor-extractor.mjs）——A 路径全自动化的关键组件。
 * 覆盖：单书锚定解析（容错：坏 JSON → []）｜ 全局锚表（跨书同根去重 + 最短代表 + 跨书组优先）｜
 *      锚定纪律注入（fake 捕获系统提示含【术语锚定】+ 锚表）｜ 锚指纹（缓存键成分）。
 */
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const lib = (rel) => pathToFileURL(path.resolve(HERE, '../../lib', rel)).href;
const { extractAnchorTerms, buildAnchorTable, anchorDiscipline, anchorFingerprint } = await import(lib('engine/anchor-extractor.js'));
const { runExtractorPool } = await import(lib('workflow/extractor-pool.js'));
const { mkdtemp, writeFile } = await import('node:fs/promises');
const { tmpdir } = await import('node:os');

let pass = 0, fail = 0;
const assert = (cond, desc, detail = '') => {
  if (cond) { pass++; console.log(`PASS  ${desc}`); } else { fail++; console.log(`FAIL  ${desc} ${detail}`); }
};

console.log('=== 1. 锚定解析与容错 ===');
{
  const fakeLlm = (text) => ({ complete: async () => text });
  const terms = await extractAnchorTerms(fakeLlm('{"terms":["动作轴线","景别","宽高比"]}'), '正文', 'book1', {});
  assert(terms.length === 3 && terms[0] === '动作轴线', `解析（${JSON.stringify(terms)}）`);
  const bad = await extractAnchorTerms(fakeLlm('模型没按格式出'), '正文', 'book2', {});
  assert(bad.length === 0, '坏 JSON → []（容错，不阻断）');
}

console.log('\n=== 2. 全局锚表（同根去重/最短代表/跨书优先） ===');
{
  const table = buildAnchorTable([
    { book: 'book1', terms: ['动作轴线', '景别'] },
    { book: 'book2', terms: ['轴线（180度假想线）', '景别'] },
    { book: 'book3', terms: ['轴线', '画面比例'] },
  ]);
  // 轴线组：最短 '轴线' 代表（3 书）→ 排最前；景别（2 书）次之；画面比例（1 书）最后
  assert(table[0] === '轴线', `跨书锚优先+最短代表（got ${JSON.stringify(table)}）`);
  assert(table.includes('画面比例'), '单书锚保留（≤12 上限内）');
  const t2 = buildAnchorTable([{ book: 'a', terms: ['景别选择'] }, { book: 'b', terms: ['景别'] }]);
  assert(t2[0] === '景别', '同根最短代表替换（景别）');
}

console.log('\n=== 3. 锚定纪律注入（fake 捕获系统提示，区分锚定/提取） ===');
{
  const captured = [];
  const fake = {
    complete: async (messages) => {
      captured.push(messages.map((m) => m.content).join('\n'));
      if ((messages[0]?.content ?? '').includes('术语对齐助手')) return JSON.stringify({ terms: ['动作轴线', '景别'] });
      return JSON.stringify({ claims: [{ claim_statement: '动作轴线：机位限一侧', source_ref: { ref: 'book1' }, chain_level: 'L3' }], entry_drafts: [] });
    },
  };
  const WS = await mkdtemp(path.join(tmpdir(), 'kb-anch-ws-'));
  const src = path.join(WS, 'src.txt');
  await writeFile(src, '动作轴线内容 300 字', 'utf-8');
  const pool = await runExtractorPool({
    llm: fake, sources: [{ id: 'book1', path: src }], cacheDir: path.join(WS, 'cache'),
    builderVersion: 'x', schemaVersion: '1.0.0', modelVersion: 'm', maxCalls: 20,
  });
  const sysText = captured.join('\n');
  assert(sysText.includes('【术语锚定'), '锚定纪律注入主提取系统提示');
  assert(sysText.includes('动作轴线'), '锚表进提示（动作轴线）');
  assert(pool.claims.length >= 1, `提取照常（锚定+主提取同链路，claims=${pool.claims.length}——管线内按确定性 id 去重）`);
}

console.log('\n=== 4. 锚指纹（缓存失效成分） ===');
{
  assert(anchorFingerprint(['轴线']) !== anchorFingerprint(['动作轴线']), '不同锚表 → 不同指纹');
  assert(/^anchors:[0-9a-f]{10}$/.test(anchorFingerprint(['轴线'])), '指纹格式');
}

console.log(`\n== 结果：${pass} PASS / ${fail} FAIL ==`);
process.exit(fail ? 1 : 0);
