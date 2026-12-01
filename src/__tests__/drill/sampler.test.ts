import { describe, it, expect } from "vitest";
import { pickAnchorIndex, scenarioFromAnchor } from "@/services/drill/scenario";
import { createRng } from "@/services/drill/rng";
import { validateScenario } from "@/services/drill/validate";
import { buildDataset } from "@/services/drill/build/buildDataset";
import { makeFixture } from "@/services/drill/build/fixture";
import { SELFTEST_PARAMS } from "@/services/drill/build/selftest";

describe("scenario sampling", () => {
  const built = buildDataset({
    bars: makeFixture({ seed: 7 }),
    params: SELFTEST_PARAMS,
    dataSource: "FIXTURE",
  });

  it("is deterministic for a given seed", () => {
    const shard = built.shards[0]!;
    const a = pickAnchorIndex(shard, createRng(1234));
    const b = pickAnchorIndex(shard, createRng(1234));
    expect(a).toEqual(b);
    expect(a).not.toBeNull();
  });

  it("only samples anchors from the pre-computed whitelist", () => {
    const shard = built.shards[1]!;
    const rng = createRng(99);
    for (let i = 0; i < 200; i++) {
      const anchor = pickAnchorIndex(shard, rng)!;
      const inSomeRange = shard.anchors.some(
        ([, first, last]) => anchor.index >= first && anchor.index <= last,
      );
      expect(inSomeRange).toBe(true);
    }
  });

  it("produces scenarios that pass runtime validation", () => {
    const rng = createRng(2024);
    let checked = 0;
    for (const shard of built.shards) {
      for (let i = 0; i < 60; i++) {
        const anchor = pickAnchorIndex(shard, rng);
        if (!anchor) continue;
        const scenario = scenarioFromAnchor(shard, anchor.index, {
          contextBars: SELFTEST_PARAMS.contextBars,
          forwardBars: SELFTEST_PARAMS.forwardBars,
        });
        expect(scenario).not.toBeNull();
        if (!scenario) continue;
        const validation = validateScenario(scenario);
        expect(validation.ok, validation.issues.map((issue) => `${issue.code}:${issue.detail}`).join("; ")).toBe(true);
        checked += 1;
      }
    }
    expect(checked).toBeGreaterThan(100);
  });

  it("keeps the visible anchor at the end of the context window", () => {
    const shard = built.shards[0]!;
    const anchor = pickAnchorIndex(shard, createRng(5))!;
    const scenario = scenarioFromAnchor(shard, anchor.index, { contextBars: 300, forwardBars: 120 })!;
    expect(scenario.anchor).toBe(300);
    expect(scenario.bars).toHaveLength(421);
    expect(scenario.bars[300]?.t).toBe(shard.t[anchor.index]);
  });

  it("refuses slices that would run past the shard", () => {
    const shard = built.shards[0]!;
    expect(scenarioFromAnchor(shard, 5, { contextBars: 300, forwardBars: 120 })).toBeNull();
    expect(scenarioFromAnchor(shard, shard.t.length - 2, { contextBars: 10, forwardBars: 120 })).toBeNull();
  });
});
