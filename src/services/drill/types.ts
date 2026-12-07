/**
 * Shared types for the ES 5-minute drill (random-replay trainer).
 *
 * The same shapes are used by the offline dataset builder
 * (`src/services/drill/build/*`, run from `scripts/drill/*`) and by the
 * browser runtime (`dataset.ts` / `store.ts` / `mirror.ts`), so the
 * builder output is validated against exactly one contract.
 */

/** One OHLCV bar. `t` is the bar's left edge in UTC milliseconds. */
export interface DrillBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

/** Per-session metadata inside a contract shard. */
export interface DrillSessionMeta {
  /** Globex trading day (ET calendar date the session settles on). */
  d: string;
  /** Index of the session's first bar inside the shard. */
  s: number;
  /** Number of bars in the session. */
  n: number;
  /** RTH window as [first, last] bar indices relative to `s`, or null. */
  rth: [number, number] | null;
}

/**
 * One contract's tradeable window, stored as a columnar JSON shard.
 *
 * `anchors` is the "valid scenario" whitelist: every entry is
 * `[sessionIndex, firstAnchorBarIndex, lastAnchorBarIndex]` in shard-global bar
 * indices. Sampling uniformly inside those ranges is guaranteed to satisfy every
 * roll/liquidity/forward-window rule enforced at build time — that is what makes
 * a random pick a *valid* trade.
 */
export interface DrillShard {
  contract: string;
  expiry: string;
  barMs: number;
  t: number[];
  o: number[];
  h: number[];
  l: number[];
  c: number[];
  v: number[];
  sessions: DrillSessionMeta[];
  anchors: [number, number, number][];
}

export interface DrillContractInfo {
  contract: string;
  expiry: string;
  /** First / last session day of the traded window (after roll + expiry guards). */
  activeStart: string;
  activeEnd: string;
  sessions: number;
  bars: number;
  anchors: number;
  /** Relative file name of the shard, e.g. "ESZ4.json". */
  shard: string;
}

/** Tunables that were used to build a dataset (also used by the runtime HUD). */
export interface DrillBuildParams {
  /** Bars of visible history before the anchor. */
  contextBars: number;
  /** Bars that may be revealed after the anchor before the drill times out. */
  forwardBars: number;
  /** Minimum share of the whole ES chain's daily volume for a contract to count as active. */
  minActiveShare: number;
  /** Sessions trimmed from each end of an active window (roll hand-off). */
  rollGuardSessions: number;
  /** Calendar days trimmed before a contract's expiry (≈ 3 sessions). */
  expiryGuardDays: number;
  /** Minimum sessions a tradeable window must keep after the guards. */
  minSegmentSessions: number;
  /** Which bars may be used as anchors. */
  anchorSession: "RTH" | "ETH";
  /**
   * Which bars are written into the shards. `"RTH"` keeps only 09:30–16:15 ET
   * (US cash session); `"ALL"` keeps the whole Globex session.
   */
  session?: "RTH" | "ALL";
  /** Minimum bars in a session for the session to be trusted. */
  minSessionBars: number;
  /** Maximum number of missing 5-minute slots tolerated inside a session. */
  maxGapBars: number;
  /** Absolute volume floor for an anchor bar (contracts). */
  minBarVolume: number;
  /** Anchor bar volume floor as a share of the same time-of-day median. */
  minBarVolumeShare: number;
  /** Structural sanity bound for a single bar's range (index points). */
  maxBarRange: number;
  /** Calendar-day gap that splits a contract's sessions into separate runs. */
  maxSessionDayGap: number;
}

export interface DrillManifest {
  version: 1;
  symbol: string;
  dataset: string;
  timeframe: "5m";
  barMs: number;
  timezone: string;
  /** Provenance — the UI warns loudly when this is not a real vendor source. */
  dataSource: "IBKR" | "DATABENTO" | "OTHER" | "FIXTURE";
  generatedAt: string;
  spec: {
    tickSize: number;
    contractSize: number;
    tickValue: number;
    currency: string;
  };
  coverage: {
    from: string;
    to: string;
    bars: number;
    sessions: number;
  };
  params: DrillBuildParams;
  contracts: DrillContractInfo[];
}

/** A fully materialised training scenario (context + hidden future). */
export interface DrillScenario {
  contract: string;
  expiry: string;
  sessionDay: string;
  /** Context bars, then the anchor, then the hidden future bars. */
  bars: DrillBar[];
  /** Index of the anchor bar inside `bars` (last visible bar at start). */
  anchor: number;
  /** Maximum number of bars that may be revealed after the anchor. */
  forwardBars: number;
}

export type DrillOutcome = "tp" | "sl" | "manual" | "timeout" | "none";

/** One finished training run, persisted to localStorage. */
export interface DrillResult {
  id: string;
  seed: number;
  contract: string;
  expiry: string;
  sessionDay: string;
  /** Real (unobfuscated) timestamps for review. */
  anchorTs: number;
  entryTs: number | null;
  exitTs: number | null;
  side: "LONG" | "SHORT" | null;
  quantity: number;
  entryPrice: number | null;
  exitPrice: number | null;
  /** Price points × contract multiplier, before commission. */
  grossPnl: number;
  commission: number;
  netPnl: number;
  barsHeld: number;
  /** Maximum favourable / adverse excursion in index points while the trade was open. */
  mfePoints: number;
  maePoints: number;
  outcome: DrillOutcome;
  finishedAt: string;
}

export interface DrillHistoryEntry extends DrillResult {
  /** True when the scenario came from a dataset flagged as not-for-training. */
  synthetic: boolean;
}

export type DrillSessionStatus = "idle" | "active" | "finished";

/** One fill on the training account, drawn as a marker on the chart. */
export interface DrillTradeEvent {
  id: string;
  type: "entry";
  timestamp: string;
  symbolName: string;
  side: "BUY" | "SELL";
  price: number;
  pnl: number | null;
}

/** The trainer's view of the server-side training account. */
export interface DrillSessionState {
  status: DrillSessionStatus;
  seed: number;
  symbol: string | null;
  scenario: DrillScenario | null;
  /** Index of the last revealed bar inside `scenario.bars`. */
  cursor: number;
  positionCount: number;
  /** Signed net quantity across all open positions (LONG +, SHORT −). */
  netQuantity: number;
  pendingOrderCount: number;
  tradeEvents: DrillTradeEvent[];
  /** Most recently closed trade, if any. */
  result: DrillResult | null;
}

export function idleDrillSession(): DrillSessionState {
  return {
    status: "idle",
    seed: 0,
    symbol: null,
    scenario: null,
    cursor: 0,
    positionCount: 0,
    netQuantity: 0,
    pendingOrderCount: 0,
    tradeEvents: [],
    result: null,
  };
}

export const DRILL_DEFAULTS = {
  tickSize: 0.25,
  contractSize: 50,
  tickValue: 12.5,
  barMs: 300_000,
  /** One bar = 1.5s of wall clock at 1× playback. */
  msPerBarAt1x: 1_500,
  /** Commission per contract per side (round turn = ×2). */
  commissionPerSide: 2.5,
} as const;

export function emptyBar(): DrillBar {
  return { t: 0, o: 0, h: 0, l: 0, c: 0, v: 0 };
}

export function barCount(shard: DrillShard): number {
  return shard.t.length;
}

/** Convert a columnar shard into an array of bars (used for slicing scenarios). */
export function shardBar(shard: DrillShard, index: number): DrillBar {
  return {
    t: shard.t[index] ?? 0,
    o: shard.o[index] ?? 0,
    h: shard.h[index] ?? 0,
    l: shard.l[index] ?? 0,
    c: shard.c[index] ?? 0,
    v: shard.v[index] ?? 0,
  };
}
