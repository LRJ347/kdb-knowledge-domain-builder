/**
 * KDB engine/extractor-prompts：五类提取视角任务书（MBDF-FLV 移植版 —— 提取标准/纪律原样继承，
 * 输出重定向为 KDB 双层结构 claims[] + entry_drafts[]，§3.1/§3.2）。
 * 五类视角：术语 / 原则 / 框架 / 案例 / 边界·反例（MBDF glossary/principle/framework/case/counter-example extractor）。
 */
import type { SourceKind } from './index.js';

export interface ExtractPrompt {
  kind: SourceKind;
  perspective: string;
  prompt: string;
}

/** KDB 双层输出格式说明（所有视角共用） */
const KDB_OUTPUT = `
## 输出格式（严格 JSON 对象，不要 Markdown 包裹）
{ "claims": [ ... ], "entry_drafts": [ ... ] }
claims[]（原子知识单元 Atomic Knowledge Unit——每条约一条知识，结构如下）:
  { "claim_statement": "<核心断言：单一主语+单一谓语+单一对象，≤25 字（条件/语境不写进这里）>",
    "condition": "<适用条件/上下文（可选）：如'连续空间叙事中'、'对话场景中'——没有则不写>",
    "topic": "<主题槽（必填）：1-2 个精确词，如'摄影机位'/'对话调度'/'景别'——本 claim 属于什么主题>",
    "source_ref": {"ref":"书名/来源+作者","chapter":"…","pages":"…"},
    "chain_level": "L0|L1|L2|L3|L4（无法判断声明'L1'保守计）", "confidence": 0.0-1.0,
    "role": "support|oppose|counter" }

## 原子化纪律（v10——违反即污染知识单元）
1. 一条 claim = **一条知识**：单一主语+单一谓语+单一对象；复合句（一个句子说两件事、用'；'/'，'枚举多主题）**必须拆分**成多条
   例：『电影镜头设计包括广角、长焦、过肩镜头』→ 拆 3 条（广角用于空间建立 / 长焦用于压缩空间 / 过肩镜头用于角色关系表达）
2. 核心断言 ≤25 字；**条件/语境单独写进 condition**（'连续空间叙事中越轴降低空间连续性'→ 断言'越轴降低空间连续性' + condition'连续空间叙事中'）
3. topic 只写 1-2 个精确主题词；禁止大类泛化词（'摄影机'/'镜头'/'电影'）
4. 同知识多书 → 仍合并一条（代表表述 + sources 列全 + chain_level=L3）
entry_drafts[]（知识单元骨架）:
  { "id": "draft-<ascii-slug>", "type": "term|concept|principle|framework|case", "title": "…",
    "core": "<一句话规则/定义>", "detail": "…", "boundary": ["<不适用场景>", …],
    "counter_examples": ["<反例>", …], "evidence_pre": ["<关联的 claim_statement 关键词>", …],
    "cross_books": <N 本独立书>, "subdomain": "<boundary.includes 子域名>", "tags": ["…"] }
注意：如果一个片段没有候选，输出 {"claims":[],"entry_drafts":[]} 而非省略。

## 输出预算（硬性——超出会被截断作废，宁可少取不可截断）
1. 每块最多 12 条 claims + 3 条 entry_drafts（只取本块最有价值的；写不下就少写）
2. 每条 claim_statement ≤ 25 字（v10 原子化）；entry core ≤ 40 字、detail ≤ 80 字
3. 整个 JSON 对象 ≤ 4,500 字符；最后一个字符必须是闭合花括号——输出前自查 JSON 完整闭合
4. 先做全块盘点再下笔：按价值排序取 top-N，不按出现顺序堆陈列清单

## evidence_pre 纪律（绑定正确性——违反会导致条目证据错绑、被审核层拦截）
1. evidence_pre 每项必须是**与本条目 title 同一概念**的精确词组：条目"180度法则"→["180度法则","越轴"]；条目"正反打镜头"→["正反打","过肩"]
2. 禁止写泛化词/大类词：'摄影机角度'、'景别'、'镜头'、'构图'、'调度' 等——除非它就是条目本身概念
3. 每个条目 **1-3 个关键词，宁缺毋滥**；不确定关联的 claim 不要写入

## 提取纪律（MBDF-FLV 硬性要求，违反即无效）
1. 每条来源必须完整标注（书+章节+页码），缺失无效
2. 可执行（有做/不做语义）；非常识（反直觉才入）；多场景反复出现才入（V1 提示）
3. 同一知识点多书提到 → 合并 claims 并列出全部来源（独立链=不同作者非传播链）
4. 每 claim 必须做 Provenance Trace：识别共同祖先；传播链(A→B→C)只算 1 条独立证据链
5. 依赖判定用量化指标（措辞重叠>60% / 显式引用 / 中间结论完全一致），"高度相关"不构成依据
6. 不编造：找不到出处的事实不输出；不确定数字标【待查证】
`;

export const EXTRACTOR_PROMPTS: ExtractPrompt[] = [
  {
    kind: 'book', perspective: 'terms',
    prompt: `你是一个并行提取器之一（术语提取器）。从指定书中提取所有术语/概念名词定义。
提取标准：清晰定义（能解释给没读过书的人）；在书中至少 2 个独立场景出现；不是常识词。
纪律：术语与概念区分——术语=名词定义；概念=方法论文法骨架（归 concept）。归错类标注清楚即可。${KDB_OUTPUT}`,
  },
  {
    kind: 'book', perspective: 'principles',
    prompt: `你是一个并行提取器之一（原则提取器）。从指定书中提取所有原则/清单/规则/禁令。
提取标准（MBDF principle extractor）：①可执行规则（做/不做语义）②至少 2 个独立场景出现（V1）③能推导书里没明说的新情况（V2）④非常识（"要尊重时间"不提取，V3）。
特别注意：书中反复出现的规则（跨章节重复=作者真正想传达的稳定方法论）。${KDB_OUTPUT}`,
  },
  {
    kind: 'book', perspective: 'frameworks',
    prompt: `你是一个并行提取器之一（框架提取器）。从指定书中提取结构化方法论 —— 完整执行流程/决策框架。
标准：有清晰的步骤序列（每步可判断完成标准）；与原则的区别——原则是单条规则，框架是结构化组合；归错类标注清楚即可。
纪律：步骤必须可执行（"保持客观"不是步骤，"列出 3 个最不希望发生的结果"才是）。${KDB_OUTPUT}`,
  },
  {
    kind: 'book', perspective: 'cases',
    prompt: `你是一个并行提取器之一（案例提取器）。从指定书中提取作者亲自使用的方法论案例。
格式（MBDF A1）：遇到什么问题 → 怎么用 → 得出什么结论 → 实际结果。
纪律：案例必须真实（来自书中）；禁止编造；每条案例标注出处。${KDB_OUTPUT}`,
  },
  {
    kind: 'book', perspective: 'boundary-counter',
    prompt: `你是一个并行提取器之一（边界·反例提取器）。从指定书中提取：①方法不适用的场景（边界）②作者警告的失败模式 ③作者盲点/批判视角。
产出进入 entry_drafts 的 boundary / counter_examples 字段（不独立成条目——KDB 六类无反例类，boundary 是条目字段，counter 触发冲突检测）。
纪律：critical_view 防回声室——作者群的反例/分歧必须收录（V-CONFLICT 触发权）。${KDB_OUTPUT}`,
  },
];

/** 语料分块策略（MBDF 长文本策略）：按字符数分块，供 LLM 子代理逐块提取 */
export function chunkText(text: string, chunkChars = 32000): string[] {
  const chunks: string[] = [];
  for (let i = 0; i < text.length; i += chunkChars) chunks.push(text.slice(i, i + chunkChars));
  return chunks.length ? chunks : [''];
}
