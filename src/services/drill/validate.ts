/**
 * Runtime scenario validation.
 *
 * The dataset builder already guarantees these invariants, but the trainer runs
 * them again before every scenario so a corrupt/stale dataset can never leak
 * look-ahead data or an invalid (thin, rolled, gapped) trade into practice.
 */

import { BAR_MS, dayDiff, floorBar, sessionDayOf } from "./time.ts";
import type { DrillScenario } from "./types.ts";

export interface ScenarioIssue {
  code:
    | "missing-metadata"
    | "empty"
    | "anchor-out-of-range"
    | "no-future"
    | "wrong-forward-length"
    | "time-order"
    | "bar-misaligned"
    | "session-gap-too-large"
    | "zero-volume"
    | "bad-ohlc";
  detail: string;
}

export interface ScenarioValidation {
  ok: boolean;
  issues: ScenarioIssue[];
}

/** Validate a materialised scenario (context + anchor + hidden future). */
export function validateScenario(
  scenario: DrillScenario,
  opts: { maxSessionDayGap?: number; barMs?: number } = {},
): ScenarioValidation {
  const barMs = opts.barMs ?? BAR_MS;
  const maxSessionDayGap = opts.maxSessionDayGap ?? 4;
  const issues: ScenarioIssue[] = [];
  const add = (code: ScenarioIssue["code"], detail: string): void => {
    issues.push({ code, detail });
  };

  if (!scenario.contract || !scenario.expiry || !scenario.sessionDay) {
    add("missing-metadata", `contract=${scenario.contract} expiry=${scenario.expiry} day=${scenario.sessionDay}`);
  }
  const bars = scenario.bars;
  if (bars.length === 0) {
    add("empty", "scenario has no bars");
    return { ok: false, issues };
  }
  if (scenario.anchor < 0 || scenario.anchor >= bars.length) {
    add("anchor-out-of-range", `anchor=${scenario.anchor} of ${bars.length}`);
    return { ok: false, issues };
  }
  const future = bars.length - 1 - scenario.anchor;
  if (future <= 0) add("no-future", "the anchor is the last bar — nothing to reveal");
  if (future !== scenario.forwardBars) {
    add("wrong-forward-length", `forward=${future} expected=${scenario.forwardBars}`);
  }

  for (let i = 0; i < bars.length; i++) {
    const bar = bars[i]!;
    if (!Number.isFinite(bar.t) || floorBar(bar.t, barMs) !== bar.t) {
      add("bar-misaligned", `bar ${i} t=${bar.t}`);
    }
    if (!(bar.h >= Math.max(bar.o, bar.c)) || !(bar.l <= Math.min(bar.o, bar.c)) || !(bar.h > bar.l)) {
      add("bad-ohlc", `bar ${i} o=${bar.o} h=${bar.h} l=${bar.l} c=${bar.c}`);
    }
    // Context bars may be quiet overnight prints; the anchor and every bar the
    // trader can be filled on must be a real traded bar.
    if (i >= scenario.anchor && !(bar.v > 0)) add("zero-volume", `bar ${i} v=${bar.v}`);
    const prev = bars[i - 1];
    if (!prev) continue;
    if (!(bar.t > prev.t)) add("time-order", `bar ${i} t=${bar.t} <= prev ${prev.t}`);
    const step = bar.t - prev.t;
    if (step === barMs) continue;
    if (step < barMs || step % barMs !== 0) {
      add("bar-misaligned", `bar ${i} step=${step}ms`);
      continue;
    }
    const gapDays = dayDiff(sessionDayOf(prev.t), sessionDayOf(bar.t));
    if (gapDays > maxSessionDayGap) {
      add("session-gap-too-large", `bars ${i - 1}→${i} gap=${gapDays} days`);
    }
  }

  return { ok: issues.length === 0, issues };
}
