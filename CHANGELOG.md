# Changelog

## [0.6.0] — 2026-08-24

知识域编译器形态（KDB v0.5→v0.6 深化）。

### Added — 能力闭环（三轮 AI 评审驱动）

- **机器消费修复（第 1 轮评审）**：kid 重复合并（attachIdentity 后）、claim status 回写（verified/filtered）、uses 边（topic 跨类型序）、语义 manifest 诚实化（runtime:true）、entry-relator 关系标注器（belongs_to/references）、contradicts 映射（07 冲突→边）、pruneSemanticCycles（语义边 DAG）、no-evidence 提前拦
- **Agent 自循环（第 3 轮评审）**：kb_feedback→workspace/runtime-cases→kb_update 回放；verification_factor 连续调制 confidence；条目级验证结果 + verification_coverage/completeness；supersedes 三路检测（同 kid/证据覆盖/时间序）+ 自动晋升（2+ 客观案例、通过率 ≥0.8、无反例）→ deprecated/replaced_by；auto/cond 构建无人工路径
- **验证治理**：V-REAL/V-NEG/V-E2E 资源接口此前存在，本轮转 runtime 案例回放
- **性能加速**：workers 8（预算声明）、批仲裁独立保留（逐条）、批量嵌入（embedBatch——等价断言测试）、WebGPU 探测（仅浏览器）、仲裁超时 240s、验证缓存（跨 run 共享）

### Fixed（修复史精选）

- host-llm 60s timer 抢占 240s 信号（全本空响应 9 轮根因）
- 240s 截断 JSON（输出预算纪律 + 失败重试）
- tier/MB 集合不一致（63 误拒）、共识过并（阈值 0.6）、topic 泛化绑定、includes 短前缀
- 块缓存冒号文件名（Windows 非法——缓存从未落盘）
- 中文 draft-id / 自创 type / subdomain 边界口径
- 验证产物孤儿（kid 合并后同步）、kb_verify drift 口径、evidence 重复边、source ref 归一
- Windows release-check（npx.cmd EINVAL → node 直跑 tsc bin）

### Tooling

- 17 工具（kb_plan/assess/build/verify/query/status/conflict_act/inspect/feedback/gaps/evolve/archive/update/identity/migrate/bench/rollback）
- 交付预检 `scripts/preflight-delivery.mjs`（11 项消费端检查）
- 监控/状态：`status.mjs` / `monitor-run.ps1`（运行协议）

### Validation

- 34 套件 PASS · tsc 0 · 预检 11/11
- 真实实验：4+2 本 → 3 域（796/262/110 条）；11 本域 S=250（31% 多作者共识）；多源率 5.3%→31.4%（书库规模×共识）

## [0.5.x] — 2026-08-23（实验演进）

分级门禁（MB≥2 只约束 S；A/B/C 单书豁免+折扣）、块级缓存、失败重试、输出预算/证据预纪律（v7/v8/v9/v10 prompt）、语义检索主链（bge SEMANTIC 0.6）、原子知识单元（断言+condition+topic）、置信连续化（claim_quality 调制）。

## [0.4.x] — 2026-08-22

provenance/frozen/rollback(vault)/trust/redteam/confidence 四维、图索引/查询上下文、向量存储（LSH/IVF/faiss adapter）、kit-validate AJV 门禁、CLI、迁移（kid 回填）、KDB-Bench。

## [0.3.x] — 2026-08-22

知识防火墙、知识身份层（kid）、Prompt Crystal（C1-C6/V1-V5）、查询路径分（DIRECT/GRAPH/FUZZY）、跨源共识层、锚定提取器、双模型仲裁、成本预算、KDB-Bench 迁移抗性。

## [0.2.x] — 2026-08-22

M1 构建内核（13 阶段/schema 全量/校验器/插件骨架）、工程约束条款（B1-B3/P11）、M2 查询完善、M3 演化闭环、M4 域管理、M5 知识域自增强（LoRA 废止→知识域路线）。

## [0.1.x] — 2026-08-21

工程冻结：tool/workflow/engine/contracts 分层；schema 版本化；台账（ledger）；多书烧制（KDB 原型）。
