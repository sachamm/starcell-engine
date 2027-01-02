import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createRng, nextInt, nextUint32, rollDie, shuffle } from "../../engine/core/rng.js";
import {
  createRngForTier,
  getTotalDrawsAny,
  isRngV2State,
  nextIntRouted,
  nextUint32Routed,
  restoreAnyRng,
  rollDieRouted,
  shuffleRouted,
} from "../../engine/core/rng-adapter.js";
import {
  CHACHA20_DRBG_ALGORITHM,
  chacha20Block,
  createChaCha20DrbgProvider,
  createRngV2,
  createXoshiro256EntropyProvider,
  drawHqSubstreamUint32,
  getTotalDrawsV2,
  HQ_SUBSTREAMS,
  nextFloatV2,
  nextHqSubstreamInt,
  nextIntV2,
  nextUint32V2,
  nextUint64V2,
  parseCanonicalSeed256,
  restoreRngV2,
  RNG_V2_ALGORITHM,
  RNG_V2_DOMAINS,
  rollDieV2,
  rollHqSubstreamDie,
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

  it("produces deterministic streams across all 9 named domains with strict domain independence", () => {
    assert.deepEqual(RNG_V2_DOMAINS, [
      "setup", "action_deck", "galactic_deck", "secrets", "combat", "detection", "search", "movement", "hq",
    ]);
    let a = createRngV2(12345);
    const b = createRngV2(12345);
    assert.equal(a.initializationVersion, 3);
    assert.deepEqual(a.hqSubCounters, { courier: 0, sweep: 0, exclusions: 0 });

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

  it("upgrades an eight-domain fixture and preserves each independently advanced stream", () => {
    const seed = "0123456789abcdef".repeat(4);
    const initial = createRngV2(seed);
    let rng = initial;
    const domains = RNG_V2_DOMAINS.slice(0, 8);
    // Next words recorded before the initialization version changed.
    const expected = [
      0x5e8b7220, 0x44c4aa50, 0xe559f96b, 0x86d39db5,
      0x84c0ee43, 0x2577cef3, 0xe9c8a084, 0xef514e4b,
    ];
    for (const [i, domain] of domains.entries()) {
      for (let n = 0; n <= i; n += 1) rng = nextUint32V2(rng, domain).next;
    }
    const streams = Object.fromEntries(domains.map((domain) => [domain, rng.streams[domain]]));
    const fixture = { algorithm: RNG_V2_ALGORITHM, initializationVersion: 2, seed, streams };
    const restored = restoreRngV2(fixture);
    assert.deepEqual(restored, rng);
    assert.deepEqual(restoreAnyRng(fixture), restored);
    for (const [i, domain] of domains.entries()) {
      assert.equal(nextUint32V2(restored, domain).value, expected[i]);
    }
    assert.throws(() => restoreRngV2({ ...fixture, streams: { ...streams, movement: null } }));
    assert.throws(() => restoreRngV2({ ...rng, initializationVersion: 2 }));
  });

  it("reproduces interleaved HQ words and dice across a saved turn", () => {
    const vectors = {
      courier: [[0x218cc0f3, 6], [0xf92ae9a7, 2]],
      sweep: [[0x8c5d4f48, 1], [0x67d5d5c4, 3]],
      exclusions: [[0xbe7ce1c5, 2], [0x0daea6cf, 6]],
    } as const;
    let rng = createRngV2("0".repeat(64));
    for (const counter of [0, 1] as const) {
      for (const name of HQ_SUBSTREAMS) {
        const [word, die] = vectors[name][counter];
        const raw = drawHqSubstreamUint32(rng, name);
        assert.equal(raw.value, word);
        assert.deepEqual(rollHqSubstreamDie(rng, 6, name), { value: die, next: raw.next });
        assert.deepEqual(raw.next.streams, rng.streams);
        assert.deepEqual(raw.next.hqSubCounters, { ...rng.hqSubCounters, [name]: counter + 1 });
        rng = raw.next;
      }
      rng = restoreRngV2(JSON.parse(JSON.stringify(snapshotRngV2(rng))));
    }
    for (const domain of RNG_V2_DOMAINS) rng = nextUint32V2(rng, domain).next;
    assert.equal(getTotalDrawsV2(rng), 15);
  });

  it("counts rejected HQ words without advancing siblings or the shared cursor", () => {
    const rng = createRngV2(0);
    const draw = nextHqSubstreamInt(rng, 0, 0x80000000, "sweep");
    assert.equal(draw.value, 0x67d5d5c4);
    assert.deepEqual(draw.next.hqSubCounters, { courier: 0, sweep: 2, exclusions: 0 });
    assert.deepEqual(draw.next.streams, rng.streams);
    assert.equal(getTotalDrawsV2(draw.next), 2);
    assert.equal(nextHqSubstreamInt(draw.next, 5, 5, "sweep").next, draw.next);
    assert.throws(() => rollHqSubstreamDie(rng, 1, "sweep"), RangeError);
    assert.throws(() => restoreRngV2({ ...rng, hqSubCounters: undefined }));
    for (const sweep of [-1, 1.5, 2 ** 53, undefined]) {
      assert.throws(() => restoreRngV2({ ...rng, hqSubCounters: { ...rng.hqSubCounters, sweep } }));
    }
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

describe("Tier RNG routing", () => {
  const hq = { legacyStream: "dice", v3Domain: "hq", hqSubStream: "courier" } as const;
  const deck = { legacyStream: "deck", v3Domain: "action_deck" } as const;
  const items = [1, 2, 3, 4] as const;

  for (const tier of ["star_system", "galactic"] as const) {
    it(`preserves legacy dice and deck draws for ${tier}`, () => {
      const rng = createRngForTier(tier, 123);
      const legacy = createRng(123);
      assert.equal(isRngV2State(rng), false);
      assert.equal(rng.seed.length, 32);
      assert.deepEqual(nextUint32Routed(rng, hq), nextUint32(legacy, "dice"));
      assert.deepEqual(nextIntRouted(rng, 2, 11, hq), nextInt(legacy, 2, 11, "dice"));
      assert.deepEqual(rollDieRouted(rng, 6, hq), rollDie(legacy, 6, "dice"));
      const shuffled = shuffleRouted(rng, items, deck);
      assert.deepEqual(shuffled, shuffle(legacy, items, "deck"));
      assert.deepEqual(restoreAnyRng(shuffled.next), shuffled.next);
      assert.equal(getTotalDrawsAny(shuffled.next), 3);
    });
  }

  it("routes province draws and shuffles to ordinary domains and HQ counters", () => {
    const rng = createRngForTier("province", 0);
    assert.ok(isRngV2State(rng));
    assert.equal(rng.seed.length, 64);
    assert.equal(rng.initializationVersion, 3);
    assert.deepEqual(nextUint32Routed(rng, deck), nextUint32V2(rng, "action_deck"));
    assert.deepEqual(nextIntRouted(rng, 2, 11, deck), nextIntV2(rng, 2, 11, "action_deck"));
    assert.deepEqual(rollDieRouted(rng, 6, deck), rollDieV2(rng, 6, "action_deck"));
    assert.deepEqual(shuffleRouted(rng, items, deck), shuffleV2(rng, items, "action_deck"));
    assert.deepEqual(nextUint32Routed(rng, hq), drawHqSubstreamUint32(rng, "courier"));
    assert.deepEqual(nextIntRouted(rng, 2, 11, hq), nextHqSubstreamInt(rng, 2, 11, "courier"));
    assert.deepEqual(rollDieRouted(rng, 6, hq), rollHqSubstreamDie(rng, 6, "courier"));
    const shuffled = shuffleRouted(rng, items, hq);
    assert.deepEqual(shuffled, shuffleRouted(restoreAnyRng(rng), items, hq));
    assert.deepEqual(shuffled.next, { ...rng, hqSubCounters: { courier: 3, sweep: 0, exclusions: 0 } });
    assert.equal(getTotalDrawsAny(shuffled.next), 3);
    assert.throws(() => restoreAnyRng({ algorithm: "unknown" }), RangeError);
  });
});
