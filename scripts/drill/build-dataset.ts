/**
 * Build a 5-minute drill dataset from canonical rows (ES / MES / MNQ / NQ).
 *
 *   node scripts/drill/build-dataset.ts --fixture            # synthetic sample (dev only)
 *   node scripts/drill/build-dataset.ts --in data/raw/es5m   # real vendor data
 *   node scripts/drill/build-dataset.ts --selftest           # build + assert every invariant
 *
 * Canonical input: one JSON object per line, see docs/drill-data.md.
 * Output: public/drill/<dataset>/manifest.json + one columnar shard per contract.
 */

import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { DrillBuildParams, DrillManifest } from "../../src/services/drill/types.ts";
import { parseCanonicalRow, type CanonicalBar } from "../../src/services/drill/build/aggregate.ts";
import { buildDataset } from "../../src/services/drill/build/buildDataset.ts";
import { makeFixture } from "../../src/services/drill/build/fixture.ts";
import { runSelfTest, SELFTEST_PARAMS } from "../../src/services/drill/build/selftest.ts";

interface Args {
  fixture: boolean;
  selftest: boolean;
  inputDir: string;
  outDir: string;
  dataset: string;
  datasetExplicit: boolean;
  source: DrillManifest["dataSource"];
  root: string;
  symbol: string;
  spec: DrillManifest["spec"];
  tickSize?: number;
  contractSize?: number;
  tickValue?: number;
  maxBarRange?: number;
  maxBarRangeExplicit: boolean;
  limitSessions?: number;
  session: "RTH" | "ALL";
}

const ROOT_SPECS: Record<
  string,
  { symbol: string; spec: DrillManifest["spec"]; maxBarRange: number }
> = {
  ES: {
    symbol: "ES",
    spec: { tickSize: 0.25, contractSize: 50, tickValue: 12.5, currency: "USD" },
    maxBarRange: 150,
  },
  MES: {
    symbol: "MES",
    spec: { tickSize: 0.25, contractSize: 5, tickValue: 1.25, currency: "USD" },
    maxBarRange: 150,
  },
  NQ: {
    symbol: "NQ",
    spec: { tickSize: 0.25, contractSize: 20, tickValue: 5, currency: "USD" },
    maxBarRange: 600,
  },
  MNQ: {
    symbol: "MNQ",
    spec: { tickSize: 0.25, contractSize: 2, tickValue: 0.5, currency: "USD" },
    maxBarRange: 600,
  },
  RTY: {
    symbol: "RTY",
    spec: { tickSize: 0.1, contractSize: 50, tickValue: 5, currency: "USD" },
    maxBarRange: 300,
  },
  M2K: {
    symbol: "M2K",
    spec: { tickSize: 0.1, contractSize: 5, tickValue: 0.5, currency: "USD" },
    maxBarRange: 300,
  },
  YM: {
    symbol: "YM",
    spec: { tickSize: 1, contractSize: 5, tickValue: 5, currency: "USD" },
    maxBarRange: 600,
  },
  MYM: {
    symbol: "MYM",
    spec: { tickSize: 1, contractSize: 0.5, tickValue: 0.5, currency: "USD" },
    maxBarRange: 600,
  },
};

function parseArgs(argv: string[]): Args {
  const defaultSpec = ROOT_SPECS.ES;
  const args: Args = {
    fixture: false,
    selftest: false,
    inputDir: "data/raw/es5m",
    outDir: "public/drill/es5m",
    dataset: "es5m",
    datasetExplicit: false,
    source: "OTHER",
    root: "ES",
    symbol: defaultSpec.symbol,
    spec: { ...defaultSpec.spec },
    maxBarRange: defaultSpec.maxBarRange,
    maxBarRangeExplicit: false,
    session: "RTH",
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--fixture") args.fixture = true;
    else if (arg === "--selftest") args.selftest = true;
    else if (arg === "--in") args.inputDir = argv[++i] ?? args.inputDir;
    else if (arg === "--out") args.outDir = argv[++i] ?? args.outDir;
    else if (arg === "--dataset") {
      args.dataset = argv[++i] ?? args.dataset;
      args.datasetExplicit = true;
    }
    else if (arg === "--source") args.source = (argv[++i] ?? "OTHER") as Args["source"];
    else if (arg === "--root") {
      const root = (argv[++i] ?? "ES").toUpperCase();
      const preset = ROOT_SPECS[root];
      if (!preset) {
        throw new Error(`未知 --root ${root}，可用: ${Object.keys(ROOT_SPECS).join(", ")}`);
      }
      args.root = root;
      args.symbol = preset.symbol;
      args.spec = { ...preset.spec };
      if (!args.maxBarRangeExplicit) args.maxBarRange = preset.maxBarRange;
      if (!args.datasetExplicit) args.dataset = `${root.toLowerCase()}5m`;
    }
    else if (arg === "--symbol") args.symbol = argv[++i] ?? args.symbol;
    else if (arg === "--tick-size") args.tickSize = Number(argv[++i] ?? args.spec.tickSize);
    else if (arg === "--contract-size") args.contractSize = Number(argv[++i] ?? args.spec.contractSize);
    else if (arg === "--tick-value") args.tickValue = Number(argv[++i] ?? args.spec.tickValue);
    else if (arg === "--max-bar-range") {
      args.maxBarRange = Number(argv[++i] ?? args.maxBarRange);
      args.maxBarRangeExplicit = true;
    }
    else if (arg === "--sessions") args.limitSessions = Number(argv[++i]);
    else if (arg === "--session") {
      const value = (argv[++i] ?? "rth").toUpperCase();
      if (value !== "RTH" && value !== "ALL") {
        throw new Error("--session 只支持 rth 或 all");
      }
      args.session = value;
    }
    else if (arg === "--help" || arg === "-h") {
      printHelp();
      process.exit(0);
    }
  }
  if (args.tickSize !== undefined) args.spec.tickSize = args.tickSize;
  if (args.contractSize !== undefined) args.spec.contractSize = args.contractSize;
  if (args.tickValue !== undefined) args.spec.tickValue = args.tickValue;
  return args;
}

function printHelp(): void {
  console.log(`用法: node scripts/drill/build-dataset.ts [选项]

  --fixture              用内置合成样本构建（仅供开发/自检，UI 会标记为 FIXTURE）
  --in <dir>             canonical JSONL 目录（默认 data/raw/es5m）
  --out <dir>            输出目录（默认 public/drill/es5m）
  --root <ES|MES|MNQ>    合约根代码，自动写入正确的 symbol / 乘数（默认 ES）
  --dataset <name>       manifest 里的数据集名（默认随 root，例如 mes5m）
  --symbol <sym>         覆盖 manifest symbol
  --tick-size <n>        覆盖最小变动价位
  --contract-size <n>    覆盖每点合约乘数
  --tick-value <n>       覆盖每 tick 美元价值
  --max-bar-range <n>    单根 5m K 线最大允许波幅（默认随 root）
  --source <kind>        IBKR | DATABENTO | OTHER | FIXTURE（默认 OTHER）
  --sessions <n>         只保留最近 n 个会话（快速试跑）
  --session <rth|all>    保留的时段：rth=只保留开盘时段 09:30–16:15 ET（默认），all=整个 Globex 时段
  --selftest             构建后跑 1000 次抽样自检并断言全部规则
`);
}

async function readCanonicalDir(dir: string): Promise<CanonicalBar[]> {
  const entries = await readdir(dir).catch(() => [] as string[]);
  const files = entries.filter((name) => name.endsWith(".jsonl") || name.endsWith(".json"));
  if (files.length === 0) {
    throw new Error(`没有找到 canonical 数据: ${dir}（先用 scripts/drill/import.ts 转换，或加 --fixture）`);
  }
  const bars: CanonicalBar[] = [];
  let skipped = 0;
  for (const file of files) {
    const text = await readFile(join(dir, file), "utf8");
    const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? "";
      try {
        bars.push(parseCanonicalRow(JSON.parse(line)));
      } catch (error) {
        skipped += 1;
        if (skipped <= 5) {
          console.warn(`跳过 ${file}:${i + 1} — ${(error as Error).message}`);
        }
      }
    }
  }
  if (skipped > 0) console.warn(`共跳过 ${skipped} 行非法数据`);
  return bars;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  if (args.selftest) {
    const result = runSelfTest();
    let failed = 0;
    for (const check of result.checks) {
      const mark = check.ok ? "PASS" : "FAIL";
      if (!check.ok) failed += 1;
      console.log(`[${mark}] ${check.name} — ${check.detail}`);
    }
    console.log(
      `\n抽样 ${result.scenarioCount} 个场景，合约 ${result.contracts.join(", ")}，锚点 ${result.anchors} 个，失败 ${failed} 项。`,
    );
    if (failed > 0) process.exit(1);
    return;
  }

  const params: DrillBuildParams = {
    ...SELFTEST_PARAMS,
    maxBarRange: args.maxBarRange ?? SELFTEST_PARAMS.maxBarRange,
    session: args.session,
  };
  const bars = args.fixture ? makeFixture() : await readCanonicalDir(args.inputDir);
  const trimmed = args.limitSessions ? trimToLastSessions(bars, args.limitSessions) : bars;

  const started = Date.now();
  const built = buildDataset({
    bars: trimmed,
    params,
    dataSource: args.fixture ? "FIXTURE" : args.source,
    symbol: args.symbol,
    dataset: args.dataset,
    spec: args.spec,
  });

  if (built.shards.length === 0) {
    console.error("没有产出任何合约分片：检查数据时间范围 / minActiveShare / contextBars+forwardBars。");
    console.error(JSON.stringify(built.report.skippedWindows.slice(0, 10), null, 2));
    process.exit(1);
  }

  const outDir = resolve(args.outDir);
  await mkdir(outDir, { recursive: true });
  await writeFile(join(outDir, "manifest.json"), `${JSON.stringify(built.manifest, null, 2)}\n`);
  for (const shard of built.shards) {
    await writeFile(join(outDir, `${shard.contract}.json`), JSON.stringify(shard));
  }

  const elapsed = ((Date.now() - started) / 1000).toFixed(2);
  console.log(`输出目录: ${outDir}`);
  console.log(
    `合约根 ${args.symbol} / tick ${args.spec.tickSize} / 乘数 ${args.spec.contractSize} / tick $${args.spec.tickValue} / 单 bar 波幅上限 ${args.maxBarRange} / 时段 ${args.session} / 数据集 ${args.dataset}`,
  );
  console.log(
    `合约 ${built.report.contracts} 个 / 会话 ${built.report.sessions} 个 / bar ${built.report.outputBars} 根 / 锚点 ${built.report.anchors} 个（${elapsed}s）`,
  );
  for (const contract of built.manifest.contracts) {
    console.log(
      `  ${contract.contract}  到期 ${contract.expiry}  活跃 ${contract.activeStart}→${contract.activeEnd}  ${contract.sessions} 会话 / ${contract.bars} bar / ${contract.anchors} 锚点`,
    );
  }
  if (built.report.skippedContracts.length > 0) {
    console.log(`跳过合约: ${built.report.skippedContracts.map((s) => `${s.contract}(${s.reason})`).join(", ")}`);
  }
  if (built.manifest.dataSource === "FIXTURE") {
    console.log("警告: 这是 FIXTURE 合成数据，只能用于开发联调，不能用于真实训练。");
  }
}

function trimToLastSessions(bars: CanonicalBar[], sessions: number): CanonicalBar[] {
  const days = [...new Set(bars.map((bar) => new Date(bar.ts).toISOString().slice(0, 10)))].sort();
  const keep = new Set(days.slice(Math.max(0, days.length - sessions)));
  return bars.filter((bar) => keep.has(new Date(bar.ts).toISOString().slice(0, 10)));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
