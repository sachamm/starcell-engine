/**
 * Self-contained deterministic 128-bit PRNG for AI agents (`agent-xoshiro128ss-v1`).
 *
 * Intentionally decoupled from `engine/core/rng.ts` so `engine/ai/**` respects strict
 * import-boundary isolation (`scripts/check-boundaries.ts`) and never touches host RNG state.
 */

export const AGENT_RNG_ALGORITHM = "agent-xoshiro128ss-v1" as const;

export interface AgentRngState {
  readonly algorithm: typeof AGENT_RNG_ALGORITHM;
  readonly seed: string;
  readonly s: readonly [number, number, number, number];
  readonly draws: number;
}

export interface AgentRngDraw<T> {
  readonly value: T;
  readonly next: AgentRngState;
}

export type AgentIntSampler = (maxExclusive: number) => number;

const MASK_64 = 0xffffffffffffffffn;
const MASK_32 = 0xffffffffn;
const FALLBACK_NONZERO = 0x9e3779b9;

function splitMix64(state: bigint): { readonly value: bigint; readonly next: bigint } {
  const next = (state + 0x9e3779b97f4a7c15n) & MASK_64;
  let z = next;
  z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & MASK_64;
  z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & MASK_64;
  z = (z ^ (z >> 31n)) & MASK_64;
  return { value: z, next };
}

function rotl32(x: number, k: number): number {
  return ((x << k) | (x >>> (32 - k))) >>> 0;
}

function hashSeedString(seed: string): bigint {
  let h = 0xcbf29ce484222325n;
  for (let i = 0; i < seed.length; i += 1) {
    h ^= BigInt(seed.charCodeAt(i));
    h = (h * 0x100000001b3n) & MASK_64;
  }
  return h;
}

export function createAgentRng(seed: string | number): AgentRngState {
  if (typeof seed === "number") {
    if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) {
      throw new RangeError("Numeric agent RNG seed must be an integer in [0, 0xffffffff].");
    }
  }
  const canonicalSeed = typeof seed === "number" ? String(seed) : seed;
  let sm = hashSeedString(canonicalSeed);
  const out0 = splitMix64(sm);
  sm = out0.next;
  const out1 = splitMix64(sm);

  let s0 = Number(out0.value & MASK_32) >>> 0;
  const s1 = Number((out0.value >> 32n) & MASK_32) >>> 0;
  const s2 = Number(out1.value & MASK_32) >>> 0;
  const s3 = Number((out1.value >> 32n) & MASK_32) >>> 0;

  if (((s0 | s1 | s2 | s3) >>> 0) === 0) {
    s0 = FALLBACK_NONZERO;
  }

  return {
    algorithm: AGENT_RNG_ALGORITHM,
    seed: canonicalSeed,
    s: [s0, s1, s2, s3],
    draws: 0,
  };
}

export function snapshotAgentRng(rng: AgentRngState): AgentRngState {
  return {
    algorithm: rng.algorithm,
    seed: rng.seed,
    s: [rng.s[0], rng.s[1], rng.s[2], rng.s[3]],
    draws: rng.draws,
  };
}

export function restoreAgentRng(raw: unknown): AgentRngState {
  if (raw === null || typeof raw !== "object") {
    throw new TypeError("Invalid agent RNG snapshot: expected object.");
  }
  const obj = raw as Record<string, unknown>;
  if (obj["algorithm"] !== AGENT_RNG_ALGORITHM) {
    throw new RangeError(`Unsupported agent RNG algorithm: ${String(obj["algorithm"])}.`);
  }
  if (typeof obj["seed"] !== "string") {
    throw new TypeError("Invalid agent RNG snapshot: seed must be a string.");
  }
  const words = obj["s"];
  if (!Array.isArray(words) || words.length !== 4) {
    throw new TypeError("Invalid agent RNG snapshot: expected 4 state words.");
  }
  const parsed: number[] = [];
  for (let i = 0; i < 4; i += 1) {
    const w: unknown = words[i];
    if (typeof w !== "number" || !Number.isInteger(w) || w < 0 || w > 0xffffffff) {
      throw new RangeError(`Invalid agent RNG word at index ${i}.`);
    }
    parsed.push(w >>> 0);
  }
  if (((parsed[0]! | parsed[1]! | parsed[2]! | parsed[3]!) >>> 0) === 0) {
    throw new RangeError("Invalid agent RNG snapshot: all-zero state is forbidden.");
  }
  const draws = obj["draws"];
  if (typeof draws !== "number" || !Number.isInteger(draws) || draws < 0) {
    throw new RangeError("Invalid agent RNG snapshot: draws must be a non-negative integer.");
  }
  return {
    algorithm: AGENT_RNG_ALGORITHM,
    seed: obj["seed"],
    s: [parsed[0]!, parsed[1]!, parsed[2]!, parsed[3]!],
    draws,
  };
}

export function nextAgentUint32(rng: AgentRngState): AgentRngDraw<number> {
  let [s0, s1, s2, s3] = rng.s;
  const result = Math.imul(rotl32(Math.imul(s1, 5) >>> 0, 7), 9) >>> 0;
  const t = (s1 << 9) >>> 0;

  s2 = (s2 ^ s0) >>> 0;
  s3 = (s3 ^ s1) >>> 0;
  s1 = (s1 ^ s2) >>> 0;
  s0 = (s0 ^ s3) >>> 0;
  s2 = (s2 ^ t) >>> 0;
  s3 = rotl32(s3, 11);

  return {
    value: result,
    next: {
      algorithm: rng.algorithm,
      seed: rng.seed,
      s: [s0, s1, s2, s3],
      draws: rng.draws + 1,
    },
  };
}

export function nextAgentFloat(rng: AgentRngState): AgentRngDraw<number> {
  const { value, next } = nextAgentUint32(rng);
  return { value: value / 4294967296, next };
}

export function nextAgentInt(rng: AgentRngState, maxExclusive: number): AgentRngDraw<number> {
  if (!Number.isInteger(maxExclusive) || maxExclusive < 1 || maxExclusive > 0x100000000) {
    throw new RangeError("maxExclusive must be an integer in [1, 0x100000000].");
  }
  if (maxExclusive === 1) {
    return { value: 0, next: rng };
  }
  if (maxExclusive === 0x100000000) {
    return nextAgentUint32(rng);
  }
  const limit = Math.floor(0x100000000 / maxExclusive) * maxExclusive;
  let current = rng;
  while (true) {
    const draw = nextAgentUint32(current);
    current = draw.next;
    if (draw.value < limit) {
      return { value: draw.value % maxExclusive, next: current };
    }
  }
}
