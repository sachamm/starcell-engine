/**
 * Phase 3.0 Keyed Domain-Split `AgentRng` (`engine/ai/v2/rng.ts`).
 *
 * Pure ES2023 browser-safe SHA-256 keyed PRF (zero `node:*`, zero host RNG imports).
 * Formally splits AI randomness into two independent keyed domains:
 * - Observation/Belief Domain: `H(agentSeed, "belief", eventSeq, sampleIndex)`
 *   (forked per individual `eventSeq` for strict batch-partition invariance)
 * - Decision Domain: `H(agentSeed, "decide", roleObsSeq, promptOrdinal, sampleIndex)`
 *   (strictly independent of `matchSeed`, `decisionToken`, and global revision)
 */

import { canonicalStringify } from "../../core/canonical.js";
import type { AgentRng } from "../../rules/forward-model/types.js";

export type { AgentRng };

// ---------------------------------------------------------------------------
// Pure FIPS 180-4 SHA-256 (browser-safe, zero dependencies)
// ---------------------------------------------------------------------------

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr32(x: number, n: number): number {
  return ((x >>> n) | (x << (32 - n))) >>> 0;
}

function utf8Encode(str: string): Uint8Array {
  const bytes: number[] = [];
  for (let i = 0; i < str.length; i += 1) {
    let code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const low = str.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00);
        i += 1;
      }
    }
    if (code < 0x80) {
      bytes.push(code);
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code < 0x10000) {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      bytes.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    }
  }
  return new Uint8Array(bytes);
}

export function agentSha256Bytes(data: Uint8Array): Uint8Array {
  const len = data.length;
  const bitLenHi = Math.floor((len * 8) / 0x100000000);
  const bitLenLo = (len * 8) >>> 0;
  const paddedLen = Math.ceil((len + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(data);
  padded[len] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, bitLenHi, false);
  view.setUint32(paddedLen - 4, bitLenLo, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = (rotr32(w[i - 15]!, 7) ^ rotr32(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3)) >>> 0;
      const s1 = (rotr32(w[i - 2]!, 17) ^ rotr32(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10)) >>> 0;
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const S1 = (rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25)) >>> 0;
      const ch = ((e & f) ^ (~e & g)) >>> 0;
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = (rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22)) >>> 0;
      const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, h0, false);
  outView.setUint32(4, h1, false);
  outView.setUint32(8, h2, false);
  outView.setUint32(12, h3, false);
  outView.setUint32(16, h4, false);
  outView.setUint32(20, h5, false);
  outView.setUint32(24, h6, false);
  outView.setUint32(28, h7, false);
  return out;
}

export function agentSha256Hex(input: string): string {
  const digest = agentSha256Bytes(utf8Encode(input));
  let hex = "";
  for (let i = 0; i < digest.length; i += 1) {
    hex += digest[i]!.toString(16).padStart(2, "0");
  }
  return hex;
}

export function hashCanonicalSha256(value: unknown): string {
  return agentSha256Hex(canonicalStringify(value));
}

// ---------------------------------------------------------------------------
// Keyed Domain-Split AgentRng Implementation
// ---------------------------------------------------------------------------

function createKeyedAgentRngFromSeedKey(rootKeyHex: string): AgentRng {
  let blockCounter = 0;
  let wordIndex = 8;
  let currentWords = new Uint32Array(8);

  function refill(): void {
    const digest = agentSha256Bytes(utf8Encode(`${rootKeyHex}|ctr:${blockCounter}`));
    blockCounter += 1;
    const view = new DataView(digest.buffer);
    for (let i = 0; i < 8; i += 1) {
      currentWords[i] = view.getUint32(i * 4, false);
    }
    wordIndex = 0;
  }

  function nextU32(): number {
    if (wordIndex >= 8) {
      refill();
    }
    const val = currentWords[wordIndex]!;
    wordIndex += 1;
    return val >>> 0;
  }

  function nextFloat(): number {
    const hi = nextU32();
    const lo = nextU32();
    const u53 = (hi >>> 5) * 67108864 + (lo >>> 6);
    return u53 / 9007199254740992;
  }

  function nextInt(maxExclusive: number): number {
    if (!Number.isInteger(maxExclusive) || maxExclusive < 1 || maxExclusive > 0x100000000) {
      throw new RangeError("maxExclusive must be an integer in [1, 0x100000000].");
    }
    if (maxExclusive === 1) {
      return 0;
    }
    if (maxExclusive === 0x100000000) {
      return nextU32();
    }
    const limit = Math.floor(0x100000000 / maxExclusive) * maxExclusive;
    while (true) {
      const value = nextU32();
      if (value < limit) {
        return value % maxExclusive;
      }
    }
  }

  function fork(label: string): AgentRng {
    const childKey = agentSha256Hex(`${rootKeyHex}|fork|${label}`);
    return createKeyedAgentRngFromSeedKey(childKey);
  }

  return {
    nextU32,
    nextFloat,
    nextInt,
    fork,
  };
}

/**
 * Derives an Observation/Belief domain `AgentRng`:
 * `H(agentSeed, "belief", eventSeq, sampleIndex)`.
 *
 * Keyed per individual `eventSeq` so belief updates are strictly batch-partition invariant.
 */
export function deriveBeliefEventRng(
  agentSeed: string,
  eventSeq: number,
  sampleIndex = 0,
): AgentRng {
  if (!Number.isInteger(eventSeq) || eventSeq < 0) {
    throw new RangeError("eventSeq must be a non-negative integer.");
  }
  if (!Number.isInteger(sampleIndex) || sampleIndex < 0) {
    throw new RangeError("sampleIndex must be a non-negative integer.");
  }
  const key = agentSha256Hex(`v2|${agentSeed}|belief|${eventSeq}|${sampleIndex}`);
  return createKeyedAgentRngFromSeedKey(key);
}

/**
 * Derives a Decision domain `AgentRng`:
 * `H(agentSeed, "decide", roleObsSeq, promptOrdinal, sampleIndex)`.
 *
 * Strictly independent of `matchSeed`, opaque `decisionToken`, and global revision.
 */
export function deriveDecisionRng(
  agentSeed: string,
  roleObsSeq: number,
  promptOrdinal: number,
  sampleIndex = 0,
): AgentRng {
  if (!Number.isInteger(roleObsSeq) || roleObsSeq < 0) {
    throw new RangeError("roleObsSeq must be a non-negative integer.");
  }
  if (!Number.isInteger(promptOrdinal) || promptOrdinal < 0) {
    throw new RangeError("promptOrdinal must be a non-negative integer.");
  }
  if (!Number.isInteger(sampleIndex) || sampleIndex < 0) {
    throw new RangeError("sampleIndex must be a non-negative integer.");
  }
  const key = agentSha256Hex(`v2|${agentSeed}|decide|${roleObsSeq}|${promptOrdinal}|${sampleIndex}`);
  return createKeyedAgentRngFromSeedKey(key);
}
