/**
 * KDB adapters/extractor-registry：提取器注册表（领域适配层，manifest 驱动）。
 * M1：空注册表 + 类型（领域无感 P11：领域差异在此挂载，engine 不感知）。
 */
import type { SourceKind, Extractor } from '../engine/index.js';

export interface ExtractorRegistration {
  kind: SourceKind;
  perspective: string[];
  extractor: Extractor;
}

export class ExtractorRegistry {
  private regs: ExtractorRegistration[] = [];
  register(reg: ExtractorRegistration): void { this.regs.push(reg); }
  list(): ExtractorRegistration[] { return [...this.regs]; }
  forKind(kind: SourceKind): ExtractorRegistration | undefined { return this.regs.find((r) => r.kind === kind); }
}
