/**
 * Convert a vendor CSV export into canonical JSONL for the drill builder.
 *
 *   node scripts/drill/import.ts --in esz5.csv --out data/raw/es5m --contract ESZ5 \
 *        --expiry 2025-12-19 --format databento
 *
 * Formats
 *   databento  ts_event,rtype,publisher_id,instrument_id,open,high,low,close,volume,symbol
 *   ibkr       Date,Open,High,Low,Close,Volume          (TWS "Export chart data")
 *   generic    ts,o,h,l,c,v[,contract,expiry]           (epoch ms/s or ISO 8601)
 *
 * Timestamps without an offset are interpreted as America/New_York wall clock,
 * because both IBKR and hand exports usually drop the zone.
 */

import { createReadStream } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { basename, join, resolve } from "node:path";
import { etToUtc } from "../../src/services/drill/time.ts";

type Format = "databento" | "ibkr" | "generic";

interface Args {
  input: string;
  outDir: string;
  contract?: string;
  expiry?: string;
  format: Format;
  skipRows: number;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { input: "", outDir: "data/raw/es5m", format: "generic", skipRows: 0 };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--in") args.input = argv[++i] ?? "";
    else if (arg === "--out") args.outDir = argv[++i] ?? args.outDir;
    else if (arg === "--contract") args.contract = argv[++i];
    else if (arg === "--expiry") args.expiry = argv[++i];
    else if (arg === "--format") args.format = (argv[++i] ?? "generic") as Format;
    else if (arg === "--skip-rows") args.skipRows = Number(argv[++i] ?? 0);
    else if (arg === "--help" || arg === "-h") {
      console.log(
        "用法: node scripts/drill/import.ts --in <csv> [--out data/raw/es5m] [--contract ESZ5] [--expiry 2025-12-19] [--format databento|ibkr|generic]",
      );
      process.exit(0);
    }
  }
  if (!args.input) throw new Error("缺少 --in <csv>");
  return args;
}

/** Minimal CSV splitter: handles quoted fields and doubled quotes. */
function splitCsv(line: string): string[] {
  const out: string[] = [];
  let current = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"') quoted = true;
    else if (ch === ",") {
      out.push(current);
      current = "";
    } else current += ch;
  }
  out.push(current);
  return out.map((value) => value.trim());
}

/** Parse epoch / ISO / ET-naive timestamps into UTC milliseconds. */
export function parseTimestamp(raw: string): number {
  const value = raw.trim();
  if (/^\d+(\.\d+)?$/.test(value)) {
    const numeric = Number(value);
    // Nanosecond epochs (Databento) → ms.
    if (numeric > 1e17) return Math.round(numeric / 1e6);
    if (numeric > 1e14) return Math.round(numeric / 1e3);
    return numeric > 1e11 ? numeric : Math.round(numeric * 1_000);
  }
  const iso = value.replace(" ", "T");
  if (/[zZ]|[+-]\d{2}:?\d{2}$/.test(iso)) return Date.parse(iso);
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(iso)) {
    const day = iso.slice(0, 10);
    const [hh, mm] = iso.slice(11, 16).split(":").map(Number);
    const seconds = Number(iso.slice(17, 19) || 0);
    return etToUtc(day, (hh ?? 0) * 60 + (mm ?? 0)) + seconds * 1_000;
  }
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) throw new Error(`无法解析时间: ${raw}`);
  return parsed;
}

interface Row {
  contract: string;
  expiry: string;
  ts: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

function toRow(fields: Record<string, string>, args: Args, lineNo: number): Row {
  const num = (key: string): number => {
    const value = Number(fields[key]);
    if (!Number.isFinite(value)) throw new Error(`第 ${lineNo} 行 ${key} 不是数字: ${fields[key]}`);
    return value;
  };
  const contract = fields.contract ?? args.contract ?? "";
  const expiry = fields.expiry ?? args.expiry ?? "";
  if (!contract || !expiry) {
    throw new Error(`第 ${lineNo} 行缺少合约/到期日（用 --contract / --expiry 指定）`);
  }
  return {
    contract: contract.toUpperCase(),
    expiry,
    ts: parseTimestamp(fields.ts ?? ""),
    o: num("o"),
    h: num("h"),
    l: num("l"),
    c: num("c"),
    v: num("v"),
  };
}

function mapHeader(format: Format, header: string[]): string[] {
  const lower = header.map((name) => name.toLowerCase());
  if (format === "databento") {
    return ["ts_event", "open", "high", "low", "close", "volume", "symbol"].map((name) => {
      const index = lower.indexOf(name);
      if (index < 0) throw new Error(`Databento CSV 缺少列 ${name}`);
      return header[index] ?? name;
    });
  }
  if (format === "ibkr") {
    return ["date", "open", "high", "low", "close", "volume"].map((name) => {
      const index = lower.indexOf(name);
      if (index < 0) throw new Error(`IBKR CSV 缺少列 ${name}`);
      return header[index] ?? name;
    });
  }
  return header;
}

function rowToFields(format: Format, header: string[], values: string[]): Record<string, string> {
  const get = (name: string): string => {
    const index = header.findIndex((column) => column.toLowerCase() === name);
    return index >= 0 ? (values[index] ?? "") : "";
  };
  if (format === "databento") {
    return { ts: get("ts_event"), o: get("open"), h: get("high"), l: get("low"), c: get("close"), v: get("volume") };
  }
  if (format === "ibkr") {
    return { ts: get("date"), o: get("open"), h: get("high"), l: get("low"), c: get("close"), v: get("volume") };
  }
  const mapped: Record<string, string> = {};
  header.forEach((name, index) => {
    mapped[name.toLowerCase()] = values[index] ?? "";
  });
  return mapped;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const inputPath = resolve(args.input);
  const outDir = resolve(args.outDir);
  await mkdir(outDir, { recursive: true });

  const reader = createInterface({ input: createReadStream(inputPath), crlfDelay: Infinity });
  let header: string[] | null = null;
  let lineNo = 0;
  const rows: Row[] = [];
  const errors: string[] = [];

  for await (const line of reader) {
    lineNo += 1;
    if (lineNo <= args.skipRows) continue;
    if (!line.trim()) continue;
    const values = splitCsv(line);
    if (!header) {
      header = mapHeader(args.format, values);
      continue;
    }
    try {
      rows.push(toRow(rowToFields(args.format, header, values), args, lineNo));
    } catch (error) {
      errors.push((error as Error).message);
    }
  }

  if (rows.length === 0) {
    console.error(`没有解析出任何数据行（${basename(inputPath)}）`);
    for (const message of errors.slice(0, 5)) console.error(`  ${message}`);
    process.exit(1);
  }

  const byContract = new Map<string, Row[]>();
  for (const row of rows) {
    const list = byContract.get(row.contract);
    if (list) list.push(row);
    else byContract.set(row.contract, [row]);
  }

  for (const [contract, list] of byContract) {
    list.sort((a, b) => a.ts - b.ts);
    const file = join(outDir, `${contract}.jsonl`);
    const body = list.map((row) => JSON.stringify(row)).join("\n");
    await writeFile(file, `${body}\n`);
    console.log(`${contract}: ${list.length} 根 → ${file}`);
  }
  if (errors.length > 0) console.warn(`跳过 ${errors.length} 行非法数据（示例: ${errors[0]}）`);
  console.log(`完成: ${rows.length} 行，输出目录 ${outDir}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
