/**
 * KDB planning/gap-analyzer：缺口分析（kb_assess）。
 * 输入：已有 domain-pack sources + DRS → 逐项 gap 清单 + KPI 风险映射 + 补料优先级。
 */
import type { DRS } from './planner.js';

export interface SourceInventory {
  books: number;
  cases: number;
  experts: number;
  data: number;
  /** 每子域独立书覆盖（简化：按 source meta.role 或配置） */
  perSubdomainBooks?: Record<string, number>;
}

export interface GapItem {
  what: string;
  gap: string;
  impact: string; // 导致哪项 KPI 风险
  priority: 1 | 2 | 3;
}

export interface AssessResult {
  domain_id: string;
  gaps: GapItem[];
  projected_quality: { expected_tier_sa: number; status_risk: 'PASSED' | 'CONDITIONAL' | 'FAILED' };
}

export function assess(drs: DRS, inventory: SourceInventory): AssessResult {
  const gaps: GapItem[] = [];
  const subdomainCount = drs.coverage_matrix.length;

  if (inventory.books < drs.quantity.books) {
    gaps.push({
      what: '书籍', gap: `有 ${inventory.books} / 需 ${drs.quantity.books}`,
      impact: 'tier_sa_ratio 不达标风险（S+A < 0.6）', priority: 1,
    });
  }
  if (inventory.cases < drs.quantity.cases) {
    gaps.push({
      what: '案例', gap: `有 ${inventory.cases} / 需 ${drs.quantity.cases}`,
      impact: 'V-NEG 资源不足 → claim_multi_support_rate 下降', priority: 2,
    });
  }
  if (inventory.data < drs.quantity.data) {
    gaps.push({
      what: '数据', gap: `有 ${inventory.data} / 需 ${drs.quantity.data}`,
      impact: 'evidence 边缺失 + freshness 基线不足', priority: 3,
    });
  }
  // 每子域独立书检查
  for (const cell of drs.coverage_matrix) {
    const have = inventory.perSubdomainBooks?.[cell.subdomain] ?? 0;
    if (have < cell.books.required) {
      gaps.push({
        what: `子域「${cell.subdomain}」独立书`, gap: `有 ${have} / 需 ${cell.books.required}`,
        impact: `该子域核心单元 MB≥2 不达标 → S 级缺失`, priority: 1,
      });
    }
  }

  const booksOk = inventory.books >= drs.quantity.books;
  const projected = booksOk
    ? { expected_tier_sa: drs.quality_projection.expected_tier_sa, status_risk: 'PASSED' as const }
    : { expected_tier_sa: Math.min(drs.quality_projection.expected_tier_sa, 0.54), status_risk: 'CONDITIONAL' as const };

  gaps.sort((a, b) => a.priority - b.priority);
  return { domain_id: drs.domain_id, gaps, projected_quality: projected };
}
