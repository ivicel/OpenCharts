/**
 * Pull ES / MES / MNQ 5-minute history from Interactive Brokers
 * (TWS / IB Gateway).
 *
 *   node scripts/fetch-ibkr-es.mjs --plan --root MES --months 24
 *   node scripts/fetch-ibkr-es.mjs --root MES --months 24 --out data/raw/mes5m
 *   node scripts/fetch-ibkr-es.mjs --root MNQ --months 24 --out data/raw/mnq5m
 *
 * Why the request plan looks like this (IBKR's own limits):
 *   - 5-minute bars: `durationStr` may only be 1 W (the step-size table allows
 *     3-min…1-week bars for a 1-week duration), so history is fetched in weekly
 *     slices per contract.
 *   - Expired futures are only kept for two years after the futures' expiration
 *     date, so `--months 24` is roughly the free ceiling.
 *   - Requests are serialised. Keep the default gap; IBKR still applies soft
 *     throttling and forbids identical requests within 15s / 6+ requests for
 *     the same contract within 2s. Increase `--gap-ms` if you get throttled.
 *   - Resume is per contract/week, so an interrupted run can be restarted.
 *
 * Requirements: an IB Gateway/TWS session with CME futures market-data
 * permissions, and `npm i -D @stoqey/ib` (loaded lazily so `--plan` needs no
 * dependency). NOTE: the TWS path is not exercised by CI — verify the first
 * week's output against TWS before letting it run for hours.
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  addDays,
  dayOfWeek,
  dayStartMs,
} from "../src/services/drill/time.ts";
import { contractCodeForExpiry, quarterlyExpiries } from "../src/services/drill/build/roll.ts";

const DEFAULT_GAP_MS = 1200;
const BAR_SIZE = "5 mins";
const DURATION = "1 W";
/** Start fetching this many days before a contract's expiry. */
const LOOKBACK_DAYS = 130;

/** Contract roots we know how to resolve. `multiplier` is per index point. */
const ROOT_SPECS = {
  ES: { symbol: "ES", multiplier: "50" },
  MES: { symbol: "MES", multiplier: "5" },
  NQ: { symbol: "NQ", multiplier: "20" },
  MNQ: { symbol: "MNQ", multiplier: "2" },
  RTY: { symbol: "RTY", multiplier: "50" },
  M2K: { symbol: "M2K", multiplier: "5" },
  YM: { symbol: "YM", multiplier: "5" },
  MYM: { symbol: "MYM", multiplier: "0.5" },
};

function parseArgs(argv) {
  const args = {
    plan: false,
    months: 24,
    out: null,
    host: "127.0.0.1",
    port: 4002,
    clientId: 21,
    root: "ES",
    gapMs: DEFAULT_GAP_MS,
    multiplier: null,
    exchange: "CME",
    currency: "USD",
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--plan") args.plan = true;
    else if (arg === "--months") args.months = Number(argv[++i] ?? 24);
    else if (arg === "--out") args.out = argv[++i] ?? args.out;
    else if (arg === "--host") args.host = argv[++i] ?? args.host;
    else if (arg === "--port") args.port = Number(argv[++i] ?? 4002);
    else if (arg === "--client-id") args.clientId = Number(argv[++i] ?? 21);
    else if (arg === "--root") args.root = (argv[++i] ?? args.root).toUpperCase();
    else if (arg === "--gap-ms") args.gapMs = Math.max(0, Number(argv[++i] ?? args.gapMs));
    else if (arg === "--multiplier") args.multiplier = argv[++i] ?? args.multiplier;
    else if (arg === "--exchange") args.exchange = argv[++i] ?? args.exchange;
    else if (arg === "--currency") args.currency = argv[++i] ?? args.currency;
    else if (arg === "--help" || arg === "-h") {
      console.log(
        "用法: node scripts/fetch-ibkr-es.mjs [--plan] [--root ES|MES|MNQ] [--months 24] [--out data/raw/mes5m] [--gap-ms 1200] [--host 127.0.0.1] [--port 4002] [--client-id 21]",
      );
      process.exit(0);
    }
  }
  args.root = args.root.toUpperCase();
  return args;
}

function specFor(args) {
  const preset = ROOT_SPECS[args.root];
  const multiplier = args.multiplier ?? preset?.multiplier;
  if (!multiplier) {
    throw new Error(`未知合约根 ${args.root}，请用 --multiplier 指定每点价值`);
  }
  return {
    symbol: preset?.symbol ?? args.root,
    multiplier,
    exchange: args.exchange,
    currency: args.currency,
  };
}

/** Format a UTC instant the way TWS wants it: "YYYYMMDD HH:mm:ss UTC". */
function twsDate(ms) {
  const iso = new Date(ms).toISOString();
  return `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)} ${iso.slice(11, 19)} UTC`;
}

/** Weekly slices (Sunday 22:00 UTC → Saturday) covering [from, to]. */
function weeklySlices(fromDay, toDay) {
  const slices = [];
  let cursor = fromDay;
  let guard = 0;
  while (cursor <= toDay && guard < 400) {
    let end = addDays(cursor, 6);
    if (end > toDay) end = toDay;
    slices.push({ from: cursor, to: end, endMs: dayStartMs(end) + 22 * 3_600_000 });
    cursor = addDays(end, 1);
    guard += 1;
  }
  return slices;
}

/** Build the full request plan for the last N months of quarterly contracts. */
export function buildPlan({ months, root, now = new Date() }) {
  const today = now.toISOString().slice(0, 10);
  const fromDay = addDays(today, -Math.round(months * 30.4));
  const expiries = quarterlyExpiries(fromDay, addDays(today, 120));
  const plan = [];
  for (const expiry of expiries) {
    const contract = contractCodeForExpiry(expiry, root);
    const start = addDays(expiry, -LOOKBACK_DAYS);
    const end = expiry < today ? expiry : today;
    if (end < start) continue;
    // Align the first slice to a Monday so weekly boundaries stay stable.
    let aligned = start;
    while (dayOfWeek(aligned) !== 1) aligned = addDays(aligned, 1);
    const slices = weeklySlices(aligned, end);
    plan.push({ contract, expiry, slices });
  }
  return plan;
}

async function loadIb() {
  try {
    return await import("@stoqey/ib");
  } catch {
    console.error(
      "缺少依赖 @stoqey/ib。先安装：npm i -D @stoqey/ib\n（只想看请求计划可以用 --plan，不需要 TWS 和这个依赖）",
    );
    process.exit(1);
  }
}

/** Monday of the week containing `day` — the resume key for weekly slices. */
function mondayOf(day) {
  let cursor = day;
  let guard = 0;
  while (dayOfWeek(cursor) !== 1 && guard < 7) {
    cursor = addDays(cursor, -1);
    guard += 1;
  }
  return cursor;
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

async function fetchContract(ib, IB, contractCode, expiry, slices, outDir, spec, gapMs) {
  const file = join(outDir, `${contractCode}.jsonl`);
  let existing = "";
  try {
    existing = await readFile(file, "utf8");
  } catch {
    existing = "";
  }
  const rows = existing.trim() ? existing.trim().split("\n") : [];
  // Resume: a week counts as done when it already has bars in the file.
  const covered = new Set();
  for (const line of rows) {
    try {
      const parsed = JSON.parse(line);
      if (typeof parsed.ts === "number") {
        const dt = new Date(parsed.ts);
        const day = dt.toISOString().slice(0, 10);
        // Sunday 22:00 UTC is the Globex open of the next trading week.
        covered.add(mondayOf(dt.getUTCDay() === 0 ? addDays(day, 1) : day));
      }
    } catch {
      /* ignore malformed leftovers */
    }
  }

  const month = expiry.slice(0, 4) + expiry.slice(5, 7);
  const contract = new IB.Contract({
    symbol: spec.symbol,
    secType: IB.SecType.FUT,
    exchange: spec.exchange,
    currency: spec.currency,
    multiplier: spec.multiplier,
    lastTradeDateOrContractMonth: month,
    includeExpired: true,
  });

  for (const slice of slices) {
    if (covered.has(slice.from)) continue;
    const bars = await requestWeek(ib, IB, contract, slice.endMs);
    if (bars.length === 0) {
      console.log(`  ${contractCode} ${slice.from}→${slice.to}: 无数据（跳过）`);
      await sleep(gapMs);
      continue;
    }
    for (const bar of bars) {
      rows.push(
        JSON.stringify({
          contract: contractCode,
          expiry,
          ts: bar.ts,
          o: bar.o,
          h: bar.h,
          l: bar.l,
          c: bar.c,
          v: bar.v,
        }),
      );
    }
    await mkdir(outDir, { recursive: true });
    await writeFile(file, `${rows.join("\n")}\n`);
    console.log(`  ${contractCode} ${slice.from}→${slice.to}: ${bars.length} 根（累计 ${rows.length}）`);
    await sleep(gapMs);
  }
}

function requestWeek(ib, IB, contract, endMs) {
  return new Promise((resolvePromise, reject) => {
    const reqId = Math.floor(Math.random() * 100000);
    const bars = [];
    const cleanup = () => {
      ib.off(IB.EventName.historicalData, onData);
      ib.off(IB.EventName.historicalDataEnd, onEnd);
      ib.off(IB.EventName.error, onError);
    };
    const onData = (id, date, open, high, low, close, volume) => {
      if (id !== reqId) return;
      const ts = typeof date === "number" ? date * 1000 : Number(date) * 1000;
      if (!Number.isFinite(ts)) return;
      bars.push({
        ts,
        o: Number(open),
        h: Number(high),
        l: Number(low),
        c: Number(close),
        v: Number(volume),
      });
    };
    const onEnd = (id) => {
      if (id !== reqId) return;
      cleanup();
      resolvePromise(bars);
    };
    const onError = (error, code, id) => {
      if (id !== reqId) return;
      cleanup();
      reject(new Error(`IBKR error ${code}: ${error}`));
    };
    ib.on(IB.EventName.historicalData, onData);
    ib.on(IB.EventName.historicalDataEnd, onEnd);
    ib.on(IB.EventName.error, onError);
    ib.reqHistoricalData(
      reqId,
      contract,
      twsDate(endMs),
      DURATION,
      BAR_SIZE,
      "TRADES",
      0,
      2,
      false,
    );
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const spec = specFor(args);
  const outLabel = args.out ?? `data/raw/${args.root.toLowerCase()}5m`;
  const plan = buildPlan({ months: args.months, root: args.root });
  const total = plan.reduce((sum, entry) => sum + entry.slices.length, 0);

  if (args.plan) {
    console.log(
      `${args.root} (${spec.symbol}, ×${spec.multiplier}) 合约 ${plan.length} 个 / 请求 ${total} 个 / 预计 ${((total * (args.gapMs + 400)) / 60000).toFixed(1)} 分钟`,
    );
    for (const entry of plan) {
      console.log(`  ${entry.contract} (到期 ${entry.expiry}) ${entry.slices.length} 周: ${entry.slices[0]?.from} → ${entry.slices.at(-1)?.to}`);
    }
    console.log("\n提示: IBKR 只保留到期后 2 年内的过期合约；更早的历史需要外部供应商。");
    console.log("提示: 被 IBKR 限流时调大 --gap-ms；不要同时并行跑 MES 和 MNQ。");
    return;
  }

  const IB = await loadIb();
  const outDir = resolve(outLabel);
  const ib = new IB.IBApi({ host: args.host, port: args.port, clientId: args.clientId });
  ib.on(IB.EventName.error, (error, code, id) => {
    if (code >= 2100 || code === 2104 || code === 2106) return; // informational
    console.warn(`IBKR ${code}: ${error} (req ${id})`);
  });
  console.log(`连接 ${args.host}:${args.port} (clientId ${args.clientId}) …`);
  ib.connect();

  try {
    for (const entry of plan) {
      console.log(`${entry.contract} 到期 ${entry.expiry}`);
      await fetchContract(ib, IB, entry.contract, entry.expiry, entry.slices, outDir, spec, args.gapMs);
    }
  } finally {
    ib.disconnect?.();
  }
  console.log(
    `完成。下一步: node scripts/drill/build-dataset.ts --root ${args.root} --in ${outLabel} --out ../ibkr/data/drill/${args.root.toLowerCase()}5m --source IBKR`,
  );
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
