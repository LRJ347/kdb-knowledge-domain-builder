/**
 * KDB migrations/utils/schema-migrator：通用迁移框架签名（读包 → 转换 → 写包 → bump schema_version）。
 * M1：框架签名 + 骨架；具体迁移函数由 migrations/index.ts 注册（M2 填充）。
 */
export interface SchemaMigrator {
  read(): Promise<Record<string, unknown>>;
  transform(kit: Record<string, unknown>): Record<string, unknown>;
  write(kit: Record<string, unknown>): Promise<void>;
  bump(kit: Record<string, unknown>, toVersion: string): Record<string, unknown>;
}
