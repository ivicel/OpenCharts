/**
 * Canonical-row parsing and 1m → 5m aggregation.
 *
 * Every vendor import (IBKR export, Databento CSV, hand-rolled JSONL) is
 * normalised to the same canonical row before anything else runs, so the roll
 * and eligibility rules below never see vendor-specific shapes.
 */

import { BAR_MS, floorBar } from "../time.ts";

export interface CanonicalBar {
  contract: string;
  expiry: string;
  /** Bar left edge, UTC ms. */
  ts: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
  oi?: number | null;
}

export interface NormaliseResult {
  bars: CanonicalBar[];
  dropped: { malformed: number; zeroRange: number; duplicates: number };
}

const CONTRACT_RE = /^[A-Z]{2,4}[FGHJKMNQUVXZ]\d{1,2}$/;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

function num(value: unknown, field: string): number {
  const n = typeof value === "string" ? Number(value) : value;
  if (typeof n !== "number" || !Number.isFinite(n)) {
    throw new Error(`字段 ${field} 不是有效数字: ${String(value)}`);
  }
  return n;
}

/**
 * Validate one canonical row (already normalised to the internal field names).
 * Throws with a readable message — the importer turns that into a row number.
 */
export function parseCanonicalRow(raw: unknown): CanonicalBar {
  if (typeof raw !== "object" || raw === null) throw new Error("行不是 JSON 对象");
  const row = raw as Record<string, unknown>;
  const contract = String(row.contract ?? "").toUpperCase();
  if (!CONTRACT_RE.test(contract)) throw new Error(`合约代码不合法: ${contract || "(空)"}`);
  const expiry = String(row.expiry ?? "");
  if (!DAY_RE.test(expiry)) throw new Error(`到期日不合法: ${expiry || "(空)"}`);
  const ts = num(row.ts, "ts");
  if (ts <= 0) throw new Error(`时间戳不合法: ${ts}`);
  const o = num(row.o, "o");
  const h = num(row.h, "h");
  const l = num(row.l, "l");
  const c = num(row.c, "c");
  const v = num(row.v, "v");
  if (v < 0) throw new Error(`成交量不能为负: ${v}`);
  if (h < l) throw new Error(`high < low (${h} < ${l})`);
  return {
    contract,
    expiry,
    ts,
    o,
    h,
    l,
    c,
    v,
    oi: row.oi == null ? null : num(row.oi, "oi"),
  };
}

function sane(bar: CanonicalBar): boolean {
  // A zero-range bar (high === low) is legal in a quiet market; only reject
  // rows whose OHLC is internally impossible.
  return (
    bar.h >= Math.max(bar.o, bar.c) &&
    bar.l <= Math.min(bar.o, bar.c) &&
    bar.h >= bar.l &&
    bar.l > 0
  );
}

/**
 * Sort, dedupe and aggregate a batch of bars to `barMs` buckets, per contract.
 * Idempotent: feeding already-5m bars returns them unchanged (modulo dedupe).
 */
export function aggregateBars(rows: CanonicalBar[], barMs: number = BAR_MS): NormaliseResult {
  const dropped = { malformed: 0, zeroRange: 0, duplicates: 0 };
  const byContract = new Map<string, CanonicalBar[]>();
  for (const row of rows) {
    if (!sane(row)) {
      dropped.zeroRange += 1;
      continue;
    }
    const list = byContract.get(row.contract);
    if (list) list.push(row);
    else byContract.set(row.contract, [row]);
  }

  const out: CanonicalBar[] = [];
  for (const [contract, list] of byContract) {
    list.sort((a, b) => a.ts - b.ts);
    let current: CanonicalBar | null = null;
    let currentBucket = -1;
    for (const bar of list) {
      const bucket = floorBar(bar.ts, barMs);
      if (current && bucket === currentBucket) {
        // Same 5-minute bucket: fold into the running bar.
        current.h = Math.max(current.h, bar.h);
        current.l = Math.min(current.l, bar.l);
        current.c = bar.c;
        current.v += bar.v;
        dropped.duplicates += 1;
        continue;
      }
      if (current) out.push(current);
      current = { ...bar, contract, ts: bucket };
      currentBucket = bucket;
    }
    if (current) out.push(current);
  }

  out.sort((a, b) => (a.contract < b.contract ? -1 : a.contract > b.contract ? 1 : a.ts - b.ts));
  return { bars: out, dropped };
}

/** Group bars by contract, preserving the input (sorted) order. */
export function groupByContract(bars: CanonicalBar[]): Map<string, CanonicalBar[]> {
  const map = new Map<string, CanonicalBar[]>();
  for (const bar of bars) {
    const list = map.get(bar.contract);
    if (list) list.push(bar);
    else map.set(bar.contract, [bar]);
  }
  return map;
}
