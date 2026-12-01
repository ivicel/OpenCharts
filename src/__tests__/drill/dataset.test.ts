import { describe, it, expect } from "vitest";
import type { DrillManifest, DrillShard } from "@/services/drill/types";

/**
 * Guards the fixture kept in `public/drill/es5m`: the builder self-check proves
 * the rules, this proves the committed fixture is the one those rules produced.
 * Runtime data is loaded from the companion ibkr API instead.
 *
 * Loaded through Vite's `import.meta.glob` so the test runs in the same module
 * graph (and with the same JSON handling) the browser uses.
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

describe("shipped drill dataset", () => {
  it("declares a version, a symbol spec and at least one contract", () => {
    expect(manifest.version).toBe(1);
    expect(manifest.timeframe).toBe("5m");
    expect(manifest.barMs).toBe(300_000);
    expect(manifest.spec.contractSize).toBe(50);
    expect(manifest.spec.tickSize).toBe(0.25);
    expect(manifest.contracts.length).toBeGreaterThan(0);
  });

  it("ships one shard per manifest entry, with consistent columns", () => {
    for (const contract of manifest.contracts) {
      const shard = readJson<DrillShard>(contract.shard);
      expect(shard.contract).toBe(contract.contract);
      expect(shard.t.length).toBe(contract.bars);
      for (const column of [shard.o, shard.h, shard.l, shard.c, shard.v]) {
        expect(column.length).toBe(shard.t.length);
      }
      expect(shard.anchors.length).toBeGreaterThan(0);
    }
  });

  it("keeps every anchor inside the shard and inside its forward window", () => {
    const { contextBars, forwardBars } = manifest.params;
    for (const contract of manifest.contracts) {
      const shard = readJson<DrillShard>(contract.shard);
      for (const [sessionIndex, first, last] of shard.anchors) {
        const session = shard.sessions[sessionIndex];
        expect(session).toBeDefined();
        expect(first).toBeGreaterThanOrEqual(session!.s);
        expect(last).toBeLessThan(session!.s + session!.n);
        expect(first).toBeLessThanOrEqual(last);
        // The sampler must be able to slice a full context + future window.
        expect(first - contextBars).toBeGreaterThanOrEqual(0);
        expect(last + forwardBars).toBeLessThan(shard.t.length);
      }
    }
  });

  it("has traded volume on every anchor and on every bar after it", () => {
    for (const contract of manifest.contracts) {
      const shard = readJson<DrillShard>(contract.shard);
      for (const [, first, last] of shard.anchors) {
        const end = Math.min(last + manifest.params.forwardBars, shard.t.length - 1);
        for (let i = first; i <= end; i++) {
          expect(shard.v[i], `${contract.contract} bar ${i}`).toBeGreaterThan(0);
        }
      }
    }
  });

  it("keeps sessions in ascending order and bars aligned to the 5-minute grid", () => {
    for (const contract of manifest.contracts) {
      const shard = readJson<DrillShard>(contract.shard);
      for (const [index, session] of shard.sessions.entries()) {
        if (index > 0) expect(session.d > shard.sessions[index - 1]!.d).toBe(true);
        expect(session.n).toBeGreaterThan(0);
      }
      for (const time of shard.t) {
        expect(time % 300_000).toBe(0);
      }
    }
  });

  it("is explicitly flagged when it is not real market data", () => {
    expect(["IBKR", "DATABENTO", "OTHER", "FIXTURE"]).toContain(manifest.dataSource);
  });
});
