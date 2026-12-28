/**
 * Deterministic host-side 128-bit PRNG (`xoshiro128ss-v1`) with independent named streams.
 *
 * Trust model:
 * `xoshiro128ss-v1` guarantees bit-exact deterministic simulation and replay across Node.js
 * and browser runtimes. It is NOT a cryptographically secure PRNG and does NOT provide
 * prediction resistance against adversarial observers; future adversarial remote PvP hosts
 * isolate secure entropy behind a separate host-side provider contract.
 */

export const RNG_ALGORITHM = "xoshiro128ss-v1" as const;
export const RNG_INITIALIZATION_VERSION = 1 as const;

export const RNG_STREAMS = ["setup", "dice", "deck"] as const;
export type RngStreamName = (typeof RNG_STREAMS)[number];

export interface RngStreamState {
  readonly s: readonly [number, number, number, number];
  readonly draws: number;
}

export interface SeededRngState {
  readonly algorithm: typeof RNG_ALGORITHM;
  readonly initializationVersion: typeof RNG_INITIALIZATION_VERSION;
  readonly seed: string;
  readonly streams: {
    readonly setup: RngStreamState;
    readonly dice: RngStreamState;
    readonly deck: RngStreamState;
  };
}

export interface RngDraw<T> {
  readonly value: T;
  readonly next: SeededRngState;
}

const HEX_32_RE = /^[0-9a-fA-F]{32}$/;
const MASK_64 = 0xffffffffffffffffn;
const MASK_32 = 0xffffffffn;
const FALLBACK_NONZERO_WORD = 0x9e3779b9;

function splitMix64Next(state: bigint): { readonly value: bigint; readonly next: bigint } {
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

function readUint32LEFromHex(hex32: string, byteOffset: number): number {
  const i = byteOffset * 2;
  const b0 = Number.parseInt(hex32.slice(i, i + 2), 16);
  const b1 = Number.parseInt(hex32.slice(i + 2, i + 4), 16);
  const b2 = Number.parseInt(hex32.slice(i + 4, i + 6), 16);
  const b3 = Number.parseInt(hex32.slice(i + 6, i + 8), 16);
  return (b0 | (b1 << 8) | (b2 << 16) | (b3 << 24)) >>> 0;
}

/**
 * Normalizes a 32-hex-char 128-bit seed (or non-negative uint32 integer for convenience)
 * into a canonical lowercase 32-hex-char string.
 */
export function parseCanonicalSeed(seed: string | number): string {
  if (typeof seed === "number") {
    if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) {
      throw new RangeError("Numeric seed must be an integer in [0, 0xffffffff].");
    }
    const u = seed >>> 0;
    const b0 = (u & 0xff).toString(16).padStart(2, "0");
    const b1 = ((u >>> 8) & 0xff).toString(16).padStart(2, "0");
    const b2 = ((u >>> 16) & 0xff).toString(16).padStart(2, "0");
    const b3 = ((u >>> 24) & 0xff).toString(16).padStart(2, "0");
    return `${b0}${b1}${b2}${b3}${"0".repeat(24)}`;
  }
  if (!HEX_32_RE.test(seed)) {
    throw new RangeError("Canonical 128-bit seed must be exactly 32 hexadecimal characters.");
  }
  return seed.toLowerCase();
}

function deriveStreamState(seedHex: string, streamIndex: number): RngStreamState {
  const w0 = BigInt(readUint32LEFromHex(seedHex, 0));
  const w1 = BigInt(readUint32LEFromHex(seedHex, 4));
  const w2 = BigInt(readUint32LEFromHex(seedHex, 8));
  const w3 = BigInt(readUint32LEFromHex(seedHex, 12));

  const lo64 = (w0 | (w1 << 32n)) & MASK_64;
  const hi64 = (w2 | (w3 << 32n)) & MASK_64;
  const domainSalt = (BigInt(streamIndex + 1) * 0xbf58476d1ce4e5b9n) & MASK_64;

  let sm = (lo64 ^ ((hi64 * 0x9e3779b97f4a7c15n) & MASK_64) ^ domainSalt) & MASK_64;
  const out0 = splitMix64Next(sm);
  sm = out0.next;
  const out1 = splitMix64Next(sm);

  let s0 = Number(out0.value & MASK_32) >>> 0;
  const s1 = Number((out0.value >> 32n) & MASK_32) >>> 0;
  const s2 = Number(out1.value & MASK_32) >>> 0;
  const s3 = Number((out1.value >> 32n) & MASK_32) >>> 0;

  if ((s0 | s1 | s2 | s3) === 0) {
    s0 = FALLBACK_NONZERO_WORD;
  }

  return {
    s: [s0, s1, s2, s3],
    draws: 0,
  };
}

export function createRng(seed: string | number): SeededRngState {
  const canonicalSeed = parseCanonicalSeed(seed);
  return {
    algorithm: RNG_ALGORITHM,
    initializationVersion: RNG_INITIALIZATION_VERSION,
    seed: canonicalSeed,
    streams: {
      setup: deriveStreamState(canonicalSeed, 0),
      dice: deriveStreamState(canonicalSeed, 1),
      deck: deriveStreamState(canonicalSeed, 2),
    },
  };
}

function validateStreamState(raw: unknown, name: RngStreamName): RngStreamState {
  if (raw === null || typeof raw !== "object") {
    throw new TypeError(`Invalid RNG stream "${name}": expected object.`);
  }
  const obj = raw as Record<string, unknown>;
  const words = obj["s"];
  const draws = obj["draws"];
  if (!Array.isArray(words) || words.length !== 4) {
    throw new TypeError(`Invalid RNG stream "${name}": expected 4 state words.`);
  }
  const parsed: number[] = [];
  for (let i = 0; i < 4; i += 1) {
    const w: unknown = words[i];
    if (typeof w !== "number" || !Number.isInteger(w) || w < 0 || w > 0xffffffff) {
      throw new RangeError(`Invalid RNG stream "${name}": state word ${i} must be uint32.`);
    }
    parsed.push(w >>> 0);
  }
  if (((parsed[0]! | parsed[1]! | parsed[2]! | parsed[3]!) >>> 0) === 0) {
    throw new RangeError(`Invalid RNG stream "${name}": all-zero xoshiro128** state is forbidden.`);
  }
  if (typeof draws !== "number" || !Number.isSafeInteger(draws) || draws < 0) {
    throw new RangeError(
      `Invalid RNG stream "${name}": draws must be a non-negative safe integer.`,
    );
  }
  return {
    s: [parsed[0]!, parsed[1]!, parsed[2]!, parsed[3]!],
    draws,
  };
}

/**
 * Returns a fresh JSON-serializable snapshot of the RNG state.
 */
export function snapshotRng(rng: SeededRngState): SeededRngState {
  return {
    algorithm: rng.algorithm,
    initializationVersion: rng.initializationVersion,
    seed: rng.seed,
    streams: {
      setup: { s: [...rng.streams.setup.s] as [number, number, number, number], draws: rng.streams.setup.draws },
      dice: { s: [...rng.streams.dice.s] as [number, number, number, number], draws: rng.streams.dice.draws },
      deck: { s: [...rng.streams.deck.s] as [number, number, number, number], draws: rng.streams.deck.draws },
    },
  };
}

/**
 * Validates and restores a serialized `SeededRngState`, rejecting algorithm/version
 * mismatches, malformed seeds, or all-zero stream states.
 */
export function restoreRng(snapshot: unknown): SeededRngState {
  if (snapshot === null || typeof snapshot !== "object") {
    throw new TypeError("Invalid RNG snapshot: expected object.");
  }
  const obj = snapshot as Record<string, unknown>;
  if (obj["algorithm"] !== RNG_ALGORITHM) {
    throw new RangeError(`Unsupported RNG algorithm: ${String(obj["algorithm"])}.`);
  }
  if (obj["initializationVersion"] !== RNG_INITIALIZATION_VERSION) {
    throw new RangeError(`Unsupported RNG initializationVersion: ${String(obj["initializationVersion"])}.`);
  }
  if (typeof obj["seed"] !== "string") {
    throw new TypeError("Invalid RNG snapshot: seed must be a 32-hex-char string.");
  }
  const canonicalSeed = parseCanonicalSeed(obj["seed"]);
  const streamsObj = obj["streams"];
  if (streamsObj === null || typeof streamsObj !== "object") {
    throw new TypeError("Invalid RNG snapshot: missing streams object.");
  }
  const streamsRecord = streamsObj as Record<string, unknown>;
  const setup = validateStreamState(streamsRecord["setup"], "setup");
  const dice = validateStreamState(streamsRecord["dice"], "dice");
  const deck = validateStreamState(streamsRecord["deck"], "deck");
  const totalDraws = setup.draws + dice.draws + deck.draws;
  if (!Number.isSafeInteger(totalDraws)) {
    throw new RangeError("Invalid RNG snapshot: total draws exceed Number.MAX_SAFE_INTEGER.");
  }
  return {
    algorithm: RNG_ALGORITHM,
    initializationVersion: RNG_INITIALIZATION_VERSION,
    seed: canonicalSeed,
    streams: {
      setup,
      dice,
      deck,
    },
  };
}

/**
 * Advances a single stream by one raw unsigned 32-bit xoshiro128** output.
 */
export function nextUint32(rng: SeededRngState, stream: RngStreamName = "dice"): RngDraw<number> {
  const current = rng.streams[stream];
  let [s0, s1, s2, s3] = current.s;
  if (((s0 | s1 | s2 | s3) >>> 0) === 0) {
    throw new RangeError(`RNG stream "${stream}" has forbidden all-zero state.`);
  }

  const result = Math.imul(rotl32(Math.imul(s1, 5) >>> 0, 7), 9) >>> 0;
  const t = (s1 << 9) >>> 0;

  s2 = (s2 ^ s0) >>> 0;
  s3 = (s3 ^ s1) >>> 0;
  s1 = (s1 ^ s2) >>> 0;
  s0 = (s0 ^ s3) >>> 0;
  s2 = (s2 ^ t) >>> 0;
  s3 = rotl32(s3, 11);

  if (
    !Number.isSafeInteger(current.draws) ||
    current.draws < 0 ||
    current.draws >= Number.MAX_SAFE_INTEGER
  ) {
    throw new RangeError(`RNG stream "${stream}" draw counter overflow.`);
  }
  const currentTotal =
    rng.streams.setup.draws + rng.streams.dice.draws + rng.streams.deck.draws;
  if (!Number.isSafeInteger(currentTotal) || currentTotal >= Number.MAX_SAFE_INTEGER) {
    throw new RangeError("Total RNG draw counter overflow.");
  }

  const nextStream: RngStreamState = {
    s: [s0, s1, s2, s3],
    draws: current.draws + 1,
  };

  return {
    value: result,
    next: {
      ...rng,
      streams: {
        ...rng.streams,
        [stream]: nextStream,
      },
    },
  };
}

export function nextFloat(rng: SeededRngState, stream: RngStreamName = "dice"): RngDraw<number> {
  const { value, next } = nextUint32(rng, stream);
  return {
    value: value / 4294967296,
    next,
  };
}

/**
 * Unbiased rejection-sampled integer in `[minInclusive, maxInclusive]`.
 * Guaranteed single-value ranges (`minInclusive === maxInclusive`) consume 0 raw outputs.
 */
export function nextInt(
  rng: SeededRngState,
  minInclusive: number,
  maxInclusive: number,
  stream: RngStreamName = "dice",
): RngDraw<number> {
  if (!Number.isInteger(minInclusive) || !Number.isInteger(maxInclusive)) {
    throw new RangeError("minInclusive and maxInclusive must be integers.");
  }
  if (maxInclusive < minInclusive) {
    throw new RangeError("maxInclusive must be greater than or equal to minInclusive.");
  }

  if (minInclusive === maxInclusive) {
    return { value: minInclusive, next: rng };
  }

  const span = maxInclusive - minInclusive + 1;
  if (span > 0x100000000) {
    throw new RangeError("Range span must not exceed 2^32 for uniform 32-bit draws.");
  }

  if (span === 0x100000000) {
    const { value, next } = nextUint32(rng, stream);
    return { value: minInclusive + value, next };
  }

  const limit = Math.floor(0x100000000 / span) * span;
  let current = rng;
  while (true) {
    const draw = nextUint32(current, stream);
    current = draw.next;
    if (draw.value < limit) {
      return {
        value: minInclusive + (draw.value % span),
        next: current,
      };
    }
  }
}

export function rollDie(
  rng: SeededRngState,
  sides: number,
  stream: RngStreamName = "dice",
): RngDraw<number> {
  if (!Number.isInteger(sides) || sides < 2) {
    throw new RangeError("sides must be an integer >= 2.");
  }
  return nextInt(rng, 1, sides, stream);
}

/**
 * Canonical top-down Fisher-Yates shuffle returning a new array.
 * Arrays with 0 or 1 element consume 0 raw outputs.
 */
export function shuffle<T>(
  rng: SeededRngState,
  items: readonly T[],
  stream: RngStreamName = "deck",
): RngDraw<T[]> {
  const result = [...items];
  if (result.length <= 1) {
    return { value: result, next: rng };
  }

  let current = rng;
  for (let i = result.length - 1; i > 0; i -= 1) {
    const draw = nextInt(current, 0, i, stream);
    current = draw.next;
    const j = draw.value;
    const tmp = result[i]!;
    result[i] = result[j]!;
    result[j] = tmp;
  }

  return { value: result, next: current };
}

export function getTotalDraws(rng: SeededRngState): number {
  return rng.streams.setup.draws + rng.streams.dice.draws + rng.streams.deck.draws;
}
