/**
 * KDB storage/kit-reader：domain-kit 只读访问（B3：tools/workflow 不经本层不触碰文件系统）。
 * 读包不写包（P1）；提供 entries（含 sandbox 子目录）/edges/ledger/index/domain.yaml 的加载。
 */
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import type { Entry } from '../contracts/entry-contract.js';
import type { Claim } from '../contracts/claim-contract.js';
import type { Edge } from '../engine/graph-builder.js';
import type { KeywordIndex } from '../engine/index-builder.js';

export interface KitData {
  entries: Entry[];
  sandboxIds: Set<string>;
  edges: Edge[];
  claims: Claim[];
  keywordIndex: KeywordIndex;
  domainYaml: Record<string, unknown>;
}

async function readJson(p: string): Promise<unknown> { return JSON.parse(await readFile(p, 'utf-8')); }

async function readJsonRels<T = unknown>(p: string): Promise<T[]> {
  try {
    return (await readFile(p, 'utf-8')).trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as T);
  } catch { return []; }
}

export async function readKit(kitDir: string): Promise<KitData> {
  const entries: Entry[] = [];
  const sandboxIds = new Set<string>();
  const walk = async (dir: string, isSandbox: boolean) => {
    for (const name of await readdir(dir, { withFileTypes: true })) {
      if (name.isDirectory()) await walk(path.join(dir, name.name), isSandbox || name.name === 'sandbox');
      else if (name.name.endsWith('.json')) {
        const e = await readJson(path.join(dir, name.name)) as Entry;
        entries.push(e);
        if (isSandbox) sandboxIds.add(e.id);
      }
    }
  };
  await walk(path.join(kitDir, 'entries'), false);

  const edges = (await Promise.all(['uses', 'references', 'evidence', 'belongs_to', 'contradicts', 'supersedes']
    .map((t) => readJsonRels(path.join(kitDir, 'graph', 'edges', `${t}.jsonl`)))))
    .flat() as Edge[];
  const claims = await readJsonRels<Claim>(path.join(kitDir, 'ledger', 'claims.jsonl'));
  const keywordIndex = await readJson(path.join(kitDir, 'index', 'keyword.json')) as KeywordIndex;
  const domainYaml = await readJson(path.join(kitDir, 'domain.yaml')) as Record<string, unknown>;
  return { entries, sandboxIds, edges, claims, keywordIndex, domainYaml };
}
