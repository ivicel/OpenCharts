import { describe, it, expect } from "vitest";
import { runSelfTest, SELFTEST_PARAMS } from "@/services/drill/build/selftest";
import { makeFixture } from "@/services/drill/build/fixture";
import { buildDataset } from "@/services/drill/build/buildDataset";
import { aggregateBars, type CanonicalBar } from "@/services/drill/build/aggregate";
import { buildVolumeTables, computeActiveWindows } from "@/services/drill/build/roll";
import { isRth, sessionDayOf } from "@/services/drill/time";

/**
 * The dataset builder is the part of the drill that decides whether a random
 * pick is a *valid* trade, so its invariants are asserted explicitly here and
 * echoed by `node scripts/drill/build-dataset.ts --selftest`.
 */
describe("drill dataset self-check", () => {
  const result = runSelfTest(42);
  for (const check of result.checks) {
    it(check.name, () => {
      expect(check.ok, check.detail).toBe(true);
    });
  }

  it("samples a meaningful number of scenarios", () => {
    expect(result.scenarioCount).toBeGreaterThan(900);
    expect(result.anchors).toBeGreaterThan(1_000);
  });
});

describe("5-minute aggregation", () => {
  const base = Date.UTC(2024, 7, 6, 14, 0, 0); // 10:00 ET

  function bar(minute: number, o: number, h: number, l: number, c: number, v: number): CanonicalBar {
    return { contract: "ESZ4", expiry: "2024-12-20", ts: base + minute * 60_000, o, h, l, c, v };
  }

  it("folds five 1-minute bars into one 5-minute bar", () => {
    const rows = [
      bar(0, 5_000, 5_001, 4_999, 5_000.5, 10),
      bar(1, 5_000.5, 5_002, 5_000, 5_001.5, 20),
      bar(2, 5_001.5, 5_003, 5_001, 5_002.5, 30),
      bar(3, 5_002.5, 5_002.75, 4_998, 4_999, 40),
      bar(4, 4_999, 5_000, 4_998.5, 4_999.5, 50),
    ];
    const { bars } = aggregateBars(rows);
    expect(bars).toHaveLength(1);
    const merged = bars[0]!;
    expect(merged.o).toBe(5_000);
    expect(merged.c).toBe(4_999.5);
    expect(merged.h).toBe(5_003);
    expect(merged.l).toBe(4_998);
    expect(merged.v).toBe(150);
    expect(merged.ts).toBe(base);
  });

  it("drops structurally impossible rows but keeps zero-range bars", () => {
    const { bars, dropped } = aggregateBars([
      bar(0, 5_000, 4_990, 5_010, 5_000, 1), // high < low
      bar(5, 5_000, 5_000, 5_000, 5_000, 3), // zero range, legal
    ]);
    expect(dropped.zeroRange).toBe(1);
    expect(bars).toHaveLength(1);
  });
});

describe("regular-hours filter", () => {
  it("keeps only 09:30–16:15 ET bars when session is RTH", () => {
    const result = buildDataset({
      bars: makeFixture(),
      params: { ...SELFTEST_PARAMS, session: "RTH" },
      dataSource: "FIXTURE",
    });

    expect(result.shards.length).toBeGreaterThan(0);
    for (const shard of result.shards) {
      expect(shard.t.every((ts) => isRth(ts))).toBe(true);
    }
    expect(result.report.dropped.offSession).toBeGreaterThan(0);
    expect(result.report.anchors).toBeGreaterThan(0);
  });
});

describe("roll rules", () => {
  const bars = makeFixture();
  const rows = bars.map((b) => ({
    contract: b.contract,
    expiry: b.expiry,
    day: sessionDayOf(b.ts),
    volume: b.v,
  }));
  const tables = buildVolumeTables(rows);
  const days = [...new Set(bars.map((b) => sessionDayOf(b.ts)))].sort();
  const roll = computeActiveWindows(tables, days);

  it("never has two contracts active on the same day", () => {
    const byDay = new Map<string, string>();
    for (const window of roll.windows) {
      for (const day of window.days) {
        expect(byDay.has(day)).toBe(false);
        byDay.set(day, window.contract);
      }
    }
  });

  it("rejects the ambiguous hand-off week", () => {
    const skipped = new Set(roll.skips.filter((s) => s.reason === "no-qualifying-contract").map((s) => s.day));
    expect(skipped.size).toBeGreaterThanOrEqual(3);
  });

  it("keeps windows inside the active share floor", () => {
    for (const window of roll.windows) {
      const expiry = window.expiry;
      expect(window.days.length).toBeGreaterThan(4);
      for (const day of window.days) {
        expect(day < expiry).toBe(true);
      }
    }
  });
});
