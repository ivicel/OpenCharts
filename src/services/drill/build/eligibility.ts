/**
 * Per-contract shard builder: session validation, liquidity checks and the
 * anchor whitelist.
 *
 * The output is deliberately "pre-filtered": the runtime never has to reason
 * about rolls, expiries, holidays or thin bars. It samples an anchor from
 * `shard.anchors` and the resulting scenario is valid by construction.
 */

import type {
  DrillBar,
  DrillBuildParams,
  DrillSessionMeta,
  DrillShard,
} from "../types.ts";
import type { CanonicalBar } from "./aggregate.ts";
import {
  BAR_MS,
  dayDiff,
  inMaintenanceBreak,
  isRth,
  minutesOfDayET,
  sessionDayOf,
} from "../time.ts";

export interface ShardBuildOptions extends DrillBuildParams {
  barMs?: number;
}

export interface ShardBuildStats {
  contract: string;
  sessions: number;
  bars: number;
  anchors: number;
  firstDay: string;
  lastDay: string;
  /** Bars dropped because they were structurally impossible / off-grid. */
  droppedBars: number;
  sessionsRejected: string[];
}

export interface ShardBuildResult {
  shard: DrillShard;
  stats: ShardBuildStats;
}

interface SessionGroup {
  day: string;
  bars: CanonicalBar[];
}

function toDrillBar(bar: CanonicalBar): DrillBar {
  return { t: bar.ts, o: bar.o, h: bar.h, l: bar.l, c: bar.c, v: bar.v };
}

/** Group canonical bars by Globex session day, dropping maintenance-break rows. */
export function groupSessions(bars: CanonicalBar[]): { groups: SessionGroup[]; dropped: number } {
  const map = new Map<string, CanonicalBar[]>();
  let dropped = 0;
  for (const bar of bars) {
    if (inMaintenanceBreak(bar.ts)) {
      dropped += 1;
      continue;
    }
    const day = sessionDayOf(bar.ts);
    const list = map.get(day);
    if (list) list.push(bar);
    else map.set(day, [bar]);
  }
  const groups = [...map.entries()]
    .map(([day, list]) => ({ day, bars: list.sort((a, b) => a.ts - b.ts) }))
    .sort((a, b) => a.day.localeCompare(b.day));
  return { groups, dropped };
}

interface SessionCheck {
  ok: boolean;
  reason?: string;
  missingSlots: number;
  hasOpen: boolean;
  hasClose: boolean;
}

/** A session is trustworthy only when it covers the full RTH and has no holes. */
export function checkSession(group: SessionGroup, opts: ShardBuildOptions): SessionCheck {
  const barMs = opts.barMs ?? BAR_MS;
  const first = group.bars[0];
  const last = group.bars[group.bars.length - 1];
  if (!first || !last) return { ok: false, reason: "empty", missingSlots: 0, hasOpen: false, hasClose: false };
  const expected = Math.floor((last.ts - first.ts) / barMs) + 1;
  const missingSlots = Math.max(0, expected - group.bars.length);
  const hasOpen = group.bars.some((b) => {
    const m = minutesOfDayET(b.ts);
    return m >= 570 && m < 575;
  });
  const hasClose = group.bars.some((b) => minutesOfDayET(b.ts) >= 965);
  if (group.bars.length < opts.minSessionBars) {
    return { ok: false, reason: "too-few-bars", missingSlots, hasOpen, hasClose };
  }
  if (missingSlots > opts.maxGapBars) {
    return { ok: false, reason: "data-hole", missingSlots, hasOpen, hasClose };
  }
  if (!hasOpen) return { ok: false, reason: "no-rth-open", missingSlots, hasOpen, hasClose };
  if (!hasClose) return { ok: false, reason: "no-rth-close", missingSlots, hasOpen, hasClose };
  return { ok: true, missingSlots, hasOpen, hasClose };
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 0 ? ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2 : (sorted[mid] ?? 0);
}

/**
 * Build one contract's shard. Returns null when the contract has no usable
 * window (too few sessions, or not enough bars for context + forward).
 */
export function buildContractShard(
  contract: string,
  expiry: string,
  bars: CanonicalBar[],
  days: Set<string>,
  opts: ShardBuildOptions,
): ShardBuildResult | null {
  const barMs = opts.barMs ?? BAR_MS;
  const inWindow = bars.filter((b) => days.has(sessionDayOf(b.ts)));
  const { groups, dropped } = groupSessions(inWindow);

  const valid: SessionGroup[] = [];
  const rejected: string[] = [];
  for (const group of groups) {
    const check = checkSession(group, opts);
    if (check.ok) valid.push(group);
    else rejected.push(`${group.day}:${check.reason ?? "unknown"}`);
  }
  if (valid.length === 0) return null;

  // Per-contract liquidity baseline: median volume for each minute-of-day.
  const byMinute = new Map<number, number[]>();
  for (const group of valid) {
    for (const bar of group.bars) {
      if (bar.v <= 0) continue;
      const m = minutesOfDayET(bar.ts);
      const list = byMinute.get(m);
      if (list) list.push(bar.v);
      else byMinute.set(m, [bar.v]);
    }
  }
  const medianByMinute = new Map<number, number>();
  for (const [m, values] of byMinute) medianByMinute.set(m, median(values));

  // Flatten to the shard's columnar layout and remember session boundaries.
  const sessionMeta: DrillSessionMeta[] = [];
  const drills: DrillBar[] = [];
  const structuralOk: boolean[] = [];
  for (const group of valid) {
    const start = drills.length;
    let rthFirst = -1;
    let rthLast = -1;
    for (const bar of group.bars) {
      const drill = toDrillBar(bar);
      drills.push(drill);
      const local = drills.length - 1 - start;
      if (isRth(drill.t)) {
        if (rthFirst < 0) rthFirst = local;
        rthLast = local;
      }
      structuralOk.push(
        drill.h >= Math.max(drill.o, drill.c) &&
          drill.l <= Math.min(drill.o, drill.c) &&
          drill.h - drill.l <= opts.maxBarRange &&
          drill.h > drill.l,
      );
    }
    sessionMeta.push({
      d: group.day,
      s: start,
      n: drills.length - start,
      rth: rthFirst >= 0 ? [rthFirst, rthLast] : null,
    });
  }

  // Runs: consecutive sessions with no calendar gap bigger than the tolerance.
  const runOf = new Array<number>(sessionMeta.length).fill(0);
  const runBounds: { start: number; end: number }[] = [];
  let runIndex = -1;
  let prevDay: string | null = null;
  for (let i = 0; i < sessionMeta.length; i++) {
    const session = sessionMeta[i]!;
    if (prevDay === null || dayDiff(prevDay, session.d) > opts.maxSessionDayGap) {
      runIndex += 1;
      runBounds.push({ start: session.s, end: session.s + session.n - 1 });
    } else {
      const bound = runBounds[runIndex];
      if (bound) bound.end = session.s + session.n - 1;
    }
    runOf[i] = runIndex;
    prevDay = session.d;
  }

  // Prefix sums: zero-volume bars, so the forward-window check is O(1).
  const zeroPrefix = new Int32Array(drills.length + 1);
  for (let i = 0; i < drills.length; i++) {
    zeroPrefix[i + 1] = (zeroPrefix[i] ?? 0) + ((drills[i]?.v ?? 0) <= 0 ? 1 : 0);
  }

  const anchors: [number, number, number][] = [];
  let anchorCount = 0;
  for (let si = 0; si < sessionMeta.length; si++) {
    const session = sessionMeta[si]!;
    const bound = runBounds[runOf[si] ?? 0];
    if (!bound) continue;
    let rangeStart: number | null = null;
    let rangeEnd = -1;
    const flush = (): void => {
      if (rangeStart !== null && rangeEnd >= rangeStart) {
        anchors.push([si, rangeStart, rangeEnd]);
        anchorCount += rangeEnd - rangeStart + 1;
      }
      rangeStart = null;
    };
    for (let local = 0; local < session.n; local++) {
      const global = session.s + local;
      const bar = drills[global];
      if (!bar) continue;
      const eligible = isAnchorEligible(bar, global, bound, {
        opts,
        structuralOk,
        zeroPrefix,
        medianByMinute,
      });
      if (!eligible) {
        flush();
        continue;
      }
      if (rangeStart === null) rangeStart = global;
      rangeEnd = global;
    }
    flush();
  }

  if (anchorCount === 0) return null;

  const shard: DrillShard = {
    contract,
    expiry,
    barMs,
    t: drills.map((b) => b.t),
    o: drills.map((b) => b.o),
    h: drills.map((b) => b.h),
    l: drills.map((b) => b.l),
    c: drills.map((b) => b.c),
    v: drills.map((b) => b.v),
    sessions: sessionMeta,
    anchors,
  };

  return {
    shard,
    stats: {
      contract,
      sessions: sessionMeta.length,
      bars: drills.length,
      anchors: anchorCount,
      firstDay: sessionMeta[0]?.d ?? "",
      lastDay: sessionMeta[sessionMeta.length - 1]?.d ?? "",
      droppedBars: dropped,
      sessionsRejected: rejected,
    },
  };
}

interface AnchorContext {
  opts: ShardBuildOptions;
  structuralOk: boolean[];
  zeroPrefix: Int32Array;
  medianByMinute: Map<number, number>;
}

function isAnchorEligible(
  bar: DrillBar,
  global: number,
  bound: { start: number; end: number },
  ctx: AnchorContext,
): boolean {
  const { opts } = ctx;
  if (opts.anchorSession === "RTH" && !isRth(bar.t)) return false;
  if (!ctx.structuralOk[global]) return false;
  if (bar.v <= 0) return false;
  const floor = Math.max(
    opts.minBarVolume,
    opts.minBarVolumeShare * (ctx.medianByMinute.get(minutesOfDayET(bar.t)) ?? 0),
  );
  if (bar.v < floor) return false;
  if (global - opts.contextBars < bound.start) return false;
  if (global + opts.forwardBars > bound.end) return false;
  const zeroInFuture = (ctx.zeroPrefix[global + opts.forwardBars + 1] ?? 0) - (ctx.zeroPrefix[global + 1] ?? 0);
  return zeroInFuture === 0;
}
