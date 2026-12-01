/**
 * Small deterministic PRNG (mulberry32) so a drill can be reproduced from its
 * seed — "I want to retrain that exact scenario" is the whole point.
 */

export interface Rng {
  /** Uniform float in [0, 1). */
  next(): number;
  /** Uniform integer in [0, maxExclusive). */
  int(maxExclusive: number): number;
  /** Pick one element uniformly (throws on an empty array). */
  pick<T>(items: readonly T[]): T;
}

export function createRng(seed: number): Rng {
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (maxExclusive: number) => (maxExclusive <= 0 ? 0 : Math.floor(next() * maxExclusive)),
    pick: <T,>(items: readonly T[]): T => {
      if (items.length === 0) throw new Error("pick() from an empty array");
      return items[Math.floor(next() * items.length)] as T;
    },
  };
}

/** Random seed suitable for `createRng` (32-bit). */
export function randomSeed(): number {
  return Math.floor(Math.random() * 0xffffffff) >>> 0;
}
