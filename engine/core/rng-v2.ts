/**
 * Phase 3.0 Host 256-bit Domain-Split PRNG (`xoshiro256ss-v2`) & Keyed Cryptographic DRBG (`chacha20-drbg-v1`).
 *
 * Pure ES2023 browser-safe implementation (zero `node:*` imports, zero external dependencies).
 * Authoritative host-only module: MUST NEVER be imported by `engine/ai/**` or `engine/ui/**`.
 *
 * Phase 1 `engine/core/rng.ts` (`xoshiro128ss-v1`) is preserved intact for Phase 1 replay compatibility.
 */

export const RNG_V2_ALGORITHM = "xoshiro256ss-v2" as const;
export const RNG_V2_INITIALIZATION_VERSION = 3 as const;
export const CHACHA20_DRBG_ALGORITHM = "chacha20-drbg-v1" as const;

export const RNG_V2_DOMAINS = [
  "setup",
  "action_deck",
  "galactic_deck",
  "secrets",
  "combat",
  "detection",
  "search",
  "movement",
  "hq",
] as const;

export type RngV2Domain = (typeof RNG_V2_DOMAINS)[number];
export const HQ_SUBSTREAMS = ["courier", "sweep", "exclusions"] as const;
export type HqSubStream = (typeof HQ_SUBSTREAMS)[number];
export const HQ_SUBSTREAM_TAG = Object.freeze({ courier: 1, sweep: 2, exclusions: 3 } as const);
const HQ_DOMAIN_INDEX = 8;
const ZERO_COUNTERS = Object.freeze({ courier: 0, sweep: 0, exclusions: 0 });

export interface RngV2StreamState {
  /** Four 64-bit state words encoded as 16-char lowercase hexadecimal strings for JSON safety. */
  readonly s: readonly [string, string, string, string];
  readonly draws: number;
}

export interface SeededRngV2State {
  readonly algorithm: typeof RNG_V2_ALGORITHM;
  readonly initializationVersion: typeof RNG_V2_INITIALIZATION_VERSION;
  readonly seed: string;
  readonly streams: Readonly<Record<RngV2Domain, RngV2StreamState>>;
  readonly hqSubCounters?: Readonly<Record<HqSubStream, number>>;
}

export interface RngV2Draw<T> {
  readonly value: T;
  readonly next: SeededRngV2State;
}

/**
 * Host-side randomness provider contract abstracting deterministic local/Arena `Xoshiro256**`
 * and prediction-resistant `ChaCha20` DRBG for future `RemoteGameHost` PvP matches.
 */
export interface HostEntropyProvider {
  readonly algorithm: string;
  readonly cryptographic: boolean;
  nextUint32(domain: RngV2Domain): number;
  nextFloat(domain: RngV2Domain): number;
  nextInt(minInclusive: number, maxInclusive: number, domain: RngV2Domain): number;
  rollDie(sides: number, domain: RngV2Domain): number;
  shuffle<T>(items: readonly T[], domain: RngV2Domain): T[];
  snapshot(): Readonly<Record<string, unknown>>;
}

const HEX_64_RE = /^[0-9a-fA-F]{64}$/;
const HEX_32_RE = /^[0-9a-fA-F]{32}$/;
const HEX_16_RE = /^[0-9a-fA-F]{16}$/;
const HEX_24_RE = /^[0-9a-fA-F]{24}$/;

const MASK_64 = 0xffffffffffffffffn;
const FALLBACK_NONZERO_U64 = 0x9e3779b97f4a7c15n;

function splitMix64Next(state: bigint): { readonly value: bigint; readonly next: bigint } {
  const next = (state + 0x9e3779b97f4a7c15n) & MASK_64;
  let z = next;
  z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & MASK_64;
  z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & MASK_64;
  z = (z ^ (z >> 31n)) & MASK_64;
  return { value: z, next };
}

function rotl64(x: bigint, k: bigint): bigint {
  return ((x << k) | (x >> (64n - k))) & MASK_64;
}

function toHex64(value: bigint): string {
  return (value & MASK_64).toString(16).padStart(16, "0");
}

function fromHex64(hex: string): bigint {
  if (!HEX_16_RE.test(hex)) {
    throw new RangeError(`Expected 16-char hex u64 word, received "${hex}".`);
  }
  return BigInt(`0x${hex}`);
}

/**
 * Normalizes a 256-bit hex seed (64 hex chars), a 128-bit hex seed (32 hex chars, zero-extended),
 * or a non-negative uint32 integer into a canonical lowercase 64-hex-char string.
 */
export function parseCanonicalSeed256(seed: string | number): string {
  if (typeof seed === "number") {
    if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) {
      throw new RangeError("Numeric seed must be an integer in [0, 0xffffffff].");
    }
    const u = seed >>> 0;
    const b0 = (u & 0xff).toString(16).padStart(2, "0");
    const b1 = ((u >>> 8) & 0xff).toString(16).padStart(2, "0");
    const b2 = ((u >>> 16) & 0xff).toString(16).padStart(2, "0");
    const b3 = ((u >>> 24) & 0xff).toString(16).padStart(2, "0");
    return `${b0}${b1}${b2}${b3}${"0".repeat(56)}`;
  }
  if (HEX_64_RE.test(seed)) {
    return seed.toLowerCase();
  }
  if (HEX_32_RE.test(seed)) {
    return `${seed.toLowerCase()}${"0".repeat(32)}`;
  }
  throw new RangeError(
    "Canonical 256-bit seed must be 64 hex chars (or 32 hex chars / uint32 for convenience).",
  );
}

function mixDomainSeed(seedHex64: string, domainIndex: number, salt = 0n): bigint {
  const k0 = BigInt(`0x${seedHex64.slice(0, 16)}`);
  const k1 = BigInt(`0x${seedHex64.slice(16, 32)}`);
  const k2 = BigInt(`0x${seedHex64.slice(32, 48)}`);
  const k3 = BigInt(`0x${seedHex64.slice(48, 64)}`);

  const domainSalt = (BigInt(domainIndex + 1) * 0xbf58476d1ce4e5b9n) & MASK_64;
  let sm = (k0 ^ ((k1 * 0x9e3779b97f4a7c15n) & MASK_64) ^ domainSalt ^ salt) & MASK_64;
  sm = splitMix64Next((sm ^ k2) & MASK_64).value;
  return splitMix64Next((sm ^ k3) & MASK_64).value;
}

function deriveDomainStream256(seedHex64: string, domainIndex: number): RngV2StreamState {
  const w0 = splitMix64Next(mixDomainSeed(seedHex64, domainIndex));
  const w1 = splitMix64Next(w0.next);
  const w2 = splitMix64Next(w1.next);
  const w3 = splitMix64Next(w2.next);

  let s0 = w0.value;
  const s1 = w1.value;
  const s2 = w2.value;
  const s3 = w3.value;

  if ((s0 | s1 | s2 | s3) === 0n) {
    s0 = FALLBACK_NONZERO_U64;
  }

  return {
    s: [toHex64(s0), toHex64(s1), toHex64(s2), toHex64(s3)],
    draws: 0,
  };
}

export function createRngV2(seed: string | number): SeededRngV2State {
  const canonicalSeed = parseCanonicalSeed256(seed);
  const streams = {} as Record<RngV2Domain, RngV2StreamState>;
  for (let i = 0; i < RNG_V2_DOMAINS.length; i += 1) {
    const domain = RNG_V2_DOMAINS[i]!;
    streams[domain] = deriveDomainStream256(canonicalSeed, i);
  }
  return {
    algorithm: RNG_V2_ALGORITHM,
    initializationVersion: RNG_V2_INITIALIZATION_VERSION,
    seed: canonicalSeed,
    streams,
    hqSubCounters: ZERO_COUNTERS,
  };
}

function validateStreamV2(raw: unknown, domain: RngV2Domain): RngV2StreamState {
  if (raw === null || typeof raw !== "object") {
    throw new TypeError(`Invalid RNG v2 domain "${domain}": expected object.`);
  }
  const obj = raw as Record<string, unknown>;
  const words = obj["s"];
  const draws = obj["draws"];
  if (!Array.isArray(words) || words.length !== 4) {
    throw new TypeError(`Invalid RNG v2 domain "${domain}": expected 4 state words.`);
  }
  const parsedHex: string[] = [];
  let orMask = 0n;
  for (let i = 0; i < 4; i += 1) {
    const w: unknown = words[i];
    if (typeof w !== "string" || !HEX_16_RE.test(w)) {
      throw new RangeError(`Invalid RNG v2 domain "${domain}": word ${i} must be 16-char hex.`);
    }
    const lower = w.toLowerCase();
    orMask |= BigInt(`0x${lower}`);
    parsedHex.push(lower);
  }
  if (orMask === 0n) {
    throw new RangeError(`Invalid RNG v2 domain "${domain}": all-zero xoshiro256** state is forbidden.`);
  }
  if (typeof draws !== "number" || !Number.isInteger(draws) || draws < 0) {
    throw new RangeError(`Invalid RNG v2 domain "${domain}": draws must be a non-negative integer.`);
  }
  return {
    s: [parsedHex[0]!, parsedHex[1]!, parsedHex[2]!, parsedHex[3]!],
    draws,
  };
}

export function snapshotRngV2(rng: SeededRngV2State): SeededRngV2State {
  const streams = {} as Record<RngV2Domain, RngV2StreamState>;
  for (const domain of RNG_V2_DOMAINS) {
    const st = rng.streams[domain];
    streams[domain] = {
      s: [st.s[0], st.s[1], st.s[2], st.s[3]],
      draws: st.draws,
    };
  }
  return {
    algorithm: rng.algorithm,
    initializationVersion: rng.initializationVersion,
    seed: rng.seed,
    streams,
    hqSubCounters: { ...(rng.hqSubCounters ?? ZERO_COUNTERS) },
  };
}

function restoreHqCounters(raw: unknown): Record<HqSubStream, number> {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new TypeError("Invalid RNG snapshot: missing HQ counters.");
  }
  const counters: Record<HqSubStream, number> = { ...ZERO_COUNTERS };
  for (const name of HQ_SUBSTREAMS) {
    const value = (raw as Record<string, unknown>)[name];
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
      throw new RangeError(`Invalid HQ counter for ${name}.`);
    }
    counters[name] = value;
  }
  return counters;
}

export function restoreRngV2(snapshot: unknown): SeededRngV2State {
  if (snapshot === null || typeof snapshot !== "object") {
    throw new TypeError("Invalid RNG v2 snapshot: expected object.");
  }
  const obj = snapshot as Record<string, unknown>;
  if (obj["algorithm"] !== RNG_V2_ALGORITHM) {
    throw new RangeError(`Unsupported RNG v2 algorithm: ${String(obj["algorithm"])}.`);
  }
  const legacy = obj["initializationVersion"] === 2;
  if (!legacy && obj["initializationVersion"] !== RNG_V2_INITIALIZATION_VERSION) {
    throw new RangeError(
      `Unsupported RNG v2 initializationVersion: ${String(obj["initializationVersion"])}.`,
    );
  }
  if (typeof obj["seed"] !== "string") {
    throw new TypeError("Invalid RNG v2 snapshot: seed must be a hex string.");
  }
  const canonicalSeed = parseCanonicalSeed256(obj["seed"]);
  const streamsRaw = obj["streams"];
  if (streamsRaw === null || typeof streamsRaw !== "object") {
    throw new TypeError("Invalid RNG v2 snapshot: missing streams object.");
  }
  const record = streamsRaw as Record<string, unknown>;
  if (legacy && ("hq" in record || "hqSubCounters" in obj)) {
    throw new RangeError("Legacy RNG snapshots cannot contain HQ state.");
  }
  const streams = {} as Record<RngV2Domain, RngV2StreamState>;
  for (const domain of RNG_V2_DOMAINS) {
    streams[domain] = legacy && domain === "hq"
      ? deriveDomainStream256(canonicalSeed, HQ_DOMAIN_INDEX)
      : validateStreamV2(record[domain], domain);
  }
  return {
    algorithm: RNG_V2_ALGORITHM,
    initializationVersion: RNG_V2_INITIALIZATION_VERSION,
    seed: canonicalSeed,
    streams,
    hqSubCounters: legacy ? ZERO_COUNTERS : restoreHqCounters(obj["hqSubCounters"]),
  };
}

/**
 * Advances a single domain stream by one raw unsigned 64-bit `xoshiro256**` output.
 */
export function nextUint64V2(rng: SeededRngV2State, domain: RngV2Domain): RngV2Draw<bigint> {
  const current = rng.streams[domain];
  let s0 = fromHex64(current.s[0]);
  let s1 = fromHex64(current.s[1]);
  let s2 = fromHex64(current.s[2]);
  let s3 = fromHex64(current.s[3]);

  if ((s0 | s1 | s2 | s3) === 0n) {
    throw new RangeError(`RNG v2 domain "${domain}" has forbidden all-zero state.`);
  }

  const result = (rotl64((s1 * 5n) & MASK_64, 7n) * 9n) & MASK_64;
  const t = (s1 << 17n) & MASK_64;

  s2 ^= s0;
  s3 ^= s1;
  s1 ^= s2;
  s0 ^= s3;
  s2 ^= t;
  s3 = rotl64(s3, 45n);

  const nextStream: RngV2StreamState = {
    s: [toHex64(s0), toHex64(s1), toHex64(s2), toHex64(s3)],
    draws: current.draws + 1,
  };

  return {
    value: result,
    next: {
      ...rng,
      streams: {
        ...rng.streams,
        [domain]: nextStream,
      },
    },
  };
}

/**
 * Returns the upper 32 bits of a `xoshiro256**` output as an unsigned 32-bit integer.
 */
export function nextUint32V2(rng: SeededRngV2State, domain: RngV2Domain): RngV2Draw<number> {
  const { value, next } = nextUint64V2(rng, domain);
  return {
    value: Number((value >> 32n) & 0xffffffffn) >>> 0,
    next,
  };
}

/**
 * Returns a uniform float in `[0, 1)` with full 53-bit IEEE-754 mantissa precision.
 */
export function nextFloatV2(rng: SeededRngV2State, domain: RngV2Domain): RngV2Draw<number> {
  const { value, next } = nextUint64V2(rng, domain);
  return {
    value: Number(value >> 11n) * (1 / 9007199254740992),
    next,
  };
}

/** HQ draws advance only the selected counter, including rejected words. */
export function drawHqSubstreamUint32(
  rng: SeededRngV2State,
  subStream: HqSubStream,
): RngV2Draw<number> {
  const counters = rng.hqSubCounters ?? ZERO_COUNTERS;
  const counter = counters[subStream];
  if (!Number.isSafeInteger(counter + 1)) {
    throw new RangeError("HQ substream counter exhausted.");
  }
  const tagSalt = (BigInt(HQ_SUBSTREAM_TAG[subStream]) * 0x94d049bb133111ebn) & MASK_64;
  const sm2 = mixDomainSeed(rng.seed, HQ_DOMAIN_INDEX, tagSalt ^ BigInt(counter));
  const word64 = splitMix64Next(sm2).value;
  return {
    value: Number((word64 >> 32n) & 0xffffffffn),
    next: { ...rng, hqSubCounters: { ...counters, [subStream]: counter + 1 } },
  };
}

export function nextIntV2(
  rng: SeededRngV2State,
  minInclusive: number,
  maxInclusive: number,
  domain: RngV2Domain,
): RngV2Draw<number> {
  return boundedInt(rng, minInclusive, maxInclusive, (state) => nextUint32V2(state, domain));
}

export function nextHqSubstreamInt(
  rng: SeededRngV2State,
  minInclusive: number,
  maxInclusive: number,
  subStream: HqSubStream,
): RngV2Draw<number> {
  return boundedInt(rng, minInclusive, maxInclusive, (state) => drawHqSubstreamUint32(state, subStream));
}

function boundedInt(
  rng: SeededRngV2State,
  minInclusive: number,
  maxInclusive: number,
  drawUint32: (state: SeededRngV2State) => RngV2Draw<number>,
): RngV2Draw<number> {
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
  const limit = Math.floor(0x100000000 / span) * span;
  let current = rng;
  while (true) {
    const draw = drawUint32(current);
    current = draw.next;
    if (draw.value < limit) {
      return {
        value: minInclusive + (draw.value % span),
        next: current,
      };
    }
  }
}

export function rollHqSubstreamDie(
  rng: SeededRngV2State,
  sides: number,
  subStream: HqSubStream,
): RngV2Draw<number> {
  if (!Number.isInteger(sides) || sides < 2) {
    throw new RangeError("sides must be an integer >= 2.");
  }
  return nextHqSubstreamInt(rng, 1, sides, subStream);
}

export function rollDieV2(
  rng: SeededRngV2State,
  sides: number,
  domain: RngV2Domain,
): RngV2Draw<number> {
  if (!Number.isInteger(sides) || sides < 2) {
    throw new RangeError("sides must be an integer >= 2.");
  }
  return nextIntV2(rng, 1, sides, domain);
}

export function shuffleV2<T>(
  rng: SeededRngV2State,
  items: readonly T[],
  domain: RngV2Domain,
): RngV2Draw<T[]> {
  const result = [...items];
  if (result.length <= 1) {
    return { value: result, next: rng };
  }
  let current = rng;
  for (let i = result.length - 1; i > 0; i -= 1) {
    const draw = nextIntV2(current, 0, i, domain);
    current = draw.next;
    const j = draw.value;
    const tmp = result[i]!;
    result[i] = result[j]!;
    result[j] = tmp;
  }
  return { value: result, next: current };
}

export function getTotalDrawsV2(rng: SeededRngV2State): number {
  let total = 0;
  for (const domain of RNG_V2_DOMAINS) {
    total += rng.streams[domain].draws;
  }
  for (const name of HQ_SUBSTREAMS) {
    total += rng.hqSubCounters?.[name] ?? 0;
  }
  return total;
}

// ---------------------------------------------------------------------------
// Pure Browser-Safe RFC 8439 ChaCha20 Keyed Cryptographic DRBG
// ---------------------------------------------------------------------------

function rotl32(x: number, k: number): number {
  return ((x << k) | (x >>> (32 - k))) >>> 0;
}

function readU32LE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset]! |
      (bytes[offset + 1]! << 8) |
      (bytes[offset + 2]! << 16) |
      (bytes[offset + 3]! << 24)) >>>
    0
  );
}

function writeU32LE(out: Uint8Array, offset: number, value: number): void {
  out[offset] = value & 0xff;
  out[offset + 1] = (value >>> 8) & 0xff;
  out[offset + 2] = (value >>> 16) & 0xff;
  out[offset + 3] = (value >>> 24) & 0xff;
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = "";
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i]!.toString(16).padStart(2, "0");
  }
  return hex;
}

function quarterRound(s: Uint32Array, a: number, b: number, c: number, d: number): void {
  let va = s[a]!;
  let vb = s[b]!;
  let vc = s[c]!;
  let vd = s[d]!;

  va = (va + vb) >>> 0;
  vd = rotl32((vd ^ va) >>> 0, 16);
  vc = (vc + vd) >>> 0;
  vb = rotl32((vb ^ vc) >>> 0, 12);
  va = (va + vb) >>> 0;
  vd = rotl32((vd ^ va) >>> 0, 8);
  vc = (vc + vd) >>> 0;
  vb = rotl32((vb ^ vc) >>> 0, 7);

  s[a] = va;
  s[b] = vb;
  s[c] = vc;
  s[d] = vd;
}

/**
 * Pure RFC 8439 §2.3 ChaCha20 block function (32-byte key, 32-bit counter, 12-byte nonce -> 64 bytes).
 */
export function chacha20Block(key: Uint8Array, counter: number, nonce: Uint8Array): Uint8Array {
  if (key.length !== 32) {
    throw new RangeError("ChaCha20 key must be exactly 32 bytes.");
  }
  if (nonce.length !== 12) {
    throw new RangeError("ChaCha20 nonce must be exactly 12 bytes.");
  }
  if (!Number.isInteger(counter) || counter < 0 || counter > 0xffffffff) {
    throw new RangeError("ChaCha20 counter must be a uint32.");
  }

  const initial = new Uint32Array(16);
  // "expand 32-byte k"
  initial[0] = 0x61707865;
  initial[1] = 0x3320646e;
  initial[2] = 0x79622d32;
  initial[3] = 0x6b206574;

  for (let i = 0; i < 8; i += 1) {
    initial[4 + i] = readU32LE(key, i * 4);
  }
  initial[12] = counter >>> 0;
  initial[13] = readU32LE(nonce, 0);
  initial[14] = readU32LE(nonce, 4);
  initial[15] = readU32LE(nonce, 8);

  const working = new Uint32Array(initial);
  for (let round = 0; round < 10; round += 1) {
    // Column rounds
    quarterRound(working, 0, 4, 8, 12);
    quarterRound(working, 1, 5, 9, 13);
    quarterRound(working, 2, 6, 10, 14);
    quarterRound(working, 3, 7, 11, 15);
    // Diagonal rounds
    quarterRound(working, 0, 5, 10, 15);
    quarterRound(working, 1, 6, 11, 12);
    quarterRound(working, 2, 7, 8, 13);
    quarterRound(working, 3, 4, 9, 14);
  }

  const out = new Uint8Array(64);
  for (let i = 0; i < 16; i += 1) {
    writeU32LE(out, i * 4, (working[i]! + initial[i]!) >>> 0);
  }
  return out;
}

export interface ChaCha20DrbgProvider extends HostEntropyProvider {
  readonly algorithm: typeof CHACHA20_DRBG_ALGORITHM;
  readonly cryptographic: true;
  rekey(newKeyHex: string, newNonceHex?: string): void;
}

interface DomainDrbgBuffer {
  counter: number;
  offset: number;
  block: Uint8Array;
  draws: number;
}

/**
 * Creates a mutable `HostEntropyProvider` backed by `Xoshiro256**` (for local play & headless Arena).
 */
export function createXoshiro256EntropyProvider(seed: string | number): HostEntropyProvider {
  let state = createRngV2(seed);

  return {
    algorithm: RNG_V2_ALGORITHM,
    cryptographic: false,
    nextUint32(domain: RngV2Domain): number {
      const draw = nextUint32V2(state, domain);
      state = draw.next;
      return draw.value;
    },
    nextFloat(domain: RngV2Domain): number {
      const draw = nextFloatV2(state, domain);
      state = draw.next;
      return draw.value;
    },
    nextInt(minInclusive: number, maxInclusive: number, domain: RngV2Domain): number {
      const draw = nextIntV2(state, minInclusive, maxInclusive, domain);
      state = draw.next;
      return draw.value;
    },
    rollDie(sides: number, domain: RngV2Domain): number {
      const draw = rollDieV2(state, sides, domain);
      state = draw.next;
      return draw.value;
    },
    shuffle<T>(items: readonly T[], domain: RngV2Domain): T[] {
      const draw = shuffleV2(state, items, domain);
      state = draw.next;
      return draw.value;
    },
    snapshot(): Readonly<Record<string, unknown>> {
      return snapshotRngV2(state) as unknown as Readonly<Record<string, unknown>>;
    },
  };
}

/**
 * Creates a prediction-resistant keyed ChaCha20 DRBG `HostEntropyProvider` for `RemoteGameHost` PvP.
 * Each domain derives an independent nonce so draws in one domain never correlate with another.
 */
export function createChaCha20DrbgProvider(
  keyHex: string,
  nonceHex = "000000000000000000000000",
): ChaCha20DrbgProvider {
  if (!HEX_64_RE.test(keyHex)) {
    throw new RangeError("ChaCha20 DRBG key must be exactly 64 hexadecimal characters (256 bits).");
  }
  if (!HEX_24_RE.test(nonceHex)) {
    throw new RangeError("ChaCha20 DRBG nonce must be exactly 24 hexadecimal characters (96 bits).");
  }

  let key = hexToBytes(keyHex.toLowerCase());
  let baseNonce = hexToBytes(nonceHex.toLowerCase());
  const buffers = new Map<RngV2Domain, DomainDrbgBuffer>();

  function resetBuffers(): void {
    buffers.clear();
    for (const domain of RNG_V2_DOMAINS) {
      buffers.set(domain, {
        counter: 1,
        offset: 64,
        block: new Uint8Array(64),
        draws: 0,
      });
    }
  }
  resetBuffers();

  function domainNonce(domain: RngV2Domain): Uint8Array {
    const idx = RNG_V2_DOMAINS.indexOf(domain);
    const out = new Uint8Array(baseNonce);
    out[0] = (out[0]! ^ ((idx + 1) & 0xff)) & 0xff;
    out[11] = (out[11]! ^ (((idx + 1) * 0x5d) & 0xff)) & 0xff;
    return out;
  }

  function drawU32(domain: RngV2Domain): number {
    const buf = buffers.get(domain)!;
    if (buf.offset >= 64) {
      buf.block = chacha20Block(key, buf.counter, domainNonce(domain));
      buf.counter = (buf.counter + 1) >>> 0;
      buf.offset = 0;
    }
    const val = readU32LE(buf.block, buf.offset);
    buf.offset += 4;
    buf.draws += 1;
    return val;
  }

  function nextInt(minInclusive: number, maxInclusive: number, domain: RngV2Domain): number {
    if (!Number.isInteger(minInclusive) || !Number.isInteger(maxInclusive)) {
      throw new RangeError("minInclusive and maxInclusive must be integers.");
    }
    if (maxInclusive < minInclusive) {
      throw new RangeError("maxInclusive must be greater than or equal to minInclusive.");
    }
    if (minInclusive === maxInclusive) {
      return minInclusive;
    }
    const span = maxInclusive - minInclusive + 1;
    if (span > 0x100000000) {
      throw new RangeError("Range span must not exceed 2^32.");
    }
    if (span === 0x100000000) {
      return minInclusive + drawU32(domain);
    }
    const limit = Math.floor(0x100000000 / span) * span;
    while (true) {
      const value = drawU32(domain);
      if (value < limit) {
        return minInclusive + (value % span);
      }
    }
  }

  return {
    algorithm: CHACHA20_DRBG_ALGORITHM,
    cryptographic: true,
    nextUint32(domain: RngV2Domain): number {
      return drawU32(domain);
    },
    nextFloat(domain: RngV2Domain): number {
      const hi = drawU32(domain);
      const lo = drawU32(domain);
      const u53 = (hi >>> 5) * 67108864 + (lo >>> 6);
      return u53 / 9007199254740992;
    },
    nextInt,
    rollDie(sides: number, domain: RngV2Domain): number {
      if (!Number.isInteger(sides) || sides < 2) {
        throw new RangeError("sides must be an integer >= 2.");
      }
      return nextInt(1, sides, domain);
    },
    shuffle<T>(items: readonly T[], domain: RngV2Domain): T[] {
      const result = [...items];
      for (let i = result.length - 1; i > 0; i -= 1) {
        const j = nextInt(0, i, domain);
        const tmp = result[i]!;
        result[i] = result[j]!;
        result[j] = tmp;
      }
      return result;
    },
    rekey(newKeyHex: string, newNonceHex?: string): void {
      if (!HEX_64_RE.test(newKeyHex)) {
        throw new RangeError("ChaCha20 DRBG key must be 64 hex chars.");
      }
      if (newNonceHex !== undefined && !HEX_24_RE.test(newNonceHex)) {
        throw new RangeError("ChaCha20 DRBG nonce must be 24 hex chars.");
      }
      key = hexToBytes(newKeyHex.toLowerCase());
      if (newNonceHex !== undefined) {
        baseNonce = hexToBytes(newNonceHex.toLowerCase());
      }
      resetBuffers();
    },
    snapshot(): Readonly<Record<string, unknown>> {
      const domainSnapshots: Record<string, { readonly counter: number; readonly offset: number; readonly draws: number }> = {};
      for (const domain of RNG_V2_DOMAINS) {
        const buf = buffers.get(domain)!;
        domainSnapshots[domain] = {
          counter: buf.counter,
          offset: buf.offset,
          draws: buf.draws,
        };
      }
      return {
        algorithm: CHACHA20_DRBG_ALGORITHM,
        cryptographic: true,
        // Never leak raw secret key in public snapshots; only non-secret nonce & counters.
        nonceHex: bytesToHex(baseNonce),
        domains: domainSnapshots,
      };
    },
  };
}
