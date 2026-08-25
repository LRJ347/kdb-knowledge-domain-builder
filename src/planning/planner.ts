/**
 * KDB planning/planner：备料向导核心（kb_plan）。
 * 三层推导：结构映射（子域×知识单元覆盖矩阵）→ 源需求映射 → 数量模型 + 质量投影。
 * 领域无感：子域来自 manifest.boundary；知识单元类型为六类通用枚举。
 */
export interface DomainGoal {
  domain_id: string;
  domain: string;
  boundary: { includes: string[]; excludes?: string[] };
  target_tier_sa_ratio?: number; // 默认 0.6
}

export interface CoverageCell {
  subdomain: string;
  needs: string[]; // 六类知识单元子集
  books: { required: number; recommended: number };
  cases: number;
  data: number;
  expert: number;
}

export interface DRS {
  domain_id: string;
  confidence_target: 'high' | 'medium' | 'low';
  coverage_matrix: CoverageCell[];
  quantity: { books: number; cases: number; experts: number; data: number };
  quality_projection: {
    expected_tier_sa: number;
    expected_confidence: 'high' | 'medium' | 'low' | 'insufficient';
    risks: string[];
  };
}

/** 知识单元类型（六类通用）——结构映射用启发式（领域无关：仅依赖类型名与子域语义无关） */
const NEED_TYPES = ['term', 'concept', 'principle', 'framework', 'case', 'data'] as const;

/** 子域所需知识单元类型（领域无关默认：全类型；构建器不猜领域语义，此默认可被 manifest 覆盖） */
function needsForSubdomain(): string[] {
  return [...NEED_TYPES];
}

/** 数量模型（DESIGN §4.2：书≥max(5,2×子域)；案例≥2×子域；数据≥2×子域；专家≥1×子域） */
export function quantityFor(subdomains: string[]): CoverageCell[] {
  const n = Math.max(subdomains.length, 1);
  const booksRequired = Math.max(5, 2 * n);
  return subdomains.map((subdomain) => ({
    subdomain,
    needs: needsForSubdomain(),
    books: { required: 2, recommended: Math.ceil(booksRequired / n) },
    cases: 2,
    data: 2,
    expert: 1,
  }));
}

/** 质量投影：按数据量预测 tier 分布（保守模型：S 级≈可交叉覆盖单元；A 级≈单书+案例） */
export function projectQuality(bookCount: number, subdomainCount: number, caseCount: number): DRS['quality_projection'] {
  const n = Math.max(subdomainCount, 1);
  const multiBookOk = bookCount >= 2 * n; // 每子域 ≥2 本独立书 → S 级可行
  const singleBookOk = bookCount >= n;
  const saRatio = multiBookOk ? 0.68 : singleBookOk ? 0.52 : 0.4;
  const casesOk = caseCount >= 2 * n;

  const risks: string[] = [];
  if (bookCount < 5) risks.push(`书仅 ${bookCount} 本：预期 S+A≈${saRatio.toFixed(2)}，未达 high 置信（N≥5）`);
  if (!multiBookOk) risks.push('每子域独立书 <2 本：核心知识单元 MB≥2 可能不达标');
  if (!casesOk) risks.push(`案例 <${2 * n}：A 级占比预期下降（V-NEG 反例资源不足）`);

  const expected_confidence: DRS['quality_projection']['expected_confidence'] =
    bookCount >= 5 && multiBookOk ? 'high' : bookCount >= 3 ? 'medium' : 'insufficient';
  return { expected_tier_sa: Number(saRatio.toFixed(2)), expected_confidence, risks };
}

/** kb_plan 主入口：目标域声明 → DRS */
export function plan(goal: DomainGoal): DRS {
  const subdomains = goal.boundary.includes;
  const coverage = quantityFor(subdomains);
  const quantity = {
    books: Math.max(5, 2 * subdomains.length),
    cases: 2 * subdomains.length,
    experts: subdomains.length,
    data: 2 * subdomains.length,
  };
  return {
    domain_id: goal.domain_id,
    confidence_target: quantity.books >= 5 ? 'high' : 'medium',
    coverage_matrix: coverage,
    quantity,
    quality_projection: projectQuality(quantity.books, subdomains.length, quantity.cases),
  };
}
