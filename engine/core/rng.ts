import type { SeededRngState } from "./types.js";

/**
 * Pure, deterministic host-side PRNG (Mulberry32).
 * Always advances immutably inside authoritative GameState.
 */
export function createRng(seed: number): SeededRngState {
  const normalized = seed >>> 0;
  return {
    seed: normalized,
    state: normalized,
    draws: 0,
  };
}

export interface RngDraw<T> {
  readonly value: T;
  readonly next: SeededRngState;
}

export function nextFloat(rng: SeededRngState): RngDraw<number> {
  const nextState = (rng.state + 0x6d2b79f5) >>> 0;
  let t = Math.imul(nextState ^ (nextState >>> 15), 1 | nextState);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  const value = ((t ^ (t >>> 14)) >>> 0) / 4294967296;

  return {
    value,
    next: {
      seed: rng.seed,
      state: nextState,
      draws: rng.draws + 1,
    },
  };
}

export function nextInt(rng: SeededRngState, minInclusive: number, maxInclusive: number): RngDraw<number> {
  if (!Number.isInteger(minInclusive) || !Number.isInteger(maxInclusive)) {
    throw new RangeError("minInclusive and maxInclusive must be integers.");
  }
  if (maxInclusive < minInclusive) {
    throw new RangeError("maxInclusive must be greater than or equal to minInclusive.");
  }

  const span = maxInclusive - minInclusive + 1;
  if (span > 0x100000000) {
    throw new RangeError("Range span must not exceed 2^32 for uniform 32-bit draws.");
  }
  const { value, next } = nextFloat(rng);
  return {
    value: minInclusive + Math.floor(value * span),
    next,
  };
}

export function rollDie(rng: SeededRngState, sides: number): RngDraw<number> {
  if (!Number.isInteger(sides) || sides < 2) {
    throw new RangeError("sides must be an integer >= 2.");
  }
  return nextInt(rng, 1, sides);
}
