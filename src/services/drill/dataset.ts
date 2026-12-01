/**
 * Drill dataset loader.
 *
 * The dataset is hosted by the `ibkr` service and written by
 * `node scripts/drill/build-dataset.ts`: one manifest plus one columnar shard
 * per contract. Only the shard for the contract being trained on is fetched,
 * so a scenario can never mix two contracts.
 */

import type { DrillManifest, DrillShard } from "./types.ts";

export interface SimAccountSelection {
  id: string;
  dataset: string;
  contract: string;
  seed: number;
  anchorIndex: number;
  sessionDay: string;
  dataSource: string;
}

function appBaseUrl(): string {
  const base = import.meta.env?.BASE_URL ?? "/";
  return base.endsWith("/") ? base.slice(0, -1) : base;
}

export function apiBaseUrl(): string {
  const gateway = import.meta.env?.VITE_API_URL?.trim();
  if (gateway) return `${gateway.replace(/\/$/, "")}/api`;
  return `${appBaseUrl()}/api`;
}

export function datasetUrl(dataset: string, file: string): string {
  return `${apiBaseUrl()}/drill/${encodeURIComponent(dataset)}/${encodeURIComponent(file)}`;
}

/** Dataset directory name the ibkr service uses for a root symbol, e.g. MES → mes5m. */
export function datasetForSymbol(symbol: string): string {
  return `${symbol.toLowerCase()}5m`;
}

export async function createSimAccount(dataset: string, seed?: number): Promise<SimAccountSelection> {
  const response = await fetch(`${apiBaseUrl()}/sim/accounts`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ dataset, ...(seed == null ? {} : { seed }) }),
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => null);
    throw new Error(payload?.message ?? `无法创建 IBKR 训练账户 (HTTP ${response.status})`);
  }
  return response.json() as Promise<SimAccountSelection>;
}

const manifestCache = new Map<string, Promise<DrillManifest>>();
const shardCache = new Map<string, Promise<DrillShard>>();

function assertManifest(value: unknown, url: string): DrillManifest {
  const manifest = value as DrillManifest | null;
  if (!manifest || manifest.version !== 1 || !Array.isArray(manifest.contracts)) {
    throw new Error(`数据集 manifest 无效: ${url}`);
  }
  if (manifest.contracts.length === 0) {
    throw new Error(`数据集没有任何合约: ${url}（先运行 node scripts/drill/build-dataset.ts）`);
  }
  return manifest;
}

function assertShard(value: unknown, url: string): DrillShard {
  const shard = value as DrillShard | null;
  if (!shard || !Array.isArray(shard.t) || !Array.isArray(shard.o)) {
    throw new Error(`合约分片无效: ${url}`);
  }
  const n = shard.t.length;
  const lengths = [shard.o.length, shard.h.length, shard.l.length, shard.c.length, shard.v.length];
  if (lengths.some((length) => length !== n)) {
    throw new Error(`合约分片列长度不一致: ${url}`);
  }
  if (!Array.isArray(shard.anchors)) throw new Error(`合约分片缺少锚点白名单: ${url}`);
  return shard;
}

export function loadManifest(dataset: string): Promise<DrillManifest> {
  const cached = manifestCache.get(dataset);
  if (cached) return cached;
  const url = datasetUrl(dataset, "manifest.json");
  const pending = fetch(url)
    .then(async (response) => {
      if (!response.ok) {
        throw new Error(
          `无法加载训练数据集 ${url} (HTTP ${response.status})。请确认 ibkr 已启动，且 DRILL_DATA_ROOT 指向包含 ${dataset} 的目录。`,
        );
      }
      return assertManifest(await response.json(), url);
    })
    .catch((error: unknown) => {
      manifestCache.delete(dataset);
      throw error;
    });
  manifestCache.set(dataset, pending);
  return pending;
}

export function loadShard(contract: string, dataset: string): Promise<DrillShard> {
  const key = `${dataset}/${contract}`;
  const cached = shardCache.get(key);
  if (cached) return cached;
  const url = datasetUrl(dataset, `${contract}.json`);
  const pending = fetch(url)
    .then(async (response) => {
      if (!response.ok) {
        throw new Error(
          `无法加载合约分片 ${url} (HTTP ${response.status})。请确认 ibkr 的数据集包含 ${contract}。`,
        );
      }
      return assertShard(await response.json(), url);
    })
    .catch((error: unknown) => {
      shardCache.delete(key);
      throw error;
    });
  shardCache.set(key, pending);
  return pending;
}

/** Test/dev helper — drops every cached manifest and shard. */
export function clearDatasetCache(): void {
  manifestCache.clear();
  shardCache.clear();
}
