/**
 * KDB adapters/verifier-registry：验证器注册表（V-REF/V-REAL/V-NEG/V-E2E 按域声明挂载资源）。
 * M1：空注册表（threshold_ref → EVALUATION_PROTOCOL，不复制阈值）。
 */
export type VerifierId = 'V-REF' | 'V-REAL' | 'V-NEG' | 'V-E2E' | 'V4-GATE';

export interface VerifierResource {
  id: VerifierId;
  /** 该验证器所需资源（真实案例集/反例集/端到端场景），由域 manifest 声明 */
  resources: Record<string, unknown>;
}

export class VerifierRegistry {
  private resources = new Map<VerifierId, VerifierResource>();
  declare(id: VerifierId, r: VerifierResource): void { this.resources.set(id, r); }
  get(id: VerifierId): VerifierResource | undefined { return this.resources.get(id); }
  /** 缺资源 → PARTIALLY-VERIFIED 降级信号 */
  missing(): VerifierId[] {
    return (['V-REAL', 'V-NEG', 'V-E2E'] as VerifierId[]).filter((id) => !this.resources.has(id));
  }
}
