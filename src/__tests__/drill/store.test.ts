import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { DrillManifest, DrillShard } from "@/services/drill/types";
import { clearDatasetCache } from "@/services/drill/dataset";
import { useDrillStore } from "@/services/drill/store";
import { drillSubmitOrder } from "@/services/drill/router";

/**
 * End-to-end store test: backend account creation → selected shard fetch →
 * `begin()` → bar stepping → entry fill. `fetch` is stubbed with the shipped
 * fixture dataset and simulation account response.
 */
const files = import.meta.glob<{ default: unknown }>("../../../public/drill/es5m/*.json", {
  eager: true,
});

function readJson<T>(name: string): T {
  for (const [path, module] of Object.entries(files)) {
    if (path.endsWith(`/${name}`)) return module.default as T;
  }
  throw new Error(`dataset file not found: ${name}`);
}

const manifest = readJson<DrillManifest>("manifest.json");

describe("drill store", () => {
  beforeEach(() => {
    clearDatasetCache();
    useDrillStore.getState().reset();
    vi.stubGlobal("fetch", async (url: string) => {
      if (url.endsWith("/sim/accounts")) {
        const firstContract = manifest.contracts[0]!;
        const shard = readJson<DrillShard>(firstContract.shard);
        const [, anchorIndex] = shard.anchors[0]!;
        return {
          ok: true,
          status: 201,
          json: async () => ({
            id: "sim-test",
            dataset: "es5m",
            contract: firstContract.contract,
            seed: 42,
            anchorIndex,
            sessionDay: shard.sessions[0]!.d,
            dataSource: manifest.dataSource,
          }),
        } as unknown as Response;
      }
      const name = url.split("/").pop() ?? "";
      const body = name === "manifest.json" ? manifest : readJson<DrillShard>(name);
      return {
        ok: true,
        status: 200,
        json: async () => body,
      } as unknown as Response;
    });
  });

  afterEach(() => {
    useDrillStore.getState().reset();
    vi.unstubAllGlobals();
  });

  it("starts a scenario from the dataset", async () => {
    await useDrillStore.getState().start(42);
    const state = useDrillStore.getState();

    expect(state.error).toBeNull();
    expect(state.session.status).toBe("active");
    expect(state.session.scenario).not.toBeNull();
    expect(state.session.cursor).toBe(state.session.scenario!.anchor);
    expect(manifest.contracts.map((c) => c.contract)).toContain(state.session.scenario!.contract);
  });

  it("reveals exactly one bar per step", async () => {
    await useDrillStore.getState().start(7);
    const before = useDrillStore.getState().session.cursor;
    useDrillStore.getState().next();
    const after = useDrillStore.getState().session.cursor;
    expect(after).toBe(before + 1);
  });

  it("fills a queued entry at the next bar's open plus one tick", async () => {
    await useDrillStore.getState().start(11);
    const session = useDrillStore.getState().session;
    const scenario = session.scenario!;
    const nextBar = scenario.bars[session.cursor + 1]!;

    expect(useDrillStore.getState().submitEntry({ side: "BUY", quantity: 1 })).toBe(true);
    useDrillStore.getState().next();

    const trade = useDrillStore.getState().session.trade;
    expect(trade).not.toBeNull();
    expect(trade!.entryPrice).toBeCloseTo(nextBar.o + 0.25, 5);
    expect(trade!.quantity).toBe(1);
  });

  it("refuses to start when the dataset cannot be fetched", async () => {
    vi.stubGlobal("fetch", async () => ({ ok: false, status: 404, json: async () => null }) as unknown as Response);
    clearDatasetCache();
    await useDrillStore.getState().start(1);
    const state = useDrillStore.getState();
    expect(state.session.status).toBe("idle");
    expect(state.error).toMatch(/404|数据集/);
  });

  it("only trains on the IBKR micro contracts", async () => {
    await useDrillStore.getState().start(3, "BTCUSD");
    const state = useDrillStore.getState();
    expect(state.session.status).toBe("idle");
    expect(state.error).toMatch(/MES \/ MNQ/);
  });

  it("trades the session symbol and rejects orders on another symbol", async () => {
    await useDrillStore.getState().start(5, "MES");
    expect(useDrillStore.getState().session.symbol).toBe("MES");
    expect(() => drillSubmitOrder({ symbol: "MNQ", side: "BUY", type: "MARKET", quantity: 1 })).toThrow(/MES/);
  });
});
