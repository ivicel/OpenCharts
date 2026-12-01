/**
 * Deterministic synthetic ES fixture used by the builder self-check and tests.
 *
 * It deliberately reproduces every pathology the real pipeline must survive:
 *   - a volume roll between quarterly contracts (front month decays, next ramps),
 *   - a thin overnight session, so liquidity floors have something to filter,
 *   - a session with a data hole,
 *   - a half-day session (no RTH close),
 *   - a zero-volume bar inside RTH.
 *
 * `manifest.dataSource` is set to "FIXTURE" for datasets built from this data,
 * and the UI refuses to present it as real market history.
 */

import type { CanonicalBar } from "./aggregate.ts";
import { createRng } from "../rng.ts";
import { BAR_MS, addDays, dayOfWeek, etToUtc, isRth, minutesOfDayET } from "../time.ts";

export interface FixtureContract {
  contract: string;
  expiry: string;
}

export interface FixtureOptions {
  seed?: number;
  startDay?: string;
  endDay?: string;
  /** Bars per full session (23h Globex session = 276 five-minute bars). */
  barsPerSession?: number;
  contracts?: FixtureContract[];
  /** Session offsets (relative to the first weekday) that get sabotaged. */
  holeSessionOffset?: number;
  halfDaySessionOffset?: number;
  zeroVolumeSessionOffset?: number;
}

export const FIXTURE_CONTRACTS: FixtureContract[] = [
  { contract: "ESU4", expiry: "2024-09-20" },
  { contract: "ESZ4", expiry: "2024-12-20" },
  { contract: "ESH5", expiry: "2025-03-21" },
];

const FULL_SESSION_BARS = 276;
const SESSION_OPEN_MIN = 18 * 60;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Session volume share of the nearest expiry, as a function of days-to-expiry. */
export function frontShare(daysToExpiry: number): number {
  return clamp(0.15 + (daysToExpiry - 2) * 0.045, 0.15, 0.92);
}

export function tradingDays(startDay: string, endDay: string): string[] {
  const out: string[] = [];
  let day = startDay;
  let guard = 0;
  while (day <= endDay && guard < 5_000) {
    const dow = dayOfWeek(day);
    if (dow !== 0 && dow !== 6) out.push(day);
    day = addDays(day, 1);
    guard += 1;
  }
  return out;
}

function roundTick(price: number): number {
  return Math.round(price * 4) / 4;
}

/** U-shaped intraday volume weights: heavy open/close, thin overnight. */
function barWeights(count: number): number[] {
  const weights: number[] = [];
  for (let i = 0; i < count; i++) {
    const minutes = (SESSION_OPEN_MIN + i * 5) % 1_440;
    const rth = minutes >= 570 && minutes < 975;
    if (!rth) {
      weights.push(0.18);
      continue;
    }
    const toOpen = minutes - 570;
    const toClose = 975 - minutes;
    weights.push(
      1 + 3.2 * Math.exp(-((toOpen / 18) ** 2)) + 2.2 * Math.exp(-((toClose / 18) ** 2)),
    );
  }
  const total = weights.reduce((sum, w) => sum + w, 0);
  return weights.map((w) => w / total);
}

export function makeFixture(options: FixtureOptions = {}): CanonicalBar[] {
  const rng = createRng(options.seed ?? 20_260_101);
  const startDay = options.startDay ?? "2024-08-05";
  const endDay = options.endDay ?? "2024-12-31";
  const contracts = (options.contracts ?? FIXTURE_CONTRACTS).slice().sort((a, b) => a.expiry.localeCompare(b.expiry));
  const barsPerSession = options.barsPerSession ?? FULL_SESSION_BARS;
  const holeAt = options.holeSessionOffset ?? 7;
  const halfDayAt = options.halfDaySessionOffset ?? 9;
  const zeroVolumeAt = options.zeroVolumeSessionOffset ?? 11;

  const days = tradingDays(startDay, endDay);
  const weights = barWeights(barsPerSession);
  const levels = new Map<string, number>();
  contracts.forEach((c, index) => levels.set(c.contract, 5_180 + index * 2.5));

  const out: CanonicalBar[] = [];

  days.forEach((day, sessionIndex) => {
    const near = contracts.find((c) => c.expiry >= day);
    if (!near) return;
    const nearIndex = contracts.indexOf(near);
    const next = contracts[nearIndex + 1];
    const daysToExpiry = Math.round(
      (Date.parse(`${near.expiry}T12:00:00Z`) - Date.parse(`${day}T12:00:00Z`)) / 86_400_000,
    );
    const share = frontShare(daysToExpiry);
    const chainVolume = 900_000 + Math.round(rng.next() * 400_000);
    const volumes = new Map<string, number>([[near.contract, chainVolume * share]]);
    if (next) volumes.set(next.contract, chainVolume * (1 - share));

    // A partial first session is realistic for a dataset that starts mid-day.
    const isPartialFirst = sessionIndex === 0;
    const isHalfDay = sessionIndex === halfDayAt;
    const isHole = sessionIndex === holeAt;
    const isZeroVolume = sessionIndex === zeroVolumeAt;

    const sessionStart = etToUtc(addDays(day, -1), SESSION_OPEN_MIN);

    for (const [contract, sessionVolume] of volumes.entries()) {
      if (sessionVolume <= 0) continue;
      let level = levels.get(contract) ?? 5_180;
      for (let i = 0; i < barsPerSession; i++) {
        if (isPartialFirst && i > 90) break;
        if (isHalfDay && minutesOfDayET(sessionStart + i * BAR_MS) >= 13 * 60 + 15) break;
        if (isHole && i >= 100 && i <= 105) continue;

        const drift = (rng.next() - 0.5) * 1.4;
        level = Math.max(1_000, level + drift);
        const open = roundTick(level);
        const close = roundTick(level + (rng.next() - 0.5) * 1.2);
        // Guarantee a non-empty range: real 5m bars basically always have one.
        const high = roundTick(Math.max(open, close) + 0.25 * (1 + Math.floor(rng.next() * 4)));
        const low = roundTick(Math.min(open, close) - 0.25 * (1 + Math.floor(rng.next() * 4)));
        const weight = weights[i] ?? 0.001;
        let volume = Math.round(sessionVolume * weight);
        if (isZeroVolume && i >= 120 && i <= 121) volume = 0;
        if (volume <= 0 && isRth(sessionStart + i * BAR_MS)) volume = 1;

        out.push({
          contract,
          expiry: contract === near.contract ? near.expiry : (next?.expiry ?? near.expiry),
          ts: sessionStart + i * BAR_MS,
          o: open,
          h: Math.max(high, open, close),
          l: Math.min(low, open, close),
          c: close,
          v: volume,
        });
      }
    }
  });

  return out;
}
