/**
 * Volume-based front-month selection ("which contract was the tradeable one?").
 *
 * Rules, in order:
 *   1. For every Globex session day, the active contract is the one with the
 *      highest traded volume in the whole ES chain.
 *   2. It must also own at least `minActiveShare` of the chain's volume that day.
 *      This is what kills the roll week: while the front month decays, volume is
 *      split roughly 50/50, so *neither* contract qualifies.
 *   3. A day with no qualifying contract breaks the active window — a scenario is
 *      never allowed to straddle that day.
 *   4. Each window is then trimmed by `rollGuardSessions` sessions at both ends
 *      (the hand-off ramp) and by `expiryGuardDays` calendar days before expiry.
 */

import { addDays, dayDiff } from "../time.ts";

export interface RollOptions {
  minActiveShare: number;
  rollGuardSessions: number;
  expiryGuardDays: number;
  /** Calendar-day gap that ends a window (weekends are ~3 days; a data hole is bigger). */
  maxSessionDayGap: number;
  minSegmentSessions: number;
}

export const DEFAULT_ROLL_OPTIONS: RollOptions = {
  minActiveShare: 0.55,
  rollGuardSessions: 2,
  expiryGuardDays: 5,
  maxSessionDayGap: 4,
  minSegmentSessions: 5,
};

export interface ActiveWindow {
  contract: string;
  expiry: string;
  /** Trimmed, tradeable session days (inclusive). */
  days: string[];
  /** Untrimmed segment boundaries, kept for the build report. */
  segment: { from: string; to: string; sessions: number };
}

export interface RollSkip {
  day: string;
  reason: "no-qualifying-contract" | "segment-too-short";
  detail: string;
}

export interface RollReport {
  windows: ActiveWindow[];
  /** day → contract, before trimming (diagnostics + self-check). */
  activeByDay: Map<string, string>;
  /** day → chain-wide volume. */
  chainVolumeByDay: Map<string, number>;
  /** contract → day → volume. */
  volumeByContractDay: Map<string, Map<string, number>>;
  /** contract → expiry. */
  expiryByContract: Map<string, string>;
  skips: RollSkip[];
}

export interface ContractDayInput {
  contract: string;
  expiry: string;
  day: string;
  volume: number;
}

/** Build the per-contract / per-day volume tables used by the roll rules. */
export function buildVolumeTables(rows: ContractDayInput[]): {
  volumeByContractDay: Map<string, Map<string, number>>;
  chainVolumeByDay: Map<string, number>;
  expiryByContract: Map<string, string>;
} {
  const volumeByContractDay = new Map<string, Map<string, number>>();
  const chainVolumeByDay = new Map<string, number>();
  const expiryByContract = new Map<string, string>();

  for (const row of rows) {
    let days = volumeByContractDay.get(row.contract);
    if (!days) {
      days = new Map();
      volumeByContractDay.set(row.contract, days);
    }
    days.set(row.day, (days.get(row.day) ?? 0) + row.volume);
    chainVolumeByDay.set(row.day, (chainVolumeByDay.get(row.day) ?? 0) + row.volume);
    expiryByContract.set(row.contract, row.expiry);
  }

  return { volumeByContractDay, chainVolumeByDay, expiryByContract };
}

/** Pick the active contract for one day, or null when the day is ambiguous. */
function pickActive(
  day: string,
  volumeByContractDay: Map<string, Map<string, number>>,
  chainVolume: number,
  minActiveShare: number,
): string | null {
  if (chainVolume <= 0) return null;
  let bestContract: string | null = null;
  let bestVolume = -1;
  for (const [contract, days] of volumeByContractDay) {
    const volume = days.get(day) ?? 0;
    if (volume > bestVolume) {
      bestVolume = volume;
      bestContract = contract;
    }
  }
  if (!bestContract || bestVolume <= 0) return null;
  return bestVolume / chainVolume >= minActiveShare ? bestContract : null;
}

/**
 * Compute the tradeable windows. `sessionDays` must be every session day present
 * in the data (used to count trading days to expiry).
 */
export function computeActiveWindows(
  tables: ReturnType<typeof buildVolumeTables>,
  sessionDays: string[],
  options: RollOptions = DEFAULT_ROLL_OPTIONS,
): RollReport {
  const { volumeByContractDay, chainVolumeByDay, expiryByContract } = tables;
  const days = [...new Set(sessionDays)].sort();
  const activeByDay = new Map<string, string>();
  const skips: RollSkip[] = [];

  for (const day of days) {
    const chainVolume = chainVolumeByDay.get(day) ?? 0;
    const contract = pickActive(day, volumeByContractDay, chainVolume, options.minActiveShare);
    if (contract) activeByDay.set(day, contract);
    else {
      skips.push({
        day,
        reason: "no-qualifying-contract",
        detail: `chain volume ${chainVolume.toFixed(0)}, no contract ≥ ${(options.minActiveShare * 100).toFixed(0)}%`,
      });
    }
  }

  // Split the timeline into runs where the same contract owns every single day.
  const segments: { contract: string; days: string[] }[] = [];
  let current: { contract: string; days: string[] } | null = null;
  let previousDay: string | null = null;

  for (const day of days) {
    const contract = activeByDay.get(day) ?? null;
    const gap = previousDay ? dayDiff(previousDay, day) : 1;
    const broken =
      contract === null || !current || current.contract !== contract || gap > options.maxSessionDayGap;
    if (broken) {
      if (current) segments.push(current);
      current = contract ? { contract, days: [day] } : null;
    } else if (current) {
      current.days.push(day);
    }
    previousDay = day;
  }
  if (current) segments.push(current);

  const windows: ActiveWindow[] = [];
  for (const segment of segments) {
    const expiry = expiryByContract.get(segment.contract) ?? "";
    let trimmed = segment.days.slice();
    if (trimmed.length > options.rollGuardSessions * 2) {
      trimmed = trimmed.slice(options.rollGuardSessions, trimmed.length - options.rollGuardSessions);
    }
    if (expiry) {
      // Calendar-day guard: independent of how much data the dataset happens to
      // cover, so the final contract in a truncated file is handled correctly.
      trimmed = trimmed.filter((day) => dayDiff(day, expiry) >= options.expiryGuardDays);
    }
    if (trimmed.length < options.minSegmentSessions) {
      skips.push({
        day: segment.days[0] ?? "",
        reason: "segment-too-short",
        detail: `${segment.contract}: ${segment.days.length} → ${trimmed.length} sessions after guards`,
      });
      continue;
    }
    windows.push({
      contract: segment.contract,
      expiry,
      days: trimmed,
      segment: {
        from: segment.days[0] ?? "",
        to: segment.days[segment.days.length - 1] ?? "",
        sessions: segment.days.length,
      },
    });
  }

  windows.sort((a, b) => (a.days[0] ?? "").localeCompare(b.days[0] ?? ""));
  return { windows, activeByDay, chainVolumeByDay, volumeByContractDay, expiryByContract, skips };
}

/** Convenience: next quarterly ES expiry date (3rd Friday of Mar/Jun/Sep/Dec) after `from`. */
export function nextQuarterlyExpiry(from: string): string {
  const year = Number(from.slice(0, 4));
  const months = [3, 6, 9, 12];
  for (let offset = 0; offset <= 8; offset++) {
    const month = months[offset % 4] ?? 3;
    const y = year + Math.floor(offset / 4);
    const thirdFriday = nthWeekdayOfMonth(y, month, 5, 3);
    if (thirdFriday > from) return thirdFriday;
  }
  return `${year + 2}-01-01`;
}

/** `nth` occurrence (1-based) of `weekday` (0=Sun) in a month → "YYYY-MM-DD". */
export function nthWeekdayOfMonth(year: number, month: number, weekday: number, nth: number): string {
  const first = new Date(Date.UTC(year, month - 1, 1, 12));
  const shift = (weekday - first.getUTCDay() + 7) % 7;
  const day = 1 + shift + (nth - 1) * 7;
  return new Date(Date.UTC(year, month - 1, day, 12)).toISOString().slice(0, 10);
}

/** ES contract code for a given expiry: ESU5 = Sep 2025. */
export function contractCodeForExpiry(expiry: string, root = "ES"): string {
  const month = Number(expiry.slice(5, 7));
  const codes: Record<number, string> = { 3: "H", 6: "M", 9: "U", 12: "Z" };
  return `${root}${codes[month] ?? "Z"}${expiry.slice(3, 4)}`;
}

/** All quarterly expiries between two dates (inclusive of the first that is > from). */
export function quarterlyExpiries(from: string, to: string): string[] {
  const out: string[] = [];
  let cursor = nextQuarterlyExpiry(addDays(from, -1));
  let guard = 0;
  while (cursor <= to && guard < 64) {
    out.push(cursor);
    cursor = nextQuarterlyExpiry(cursor);
    guard += 1;
  }
  return out;
}
