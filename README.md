# KDB — Knowledge Domain Builder（知识域编译器）

> 把书蒸馏成**可审计、可机器消费、随使用自我进化**的知识域。
> 非专家只提供书 → 系统全自动产出结构化知识域：11 本不同作者的书 → **796 条知识**（250 条为多作者独立交叉共识）。

**带验证治理闭环的多书知识域编译器**（Ahead-of-Time Semantic Compiler + verification governance loop）。

[![CI](https://img.shields.io/badge/CI-34%20suites%20PASS-informational)](./.github/workflows/ci.yml)

---

## 这是什么

KDB 是 DSH（DeepSeek Harness）插件形态的**知识域编译器**：输入**领域书籍**（txt），输出**结构化知识域包**（`domain-kit`）——每个知识单元带有：

- **原子断言**（核心断言 + 适用条件 + 主题槽——非三元组，忠实于领域知识形态）
- **多书独立共识**（同知识被 ≥2 位独立作者书印证 → 升为 **S 级**；单书背书 → A 级透明折扣标注）
- **双重验证**（四层确定性验证 + 第二模型独立仲裁——仲裁只拦"污染/语义错配/自证环"，不拦"证据强度"——后者由 tier/置信表达）
- **连续置信**（独立源 × claim 品质 × 验证因子——四维解释性）
- **图谱关系**（evidence/uses/belongs_to/references/contradicts/supersedes——语义边 DAG 保证无环）
- **语义检索**（bge 本地模型——`SEMANTIC` 路径权重 0.6：语义扩大入口，图谱确认关系）
- **自循环**（消费反馈 → runtime-cases → kb_update 回放 → 验证真实化 → 知识演化 supersedes）

## 快速开始

```bash
# 依赖（Node ≥22.19）
npm install

# 构建（唯一方式——仓库不依赖 bash）
npx tsc -p tsconfig.json

# 回归基线
npm run check          # 34+ 套件（单元+集成+契约+CLI）

# 交付预检（消费端清单：对账/孤儿/边去重/ref 归一/kid/文件名/kb_verify drift）
node scripts/preflight-delivery.mjs <kitDir>
```

### 在 DSH 宿主内构建知识域

```js
kb_build({
  wsRoot: '/path/to/workspace',
  domainId: 'my-domain-v1',
  domain: '领域知识域',
  buildMode: 'auto',                       // gate 仅供旧调用方兼容；auto/cond 走无人工路径
  boundary: { includes: ['子域A','子域B'], excludes: ['无关范围'] },
  authority: { S:'多书独立证据链', A:'单书经典', B:'专家', C:'公开', U:'未验证' },
  sources: [{ id:'book-1', type:'book', path:'/path/book.txt', critical:true }],
  kitDir: '/path/output/domain-kit',
  costBudgetPath: 'cost-budget.yaml',      // max_llm_calls / per_call_timeout_ms / workers
})
```

### 查询（语义检索默认开）

```js
kb_query({ kitDir, query: '正反打 对话', format: 'crystal' })
// → KNOWLEDGE CRYSTAL：路径分（DIRECT/GRAPH/SEMANTIC/FUZZY）+ CONSTRAINT（Allowed/Forbidden/四维置信/冲突）
```

## 为什么有 S/A/B/C/U 分级（核心设计）

多书记号**独立作者交叉印证** = 知识可信度的最强信号，我们把它变成**可计算的分级**：

- **S**：≥2 位独立作者书印证（chain_level L3/L4 独立链）——11 本实验：**250/796（31%）** 真实共识
- **A**：单书经典背书（`single-source — supporting clue` 显式标注——**不冒充**多书共识）
- **CONDITIONAL 域状态**：多源率如实反映（不达标即显式——无"伪精确认证"）

域状态从来**不假装**：验证完整度=0 时如实显示 0（运行时反馈未发生前）。

## 架构

```
书(txt) → 13 阶段管线 →
  claim-extract（5 视角并行 + 术语锚定 + 块级缓存）
  → claim-filter（跨源共识：同知识多书合并 → L3 + sources[]）
  → entry-distill（原子知识单元 + topic 精确绑定 + tier 实测）
  → verification（四层 + 双模型仲裁 + 验证缓存）
  → conflict-detect → graph-build（证据共引用/uses/belongs_to/references/contradicts + 拓扑剪枝）
  → domain-assembly（kid 合并/provenance）→ quality（8 KPI + 防火墙 + 交付预检）
  → runtime-register（AJV 校验 + manifest 哈希）
```

**关键工程不变量**（27 轮真实实验锤炼，均有样例测试）：

- `P11 领域无感`：引擎零领域词汇——换书/换域只改输入（跨域复用已验证：4 本+2 本 → 3 域）
- `P5 图谱主链`：语义不绕过图——语义=扩大入口（权重 0.6），图谱=确认关系（≥0.75）
- `P10 运行时不进包`：向量/模型/验证结果不进 domain-kit（包=纯数据可迁移）
- 一致性契约：`kit.manifest.json` 哈希 · `index/entry-map.json` id→file · kid 全局锚点
- 机器消费验收：`preflight-delivery.mjs`（对账/孤儿/边去重/ref 归一/kb_verify drift——11 项）

## 相关作品（立场：互补而非重复）

| 项目 | 我们的关系 |
|---|---|
| [axm](https://github.com/BigBirdReturns/axm)（AOT 语义编译器） | 同构定位（AOT 编译出审计工件）——我们补齐验证治理闭环 |
| [reading-pipeline](https://github.com/noahnan-max/reading-pipeline)（5 层书蒸馏 + 求同存异） | 多书综合同源——我们是引擎+契约+门禁实现（非提示词技能） |
| [dnb-toc-ground-truth](https://github.com/cboulanger/dnb-toc-ground-truth) | 独立 LLM 一致 + agent 仲裁——同构机制（我们生产化为产品契约） |
| IETF 草案 [Knowledge Units for Multi-Model Deliberation](https://datatracker.ietf.org/doc/html/draft-farley-acta-knowledge-units-00) | 知识单元标准化不谋而合 |

## 许可与内容边界（重要）

- **代码**：Apache-2.0（见 [LICENSE](./LICENSE)）
- **知识域数据/书文本/实验工作区**：**不在本仓库**——它们是私有资产（含版权来源书与衍生知识）——`build-workspace/`、`domain-kit/`、`tests/smoke/midi-drama/sources/` 均被 gitignore 排除
- **模型**：bge（BAAI，MIT 系）由 transformers.js 运行时加载——仓库不含模型权重

## 开发约定（贡献者必读）

1. **契约↔schema 双向同步**（JSON Schema = SSOT——改契约必改 schema，反之亦然）
2. **修复注记带实验证据**（仓库惯例：`v0.x 修复：……——真实实验 N 条确诊`）
3. **Windows 构建**：`npm run build`（bash）不可用——只用 `npx tsc -p tsconfig.json`
4. **测试夹具**：claim 需要 `topic` 字段（v10 绑定主键）；见 CONTRIBUTING.md

## License

Apache License 2.0 — © 2026 KDB contributors
