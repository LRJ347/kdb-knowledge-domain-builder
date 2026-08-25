# Contributing to KDB

感谢兴趣！本项目是**实验性工程**（成熟机制已验证——欢迎贡献，不承诺 SLA）。

## 提交前检查

1. **许可**：贡献即同意以 Apache-2.0 授权你的提交（见 [LICENSE](./LICENSE)）
2. **回归必须绿**：
   ```bash
   npx tsc -p tsconfig.json
   node scripts/release-check.mjs    # 34+ 套件
   ```
3. **Windows 构建**：仓库不依赖 bash——`npm run build`（bash）不可用；只用 `npx tsc -p tsconfig.json`

## 工程约定（违反会被要求修改）

1. **契约 ↔ schema 双向同步**：`src/contracts/*` 与 `schema/v1/**` 必须同改（JSON Schema = SSOT）；改契约漏 schema = CI 契约测试失败
2. **修复注记带实验证据**：仓库惯例 `v0.x 修复：……——真实实验 N 条确诊`——写"为什么修"（证据），不只"改了什么"
3. **测试夹具**：v10 起 claim 需要 `topic` 字段（绑定主键 = 条目 title 一致性）；无 topic 的夹具走末档兜底——新增夹具请带 topic
4. **领域无感（P11）**：`src/engine` 零领域词汇——域相关词只出现在提示词/输入；贡献不得引入领域词到引擎
5. **运行时产物不进包（P10）**：模型/向量索引/验证记录不进 `domain-kit`——领域包永远纯数据

## 提交主题建议

- `feat(engine): …`
- `fix(workflow): 证据式修复说明……`
- `test: …`（修复必须配回归——我们每条修复带样本测试）

## 敏感内容边界（重要）

- **书文本/知识域数据/实验工作区**：绝不入库（`build-workspace/`、`domain-kit/`、`tests/smoke/midi-drama/sources/` 已被 gitignore 排除）——贡献者请勿添加任何版权受限书源或私有知识域
- **模型权重**：不含（运行时加载）——贡献不得入库模型文件

## 结构

```
src/engine/       引擎（领域无感算法/提示词/契约实现）
src/workflow/     13 阶段管线（build-runners/update-workflow…）
src/runtime/      查询/路径分
src/adapters/     host-llm/宿主通道
src/contracts/    claim/entry/stage 契约
schema/           JSON Schema SSOT（domain-kit 五类/ledger/边）
scripts/          回归/交付预检/验证（不含本地交付工具）
tests/            34 套件（单元/集成/契约/CLI/真实蒸馏冒烟）
```
