/**
 * KDB migrations/index：schema 迁移注册表（M1 空框架——迁移是 first-class 能力，M2 填充）。
 * 规则：schema_version → 迁移函数；迁移必须 bump schema_version；旧包读时按需迁移。
 */
export type MigrationFn = (kit: Record<string, unknown>) => Record<string, unknown>;

const migrations = new Map<string, MigrationFn>();

export function registerMigration(fromVersion: string, fn: MigrationFn): void {
  migrations.set(fromVersion, fn);
}

export function migrateKit(kit: Record<string, unknown>, fromVersion: string, toVersion: string): Record<string, unknown> {
  let cur = kit;
  let v = fromVersion;
  let guard = 0;
  while (v !== toVersion && guard++ < 20) {
    const fn = migrations.get(v);
    if (!fn) throw new Error(`no migration path ${v} → ${toVersion}`);
    cur = fn(cur);
    v = nextVersion(v);
  }
  return cur;
}

function nextVersion(v: string): string {
  const [maj, min] = v.split('.').map(Number);
  return `${maj ?? 0}.${(min ?? 0) + 1}.0`;
}
