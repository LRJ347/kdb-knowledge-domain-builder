# QUALITY_REPORT — <domain_id> v<knowledge_version>

> 由 kb_build step 11 生成；字段与 domain.yaml.quality_gates 一一对应（机器可读版在 domain.yaml，本文件为人读版）。
> 生成时间：<build_time> ｜ 验证协议：verification_version=<v>（EVALUATION_PROTOCOL.md）

## 八项质量门禁

| # | KPI | 值 | 合格线 | 状态 |
|---|---|---|---|---|
| 1 | 溯源率 traceability_rate | <v> | 1.0 | ✅/❌ |
| 2 | S+A 占比 tier_sa_ratio | <v> | ≥ 0.6 | ✅/❌ |
| 3 | 验证通过率 verification_pass_rate | <v> | 1.0 | ✅/❌ |
| 4 | 冲突显式率 conflict_explicit_rate | <v> | 1.0 | ✅/❌ |
| 5 | 覆盖率 coverage_rate（boundary.includes 逐项 ≥1 条 S/A） | <v> | 1.0 | ✅/❌ |
| 6 | 悬挂率 dangling_rate | <v> | 0.0 | ✅/❌ |
| 7 | 多源支持率 claim_multi_support_rate | <v> | ≥ 0.7 | ✅/❌ |
| 8 | 图健康 graph_health（孤岛率/断链/环） | <v> | 全 0 | ✅/❌ |

**总判定：PASSED / CONDITIONAL / FAILED**（<若 CONDITIONAL，列出未决项与影响>）

## 域统计

- 条目总数：<n>（term/concept/principle/framework/case/data = <a>/<b>/<c>/<d>/<e>/<f>）
- tier 分布：S=<s> A=<a> B=<b> C=<c> U=<u>（sandbox 内 U=<su>）
- claim 总数：<n>（verified=<v> rejected=<r>）
- 冲突：<n>（pending=<p> resolved=<r> accepted=<a> stale=<s>）
- 图谱：节点 <n> 边 <m>（六类分布 <…>）

## 覆盖矩阵（boundary.includes 逐项）

| 子域 | 条目数 | S/A 支撑 | 覆盖率 |
|---|---|---|---|
| <subdomain-1> | <n> | <m> | ✅/❌ |

## 已知风险（CONDITIONAL 时必填）

- <各未决项：补什么数据/验证哪个 claim/人工裁决哪些冲突>

## 人类可读的复审建议

- 复审到期：<next_review_due>
- 优先补料：<kb_plan 的 gap 建议摘要>
- 建议人工裁决：<conflicts 列表>
