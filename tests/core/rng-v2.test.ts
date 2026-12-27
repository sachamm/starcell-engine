import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CHACHA20_DRBG_ALGORITHM,
  chacha20Block,
  createChaCha20DrbgProvider,
  createRngV2,
  createXoshiro256EntropyProvider,
  getTotalDrawsV2,
  nextFloatV2,
  nextIntV2,
  nextUint32V2,
  nextUint64V2,
  parseCanonicalSeed256,
  restoreRngV2,
  RNG_V2_ALGORITHM,
  RNG_V2_DOMAINS,
  rollDieV2,
  shuffleV2,
  snapshotRngV2,
} from "../../engine/core/rng-v2.js";

describe("Host 256-bit Xoshiro256** Domain-Split PRNG & ChaCha20 DRBG", () => {
  it("normalizes 256-bit hex, 128-bit hex, and uint32 seeds deterministically", () => {
    const hex64 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    assert.equal(parseCanonicalSeed256(hex64.toUpperCase()), hex64);
    assert.equal(parseCanonicalSeed256(42).length, 64);
    assert.equal(parseCanonicalSeed256("a".repeat(32)), `${"a".repeat(32)}${"0".repeat(32)}`);
    assert.throws(() => parseCanonicalSeed256("not-hex"), RangeError);
    assert.throws(() => parseCanonicalSeed256(-1), RangeError);
  });

  it("produces deterministic streams across all 8 named domains with strict domain independence", () => {
    assert.equal(RNG_V2_DOMAINS.length, 8);
    let a = createRngV2(12345);
    let b = createRngV2(12345);

    // Advance `combat` 50 times in `a`, verify `action_deck` and `secrets` are untouched vs `b`.
    for (let i = 0; i < 50; i += 1) {
      a = nextUint64V2(a, "combat").next;
    }

    for (const domain of RNG_V2_DOMAINS) {
      if (domain === "combat") continue;
      const drawA = nextUint32V2(a, domain);
      const drawB = nextUint32V2(b, domain);
      assert.equal(drawA.value, drawB.value, `Domain "${domain}" must be independent of combat draws`);
    }

    assert.equal(getTotalDrawsV2(a), 50);
  });

  it("supports JSON snapshot/restore and rejects corrupted or all-zero states", () => {
    let rng = createRngV2(999);
    rng = rollDieV2(rng, 6, "detection").next;
    rng = shuffleV2(rng, ["a", "b", "c", "d", "e"], "action_deck").next;

    const snap = JSON.parse(JSON.stringify(snapshotRngV2(rng)));
    const restored = restoreRngV2(snap);
    assert.deepEqual(restored, rng);
    assert.equal(nextUint32V2(restored, "search").value, nextUint32V2(rng, "search").value);

    // All-zero state rejection
    const tampered = snapshotRngV2(rng) as unknown as {
      streams: Record<string, { s: string[]; draws: number }>;
    };
    tampered.streams["setup"]!.s = ["0".repeat(16), "0".repeat(16), "0".repeat(16), "0".repeat(16)];
    assert.throws(() => restoreRngV2(tampered), RangeError);
  });

  it("matches the official RFC 8439 §2.3.2 ChaCha20 block test vector", () => {
    const key = new Uint8Array(32);
    for (let i = 0; i < 32; i += 1) key[i] = i;
    const nonce = new Uint8Array([
      0x00, 0x00, 0x00, 0x09, 0x00, 0x00, 0x00, 0x4a, 0x00, 0x00, 0x00, 0x00,
    ]);
    const block = chacha20Block(key, 1, nonce);

    // RFC 8439 §2.3.2 expected first 16 bytes & last 4 bytes
    const expectedFirst16 = [
      0x10, 0xf1, 0xe7, 0xe4, 0xd1, 0x3b, 0x59, 0x15,
      0x50, 0x0f, 0xdd, 0x1f, 0xa3, 0x20, 0x71, 0xc4,
    ];
    for (let i = 0; i < 16; i += 1) {
      assert.equal(block[i], expectedFirst16[i], `Byte ${i} mismatch vs RFC 8439 §2.3.2`);
    }
    const expectedLast4 = [0xa2, 0x50, 0x3c, 0x4e];
    for (let i = 0; i < 4; i += 1) {
      assert.equal(block[60 + i], expectedLast4[i], `Byte ${60 + i} mismatch vs RFC 8439 §2.3.2`);
    }
  });

  it("exposes HostEntropyProvider for both Xoshiro256** and ChaCha20 DRBG with rekeying", () => {
    const xoshiro = createXoshiro256EntropyProvider(77);
    assert.equal(xoshiro.algorithm, RNG_V2_ALGORITHM);
    assert.equal(xoshiro.cryptographic, false);
    const die = xoshiro.rollDie(6, "combat");
    assert.ok(die >= 1 && die <= 6);
    const f = xoshiro.nextFloat("movement");
    assert.ok(f >= 0 && f < 1);
    const shuffled = xoshiro.shuffle([1, 2, 3, 4, 5], "galactic_deck");
    assert.deepEqual([...shuffled].sort((a, b) => a - b), [1, 2, 3, 4, 5]);

    const keyA = "11".repeat(32);
    const keyB = "22".repeat(32);
    const drbg1 = createChaCha20DrbgProvider(keyA);
    const drbg2 = createChaCha20DrbgProvider(keyA);
    assert.equal(drbg1.algorithm, CHACHA20_DRBG_ALGORITHM);
    assert.equal(drbg1.cryptographic, true);

    // Deterministic under same key + nonce
    assert.equal(drbg1.nextUint32("secrets"), drbg2.nextUint32("secrets"));
    assert.equal(drbg1.nextInt(1, 100, "combat"), drbg2.nextInt(1, 100, "combat"));

    // Snapshot never leaks the raw secret key
    const snapJson = JSON.stringify(drbg1.snapshot());
    assert.equal(snapJson.includes(keyA), false);

    // Rekeying changes future stream
    drbg1.rekey(keyB);
    const afterRekey = drbg1.nextUint32("secrets");
    const unRekeyed = drbg2.nextUint32("secrets");
    assert.notEqual(afterRekey, unRekeyed);
  });

  it("nextFloatV2 and nextIntV2 stay strictly within bounds", () => {
    let rng = createRngV2(2026);
    for (let i = 0; i < 200; i += 1) {
      const f = nextFloatV2(rng, "search");
      rng = f.next;
      assert.ok(f.value >= 0 && f.value < 1);

      const n = nextIntV2(rng, -3, 7, "detection");
      rng = n.next;
      assert.ok(n.value >= -3 && n.value <= 7);
    }
  });
});
