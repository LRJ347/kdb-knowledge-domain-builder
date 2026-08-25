# 知识域蒸馏构建器（KDB）设计与架构 v0.4

> Knowledge Domain Builder：把领域数据包蒸馏为**高质量可用知识域**的通用系统。
> v0.4 = v0.3 + 治理批次（§14：Provenance/Freeze/CONSTRAINT/Rollback/Trust/RedTeam/confidence 四维）。
> 立场：知识域消费方是**模型**（非人读，§13）；主题=单知识域构建器（跨域联邦=v0.4 第二批）。
> 一路裁定：GPT（15+6 项）+ Kimi（12+5 项）逐条吸收，见 §10 裁定记录。

---

## 0. 修订记录

| 版本 | 变更 |
|---|---|
| v0.1 | 初版：知识域六层架构、构建器六层、质量门禁六项 |
| v0.2 | ① claim 层合流 ledger（事实层≠解释层）② 六类边（+supersedes）③ 五态冲突（+accepted）④ 四元版本 ⑤ 8 项 KPI ⑥ entry 9 字段+lifecycle ⑦ 构建器 13 阶段管道+artifacts 编号化+失败分类 ⑧ 规划引擎（kb_plan/kb_assess）⑨ 知识提取层直出 claim+entry_draft（吸收 MBDF-FLV 思路方法）⑩ 不变量体系 P1-P11 |
| v0.2.1 | 工程结构冻结：tool/workflow/engine/planning/contracts 分层；schema 版本化（schema/v1/）；`ledger/claims.jsonl` 改名；conflicts 目录化；`kit.manifest.json`；`domain-kit/meta/`；cache key 五元组；workflow_state 增强（run_id/completed_stages/retry_count）；supersedes 产物侧空占位+工作侧 candidates 隔离；registry 移出 workspace；kb_update/kb_feedback M1 不注册（M3 预留，kb_status 显路线图）；JSON Schema=SSOT（contracts CI 校验）；M1 执行序：bootstrap→schema→contracts→validator→workflow→engine→tools→smoke |
| v0.2.2 | **工程约束条款（§11）**：B1-B3 构建器不变量（无知识污染/单向生成/workflow 不经 storage 不触碰文件系统）；artifact contract 统一字段（stage_id/input_hash/output_hash/created_at/builder_version）；禁止覆盖原则（runs 追加不可覆盖 / domain-kit 只经 kb_update→新版本→promotion）；claim 生命周期（active/disputed/deprecated/withdrawn，与构建期 status 双维度）；confidence 冻结公式（tier_weight×evidence_support×verification_factor×conflict_state，禁止 extractor 自由填）；semantic index M1=placeholder only（M2 embedding / M3 recall_expander 评估）；CLI 层（src/cli/，仅调 tools/ 非新工具面）；M1 Definition of Done（§11.7）；目录增 cli/ |
| v0.3 | **知识治理（§12）+ 模型优先（§13）**：① 知识防火墙（已落地）② 知识身份层 kid + kb_identity（已落地，单域）③ 查询路径分 ④ 迁移形式化（kb_migrate）⑤ KDB-Bench ⑥ cost_budget.yaml ⑦ 双模型仲裁——**全部落地**；§13 全局立场：知识域消费方是模型（非人读）——晶体表述纪律 C1-C6 + 晶体视图 V1-V5（model-first，人读退为审计辅助）|
| v0.4 | **治理批次（§14，生产级风险收敛）**：① 知识签名链（provenance）② 冻结协议（frozen + kb_update 拦截）③ Crystal CONSTRAINT 约束头 ④ Rollback（vault 快照 + 血缘 + kb_rollback）⑤ Trust 标注 ⑥ RedTeam 攻击测试 ⑦ confidence 四维分解（不动冻结公式）——**第一批 7 项全部落地**；二批：✅ graph-cache（先量后优化，§15：1k 3.8x/10k 3.3x/100k 2.2x）+ ✅ 迁移抗性评测（第六类）+ ✅ 向量层（§16：IVF/LSH/faiss 适配）；⛔ 跨域联邦不做（格式支持即足够，§14.8）——**构建过程优化批次（§5.2）**：并行 workers / pre-flight 快失败 / kit-validate 落盘门禁 / release-check 三诊编排 |

---

## 1. 核心立场

**一句话**：构建器（DSH 插件，制造机）把领域数据包（输入）蒸馏为纯净知识域包（产品，只读），并配备查询服务与演化接口；知识提取吸收 MBDF-FLV 的思路与方法，但产物直接面向知识域内容模型。

### 1.1 不变量体系（P1-P11）

**知识域侧（产物）**：

| # | 不变量 | 物理保障 |
|---|---|---|
| P1 | 纯净分层 | 构建器逻辑/脚手架/流水线不进包 |
| P2 | 证据先行 | entry.evidence_refs 必填且必须存在于 ledger-index（先账后录） |
| P3 | 权威分级+置信分离 | tier（来源权威，定性 S/A/B/C/U）≠ confidence（当前置信，0-1 定量） |
| P4 | 冲突显式 | contradicts 边只存关系，状态机管裁决（不静默覆盖） |
| P5 | 图谱必达 | 主链=图遍历；语义索引钉死 recall_expander，永不穿透 tier_floor |
| P6 | 验证闭环 | 构建四层验证；版本晋升前重验证（verify 通过才 bump） |
| P7 | 演化生灭 | supersedes 边（演化）+ lifecycle 三态（软删除留痕）+ freshness |

**构建器侧（制造机）**：

| # | 不变量 | 含义 |
|---|---|---|
| P8 | 构建可复现 | 相同 manifest + builder_version → 等价 domain-kit（manifest 记录 commit/runtime/参数快照） |
| P9 | 阶段隔离 | 任意 stage 输出只能被下一合法 stage 消费（artifacts 编号化+contract） |
| P10 | 运行污染隔离 | feedback/runtime 数据不得进入知识包（写 workspace 不写包）。**v0.3 边界声明**：晶体视图=**读时投影**（kb_query/kb_inspect 生成，runtime 侧），不进包——与 P10 一致；若未来把模型视图落包（meta/prompt-crystal.md 等）须重开本条款 |
| P11 | 领域无感 | core engine 不含任何 domain vocabulary（领域差异全在 manifest 声明与注册表） |

---

## 2. 知识域架构（产物，只读）

### 2.1 目录结构

```
domain-kit/
├─ kit.manifest.json     # 物理包描述（四元版本+file_hashes，P8 可复现校验；与 domain.yaml 职责分离）
├─ domain.yaml          # 域壳（身份/权威/兼容生命周期/质量门禁/四元版本/sandbox）
├─ meta/                # 运行元数据（与 domain.yaml 分离，避免域壳膨胀）
│   ├─ build-info.json          # builder_version/commit/runtime/build_time
│   └─ verification-history.json # v1.0 passed / v1.2 conditional（版本验证史）
├─ entries/             # 六类条目库（子域嵌套可选；单域扁平）
│   ├─ [subdomain]/…（子域划分=manifest.boundary 声明，构建器不得自行拍板）
│   ├─ _shared/…
│   └─ sandbox/         # U 级隔离区（默认 resolve 不可见；30 天限时，kb_update 清理留痕）
├─ graph/
│   ├─ _meta.json       # 节点计数/校验和/subdomain_map（单域允许空对象）
│   └─ edges/*.jsonl    # 六类边分片（uses/references/evidence/belongs_to/contradicts/supersedes）
│                       # ※ supersedes.jsonl M1 为空占位（消费端解析稳定）
├─ ledger/
│   ├─ claims.jsonl     # claim 账本（原子事实层；每条=一个 claim）—— 命名即语义
│   └─ ledger-index.json# hashmap：claim_id→{file,offset}（M1 钉死；M4 可升级 btree）
├─ conflicts/           # 生命周期对象目录（非配置文件）
│   ├─ registry.json    # 五态冲突登记（状态机+resolution+history 审计链）
│   └─ history/conflict-{id}.json   # 单冲突全生命周期记录
├─ index/
│   ├─ keyword.json     # 倒排索引（关键词/同义词/别名；M1 唯一查询索引，不建 tier 冗余层）
│   └─ semantic/manifest.json  # 语义索引占位；strategy 钉死 "recall_expander"
└─ QUALITY_REPORT.md    # 质量评分卡（8 项 KPI 人读版）
```

### 2.2 数据模型：

```
事实层（原子）  ledger/current.jsonl 每条 = claim
  {claim_id, claim_statement, source_ref, chain_level(L0-L4),
   confidence_history[{stage,value,at}], current_confidence,
   status: candidate|filtered|verified|rejected, tier 候选, date}
  ※ rejected 保留（审计），entries 禁引用；confidence 单值演进为历史数组

解释层（知识）  entries/* 每条 = 六类之一，统一必填 9 字段：
  id | type | title | content | tier
  source_books[]     宏观出处（book+chapter+pages，允许重复=多书支撑）
  evidence_refs[]    微观证据（ledger claim_id，每条可带 role: support|oppose|counter）
  confidence         当前置信（默认=evidence_refs 加权，可显式覆盖）
  lifecycle          {status: active|deprecated|removed, deprecated_at?, reason?, replaced_by?}
  可选字段: version | tags | subdomain | created_at | semantic_invariants(principle/framework, V4 审计)

关系层（结构）  graph/edges/*.jsonl 六类边：
  uses         框架→原则      （查框架必带出原则）
  references   原则→案例      （查询带佐证）
  evidence     框架→数据      （决策带数据支撑）
  belongs_to   术语→概念      （概念展开带术语）
  contradicts  原则↔原则      （只存 {from,to,conflict_id}，不含裁决；裁决在 conflicts.json）
  supersedes   A→B（时间演化） （from 被 to 替代；M1 仅人工标注，M2 自动检测标 suggested）
```

### 2.3 域壳 domain.yaml（四段元数据）

```
① 身份:  domain_id / domain / boundary{includes,excludes}（声明子域）
② 权威:  authority 五级定义（领域声明，非框架）+ validation{v_ref,v_real,v_neg,v_e2e,v4_gate}
③ 兼容&生命: compatibility{schema_version(与域版本解耦), min_consumer_version}
            + lifecycle{created_at, last_verified_at, next_review_due(强制复审日)}
④ 质量门禁: quality_gates 八项 KPI + status(PASSED/CONDITIONAL/FAILED)
          + sandbox{enabled, entry_count, max_sandbox_age_days}
          + freshness{age_days, decay_rate, score}（查看型，M3 起参与门禁判定）
四元版本: knowledge_version(知识变更) / schema_version(结构变更) /
          builder_version(构建器) / verification_version(验证协议, 绑定 EVALUATION_PROTOCOL)
```

### 2.4 八项质量门禁 KPI

```
1 traceability_rate        溯源率 = 有完整证据链 / 总条目        → 1.0
2 tier_sa_ratio            S+A 占比                              → ≥0.6
3 verification_pass_rate   四层验证通过率                          → 1.0
4 conflict_explicit_rate   冲突显式率                              → 1.0
5 coverage_rate            boundary.includes 逐项 ≥1 条 S/A 支撑  → 1.0
6 dangling_rate            悬挂率（removed 归档边不计；deprecated 计入）→ 0.0
7 claim_multi_support_rate 核心 claim 多源支持率（≥2 独立链占比）    → ≥0.7
8 graph_health             孤岛率/断链/环检测                       → 通过
全达标 → PASSED；有未解决项 → CONDITIONAL（可消费但显式标注）；FAILED 不出包
```

### 2.5 查询语义（唯一消费入口）

```
resolve(domain, query, {depth:1|2|3, tier_floor:"B", max_results:20, max_tokens:4000,
                        truncation_strategy: tier_priority|breadth_first|recency,
                        include_deprecated:false, explain:false})
  → keyword 命中 → 图遍历（六类边语义展开）→ tier/confidence 过滤 → conflict/supersedes 标注
  → 预算截断（三层：遍历深度/结果数/token 量；truncation_strategy 决定保留优先级）
  → 输出（v0.3 修订——模型优先，§13）：**① 晶体视图（模型默认消费口）② 结构化 JSON（程序化消费）③ 人读报告（审计用）**
explain=true 时附加: 查询路径(query→concept→principle→case→evidence) + 各节点 tier/confidence
```

---

## 3. 知识提取层（吸收 MBDF-FLV 思路与方法，产物直出）

> 参考它的"眼"（提取标准/验证思想），不搬它的"篮子"（候选单元/SKILL.md 中间形态）。
> 提取唯一目的：正确填入知识域内容模型（claim → ledger；entry_draft → entries）。

### 3.1 提取器注册表（源类型 × 知识视角，sub-agent 并行）

| 源类型 | 视角（五提取器的观察方式） | 直接产出 |
|---|---|---|
| book | 术语 / 概念·框架 / 原则 / 书中案例 / 边界·反例 | claims + entry_drafts（六类除 data 外全类） |
| case | 案例拆解（可迁移要点+反例价值） | claims(A/B级) + case 类 entry_drafts |
| expert | 结构化问答（导入手册） | claims(B级, 署名) → 校准 tier |
| data | 数据事实（出处+采集日期） | data 类 claims(C级) |

**每提取器双层输出**（面向知识域内容模型）：

```
claims[]     → 直接入 ledger（先账后录）
  {statement, source_ref, chain_level(L0-L4 未声明按 L1 保守),
   confidence 初值, role: support|oppose|counter}
entry_drafts[] → 经 RIA++ 思路精修 → entries/
  {type, title, core, detail, boundary, counter_examples, evidence_pre[], cross_books}
  ※ v0.3 模型优先：core→content 走 C1-C6 晶体断言；detail/boundary/counter_examples 为提取中间骨架与审计材料，不作模型消费面
```

### 3.2 提取判据（来自 V1/V2/V3 思想）

- claim 级：来源可追溯（source_ref 完整）；独立链归属（Provenance Trace：传播链只算 1 条；wording>60% 判复制；shared_primary_source 默认独立）
- entry 级：可执行（有做/不做语义）；非常识（反直觉才入）；多场景佐证（≥2 独立场景）；预测力（能答书里没明说的问题）——不满足 → 不入 entry，降为边界注记/术语
- MB≥2：entry 级硬门槛（多书交叉=知识单元级；>1 条独立链 L3/L4；5 书引用同一源头=1 条链）
- DM-4 校准：entry 通过率 >80% 或 <5% → 警告检查标准（不自动判失败）

### 3.3 entry 构造（RIA++ 思想的具体化——v0.3 修订：**content = 晶体断言（C1-C6），RIA++ 段位=提取中间骨架/审计**）

| 条目类型 | 构造方法（RIA++ 对应） |
|---|---|
| principle | I 自述（content=一条 C1-C6 晶体断言：单义规则+显式条件）+ B 例外（boundary，不进 content 主句） |
| framework | I 自述 + E 步骤化（steps[] 每步可判断完成标准 + 判停点 + 自查清单） |
| case | A1 实例化（问题→用法→结论→结果）+ 可迁移要点（content 显式写明） |
| term/concept | I 自述清晰定义（content=晶体断言式定义：不写背景铺垫/不重复 title） |

- **v0.3 模型优先修订**：content 不再按"没读过书的人能理解"撰写——按 §13.1 C1-C6（单义断言/条件显式/术语统一/无叙事/数字显式/可执行结构）；RIA++ 段位（boundary/counter_examples/detail）保留为提取中间骨架与审计材料，**不作为模型消费面**（晶体行只取 content 主断言）
- semantic_invariants：principle/framework 蒸馏前定义（V4 对比材料），作为可选字段保留审计
- SKILL.md 不出包：kb_inspect 即时生成人读版（RIA++ 全格式导出，审计用——模型消费走 crystal 视图 §13.2）

### 3.4 验证继承（SSOT 策略）

- Verification Orchestrator（命名不绑定"四层"——验证器为注册表，当前注册 V-REF/V-REAL/V-NEG/V-E2E+V4 Gate）
- 阈值全部 `threshold_ref → EVALUATION_PROTOCOL.md §附录A`（构建器不复制协议内容）
- verification_version = 协议版本（当前 1.1.7；协议升级→旧产物保留当时版本，§15 原样继承）
- **适配声明**：V2 预测力统计实验 → 知识域模式默认"快速基线对照"（3 个 novel_case 询问+无知识域基线对比）；完整统计实验为 high_risk 域（医疗/金融/安全）选项；缩水执行必须显式标注（产物状态对应 PARTIALLY-VERIFIED，不冒充全量）
- 验证器注册表由 manifest 声明挂载（V-REAL 资源=真实案例集；V-NEG 反例集；V-E2E 场景），缺失 → PARTIALLY-VERIFIED

---

## 4. 规划引擎（备料向导：目标域 → 数据需求规格）

### 4.1 三层推导

```
输入: 目标域声明（域定位 + boundary + 质量目标[可选]）
① 结构映射（领域无关）: boundary 子域 × 六类知识单元 → 覆盖矩阵
   （流程类→framework / 规则类→principle / 行业事实→data / 实例→case / 名词→term+concept）
② 源需求映射: term/concept/principle/framework→书；case→案例；data→数据；专家→B级校准
③ 数量模型（公式）
```

### 4.2 数量模型

| 源 | 建议量 | 依据 |
|---|---|---|
| 书 | N ≥ max(5, 2×子域数) → high；N≥3 → medium；<3 → 预警 | MBDF confidence 规则 + 每子域 ≥2 本独立书（MB≥2） |
| 案例 | ≥ 2×题材/子域数（正例+反例各 1） | V-NEG 反例需求 |
| 专家 | ≥ 1×子域数（推荐，可书+案例补 A 级） | tier-B 来源 |
| 数据 | ≥ 2×子域数（带出处+采集日期） | evidence 边 + freshness 基线 |

**质量投影**（核心价值）：按数据量预测预期 tier 分布 → 检查 8 项 KPI 可达标性 → 不达标提前预警（如"3 本书 → 预期 S+A≈0.52 < 0.6，建议补 2 本独立书"）

### 4.3 工具与产出

```
kb_plan(goal)    → DRS（数据需求规格）: coverage_matrix + sources_spec + quantity
                 + quality_projection（预测+风险清单）
kb_assess(pack)  → gap 清单（缺什么/缺了导致哪项 KPI 风险/补什么优先级）
DRS 落盘: build-workspace/plan/drs-<domain>.json + .md（构建侧，不进包，P10）
kb_build 集成: step 0 追加"最小源需求检查" strict(阻断)/warn(放行+CONDITIONAL)/skip，默认 warn
```

---

## 5. 构建器架构（制造机，五层）

### 5.1 分层

```
① 命令面（DSH 工具，10 个）
   Builder(构建时): kb_build | kb_verify | kb_update | kb_conflict_act | kb_inspect | kb_plan | kb_assess
   Runtime(运行时): kb_query | kb_status
   声明未实现: kb_update/kb_feedback 注册 status: declared, implementation: planned(M3)
② 编排层: 13 阶段状态机（workflow 编排）→ artifacts 编号化 → 断点续建/闸门/重试
③ 核心引擎: claim 提取器组 | 三重筛选器 | entry 构造器 | Verification Orchestrator
            | 冲突检测器 | 图谱生成器 | 索引器 | 域壳装配器 | 评分卡导出器 | 装配器
④ 领域适配层（注册表，manifest 驱动，框架零内置领域知识）:
   extractor 注册表(源×视角) | 验证器注册表(V-REAL/V-NEG/V-E2E 资源挂载)
   | authority 定义(域声明) | AUTHOR_WEIGHT(辅助 tier)
⑤ 存储层: build-workspace/（私有） | 产物 domain-kit/（只读） | kb-registry.json（目录索引）
```

### 5.2 管道（13 阶段 = artifacts 目录编号；每阶段 contract）

| # | 阶段 | Input → Output | Guarantee | 失败类 |
|---|---|---|---|---|
| 00 | manifest-validate | domain-pack → 域壳草稿 | schema 合规 | 中止 |
| 01 | source-check | sources → 分级门禁报告 | critical→FAIL / degraded→CONDITIONAL | 源级 |
| 02 | domain-skeleton | 通过源 → DOMAIN_OVERVIEW | [闸门 gate\|auto\|cond] | — |
| 03 | claim-extract | 已验证源 → ledger claims | 100% claim 有 source_ref+chain_level | claim级→回04 |
| 04 | claim-filter | claims → verified claims | 来源可追溯/独立链判定/去重 | claim级→回04 |
| 05 | entry-distill | verified claims → entries + MB≥2 | 知识单元级多书交叉；RIA++ 精修 | entry级→回05 |
| 06 | verification | entries+claims → 验证报告+V4 Gate | SSOT 阈值；失败三分类精确回退 | 见失败模型 |
| 07 | conflict-detect | 通过条目(+shadow: rejected) → conflicts pending | 只对 V4 通过条目；ignored_conflict_candidates 留档 | entry级 |
| 08 | graph-build | 定稿条目 → 六类边（contradicts 仅 conflict_id；supersedes 仅人工） | 无悬挂边（removed 归档） | entry级 |
| 09 | index-build | 条目 → keyword 倒排 + semantic 占位 | 索引完整 | entry级 |
| 10 | domain-assembly | 全产物 → domain.yaml 终版 | 8 项 KPI 计算→status→四元版本 | 中止 |
| 11 | quality-report | 统计 → QUALITY_REPORT.md | 与 quality_gates 一致 | — |
| 12 | runtime-register | domain-kit → 领域壳插件 + registry 目录项 | **v0.4：落盘前 kit-validate（JSON Schema 全量门禁——坏包绝不写出）** + 壳可加载 | — |

**v0.4 构建过程优化批次**（知识域正确构建导向；`tests/workflow/build-opt.mjs` 11/11）：

| 优化 | 内容 | 保证 |
|---|---|---|
| 并行化（子代理分配） | 05 entry-distill 与 06 verification 按 `workers`（默认 4、cost_budget.workers 可配，≤8）并发——`mapLimit` 按下标回填，**产物顺序确定性**（workers=1 与 workers=8 内容 hash 一致）；实测 wall-time 231ms→68ms（12 候选） | 并行不改变结果（build-opt §1） |
| pre-flight 快失败 | 01 source-check 升级：源存在/可读（真提取模式）+ boundary.includes ≥1 + authority 五级完整 → **阶段 2 抛错即停**（精确原因，不烧 LLM 预算）；preExtracted 工作台模式跳过源文件检查（fixture 占位符语义） | 配置错误零成本暴露（build-opt §2） |
| 正确性硬保证 | 12 runtime-register 前 `kitValidate`：AJV 全量校验 装配体 domain.yaml + 每条 entry（按 type 选 schema）+ edges——失败即构建失败（原因精确到条目/字段）；ajv 移入 dependencies（运行时校验） | 坏包绝不落盘（build-opt §3，P2 先账后录联动） |
| 回归组合排查 | `npm run check`（scripts/release-check.mjs）：盘点→typecheck→validator→全部套件（快→慢）→verify-host→verify-faiss；**失败三诊映射**（套件→子系统→最可能原因→文档指针）；--all 跑完不早停；排除 build-opt 自递归 | 一次排查定位（release-check PASS 汇总） |

**整体 BUG 检查（2026-08-22 收尾——`tests/workflow/bug-hunt.mjs` 13/13）**：

| 发现的真实缺陷 | 根因 | 修复 |
|---|---|---|
| **P3 沙箱泄漏（高风险）** | 图索引/上下文优化后 `byIdPre`（全量）使 seeds 与 walk 绕过 pool 收紧——沙箱条目可经"种子命中/边可达"进入命中（tier_floor=U 时可见） | `resolve` 增 `inPool` 谓词：seeds 过滤 + walk 展开前逐点 inPool（含 include_sandbox 显式放宽语义） |
| **provenance.model 误标** | kb_build 无条件注入宿主 LLM → preExtracted 工作台被标 `llm-injected`（溯源失真） | 仅 `!args.llm && !args.preExtracted` 注入（预提取=模型无关） |
| **并行计数遗漏**（顺带） | verification 并行化后 contested 分支漏 `arbitrated` 计数 | 计数移前（host-arbiter 13/13 审计复验） |
| **pre-flight 无门禁语义** | source-check 返回 gate:'fail' 但流水线无跨阶段 gate 机制 | 改为抛错即停（阶段 2 快失败，build-opt §2） |

**验证覆盖**：沙箱三路径（种子/邻居/显式放宽）、provenance 标定、0 输入诚实空包、edge schema 接通（contradicts 缺 conflict_id 拦截）、deprecated 默认排除。**经验**：加速层（byIdPre/图索引）引入时必须以"默认约束语义"为第一检查项——P3 这类隔离条款最容易被性能优化悄悄破坏。

**宿主全链路实测（2026-08-22 三书小量——暴露 5 个预提取测试永远发现不了的真 bug）**：

| # | 缺陷 | 根因 | 修复 |
|---|---|---|---|
| 1 | 宿主 LLM 静默空响应（30 调用全败但构建"诚实完成"空包） | `streamComplete` 重构把 `ctx.llm.stream` 裸传——LlmRuntime 方法依赖 `this`（this.streamWithRegistration）→ this=undefined | 绑定调用（`(opts) => ctx.llm.stream(opts)`）+ this 敏感 mock 回归 |
| 2 | **失败空结果写入提取缓存** → 永远命中空 | 视角失败或空结果也写缓存 | 失败>0 或 双空 → 不写（extract-cache-skip 审计）；**提示词版本入 cache key**（PROMPT_REV——提示变则缓存失效，防旧 bad-refs 永久回放） |
| 3 | **LLM 提取 claims 全链路断流**（claims 从未进 claim-filter） | claim-filter 只读 `input.preExtracted.claims`；提取池结果只进 artifact | PipelineContext.rawClaims 统一落点（两路径同源）——预提取测试恰掩盖此断层 |
| 4 | **条目证据贪婪绑定**（全局 slice(0,2)——术语视角前两条同书 → 全部单源 REJECT） | buildEntry 无 per-draft 匹配 | 按 `evidence_pre` 匹配 claim_statement（双向包含），匹配统计入 05 诊断 |
| 5 | **跨书 claims 同 ref**（书身份未下传 → V1 单场景） | 书块标签无来源 id；模型统一标泛称 | 「来源纪律」：书块头带 srcId + 系统提示强制 source_ref.ref=srcId；链级纪律（L3 跨书/L1 单书）同时下传 |

**结论（诚实）**：提取 78 claims/22 drafts、19/22 匹配 ≥2 链、**MB≥2 仍全拦**——`MB≥2` 对"跨书语义共识"严格生效（模型跨书表述不同 → 聚合不合并 → 各单源）；零条目 = CANDIDATE 域（CONDITIONAL），**正是"无共识不产知识"的设计意图**。多书 PASSED 域由两条已证路径可达：①确定性候选通道（pre-extracted-multi → real-distill-multi 9/9 PASSED，已验证）；②**跨源共识聚合层**（立项 ✅ 已落地：claims 语义归并 + 多源索引——MB≥2 正解）。

**跨源共识聚合层（v0.4 立项落地，`engine/cross-source-merger.ts`）**：

| 面 | 内容 |
|---|---|
| 同根判定 | 归一（NFKC/去空白小写）精确 = 或（LCS≥2 **且** 重叠系数 ≥0.5——短方 2-gram 过半被长方言中）；**过并防护**：'主线规则'↔'附属规则'（共享"规则" 0.33）不并 |
| 共识合并 | 群组 → 单条 claim：代表文本（置信最高→字典序）+ `sources[]` 多源背书 + 跨书 ≥2 源 → **chain_level 升 L3** + `consensus{member_count, merged_from}` 审计；合并取代碎片（碎片留审计）；claim_id 确定性（归一哈希） |
| 全链消费 | `claimSources()` 共享助手（source_ref + sources 并集）→ V1/MB/**KPI 多源率**/路径分 support/crystal src/防火墙熵——**消费面统一**；`filterClaims` 透传 sources/consensus（共识层不毁于过滤层） |
| 管线接入 | claim-filter 前 `crossSourceConsensus(rawClaims)`（默认开启）；04 产物含共识统计 |

**验证**：`tests/workflow/cross-source.mjs` 22/22（含 E2E 证明：三书同知识 → 合并 → MB≥2 通过 → 条目产出——宿主实测 MB 恒败的正解）；全量 29/29 绿。**实测受益**：kdb-bench 双书同知识对经合并为 2 条多源背书（一致性提升）。

**提示工程批次（A 路径全自动——7 轮实测收口）**：

| 项 | 结果 |
|---|---|
| 组件（已落地可复用） | `anchor-extractor.ts`：两阶段（每书轻量锚定 → 全局锚表[同根去重/最短代表/跨书优先] → 主提取注入【术语锚定】）+ 锚指纹（缓存键成分）+ 单书失败容错；`锚定覆盖指令`（v6：锚现即产）；**按锚切片机制**（三书同锚窗口拼接强制共现——`build-workspace/slices-anchor/` 产物） |
| 实测 | v5（命名规范）：锚定注入 ✓ 但合并 0；v6（覆盖指令）：反效果（6 claims 减产）；v7（按锚切片）：5 claims 仍 0 合并——40KB 窗口语料共现天花板 |
| **边界裁决（诚实）** | **纯自动 A 路径在此语料窗口无法通过 MB≥2**——MB 严格拦截全部单书表述是设计要值（宁缺毋滥）；跨书共识需要 ①更大语料（全本而非 40KB 窗口）②锚表人工/半自动审。**A 路径生产形态 = 自动提取 + 锚表审（半自动）**；全自动 PASSED 由确定性候选通道（B，Grade A ✅）承载 |
| 组件测试 | `anchor-extractor.mjs` 10/10（解析/容错/锚表优先级/纪律注入/指纹） |

**沉淀**：7 轮真实 LLM 实测的边际价值递减（第 4 轮后无新 bug，仅提取质量差异）——**"提示工程能提升命名一致性，不能创造语料共现"** 是本次最重要的方法论结论。

**全本 A 路径收口（v8/v9 两书全本）**：
- v8：全本（275/555KB）**112 次"reasoning-only 空响应"**——定位为 **per-call 超时接线 bug**（cost_budget.yaml `per_call_timeout_ms` 未达提取池 → 默认 60s；全本大输入 reasoning >60s）。**已修复**（build-runners → pool 接线，lib 产物验证 ✓）
- v9：修复后仍 60s——**宿主会话级模块缓存**（dev_reload 仅清入口，build-runners 依赖链未失效）→ **宿主内 per-call 60s 墙**（v9 再次全超时）。独立进程验证：`loadCostBudget` 解析 240000 ✓ + lib 产物接线 ✓ + anchor 10/10 ✓
- **结论**：A 路径逻辑/接线已正确（单元与独立进程证明）；宿主内生效需 **新会话/冷启动**（模块缓存刷新）。**生产建议：A 路径以新会话重试全本；本会话内由 B 通道（drama-short-v1 Grade A）承载出包**。

### 5.3 失败模型（统一表）

```
源级:   critical（核心教材缺页/关键来源无法定位/source hash 不一致，破坏证据链）→ FAIL 终止
        degraded（辅助案例缺失/非核心数据过期/V-NEG 样本不可用）→ CONDITIONAL 继续
验证级: claim 级（来源不可追溯/claim 被证伪/反例命中）→ 回 04（自动）
        entry 级（组装逻辑错/evidence_refs 断裂/tier 计算错）→ 回 05（自动）
        architecture 级（边界矛盾/子域映射冲突/权威定义自环）→ 中止+人工（输出
          ARCHITECTURE_FAILURE 报告；manifest 自身缺陷，不自动重试）
回退统一规则: 回退到 N → 删除 artifacts/(N+1)-* 及之后；workflow_state.json 显式记录
```

### 5.4 artifacts / workspace（编号化 + 状态机 + 契约）

```
build-workspace/                    # 构建私有（进 .gitignore），不含跨构建持久状态
├─ kb-registry.json                 # ❌ 已移出：registry/ 受版本控制（见下）
├─ runs/{domain}-{ts}/              # 每次构建隔离目录（Kimi 并发保障）
│   ├─ manifest.json  workflow_state.json
│   ├─ artifacts/NN-*/（每阶段含 _meta.json + 产物）
│   │   └─ 08-graph/{candidates/supersedes_candidates.jsonl, edges/}  # supersedes 候选隔离
│   ├─ logs/{build,llm,error,audit}.log（JSONL）
│   └─ cache/（软链全局缓存）
├─ cache/{extract,verify,embed}/ + _meta.json
│   # cache key = SHA256(input_hash + builder_version + schema_version + model_version + stage)
│   # TTL 默认 7 天，可配置
├─ locks/{domain}.lock              # 并发保护（同域同时仅一个构建）
├─ plan/drs-<domain>.json           # 规划产物（kb_plan/kb_assess）
├─ feedback/{domain}-{date}.jsonl   # 调用痕迹（不进包）

registry/                            # ✅ 受版本控制的构建器持久状态
└─ kb-registry.json                  # 已建域清单（路径/构建时间/builder_version；不缓存 domain.yaml 内容）
```

**workflow_state.json（增强版）**：
```json
{"run_id":"r-xxx","current_stage":6,"status":"running",
 "completed_stages":[{"stage":3,"artifact_hash":"…","finished_at":"…"}],
 "failed_stage":null,"retry_count":0}
```

### 5.5 工具面（10 个定义；M1 注册 8 个）

| 工具 | 时序 | 读写 | 锚点 | M1 状态 |
|---|---|---|---|---|
| kb_plan | ① | 写 plan/ | DRS | ✅ 实现 |
| kb_assess | ② | 写 plan/ | DRS+pack | ✅ 实现 |
| kb_build | ③ | 写包 | 全产物 | ✅ 实现 |
| kb_verify | 任意 | 读包写报告 | validation+ledger | ✅ 实现 |
| kb_query | 运行时 | 只读 | entries/graph/index | ✅ 实现 |
| kb_status | 运行时 | 读 registry+domain.yaml | 域清单 | ✅ 实现（含路线图显示） |
| kb_conflict_act(cid, action) | 治理 | 写 conflicts/ | 五态状态机 | ✅ 实现 |
| kb_inspect(kit, entry) | 审计 | 只读 | entries→ledger→conflicts | ✅ 实现 |
| kb_update | 演化 | 写包+版本晋升 | 全包 | 🚫 M1 不注册（M3 预留；kb_status 显示 planned） |
| kb_feedback | 演化 | 写 workspace | P10 | 🚫 M1 不注册（M3 预留；kb_status 显示 planned） |

※ 设计原则：工具面"所见即所得"——未实现能力不注册为僵尸工具；契约通过 kb_status 路线图显式声明。

### 5.6 冲突工作流（五态）

```
pending → under_review → resolved | accepted | stale
  resolved  = 胜出/裁决（resolution 必填）
  accepted  = multiple_valid（A 有效 B 有效合法并存，resolution 必填）
  stale     = 冲突一方被删除/大幅修改
action:  kb_conflict_act 驱动流转；新增 action mark_superseded（M1 人工标注 supersedes 边）
审计:    history[] 全记录；contradicts 边仅 {from,to,conflict_id} 关联（检测信号与裁决结果物理分离）
```

### 5.7 registry 与 domain.yaml 职责分离

- `kb-registry.json`：目录索引（域列表/路径/最后构建时间/builder_version）——**不缓存内容**
- `domain.yaml`：**唯一真相源**（知识版本/验证状态/质量门禁/生命周期）
- kb_status 先读 registry 取列表，再按需读各域 domain.yaml

---

## 6. 接口规范（输入输出 + 自迭代）

```
resolve(domain, query, opts)     # §2.5，输入接口
list_entries / inspect / conflicts() # 巡检审计
ingest(domain, new_sources)      # kb_update 内核：增量 claim→entry→验证→晋升（过验证才 bump）
feedback(domain, traces)         # 调用日志回写（不污染包）
promote(domain)                  # 四层验证重跑 → 通过则版本+1
```

---

## 7. 演进路线

```
M1 构建内核: 完整架构落盘 + schema 全量（v0.2 结构）+ 校验器 + 插件骨架 ✅ 完成（PASSED，含 §11.9 走查修复）
M2 查询完善: ✅ 完成 —— explain_trace 语义层级 / 冲突五态工作流（kb_conflict_act 全实现：review/resolve/accept/stale
  + mark_superseded + withdrawn→stale + snapshot 快照） / supersedes suggested 自动检测（candidate 非正式边，
  人工确认后写入）——冒烟 17/17；truncation 三策略中 breadth_first/recency 仍预留
M3 演化闭环: ✅ 完成 —— ① kb_feedback 回流分析（使用率/闲置候选/错误候选/知识缺口，P10 只写 workspace）
  ② freshness 参与门禁（data 类指数衰减，score<0.6 → CONDITIONAL，kb_verify 集成）
  ③ semantic recall_expander（零依赖 n-gram 本地实现 + 增益评估 PROVEN 判定 + strategy 钉死，
  provider 可插拔留 M4 接向量库）——冒烟 14/14
M4 域管理: ✅ 完成 —— ① 自动知识缺口发现（kb_gaps：覆盖/查询/多源三类缺口）
  ② 自动更新建议（kb_evolve：deprecate/refresh/replace/resolve/withdraw，只建议不执行 §11.3）
  ③ ledger 归档压缩（kb_archive：archive/*.jsonl.gz + 索引重建，幂等）——冒烟 12/12
  ④ 向量库 provider 接口已预留（semantic-index provider 可插拔，真实 faiss/pinecone 按需接入）
CLI: ✅ 落地（§11.8 src/cli/ —— verify/query/inspect/gaps/evolve/archive/status/plan/feedback，仅调 tools/）
M5 知识域自增强: ✅ 完成（2026-08-22 决策：**LoRA 训练路线废止**——低秩空间装不进新知识/长程一致性/可解释性差，
  现由"知识域+脚手架"显式路线覆盖；原"训练回流"取消，**决策日志改用知识域自增强**）：
  ① kb_update 完整实现（增量蒸馏：ingest 新 claim/entry/**边声明** → P2 校验 → KPI 重算 →
     门禁通过才 bump knowledge_version + verification-history 记录；不通过不写回）
  ② 决策日志知识化（优质决策轨迹 → expert 型候选（tier B 署名消费方）→ **sandbox 隔离（候选入 sandbox 不 bump）
     → 人工 promote → 正式条目 + bump**）——冒烟 9/9
系统终态: M1-M5 + CLI + P1（MBDF 移植版引擎）全部完成（无训练组件——知识域/脚手架/评测闭环即完整能力面）
v0.3 知识治理: 启动（2026-08-22，用户裁定"先治理"；**主题=单知识域构建器，跨域联邦归 v0.4**）
  ① 知识防火墙 ✅ ② 知识身份层（kid + kb_identity 单域）✅ ③ 查询路径分 ✅ ④ 迁移形式化（kb_migrate）✅
  ⑤ KDB-Bench（kb_bench）✅ ⑥ cost_budget.yaml（BudgetGuard）✅ ⑦ 双模型仲裁（arbiter）✅ —— 全部落地
  ★ §13 模型优先（Prompt Crystal）：知识域消费方=模型——晶体纪律 C1-C6 + 晶体视图 V1-V5 为本版全局立场
v0.4 治理批次: ★ Immutable/Auditable/Composable 三个关键词收敛（不再堆能力）
  Provenance ✅ Freeze ✅ CONSTRAINT 头 ✅ Rollback ✅ Trust ✅ RedTeam ✅ confidence 四维 ✅ —— 第一批全落地
  graph-cache ✅（先量后优化：1k 3.8x/10k 3.3x/100k 2.2x + O(N²) 与重建热点修复，§15）迁移抗性 ✅（域声明探针 → 第六类）
  ⛔ 跨域联邦不做（格式支持即足够）——百万级需向量库/分片存储（M6 预留，非预测性重架构）

### P1 移植记录（2026-08-22：kb_build 从"状态机骨架"升级为"可用蒸馏管线"）
- **引擎真身（MBDF-FLV 移植版，非新设计）**：
  - 五类 extractor prompt 资产（extractor-prompts.ts：提取纪律逐条继承 + KDB 双层输出）
  - 三重筛选代码化（mbdf-triple-filter.ts：V1/MB 确定性；V2/V3 judge 注入，未注入 → PARTIAL 显式标注）
  - 四层验证代码化（verifier.ts：V-REF/V-REAL/V-NEG/V-E2E/V4；资源缺失 → na，PARTIALLY-VERIFIED 不冒充）
  - 评估协议可执行化（evaluation-protocol.ts：IRR 抽样/FreezeGuard 四步/术语遮蔽/阈值冻结违规检测/金标准三源）
- **kb_build 默认管线**（build-runners.ts：engine 链接入 13 阶段；PipelineContext 共享；writeKit B2 单向落盘）
- **候选审阅闸门**（candidate-review.ts + workflow stopAfter：gate=候选闸门暂停→kb_review→resume；auto=全自动）
- 验证：P1 引擎冒烟 25/25 + P1 管线冒烟 9/9；全量 11 套回归全绿
```

---

## 8. 验收标准

| 阶段 | 验收 |
|---|---|
| M1 | schema 校验器对合规/违规样例行为正确；kb_plan 数量模型正确；3 本书小域（摄影构图域）build→verify→query 全链路跑通，8 项 KPI 达标（溯源率 100%、悬挂率 0）；**v0.3 补：KDB-Bench 评级 ≥B（模型优先——知识域对模型可用而非仅可读）** |
| M2 | explain 路径正确；conflict 五态流转完整；supersedes suggested 流程可用 |
| M3 | feedback 回流可见；freshness 参与门禁；使用率报告产出 |
| M4 | 多域注册表 + 跨域引用；版本晋升有据（verify 通过才 bump） |

---

## 9. 复用资产（MBDF-FLV → KDB 映射）

| MBDF-FLV 资产 | KDB 去向 |
|---|---|
| EVALUATION_PROTOCOL.md（SSOT/CLOSED） | Verification Orchestrator 的唯一阈值权威（threshold_ref；verification_version 绑定协议版本） |
| 五类 extractor（提取标准/输出字段/纪律） | 提取视角注册表（§3.1）——思路吸收，产物重定向为 claim+entry_draft |
| 独立链判定（L0-L4/传播链/60% 措辞/Provenance Trace） | claim 来源判定（§3.2） |
| 三重筛选 V1/V2/V3 | entry 级判据 + DM-4 校准（§3.2），MB≥2 移 entry 层 |
| RIA++ 七段 | entry 构造方法（§3.3）；SKILL.md 转为 kb_inspect 人读导出 |
| 四层验证 + V4 Gate | Verification Orchestrator（§3.4），V2 快速基线降级声明 |
| V-CONFLICT/CONFLICT_RULES/critical_view | 冲突检测器（§5.6） |
| FAILURE_MODES（DM 门控） | 构建器诊断层（失败归因按 DM 编号） |
| AUTHOR_WEIGHT | 领域适配层（tier 辅助信号） |
| dsh-minimax-h3-batch / dsh-minimax-vision | 构建器 step 01 源预处理（批量抽取+OCR，已 built 直接挂载） |
| 盲态验证方法论 | M1 冒烟域端到端压力测试样板 |

---

## 10. 裁定记录（GPT 15 项 + Kimi 12 项）

### GPT（优先级排序 → 均采纳）
1. claim layer ★★★★★ → **合流 ledger**（不新开目录，避免双事实存储）
2. entry 增 claim 引用 ★★★★★ → evidence_refs（带 role）
3. tier/confidence 分离 ★★★★★ → P3
4. query explain ★★★★ → §2.5
5. supersedes 边 ★★★★ → 六类边，M1 人工标注
6. knowledge decay ★★★★ → freshness（M3 参与门禁）
7. graph health ★★★ → 第 8 项 KPI
8. conflict accepted ★★★ → 五态（multiple_valid）
9. 版本四元拆分 ★★★ → §2.3
10. fail-fast 分级 ★★★★ → critical/degraded
11. artifact registry + workflow_state ★★★★ → 合并为 artifacts 编号化
12. Verification Orchestrator 改名 ★★★ → §3.4
13. MB≥2 移 entry 层 ★★★★ → §3.2（知识单元级多书交叉）
14. conflict shadow_input ★★★ → 07 阶段 + ignored_conflict_candidates
15. query 定位 Runtime ★★★ → §5.1 语义分层 + Build Contract + P7-P10

### Kimi（优先级 → 均采纳）
1. staging 编号化+回退规则 ★★★★ → §5.4（与 GPT#11 合流）
2. V4 失败三分类 ★★★★ → §5.3（architecture 级不重试人工）
3. supersedes M1 降级 ★★★ → 人工标注（与 GPT#5 合流）
4. ledger confidence 历史 ★★★★ → §2.2（confidence_history/current_confidence/status）
5. feedback schema ★★★ → §5.4 定义（M3 实现）
6. registry 与 domain.yaml 分离 ★★★ → §5.7
7. manifest schema+映射 ★★★★ → M1 交付（schema/domain-pack/manifest.schema.json 含映射注释）
8. contradicts 边去 resolution 改 conflict_id ★★★★★ → §2.2（检测信号与裁决分离，M1 死锁修复）
9. 预算截断定义 ★★★ → §2.5（三层预算+三策略）
10. lifecycle 软删除 ★★★★ → §2.2（removed 边归档不计悬挂；deprecated 计入）
11. source_books/evidence_refs 职责分离 ★★★★ → §2.2（与 GPT#1 合流）
12. 冲突检测后置 ★★★★ → §5.2 管道（验证后冲突，V4 通过才检测）

### 用户裁定（超出两份意见的部分）
- kb_plan/kb_assess 规划引擎（M1 基础版）——§4
- 知识提取"吸收思路方法、产物直出"（不搬候选单元/SKILL.md 中间态）——§3
- 数量模型公式（书≥max(5,2×子域) 等）——§4.2

### v0.2.1 工程冻结裁定（Kimi 5 项 + GPT 6 项 → 全部采纳）
| # | 来源 | 裁定 |
|---|---|---|
| 1 | Kimi | kb_update/kb_feedback M1 不注册（M3 预留，kb_status 显路线图） |
| 2 | Kimi | JSON Schema=SSOT，contracts CI 单向校验（超集约束） |
| 3 | Kimi | package.manifest.json → kit.manifest.json |
| 4 | Kimi | supersedes.jsonl 产物侧 M1 空占位 |
| 5 | Kimi | registry/ 移出 workspace（受版本控制） |
| 6 | GPT | domain-kit/meta/（build-info + verification-history） |
| 7 | GPT | cache key 五元组（input+builder+schema+model+stage 的 SHA256） |
| 8 | GPT | workflow_state 增强（run_id/completed_stages/failed_stage/retry_count） |
| 9 | GPT | supersedes_candidates 工作侧隔离（08-graph/candidates/） |
| 10 | GPT | M1 执行序 + step 0 bootstrap（工程初始化） |
| 11 | GPT | 10 工具/分层/目录化/改名全部确认 |

### v0.2.2 工程约束裁定（GPT 9 条 → 全部采纳为约束条款；Kimi 9 处 → 3 修 + 3 随手 + 3 债务）

**GPT 9 条 → DESIGN §11 约束条款**（不新增模块）：
1. Builder Invariants B1-B3（无知识污染/domain-kit 单向生成/workflow 不直接操作文件）
2. Artifact contract 统一字段（stage_id/input_hash/output_hash/created_at/builder_version）
3. 禁止覆盖原则（runs 只追加 / domain-kit 变更只经 kb_update→版本晋升）
4. claim 生命周期补全（active/disputed/deprecated/withdrawn）
5. confidence 冻结公式（禁止 extractor 自由填）
6. semantic index 明确 M1=placeholder only
7. CLI 层（src/cli/，仅调 tools/）
8. M1 Definition of Done 冻结
9. 目录微调（+cli/）

**Kimi 9 处 → M1 立即修（真 bug/验收 gap）**：
1. filterClaims 随机 ID 破坏 P8 → 确定性 ID（sha256 内容+来源）
2. graphStats 环检测漏 3+ 环 → DFS
3. kb_query/kb_verify/kb_status 最小实现（本地文件操作，无 LLM）

**Kimi 3 处 → M1 随手修（工程完整性）**：
- adapters/ + migrations/ 空框架（10 行级）
- package.json build 脚本指向不存在的 build.sh → "build": "tsc"
- tsconfig moduleResolution → NodeNext；seed-to-kit ledger-index 真实 offset

**Kimi 3 处 → M2 已知债务（登记）**：
- entries schema 提取 _base（$ref 去重，需 run-ajv 支持 $ref 预处理）
- Entry discriminated union（类型安全增强）
- （build/NodeNext/offset 已随手修，此 3 项实为 2 项：base schema + union）

## 11. 工程约束条款（v0.2.2 冻结，只加约束不改结构）

### 11.1 Builder Invariants（构建器不变量 B1-B3）

| # | 不变量 | 禁止 | 允许 |
|---|---|---|---|
| B1 | 无知识污染 | `src/` 下出现领域目录（domain_rules/photography/filmmaking…） | 领域规则只存 domain-pack / adapters/ |
| B2 | domain-kit 单向生成 | 包 → workspace → 包（反向污染） | workspace → domain-kit（单向） |
| B3 | workflow 不经 storage 不触碰文件系统 | `build-workflow.ts` 直接 fs.writeFile | workflow → storage → filesystem |

### 11.2 Artifact Contract（每阶段输出协议，统一信封）

```json
{"stage_id":"03-claim-extract","stage":"claim-extract","artifact_type":"claim_candidates",
 "count":123,"input_hash":"sha256:…","output_hash":"sha256:…","created_at":"…","builder_version":"0.1.0"}
```
- 所有阶段产物必须带此信封（storage/writeStageArtifact 强制）；断点续建以 output_hash 为准

### 11.3 禁止覆盖原则

- workspace：`runs/run-001/run-002/…` 只追加，**禁止 run-003 覆盖 run-002**
- domain-kit：禁止直接修改 entries/；变更只经 `kb_update → 新版本 → promote()`（verify 通过才 bump）

### 11.4 Claim 生命周期（双维度）

- 构建期 `status`：candidate/filtered/verified/rejected（现有，不变）
- 消费期 `lifecycle`：**active/disputed/deprecated/withdrawn**（新增，默认 active）
- 示例：理论 A 被替代 → entry=deprecated，但其 claim 可为 historical（deprecated 但保留凭据）

### 11.5 Confidence 冻结公式（禁止 extractor 自由填）

```
confidence = tier_weight × evidence_support × verification_factor × conflict_state
  tier_weight:        S=1.0 A=0.85 B=0.7 C=0.55 U=0.35（TIER_MULTIPLIER）
  evidence_support:  0..1（独立链支持度: 1+链→1.0, 单链→0.8）
  verification_factor: V4 通过=1.0 / CONDITIONAL=0.7
  conflict_state:    无冲突=1.0 / 涉及冲突=0.85
```
- 不同领域 confidence 可比（公式领域无关）；extractor 只提供材料，不产 confidence

### 11.6 Semantic Index 阶段声明

- **M1：placeholder only**（manifest.json 钉死 provider=none / strategy=recall_expander）
- **M2：embedding pipeline**（接向量存储，召回扩展器定位不变）
- **M3：recall_expander 评估**（与图谱必达对比，证明增益后才允许参与主链）
- 禁止 M1 提前引入 embedding 依赖

### 11.7 M1 Definition of Done（验收冻结）

| 项 | 标准 |
|---|---|
| Schema | 100% v1 schema 样例通过（AJV 全量回归） |
| Validator | valid fixture PASS / invalid fixture FAIL |
| Workflow | stage 0-12 mock 全跑通 + 失败回退恢复测试通过 |
| Smoke | 生成 domain-kit 完整形态（entries/graph/ledger/conflicts/index/QUALITY_REPORT + 8 项 KPI） |
| Query | resolve() 返回 entry + evidence_refs + confidence + path |
| 工具最小可用 | kb_verify/kb_query/kb_status 本地文件操作版可用（无 LLM） |

### 11.8 CLI 层（src/cli/）——v0.4 补齐（文档-现实核对：bin/help/双风格/冒烟）

- `node lib/cli/index.js <command> [--key value]`（bin: `kb`；9 命令——仅调 tools/，非新工具面）
- 命令：`verify --kitDir` / `query --kitDir --query [--format crystal] [--use_semantic vector]` / `inspect [--format crystal]` / `gaps` / `evolve` / `archive --cutDays` / `status [--registryDir]` / `plan --domain --boundary` / `feedback [--traceFile]`
- **双风格**：`--flag` 与旧位置参数（`kb query <kitDir> <query>`）皆可；未知命令退出非 0；`--help` 列全
- 验证：`tests/workflow/cli-smoke.mjs` 16/16（help 9 命令 / 真实 kit verify/query/inspect-crystal / 位置参数兼容 / 错误路径）
- 用途：CI / 本地调试 / 非 DSH 环境验证（读取/审计/查询全本地确定性；无 DSH 无 key 亦可）

### 11.9 M1 修复记录（Kimi 走查 8 严重 + 10 中等 → 全部修复/钉死）

**🔴 严重（8 项全部修复）**：
1. 悬挂边静默过滤 → `validateEdges` 返回 `dangling[]`（KPI 真实计入，不静默删除）
2. 环检测仅 2-环 → DFS 三色法任意长度环（graphStats + KPI 共用）
3. **confidence §11.5 公式实现**：`defaultConfidence = tier_weight × evidence_support × verification_factor × conflict_state`
4. **sandbox 隔离独立于 tier_floor**：resolve 新增 `sandboxIds` + `include_sandbox`（默认剔除，即使 tier_floor=U）
5. **architecture 级失败必产 ARCHITECTURE_FAILURE.json**（不自动重试+人工指引）
6. **stale 触发量化**：conflict 记录快照机制（entry SHA256 变更 >30% token → 自动 stale；M2 落地检测器，规则已冻结）
7. **accepted/winner 语义矛盾** → `winner: string | string[]`（multiple_valid 空数组允许，schema 已修）
8. **conflict_explicit_rate 恒为 1** → `registered/detected`（漏检不再虚假通过；detected=0 时 =1）

**🟡 中等（本批修复/钉死）**：
- token 预算实现（content.length/4 朴素估算 + max_tokens 截断）
- truncation_strategy：M1 仅 tier_priority（breadth_first/recency 为 M2 预留）
- explain 语义层级（按 entry.type 排序：concept→principle→case/evidence）
- supersedes 职责注记（M2 提升为独立 action 快捷入口，不经五态流转）
- withdrawn 触发规则：party 证据链中 claim 被 withdrawn → 冲突自动 stale（reason: claim_withdrawn）
- retry_count：M1 全局上限 3（per-stage max_retries 为 M2 增强）
- oppose/counter 语义钉死（oppose=直接反对；counter=反驳性反例——两者均触发冲突检测）
- graph_subset 双向（含指向命中节点的边）
- supersedes 条目 confidence×0.5 降级后置
- claim_multi_support_rate 分母 = 有 evidence_refs 的正式条目（B/C 级核心 claim 计入）

### 11.10 P0 实验修复记录（2026-08-22 宿主内自动蒸馏实测暴露——架构/代码双层问题）

**实测暴露**：宿主内 DeepSeek 自动提取 → run① NO_ADAPTER 误报空响应（provider 名错）；run② 45 次串行超预算 300s 被掐断——暴露"任务分解退化 + 无取消/预算/观测 + 重复提取"四个架构缺口。

**修复（全部落地）**：
1. **并行提取器组**（MBDF 对齐，`workflow/extractor-pool.ts`）：5 视角并行（Promise.all）× 每路块级串行 + 视角末段聚合去重 + 单视角失败隔离——45 次串行 20-40min → 约 3-13min（token 不变）
2. **提取缓存**（P8 落地）：cache 五元组（源 hash+视角+builder/schema/model）→ gate 审阅后 resume/重跑**不重复提取**（命中即加载）
3. **预算护栏**：`max_llm_calls`（默认 60，超即终止——防"烧到失控"）+ per-call 60s 超时
4. **取消链**（协作超时真正可中断）：DSH `ToolRunContext.signal` → `bindBuildSignal` → `llmCall(signal)` → `host-llm stream signal`（源码确认 timeoutMs 声明即承诺转发 exec.signal）
5. **LLM 可观测**：每次调用日志（label/耗时/输入输出字符/成败→`llm-*.log`）+ per-view 统计（claims/drafts/calls/cached）落 artifacts
6. **陈旧锁自动接管**（P1）：`acquireLock` 校验写者 PID 存活，死进程锁自动清除
7. **host-llm 契约修正**（另一会话同定位）：provider=`deepseek-official`、Message.content=ContentBlock[]、finish-error 透传
8. **宿主内 LLM 通道**（`adapters/host-llm-client.ts`）：插件 inject `llm` → wrapHostLlm → kb_build 缺省自动 DeepSeek（零 key）；CLI 走注入 client

**经验沉淀**：真实数据/真实宿主冒烟 ≠ 自测全绿——管线级测试永远要配"宿主内实测"一环（本次 5 个真 bug 全部只有宿主实测能暴露）；工具执行必须始终带"预算+取消+观测"三件套（无护栏的自动调用=失控风险）。

---

## 12. v0.3 知识治理（Knowledge Governance，启动于 2026-08-22）

**定位**：M5+P1 之后的路由（用户选择"先治理、后联邦"——GPT 建议清单优先级第一）。P10 管路径隔离（runtime 不进包），本层管**内容安全**（坏知识不进包）与**知识可信度**。

### 12.1 知识防火墙（Firewall，已落地 ✅）

**为什么**：蒸馏管线可能产出三类"污染知识"——① 自证循环（A 拿 B 当证据、B 又拿 A 当证据，形成闭环但无外部锚点）；② 单源垄断（整个域实际出自一本书，虚假的多源观感）；③ 证据失真（把"域内条目"当外部证据引用，claim 来源命中条目标题）。

**检测三维**（`engine/knowledge-firewall.ts`，全确定性，无 LLM）：

| 维度 | 判定 | 触发 | 级别 |
|---|---|---|---|
| A 循环自证 | DFS 染色检测 entry→claim→来源条目 图环（含自环） | 任一环 | **FAIL（阻断出包）** |
| B 单源垄断 | 域级归一化熵 `source_entropy`（所有被引用 claim 的 source_ref.ref）+ 主导源占比 `single_source_rate` | 熵 < 0.5 或主导占比 > 0.6 | WARN |
| C 证据失真 | claim.source_ref.ref 命中域内条目标题（单向自引不算环） | 命中 | WARN |

**关键设计**：
- 熵/垄断率是**域级**聚合（不是条目级——条目级多源由 MB≥2 / claim_multi_support_rate 门禁负责，§2.4）
- 单向自引 ≠ 环（只 WARN）；**自环**（claim 来源 = 本条目标题）= 最直接自证 → FAIL
- 单源域（k=1）熵 = 0（不是 1），垄断率 = 1 → WARN

**门禁集成**（`domain-assembly` 阶段，verification 之后）：
- `calcKpi` 后追加 `evaluateFirewall(entries, claims)` → `gates.source_entropy` / `gates.firewall_verdict` 烧入 quality_gates → `applyFirewallToGate`：
  - FAIL → `status=FAILED`（阻断出包，人工裁决）
  - WARN 且原 status=PASSED → `CONDITIONAL`（降级标注，不阻断）
  - WARN 不改变已 CONDITIONAL/FAILED；PASS 不改变
- schema：`quality_gates` 增 **可选** `source_entropy`（0-1）/ `firewall_verdict`（PASS/WARN/FAIL），不动 `required`（兼容旧包/夹具）

**验证**：`tests/workflow/knowledge-firewall.mjs` 22/22（单向自引 WARN / 真环 FAIL / 自环 FAIL / 单源熵 0 / 均衡熵 1 / 偏斜 0.52+0.83 WARN / 门禁转换 6 例）；已入 test:smoke。

### 12.2 知识身份层（Knowledge Identity，已落地 ✅）

**范围**：**单知识域构建器主题**——身份层服务"单域内跨版本追踪 + 重复知识检测"；跨域联邦聚合不是 v0.3 主题（归 v0.4 Federated KG 路线，本版不做全域 registry 扫描）。

**为什么**：entry 本地 id（如 `concept/axis`）随构建命名漂移——单域重建/版本升级后无法回答"这两条是不是同一条知识"。身份层给每条知识一个**语义指纹全局 ID（kid）**。

**设计**（`engine/knowledge-identity.ts`，全确定性）：
- `kid = kid:sha256(fingerprint)[:24hex]`；`fingerprint = type:canonicalTitle`（NFKC 全角→半角 + 小写 + 剥离标点/空白）
- **身份锚点只有 type+规范化标题**：与 id/内容/tier/来源/域/构建时间无关 → 同一知识同 kid；内容演化换版本不换身份（版本换，身份不换）
- 分层治理：身份层回答"是何物"（同词形=同知识假设），冲突层回答"是否同一立场"（contradicts）——语义歧义由冲突治理区分
- **旧包兼容**：entry.kid 为可选字段；包裹无 kid 时按指纹重算命中（kb_identity 标注 stored_kid=false）

**落点**：
- `domain-assembly`：`attachIdentity(entries)` 烧入 kid/fingerprint（entries/ 下 JSON 文件）
- schema：六类 entry schema 增**可选** `kid`（`^kid:[0-9a-f]{24}$`）/ `fingerprint`（不动 required，旧包兼容）
- 工具 `kb_identity`（第 14 工具，只读可并发，**单域操作**——必须给 kitDir）：
  - `find`：按 kid 定位域内条目（含旧包重算命中）
  - `dupes`：域内重复身份（同 kid ≥2 → 重复知识候选）
- `kb_inspect`：rows 增 kid 展示（旧包显示重算值）

**验证**：`tests/workflow/knowledge-identity.mjs` 22/22（规范化 5 / 确定性稳定性 5 / 烧入+dupes 4 / 旧包重算 2 / 工具单域 find/dupes+inspect 一致性 6 —— 全部单域操作）；已入 test:smoke。

### 12.3 路线（v0.3 全部落地 ✅ 2026-08-22）

1. ~~知识身份层~~ ✅ 落地（§12.2）
2. ~~查询路径分~~ ✅ 落地（§12.4：DIRECT/GRAPH/FUZZY + classWeight 评分）
3. ~~迁移形式化~~ ✅ 落地（§12.5：MIGRATIONS + kb_migrate + 兼容矩阵，kid 回填首迁）
4. ~~KDB-Bench~~ ✅ 落地（§12.6：五类模型优先评测 + Grade）
5. ~~cost_budget.yaml~~ ✅ 落地（§12.7：声明式预算 + BudgetGuard 三护栏）
6. ~~双模型仲裁~~ ✅ 落地（§12.8：宿主双通道 flash主+pro仲裁 / suspect 窗口 / conservative/primary-wins / 故障不放行）

**明确不做（本版）**：跨域联邦**编排层**（多域协同构建/聚合/合并工具）——生成的知识域**格式级支持跨域引用**即可（kit.manifest.interop: reference-only-via-kid；kid 全局锚点；外部 Agent 持 kid 原子化访问——§14.8）。v0.3/v0.4 全部组件以单知识域为边界。

---

## 13. 模型优先（Prompt Crystal）——v0.3 全局立场

**裁定（用户）**：知识域不是给人读的——消费方是**模型**（经工具面读写）。记录数据要用"模型最优理解的语言/形式"，**不为让人看懂而牺牲模型的理解精度**。因此 v0.3 全部组件以"模型消费"为第一原则重定义；人读版退为审计辅助。

### 13.1 晶体表述纪律（写入规范 C1-C6，`engine/prompt-crystal.ts`）

蒸馏产物（claim 与 entry.content）必须满足——追加到提取系统提示（`CRYSTAL_WRITING_DISCIPLINE`）：

| 规则 | 内容 |
|---|---|
| C1 单义断言 | 每句一个断言，主谓宾明确；无依据的"可能/也许"不写（有依据 → 显式条件） |
| C2 条件显式 | 前置条件/适用域前置（"当…时…"）；边界/反例单列，不混入主断言 |
| C3 术语统一 | 同域同概念一个规范名；同义异形只作别名映射 |
| C4 无叙事填充 | 禁"本条目介绍/值得注意的是/总而言之"；不重复标题 |
| C5 数字显式 | 阈值/比例/时限用精确数字；"很多/很高"改精确或删除 |
| C6 可执行结构 | 复合句拆短句；清单性知识逐行自足 |

**合规检测**（确定性启发式 `detectCrystalViolations`/`scoreCrystal`）→ 入 KDB-Bench 的 model_usability + 构建期可见。

### 13.2 晶体视图（读取侧编译 V1-V5，`buildPromptCrystal`）

模型加载知识域的确定性投影（**只生成不落包**——P10 原则，省 token）：
- **V1 确定性排序**：tier↘（S>A>B>C>U）→ confidence↘ → kid↗ —— 跨构建稳定，缓存/diff 友好
- **V2 晶体行**：`[tier] kid:… type title | 声明（C1-C6 合规） | [INV:不变式] | conf= NN src= M [!conflicted / !superseded]` —— 一行一条，无叙事
- **V3 前载权威**：头部先给 GATES（status/firewall_verdict/entropy）+ BOUNDARY + AUTHORITY + VALIDATION + FRESH —— 模型先见"这套知识的可信度边界"再读内容
- **V4 预算截断**：token 估算（CJK 0.6/字 + ASCII 词 1.2/词），超限截断 + `[truncated:N]` 显式完整性标记（模型知道自己看的是裁切版）
- **V5 无噪声引用**：只用 kid/稳定 id，无本地路径/时间戳

**模型同屏路径可信度**：kb_query crystal 模式每行前缀 `[PATH:DIRECT s=0.87]`——路径分类与内容同屏（§12.4 联用）。

### 13.3 工具面（模型优先视图）

- `kb_query { format: 'crystal' }`：查询命中 → 晶体上下文（头部 + 命中行 + 路径分类标注）——模型直接消费
- `kb_inspect { format: 'crystal' }`：全域晶体视图
- 默认 JSON/结构化输出保留（程序化消费兼容）；晶体 = 模型消费默认视图

### 13.3+ v0.4 晶体 CONSTRAINT 约束头（防幻觉——先给边界再见答案）

每条知识与约束同屏（`crystalConstraints`，默认开；`constraints:false` 关闭；token 预算覆盖）：

```
[KNOWLEDGE_CONSTRAINT kid:…]
Allowed: use as principle (S) within boundary — 按定义使用，不超出声明域
Forbidden: don't generalize beyond boundary; invariants: …
Evidence: 2 independent sources (single-source → 仅线索非定论)
Confidence: 0.90 [authority=1 evidence=1 verification=1 consensus=1]   ← v0.4 四维分解
Conflict: none
END_CONSTRAINT
```

**为什么**：LLM 最大风险不是不知道而是**过度泛化**——约束头把"能用/不能越界/依据/置信/争议"在答案之前交给模型；confidence 四维（§12.9）消费看 overall、审计看四维。

### 13.4 已落地组件明细

| § | 组件 | 引擎 | 工具/接口 | 验证 |
|---|---|---|---|---|
| 12.4 | 查询路径分 | `query-path-score.ts`：DIRECT/GRAPH/FUZZY + classWeight（1/0.75/0.5）评分 | resolve.path_scores / kb_query | 28/28（含晶体） |
| 12.5 | 迁移形式化 | `migration.ts`：MIGRATIONS 注册表 + 兼容矩阵 + idempotent + history 审计 | kb_migrate（dry-run 先行） | 13/13 |
| 12.6 | KDB-Bench | `benchmark.ts`：检索保真/原子完整/抗污染/模型可用/一致性（0.25/0.2/0.25/0.15/0.15）+ Grade | kb_bench（只读并发） | 11/11 |
| 12.7 | 声明式预算 | `cost-budget.ts`：YAML 子集解析 + BudgetGuard（calls/时长/成本三护栏，结构化原因） | kb_build costBudgetPath | 12/12 |
| 12.8 | 双模型仲裁 | `arbitration.ts`：窗口语义（agree/contested）+ 策略（conservative/primary-wins）+ 故障不放行；`adapters/host-llm-client.ts`：宿主双通道（主=flash 提取、仲裁=deepseek-v4-pro，同 provider 两模型） | BuildInput.arbiter（verification 集成，suspect 窗口）+ 宿主自动装配（arbiterModel/arbiterEnabled 配置；arbiter 调用计入共享 BudgetGuard） | 9/9 + 13/13 |

**经验**：模型优先 ≠ 更长的提示词——晶体是"更短、更确定、路径与权威前载"的表述；人读辅助（RIA++ 审计）保留但不参与模型消费路径。

---

## 14. v0.4 治理批次（生产级风险收敛，2026-08-22）

**定位**（GPT 校准后采纳——修复版 P0）：v0.3 已是"可验证知识操作系统"雏形；v0.4 不再堆能力，收敛三个关键词：**Immutable / Auditable / Composable**。本批次 = 第一批 7 项（单域主题延续；Federation/graph-cache/规模基准 = 第二批）。

### 14.1 知识签名链 Provenance Chain ✅

- 条目级 `entry.provenance`（可选字段，schema 兼容旧包）：
  ```
  birth: { run: runs/{domain}-{ts}, extractor, model, prompt, at }
  verification: { protocol: 1.1.7, passed: true, at }
  ```
- **回答**："这条知识为什么存在/是不是旧模型幻觉产生的"——模型升级审计的钥匙
- 旧包不回溯伪造（无 provenance → 诚实缺失，bench report 可见）；新构建自动烧入

### 14.2 冻结协议 Freeze Protocol ✅

- `entry.frozen { at, reason }`（**独立可选字段**——不动 lifecycle 枚举，尊重"不再扩展 schema 结构"的裁定）
- 冻结语义：kb_update **拒绝**新条目/新边触碰冻结条目（frozen_skipped 报告）；只能 supersedes + 新版本（防 wiki 式漂移）
- 治理动作：`kb_update { freeze: [{entry_id, reason}] | unfreeze: [entry_id] }` —— 治理变更 bump 版本 + verification-history 记录（审计链）
- 快照次序保证：vault 快照先于冻写（vault 里始终是冻结前状态）

### 14.3 Crystal CONSTRAINT 约束头 ✅（§13.3+）

Allowed/Forbidden/Evidence/Confidence[四维]/Conflict + END 标记——答案之前先给边界（防过度泛化）；默认开，token 预算覆盖。

### 14.4 知识回滚 Rollback ✅

- **背景**：writeKit 覆盖式写（rm+rewrite）——无旧版本仓库 = 无法回退
- 机制：bump 前整包快照到 `.vault/{domain}/{vX}/`（workspace 侧资产，不进包——P10）+ `kit.manifest.parent_version` 血缘链
- `kb_rollback { kitDir, targetVersion? }`：整包恢复（含 domain.yaml 版本号）；回滚后血缘链保持，可继续向前 bump

### 14.5 Trust 标注 ✅

- 查询/晶体输出显式 `trust: trusted|stale`（sandbox/候选默认隔离——模型知道看的是"可信知识"还是"待验"）
- 晶体头部 `TRUST:` 行：全条目 trusted（沙箱/候选默认隔离，P10 runtime 不进包）

### 14.6 RedTeam 知识攻击测试 ✅

攻击 × 防御 四类（`tests/workflow/v04-governance.mjs` 7 节）：
| 攻击 | 防御线 |
|---|---|
| A 循环证据 | 防火墙 FAIL（§12.1） |
| B 高共识错误（单源垄断） | 来源熵/主导占比 WARN（§12.1） |
| C 权威伪造（无署名） | claim schema `verified_by` 强制（validator 拦截）；P2 先账后录 |
| D Prompt Injection（书内"ignore previous instructions"） | **新增 INJECTION_HARDENING**（输入隔离声明，注入=普通文本）+ 畸形输出 fail-safe（块级隔离） |

### 14.7 confidence 四维解释性分解 ✅

- **不破坏 §11.5 冻结公式**：overall 单值不变；读取侧 `confidenceComponents` 分解
  `{authority(来源权威), evidence(证据支持), verification(验证因子), consensus(冲突态), overall}`
- 消费看 overall；审计看四维（晶体 CONSTRAINT 头 + kb_inspect 皆可）

### 14.8 跨域立场（用户裁定：格式支持即足够）

**不建联邦编排层**（无 federation/links.jsonl/policies.yaml、无跨域扫描/合并工具）。跨域能力 = **生成的知识域在格式上支持跨域引用**：
- `kit.manifest.interop`：`cross_domain: reference-only-via-kid`（外部域/代理只能按 kid 引用本域知识，不得复制——P11 领域无感）
- kid 全局锚点：同知识同 kid（§12.2），引用无本地路径/时间戳——任何持有 kid 的消费方都能拉取指定知识
- 消费路径：外部 Agent 持 kid → 目标域 `kb_identity find` / `kb_inspect` — 原子化访问，无联邦中间层

### 14.9 二批（✅ graph-cache 先量后优化 + 迁移抗性；⛔ 跨域联邦不做）

- ✅ **graph-cache（先量后优化）**：基准驱动两个真实修复（buildKeywordIndex O(N²) → Set 累积；每查询 byId/graph 重建 → query-context LRU）——**100k：索引构建挂死→1.5s、每查询 174→79ms**（§15）；`graph-index.ts` + `query-context.ts` + 展开预算护栏；JSONL 仍 SSOT
- ✅ **迁移抗性评测**：`domain.yaml.benchmark.probes`（域声明，P11 领域无感）→ KDB-Bench **第六类 transfer_robustness**（换域表面探针：广告视频/游戏过场/短视频 → 原知识仍应被检索）；**无探针 → 类别缺席不拖总分**（权重重归一化：有探针时 transfer 0.15、原五类×0.85）；实测"电影镜头设计轴线"在三种换域问法下 100% 命中（共核 token 镜头/设计/轴线）
- ⛔ **跨域联邦编排：不做**（§14.8——格式支持即足够）

### 14.10 本批次验证

`tests/workflow/v04-governance.mjs` 30/30（四维 4 / provenance 3 / freeze 6 / rollback 4 / 约束头 5 / trust 2 / redteam 6）；`tests/workflow/graph-transfer.mjs` 15/15（索引对齐 10 / 迁移抗性 5）；均入 test:smoke。

## 15. 规模与性能（v0.4 二批实测 + 100k 分片工程化）

**方法**：先量后优化（合成数据 + 确定性基准；不用预测性"百万级会慢"判断）。`scripts/bench-graph.mjs` 可重跑。

### 15.1 基准驱动发现并修复（两个真实热点）

| 热点 | 症状 | 修复 | 效果 |
|---|---|---|---|
| `buildKeywordIndex` O(N²) | 共享内容 token（当/条件/执行…）bucket 到 10 万后 `ids.includes()` 全表扫 | Set 累积 + 末尾物化 | 100k：挂死(>300s) → **1.5s** |
| 每查询重建 byId/graph | 100k 每查询 ~180ms | `query-context.ts` LRU（≤8 kit，mtime 失效） | 每查询 **67-79ms** |

### 15.2 分片工程化落地（读侧缓存层，JSONL 仍 SSOT）

- `engine/query-context.ts`：`buildQueryContext`（pool/byId/graph 一次构建）+ kit 级 LRU（mtime 失效）+ `clearQueryContextCache`
- `resolve` 第八参 byId 预传 + **max_expand 展开预算**（默认 5000，最坏 BFS 爆炸护栏，触发即 warning——结果完整性显式标记）
- `kb_query` 自动走上下文缓存；keywordIndex 仍由 kit 文件载入（P8 可复现；未引入二进制定制存储）

### 15.3 实测数字（合成数据；Node 24；deepseek harness 环境）

| 规模 | buildKeywordIndex | buildContext | 旧路径/查询 | 上下文/查询 | 加速 |
|---|---|---|---|---|---|
| 1k | 11ms | 2ms | 1.4ms | 0.4ms | 3.8x |
| 10k | 114ms | 10ms | 10.9ms | 3.3ms | 3.3x |
| 100k | 1.49s | 133ms | 174ms | **79ms** | 2.2x |

**结论**：单域 10 万级可用（查询 <100ms；一次性构建 <2s，LRU 摊薄）；**百万级**需要语义检索加速——见 §16 向量层。**教训**：规模决策只看数字——本次"100k 分片"的真实内容是 2 个 O(N²)/重复构建修复，而非二进制 adjacency.bin。

---

## 16. 向量层（百万级语义检索——provider 可插拔，M6 落地）

**职责边界**（不动 P5）：主链=图遍历；向量是**语义候选提示**——`kb_query use_semantic='vector'` 返回 `vector_hits` 仅作候选（永不穿透 tier_floor/不绕过图）；模型可见的警告里明确"候选提示"。

**存储立场**：SSOT=entry 数据；向量是 **build 侧缓存**（`<kit>/.vector-cache/`，mtime 失效重建；**不进包——P10**）。

**组件**（`engine/vector-store.ts` + `vector-retrieval.ts`，零依赖确定性）：

| 组件 | 说明 |
|---|---|
| `VectorStoreProvider` | 契约（upsert/search/count/save/load）——与 faiss/pgvector/weaviate 同形；生产换 provider 不改上层 |
| `hashEmbed` | 确定性词哈希嵌入（FNV-1a 桶累加 + L2 归一；dim 128/256 可配）——零依赖；换真实 embedFn 同形 |
| `BruteForceStore` | 线性扫描基线（=召回上限；对称基准用） |
| `IVFStore` | 近似检索：k-means-lite（mulberry32 确定性种子 + 固定迭代）质心 + nprobe 分片扫描 + 分片持久化（centroids.json + buckets/*.jsonl） |

**实测**（`scripts/bench-vector.mjs` 可重跑；合成数据，Node 24）：见 §16.1。

### 16.1 实测数字（`scripts/bench-vector.mjs` 可重跑；合成数据，Node 24，dim=128）

| 项 | 100k | 300k |
|---|---|---|
| embed（hashEmbed 全量） | 296ms | 1.35s |
| IVF 建库（sample 训练+分配） | **13.0s** | **68s** |
| IVF 搜索（nprobe=8） | 3.0ms | 2.5ms |
| LSH 建库（m=8 随机超平面） | **236ms** | ~0.7s |
| LSH 搜索（radius=1） | 28.6ms | ~40ms |
| BruteForce 搜索（5 万真值集） | 31.1ms（上限） | — |
| recall@10（5 万暴力真值口径） | IVF 0.65 / LSH 0.70 | — |

**provider auto 规则（基准驱动）**：`>50k → LSH`（建库秒级 vs 分钟级；召回相当——语义候选用途足够）；`≤50k → IVF`（搜索 3ms）。**诚实口径**：recall@10 以 5 万暴力子集为真值（全量暴力在 100k+ 为数十秒/查询，超出基准预算）；两者在子集口径下相当——优化的决定因素是**建库时间差 55-290x**，不是召回。

### 16.2 使用

- `kb_query({ kitDir, query, use_semantic: 'vector', vector_top_k })`——ARGS 直出（宿主模型可直接开）
- 首次查询自动建库（~秒级）；二次起 from_cache=true；`kit 更新（domain.yaml mtime）→ 自动重建`

### 16.3 百万级边界（诚实声明）

- 当前实现：**30 万级实测**（LSH 建库秒级——机器内存/时间预算内）；**100 万级**：faiss 适配通道（§16.4）就绪——部署机 `npm i faiss-node` 后 `provider='faiss'` 自动生效（`use_semantic='vector'` 零改动）。
- "百万级接入"的价值 = **接口已冻结 + 零依赖可跑 + 数字说话 + 一键切换真实后端**。

### 16.4 faiss 适配通道（触发器就绪 ✅）

| 组件 | 说明 |
|---|---|
| `engine/vector-store-faiss.ts` | `FaissClientLike` 窄契约（IndexFlatL2 同形：add/search/write）+ `FaissStore`（VectorStoreProvider 实现；L2 距离→score=1/(1+d)；save/load 经记录镜像，load 时自动重放索引） |
| `tryCreateFaissStore` | 动态探测 faiss-node（本环境缺失 → null） |
| 回退策略 | `provider='faiss'` 探测失败 → **自动回退 lsh**（meta 标注 `provider_fallback`；查询警告可见"回退:faiss-missing"） |
| auto 规则 | **≥500k → faiss（可用时）**；>50k → lsh；≤50k → ivf |
| 部署验证 | `scripts/verify-faiss.mjs` 探针（安装 faiss-node 后：add/search/最近邻冒烟 → AVAILABLE；本环境如实 SKIP） |

**测试**：MockFaissClient 契约（upsert→add / 距离→得分单调 / save-load 重放一致）——`tests/workflow/vector-store.mjs` §4（19/19 总）。**部署清单**：①`npm i faiss-node` ②`node scripts/verify-faiss.mjs` → AVAILABLE ③kb_query use_semantic='vector' 自动走 faiss（≥500k）。

