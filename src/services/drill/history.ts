/**
 * Drill history persistence (localStorage) and aggregate statistics.
 *
 * History is deliberately local and small: this is a training log, not an
 * account ledger. It is capped so a long training habit can't bloat storage.
 */

import { minutesOfDayET } from "./time.ts";
import type { DrillHistoryEntry, DrillResult } from "./types.ts";

const HISTORY_KEY = "oc_drill_history";
const MAX_ENTRIES = 500;

function isEntry(value: unknown): value is DrillHistoryEntry {
  const entry = value as DrillHistoryEntry | null;
  return !!entry && typeof entry.id === "string" && typeof entry.netPnl === "number";
}

export function loadHistory(): DrillHistoryEntry[] {
  try {
    const raw = localStorage.getItem(HISTORY_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isEntry);
  } catch {
    return [];
  }
}

export function recordResult(result: DrillResult, synthetic: boolean): DrillHistoryEntry[] {
  const entry: DrillHistoryEntry = { ...result, synthetic };
  const next = [entry, ...loadHistory()].slice(0, MAX_ENTRIES);
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(next));
  } catch {
    // Storage full / disabled: training still works, the log just won't persist.
  }
  return next;
}

export function clearHistory(): DrillHistoryEntry[] {
  try {
    localStorage.removeItem(HISTORY_KEY);
  } catch {
    /* ignore */
  }
  return [];
}

/** Anchor keys for the most recent N entries, so the sampler can avoid repeats. */
export function recentAnchorKeys(entries: DrillHistoryEntry[], count = 30): string[] {
  return entries.slice(0, count).map((entry) => `${entry.contract}:${entry.anchorTs}`);
}

export interface DrillStats {
  trades: number;
  wins: number;
  losses: number;
  scratches: number;
  winRate: number;
  netPnl: number;
  grossPnl: number;
  commission: number;
  avgWin: number;
  avgLoss: number;
  profitFactor: number;
  expectancy: number;
  avgMfePoints: number;
  avgMaePoints: number;
  avgBarsHeld: number;
  byHour: { hour: number; trades: number; netPnl: number }[];
}

/** Aggregate a history list into the numbers the stats panel shows. */
export function computeStats(entries: DrillHistoryEntry[]): DrillStats {
  const traded = entries.filter((entry) => entry.side !== null);
  const wins = traded.filter((entry) => entry.netPnl > 0);
  const losses = traded.filter((entry) => entry.netPnl < 0);
  const grossWin = wins.reduce((sum, entry) => sum + entry.netPnl, 0);
  const grossLoss = Math.abs(losses.reduce((sum, entry) => sum + entry.netPnl, 0));
  const netPnl = traded.reduce((sum, entry) => sum + entry.netPnl, 0);

  const buckets = new Map<number, { trades: number; netPnl: number }>();
  for (const entry of traded) {
    const hour = Math.floor(minutesOfDayET(entry.anchorTs) / 60);
    const bucket = buckets.get(hour) ?? { trades: 0, netPnl: 0 };
    bucket.trades += 1;
    bucket.netPnl += entry.netPnl;
    buckets.set(hour, bucket);
  }

  const count = traded.length;
  return {
    trades: count,
    wins: wins.length,
    losses: losses.length,
    scratches: count - wins.length - losses.length,
    winRate: count > 0 ? wins.length / count : 0,
    netPnl,
    grossPnl: traded.reduce((sum, entry) => sum + entry.grossPnl, 0),
    commission: traded.reduce((sum, entry) => sum + entry.commission, 0),
    avgWin: wins.length > 0 ? grossWin / wins.length : 0,
    avgLoss: losses.length > 0 ? -grossLoss / losses.length : 0,
    profitFactor: grossLoss > 0 ? grossWin / grossLoss : grossWin > 0 ? Number.POSITIVE_INFINITY : 0,
    expectancy: count > 0 ? netPnl / count : 0,
    avgMfePoints: count > 0 ? traded.reduce((sum, e) => sum + e.mfePoints, 0) / count : 0,
    avgMaePoints: count > 0 ? traded.reduce((sum, e) => sum + e.maePoints, 0) / count : 0,
    avgBarsHeld: count > 0 ? traded.reduce((sum, e) => sum + e.barsHeld, 0) / count : 0,
    byHour: [...buckets.entries()]
      .map(([hour, value]) => ({ hour, ...value }))
      .sort((a, b) => a.hour - b.hour),
  };
}
