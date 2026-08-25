/**
 * KDB storage/registry：域目录服务（kg-registry.json 读写）。
 * 职责：仅目录索引（路径/构建时间/builder_version/**不缓存 domain.yaml 内容**——domain.yaml=唯一真相源，§5.7）。
 * 路径参数化（P0：消除硬编码绝对路径）——registryDir 显式传入或环境变量 KB_REGISTRY_DIR。
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';

export interface RegistryDomain {
  domain_id: string;
  kit_path: string;
  knowledge_version: string;
  builder_version: string;
  last_build_at: string;
}

export interface Registry {
  domains: RegistryDomain[];
}

/** registry 目录解析：explicit > env > 默认（项目惯例 registry/） */
export function resolveRegistryDir(explicit?: string, env: NodeJS.ProcessEnv = process.env): string {
  return explicit ?? env.KB_REGISTRY_DIR ?? path.resolve(process.cwd(), 'registry');
}

export async function readRegistry(registryDir: string): Promise<Registry> {
  try {
    const raw = await readFile(path.join(registryDir, 'kb-registry.json'), 'utf-8');
    return JSON.parse(raw) as Registry;
  } catch {
    return { domains: [] };
  }
}

export async function writeRegistry(registryDir: string, registry: Registry): Promise<void> {
  await mkdir(registryDir, { recursive: true });
  await writeFile(path.join(registryDir, 'kb-registry.json'), JSON.stringify(registry, null, 2), 'utf-8');
}

export async function upsertDomain(registryDir: string, domain: RegistryDomain): Promise<Registry> {
  const registry = await readRegistry(registryDir);
  const idx = registry.domains.findIndex((d) => d.domain_id === domain.domain_id);
  if (idx >= 0) registry.domains[idx] = domain; else registry.domains.push(domain);
  await writeRegistry(registryDir, registry);
  return registry;
}
