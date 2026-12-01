/**
 * Pure scenario construction (no fetching, no React) shared by the browser
 * sampler and the offline dataset self-check.
 */

import type { DrillBar, DrillScenario, DrillShard } from "./types.ts";
import { shardBar } from "./types.ts";
import type { Rng } from "./rng.ts";

export interface ScenarioOptions {
  contextBars: number;
  forwardBars: number;
}

/** Uniformly pick an anchor bar from the shard's pre-computed whitelist. */
export function pickAnchorIndex(
  shard: DrillShard,
  rng: Rng,
): { index: number; sessionIndex: number } | null {
  let total = 0;
  for (const [, first, last] of shard.anchors) total += Math.max(0, last - first + 1);
  if (total <= 0) return null;
  let draw = rng.int(total);
  for (let i = 0; i < shard.anchors.length; i++) {
    const entry = shard.anchors[i];
    if (!entry) continue;
    const [sessionIndex, first, last] = entry;
    const size = Math.max(0, last - first + 1);
    if (draw < size) return { index: first + draw, sessionIndex };
    draw -= size;
  }
  return null;
}

/** Resolve which session a shard-global bar index belongs to. */
export function sessionIndexOfBar(shard: DrillShard, index: number): number {
  let lo = 0;
  let hi = shard.sessions.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const session = shard.sessions[mid];
    if (!session) break;
    if (index < session.s) hi = mid - 1;
    else if (index >= session.s + session.n) lo = mid + 1;
    else return mid;
  }
  return -1;
}

/** Slice context + anchor + hidden future out of a shard. */
export function scenarioFromAnchor(
  shard: DrillShard,
  anchorIndex: number,
  opts: ScenarioOptions,
): DrillScenario | null {
  const start = anchorIndex - opts.contextBars;
  const end = anchorIndex + opts.forwardBars;
  if (start < 0 || end >= shard.t.length) return null;

  const bars: DrillBar[] = [];
  for (let i = start; i <= end; i++) bars.push(shardBar(shard, i));

  const sessionIndex = sessionIndexOfBar(shard, anchorIndex);
  const sessionDay = shard.sessions[sessionIndex]?.d ?? "";
  if (!sessionDay) return null;

  return {
    contract: shard.contract,
    expiry: shard.expiry,
    sessionDay,
    bars,
    anchor: opts.contextBars,
    forwardBars: opts.forwardBars,
  };
}
