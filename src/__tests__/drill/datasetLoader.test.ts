import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearDatasetCache,
  datasetUrl,
  loadManifest,
  loadShard,
} from "@/services/drill/dataset";
import type { DrillManifest, DrillShard } from "@/services/drill/types";

const manifest = {
  version: 1,
  dataset: "es5m",
  contracts: [{ contract: "ESZ4", shard: "ESZ4.json" }],
} as DrillManifest;

const shard = {
  contract: "ESZ4",
  expiry: "2024-12-20",
  barMs: 300_000,
  t: [],
  o: [],
  h: [],
  l: [],
  c: [],
  v: [],
  sessions: [],
  anchors: [],
} as DrillShard;

function mockFetch(body: unknown, status = 200) {
  const fetchMock = vi.fn().mockResolvedValue({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("drill dataset loader", () => {
  beforeEach(() => clearDatasetCache());

  afterEach(() => {
    clearDatasetCache();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("loads datasets through the ibkr API by default", () => {
    expect(datasetUrl("es5m", "manifest.json")).toBe("/api/drill/es5m/manifest.json");
  });

  it("honors a direct API gateway", () => {
    vi.stubEnv("VITE_API_URL", "https://gateway.example/");

    expect(datasetUrl("es5m", "ESZ4.json")).toBe(
      "https://gateway.example/api/drill/es5m/ESZ4.json",
    );
  });

  it("fetches and validates a manifest", async () => {
    const fetchMock = mockFetch(manifest);

    await expect(loadManifest("es5m")).resolves.toBe(manifest);
    expect(fetchMock).toHaveBeenCalledWith("/api/drill/es5m/manifest.json");
  });

  it("fetches and validates a contract shard", async () => {
    const fetchMock = mockFetch(shard);

    await expect(loadShard("ESZ4", "es5m")).resolves.toBe(shard);
    expect(fetchMock).toHaveBeenCalledWith("/api/drill/es5m/ESZ4.json");
  });

  it("surfaces a backend configuration error without falling back", async () => {
    const fetchMock = mockFetch({ error: "drill data directory is unavailable" }, 503);

    await expect(loadManifest("es5m")).rejects.toThrow(/ibkr.*DRILL_DATA_ROOT/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
