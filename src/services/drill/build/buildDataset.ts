/**
 * Dataset orchestration: canonical bars in, manifest + columnar shards out.
 *
 * Pure (no filesystem) so the exact code path used to build the shipped dataset
 * is the one exercised by the self-check and by the unit tests.
 */

import type {
  DrillBuildParams,
  DrillContractInfo,
  DrillManifest,
  DrillShard,
} from "../types.ts";
import { DRILL_DEFAULTS } from "../types.ts";
import { isRth, sessionDayOf } from "../time.ts";
import { aggregateBars, groupByContract, type CanonicalBar } from "./aggregate.ts";
import { buildContractShard, type ShardBuildStats } from "./eligibility.ts";
import { buildVolumeTables, computeActiveWindows, type RollSkip } from "./roll.ts";

export interface DatasetBuildInput {
  bars: CanonicalBar[];
  params: DrillBuildParams;
  dataSource: DrillManifest["dataSource"];
  symbol?: string;
  dataset?: string;
  spec?: DrillManifest["spec"];
}

export interface DatasetBuildReport {
  inputBars: number;
  outputBars: number;
  contracts: number;
  sessions: number;
  anchors: number;
  dropped: { malformed: number; zeroRange: number; duplicates: number; offSession: number };
  shards: ShardBuildStats[];
  skippedWindows: RollSkip[];
  skippedContracts: { contract: string; reason: string }[];
}

export interface DatasetBuildResult {
  manifest: DrillManifest;
  shards: DrillShard[];
  report: DatasetBuildReport;
}

function specOf(input: DatasetBuildInput): DrillManifest["spec"] {
  return (
    input.spec ?? {
      tickSize: DRILL_DEFAULTS.tickSize,
      contractSize: DRILL_DEFAULTS.contractSize,
      tickValue: DRILL_DEFAULTS.tickValue,
      currency: "USD",
    }
  );
}

export function buildDataset(input: DatasetBuildInput): DatasetBuildResult {
  const params = input.params;
  // Session filter runs before roll/liquidity logic so overnight bars can
  // neither win the volume roll nor anchor a scenario.
  const kept = params.session === "RTH" ? input.bars.filter((bar) => isRth(bar.ts)) : input.bars;
  const { bars, dropped } = aggregateBars(kept);
  const byContract = groupByContract(bars);

  const sessionDays = [...new Set(bars.map((bar) => sessionDayOf(bar.ts)))].sort();
  const volumeRows = bars.map((bar) => ({
    contract: bar.contract,
    expiry: bar.expiry,
    day: sessionDayOf(bar.ts),
    volume: bar.v,
  }));
  const tables = buildVolumeTables(volumeRows);
  const roll = computeActiveWindows(tables, sessionDays, {
    minActiveShare: params.minActiveShare,
    rollGuardSessions: params.rollGuardSessions,
    expiryGuardDays: params.expiryGuardDays,
    maxSessionDayGap: params.maxSessionDayGap,
    minSegmentSessions: params.minSegmentSessions,
  });

  const shards: DrillShard[] = [];
  const stats: ShardBuildStats[] = [];
  const skippedContracts: { contract: string; reason: string }[] = [];

  for (const window of roll.windows) {
    const contractBars = byContract.get(window.contract);
    if (!contractBars || contractBars.length === 0) {
      skippedContracts.push({ contract: window.contract, reason: "no-bars" });
      continue;
    }
    const result = buildContractShard(
      window.contract,
      window.expiry,
      contractBars,
      new Set(window.days),
      params,
    );
    if (!result) {
      const rejected = "not-enough-valid-bars";
      skippedContracts.push({ contract: window.contract, reason: rejected });
      continue;
    }
    shards.push(result.shard);
    stats.push(result.stats);
  }

  const contracts: DrillContractInfo[] = shards.map((shard) => {
    const anchors = shard.anchors.reduce((sum, [, first, last]) => sum + (last - first + 1), 0);
    return {
      contract: shard.contract,
      expiry: shard.expiry,
      activeStart: shard.sessions[0]?.d ?? "",
      activeEnd: shard.sessions[shard.sessions.length - 1]?.d ?? "",
      sessions: shard.sessions.length,
      bars: shard.t.length,
      anchors,
      shard: `${shard.contract}.json`,
    };
  });

  const outputBars = shards.reduce((sum, shard) => sum + shard.t.length, 0);
  const firstDays = contracts.map((c) => c.activeStart).filter(Boolean).sort();
  const lastDays = contracts.map((c) => c.activeEnd).filter(Boolean).sort();

  const manifest: DrillManifest = {
    version: 1,
    symbol: input.symbol ?? "ES",
    dataset: input.dataset ?? "es5m",
    timeframe: "5m",
    barMs: DRILL_DEFAULTS.barMs,
    timezone: "America/New_York",
    dataSource: input.dataSource,
    generatedAt: new Date().toISOString(),
    spec: specOf(input),
    coverage: {
      from: firstDays[0] ?? "",
      to: lastDays[lastDays.length - 1] ?? "",
      bars: outputBars,
      sessions: contracts.reduce((sum, c) => sum + c.sessions, 0),
    },
    params,
    contracts,
  };

  return {
    manifest,
    shards,
    report: {
      inputBars: input.bars.length,
      outputBars,
      contracts: contracts.length,
      sessions: manifest.coverage.sessions,
      anchors: contracts.reduce((sum, c) => sum + c.anchors, 0),
      dropped: { ...dropped, offSession: input.bars.length - kept.length },
      shards: stats,
      skippedWindows: roll.skips,
      skippedContracts,
    },
  };
}
