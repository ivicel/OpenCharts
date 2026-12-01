/**
 * Eastern-time helpers for the ES 5-minute dataset builder.
 *
 * Everything is bucketed on the exchange clock (America/New_York), never on UTC:
 * CME's Globex session opens at 18:00 ET and the daily maintenance break is
 * 17:00–18:00 ET, so a UTC day boundary would split a session in half.
 *
 * US/Eastern offsets are whole hours, so 5-minute bar boundaries still align
 * with epoch-ms multiples of 300_000 — `floorBar` can stay a plain epoch floor.
 */

export const ET_TIME_ZONE = "America/New_York";
export const BAR_MS = 300_000;
export const MINUTES_PER_DAY = 1_440;

/** Globex session open (18:00 ET) and close (17:00 ET) in minutes-of-day. */
export const SESSION_OPEN_MIN = 18 * 60;
export const SESSION_CLOSE_MIN = 17 * 60;
/** RTH (regular trading hours) for CME equity index futures. */
export const RTH_OPEN_MIN = 9 * 60 + 30;
export const RTH_CLOSE_MIN = 16 * 60 + 15;
/** Last 5-minute bar that starts inside RTH (16:10 → 16:15). */
export const RTH_LAST_BAR_MIN = RTH_CLOSE_MIN - 5;

const partsFmt = new Intl.DateTimeFormat("en-US", {
  timeZone: ET_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

export interface EtParts {
  day: string;
  minutes: number;
}

const partsCache = new Map<number, EtParts>();

/** ET calendar date ("YYYY-MM-DD") + minutes since ET midnight for a UTC timestamp. */
export function etParts(tsMs: number): EtParts {
  const cached = partsCache.get(tsMs);
  if (cached) return cached;
  const parts = partsFmt.formatToParts(new Date(tsMs));
  const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? "00";
  const day = `${get("year")}-${get("month")}-${get("day")}`;
  const minutes = Number(get("hour")) * 60 + Number(get("minute"));
  const result = { day, minutes };
  // Bound the cache: bar timestamps repeat a lot across aggregation passes.
  if (partsCache.size > 200_000) partsCache.clear();
  partsCache.set(tsMs, result);
  return result;
}

/** ET calendar date of a UTC timestamp. */
export function dateKeyET(tsMs: number): string {
  return etParts(tsMs).day;
}

/** Minutes since ET midnight. */
export function minutesOfDayET(tsMs: number): number {
  return etParts(tsMs).minutes;
}

/**
 * Globex trading day: bars from 18:00 ET onward belong to the *next* calendar
 * day's session, everything before 17:00 ET belongs to the current one.
 */
export function sessionDayOf(tsMs: number): string {
  const { day, minutes } = etParts(tsMs);
  return minutes >= SESSION_OPEN_MIN ? addDays(day, 1) : day;
}

/** True when the bar falls inside CME equity-index regular trading hours. */
export function isRth(tsMs: number): boolean {
  const m = minutesOfDayET(tsMs);
  return m >= RTH_OPEN_MIN && m < RTH_CLOSE_MIN;
}

/** True for bars inside the 17:00–18:00 ET maintenance break (should not exist). */
export function inMaintenanceBreak(tsMs: number): boolean {
  const m = minutesOfDayET(tsMs);
  return m >= SESSION_CLOSE_MIN && m < SESSION_OPEN_MIN;
}

/** Floor a timestamp to the 5-minute bar grid. */
export function floorBar(tsMs: number, barMs: number = BAR_MS): number {
  return Math.floor(tsMs / barMs) * barMs;
}

/** "HH:MM" in ET — used by diagnostics and the dataset self-check report. */
export function etClock(tsMs: number): string {
  const m = minutesOfDayET(tsMs);
  const hh = String(Math.floor(m / 60)).padStart(2, "0");
  const mm = String(m % 60).padStart(2, "0");
  return `${hh}:${mm}`;
}

/** Add whole days to a "YYYY-MM-DD" key without DST surprises (noon UTC anchor). */
export function addDays(day: string, delta: number): string {
  const [y, m, d] = day.split("-").map(Number);
  const base = Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1, 12);
  const next = new Date(base + delta * 86_400_000);
  return next.toISOString().slice(0, 10);
}

/** Signed day distance between two "YYYY-MM-DD" keys. */
export function dayDiff(from: string, to: string): number {
  const parse = (key: string): number => {
    const [y, m, d] = key.split("-").map(Number);
    return Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1, 12);
  };
  return Math.round((parse(to) - parse(from)) / 86_400_000);
}

/** Day of week for a "YYYY-MM-DD" key (0 = Sunday). */
export function dayOfWeek(day: string): number {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1, 12)).getUTCDay();
}

/** UTC ms for a "YYYY-MM-DD" key at ET midnight (approximate through DST, used for labels only). */
export function dayStartMs(day: string): number {
  const [y, m, d] = day.split("-").map(Number);
  return Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1, 5, 0, 0); // 00:00 ET ≈ 05:00 UTC (EDT)
}

/**
 * Convert an ET wall-clock time ("YYYY-MM-DD" + minutes since ET midnight) to
 * UTC milliseconds. Two correction passes handle EST/EDT without a timezone
 * library; sessions never straddle a DST switch, so this is exact for bar grids.
 */
export function etToUtc(day: string, minutes: number): number {
  const [y, m, d] = day.split("-").map(Number);
  let guess = Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1, Math.floor(minutes / 60), minutes % 60);
  for (let pass = 0; pass < 2; pass++) {
    const parts = etParts(guess);
    const wallMinutes = parts.minutes + dayDiff(parts.day, day) * MINUTES_PER_DAY;
    guess += (minutes - wallMinutes) * 60_000;
  }
  return guess;
}
