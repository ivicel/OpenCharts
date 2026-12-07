/**
 * Drill dataset loader.
 *
 * The ibkr service hosts one manifest per dataset (written by
 * `node scripts/drill/build-dataset.ts`). The browser only reads the manifest;
 * bars are revealed one at a time by the server-side simulator (`simClient.ts`),
 * so bars that are still in the future never leave the backend.
 */

import type { DrillManifest } from "./types.ts";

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

const manifestCache = new Map<string, Promise<DrillManifest>>();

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

/** Test/dev helper — drops every cached manifest. */
export function clearDatasetCache(): void {
  manifestCache.clear();
}
