/**
 * Dataset self-check.
 *
 * This is the executable form of the promise "a random pick is always a valid
 * trade": it builds the dataset from the synthetic fixture, then samples
 * scenarios the same way the trainer does and asserts every invariant.
 *
 * It is framework-free so two runners can share it:
 *   - `node scripts/drill/build-dataset.ts --selftest`
 *   - the vitest suite (one test per check)
 */

import type { DrillBuildParams, DrillScenario, DrillShard } from "../types.ts";
import { createRng, type Rng } from "../rng.ts";
import { pickAnchorIndex, scenarioFromAnchor } from "../scenario.ts";
import { validateScenario } from "../validate.ts";
import { dayDiff, sessionDayOf } from "../time.ts";
import { buildDataset, type DatasetBuildResult } from "./buildDataset.ts";
import { makeFixture, tradingDays } from "./fixture.ts";

export interface SelfTestCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface SelfTestResult {
  checks: SelfTestCheck[];
  scenarioCount: number;
  contracts: string[];
  anchors: number;
}

export const SELFTEST_PARAMS: DrillBuildParams = {
  contextBars: 300,
  forwardBars: 120,
  minActiveShare: 0.55,
  rollGuardSessions: 2,
  expiryGuardDays: 5,
  minSegmentSessions: 5,
  anchorSession: "RTH",
  minSessionBars: 60,
  maxGapBars: 1,
  minBarVolume: 25,
  minBarVolumeShare: 0.2,
  maxBarRange: 150,
  maxSessionDayGap: 4,
};

export const SELFTEST_SAMPLES = 1_000;
export const SELFTEST_SEED = 20_260_101;

function allSessionDays(shards: DrillShard[]): Set<string> {
  const days = new Set<string>();
  for (const shard of shards) for (const session of shard.sessions) days.add(session.d);
  return days;
}

/** Recompute per-contract / chain daily volume straight from the fixture. */
function volumeTables(bars: { contract: string; ts: number; v: number }[]): {
  chain: Map<string, number>;
  perContract: Map<string, Map<string, number>>;
} {
  const chain = new Map<string, number>();
  const perContract = new Map<string, Map<string, number>>();
  for (const bar of bars) {
    const day = sessionDayOf(bar.ts);
    chain.set(day, (chain.get(day) ?? 0) + bar.v);
    let days = perContract.get(bar.contract);
    if (!days) {
      days = new Map();
      perContract.set(bar.contract, days);
    }
    days.set(day, (days.get(day) ?? 0) + bar.v);
  }
  return { chain, perContract };
}

function sampleScenarios(
  built: DatasetBuildResult,
  params: DrillBuildParams,
  count: number,
  seed: number,
): { scenarios: DrillScenario[]; failures: string[] } {
  const rng: Rng = createRng(seed);
  const scenarios: DrillScenario[] = [];
  const failures: string[] = [];
  if (built.shards.length === 0) return { scenarios, failures: ["no shards"] };

  for (let i = 0; i < count; i++) {
    const shard = rng.pick(built.shards);
    const anchor = pickAnchorIndex(shard, rng);
    if (!anchor) {
      failures.push(`${shard.contract}: no anchor`);
      continue;
    }
    const scenario = scenarioFromAnchor(shard, anchor.index, {
      contextBars: params.contextBars,
      forwardBars: params.forwardBars,
    });
    if (!scenario) {
      failures.push(`${shard.contract}@${anchor.index}: scenario slice failed`);
      continue;
    }
    scenarios.push(scenario);
  }
  return { scenarios, failures };
}

export function runSelfTest(seed: number = SELFTEST_SEED): SelfTestResult {
  const params = SELFTEST_PARAMS;
  const fixture = makeFixture({ seed });
  const built = buildDataset({ bars: fixture, params, dataSource: "FIXTURE" });
  const checks: SelfTestCheck[] = [];
  const push = (name: string, ok: boolean, detail: string): void => {
    checks.push({ name, ok, detail });
  };

  push(
    "dataset-built",
    built.shards.length >= 2 && built.report.anchors > 0,
    `${built.shards.length} contracts, ${built.report.anchors} anchors, ${built.report.outputBars} bars`,
  );

  // Windows must never overlap: exactly one contract is tradeable at a time.
  const seen = new Map<string, string>();
  let overlap = "";
  for (const shard of built.shards) {
    for (const session of shard.sessions) {
      const other = seen.get(session.d);
      if (other && other !== shard.contract) overlap ||= `${session.d}: ${other} & ${shard.contract}`;
      seen.set(session.d, shard.contract);
    }
  }
  push("windows-do-not-overlap", overlap === "", overlap || "ok");

  // The ambiguous roll days must be excluded on both sides.
  const { chain, perContract } = volumeTables(fixture);
  let thinDay = "";
  for (const shard of built.shards) {
    for (const session of shard.sessions) {
      const total = chain.get(session.d) ?? 0;
      const mine = perContract.get(shard.contract)?.get(session.d) ?? 0;
      const share = total > 0 ? mine / total : 0;
      if (share < params.minActiveShare) thinDay ||= `${session.d} ${shard.contract} share=${share.toFixed(2)}`;
    }
  }
  push("active-share-floor", thinDay === "", thinDay || `every session ≥ ${params.minActiveShare}`);

  // No session may sit inside the expiry guard.
  const days = allSessionDays(built.shards);
  let nearExpiry = "";
  for (const shard of built.shards) {
    for (const session of shard.sessions) {
      const toExpiry = dayDiff(session.d, shard.expiry);
      if (toExpiry < params.expiryGuardDays) nearExpiry ||= `${session.d} → ${shard.expiry} (${toExpiry}d)`;
    }
  }
  push("expiry-guard", nearExpiry === "", nearExpiry || `≥ ${params.expiryGuardDays} days before expiry`);

  // Sabotaged sessions from the fixture must be gone.
  const fixtureDays = tradingDays("2024-08-05", "2024-12-31");
  const partialDay = fixtureDays[0] ?? "";
  const holeDay = fixtureDays[7] ?? "";
  const halfDay = fixtureDays[9] ?? "";
  push(
    "partial-first-session-excluded",
    !days.has(partialDay) && partialDay !== "",
    days.has(partialDay) ? `${partialDay} leaked into the dataset` : `${partialDay} excluded`,
  );
  push(
    "data-hole-session-excluded",
    !days.has(holeDay),
    days.has(holeDay) ? `${holeDay} leaked into the dataset` : `${holeDay} excluded`,
  );
  push(
    "half-day-session-excluded",
    !days.has(halfDay),
    days.has(halfDay) ? `${halfDay} leaked into the dataset` : `${halfDay} excluded`,
  );

  // Scenario-level invariants, sampled through the runtime code path.
  const sampled = sampleScenarios(built, params, SELFTEST_SAMPLES, seed + 1);
  const structural: string[] = [];
  let zeroVolume = "";
  let thinAnchor = 0;
  let minAnchorVolume = Number.POSITIVE_INFINITY;
  let maxForward = 0;

  for (const scenario of sampled.scenarios) {
    const validation = validateScenario(scenario);
    if (!validation.ok) {
      structural.push(
        `${scenario.contract}@${scenario.sessionDay}: ${validation.issues.map((i) => i.code).join(",")}`,
      );
    }
    const future = scenario.bars.slice(scenario.anchor + 1);
    maxForward = Math.max(maxForward, future.length);
    for (const bar of future) if (bar.v <= 0) zeroVolume ||= `${scenario.contract}@${scenario.sessionDay}`;
    const anchorBar = scenario.bars[scenario.anchor];
    if (anchorBar) {
      minAnchorVolume = Math.min(minAnchorVolume, anchorBar.v);
      if (anchorBar.v < params.minBarVolume) thinAnchor += 1;
    }
  }

  push(
    "scenarios-valid",
    structural.length === 0 && sampled.failures.length === 0,
    `${sampled.scenarios.length} sampled, ${structural.length} invalid, ${sampled.failures.length} slice failures${
      structural[0] ? ` — first: ${structural[0]}` : ""
    }`,
  );
  push("forward-window-traded", zeroVolume === "", zeroVolume || "no zero-volume bar after the anchor");
  push("anchor-volume-floor", thinAnchor === 0, `${thinAnchor} anchors below ${params.minBarVolume} contracts`);
  push(
    "forward-length",
    maxForward === params.forwardBars && sampled.scenarios.length > 0,
    `max future bars per scenario = ${maxForward} (expected ${params.forwardBars})`,
  );

  // Context must be complete in every sampled scenario.
  const badContext = sampled.scenarios.filter((s) => s.anchor !== params.contextBars).length;
  push("context-complete", badContext === 0, `${badContext} scenarios with a short context`);

  push(
    "contract-identity",
    sampled.scenarios.every((s) => s.bars.every((bar) => Number.isFinite(bar.o) && bar.o > 0)),
    "all sampled bars carry a finite price",
  );

  return {
    checks,
    scenarioCount: sampled.scenarios.length,
    contracts: built.shards.map((s) => s.contract),
    anchors: built.report.anchors,
  };
}
