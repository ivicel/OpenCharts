/**
 * Scenario sampler: picks a contract (weighted by how many valid anchors it
 * has), loads its shard, and draws an anchor from the pre-computed whitelist.
 *
 * Everything that makes a scenario "valid" already happened at build time, so
 * this module only has to avoid immediate repeats and retry when a slice falls
 * outside the shard (which the whitelist already prevents).
 */

import type { DrillContractInfo, DrillManifest, DrillScenario, DrillShard } from "./types.ts";
import { pickAnchorIndex, scenarioFromAnchor } from "./scenario.ts";
import { loadShard } from "./dataset.ts";
import type { Rng } from "./rng.ts";

export interface SampleOptions {
  contextBars: number;
  forwardBars: number;
  /** Scenario keys to avoid (most-recent-first), e.g. "ESZ4:10234". */
  recent?: readonly string[];
  maxAttempts?: number;
}

export interface SampledScenario {
  scenario: DrillScenario;
  contract: DrillContractInfo;
  /** Stable identity of the anchor, for de-duplication and review. */
  anchorKey: string;
}

function pickContract(contracts: DrillContractInfo[], rng: Rng): DrillContractInfo | null {
  const usable = contracts.filter((c) => c.anchors > 0);
  if (usable.length === 0) return null;
  const total = usable.reduce((sum, c) => sum + c.anchors, 0);
  let draw = rng.next() * total;
  for (const contract of usable) {
    draw -= contract.anchors;
    if (draw <= 0) return contract;
  }
  return usable[usable.length - 1] ?? null;
}

export async function sampleScenario(
  manifest: DrillManifest,
  rng: Rng,
  options: SampleOptions,
): Promise<SampledScenario | null> {
  const recent = new Set(options.recent ?? []);
  const attempts = options.maxAttempts ?? 40;

  for (let attempt = 0; attempt < attempts; attempt++) {
    const contract = pickContract(manifest.contracts, rng);
    if (!contract) return null;
    const shard: DrillShard = await loadShard(contract.contract, manifest.dataset);
    const anchor = pickAnchorIndex(shard, rng);
    if (!anchor) continue;
    const key = `${contract.contract}:${anchor.index}`;
    if (recent.has(key) && attempt < attempts - 1) continue;
    const scenario = scenarioFromAnchor(shard, anchor.index, {
      contextBars: options.contextBars,
      forwardBars: options.forwardBars,
    });
    if (!scenario) continue;
    const anchorTs = scenario.bars[scenario.anchor]?.t ?? 0;
    return { scenario, contract, anchorKey: `${contract.contract}:${anchorTs}` };
  }
  return null;
}
