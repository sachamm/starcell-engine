import assert from "node:assert/strict";
import test from "node:test";
import {
  createRng,
  getTotalDraws,
  nextFloat,
  nextInt,
  nextUint32,
  parseCanonicalSeed,
  restoreRng,
  RNG_ALGORITHM,
  RNG_INITIALIZATION_VERSION,
  rollDie,
  shuffle,
  snapshotRng,
} from "../engine/core/rng.js";

test("parseCanonicalSeed normalizes 32-hex-char 128-bit seeds and uint32 numbers", () => {
  assert.equal(
    parseCanonicalSeed("0123456789ABCDEFfedcba9876543210"),
    "0123456789abcdeffedcba9876543210",
  );
  assert.equal(parseCanonicalSeed(0), "00000000000000000000000000000000");
  assert.equal(parseCanonicalSeed(0x04030201), "01020304000000000000000000000000");

  assert.throws(() => parseCanonicalSeed("not-hex"), RangeError);
  assert.throws(() => parseCanonicalSeed("0123"), RangeError);
  assert.throws(() => parseCanonicalSeed(-1), RangeError);
  assert.throws(() => parseCanonicalSeed(0x100000000), RangeError);
});

test("xoshiro128ss-v1 is deterministic, immutable, and matches golden vectors", () => {
  const seed = "00112233445566778899aabbccddeeff";
  const a0 = createRng(seed);
  const b0 = createRng(seed);

  assert.equal(a0.algorithm, RNG_ALGORITHM);
  assert.equal(a0.initializationVersion, RNG_INITIALIZATION_VERSION);
  assert.equal(a0.seed, seed);
  assert.equal(getTotalDraws(a0), 0);

  const a1 = nextUint32(a0, "dice");
  const a2 = nextUint32(a1.next, "dice");
  const a3 = nextUint32(a2.next, "dice");

  const b1 = nextUint32(b0, "dice");
  const b2 = nextUint32(b1.next, "dice");
  const b3 = nextUint32(b2.next, "dice");

  assert.equal(a1.value, b1.value);
  assert.equal(a2.value, b2.value);
  assert.equal(a3.value, b3.value);
  assert.equal(a0.streams.dice.draws, 0);
  assert.equal(a3.next.streams.dice.draws, 3);

  // Golden vector check: pin exact outputs for xoshiro128ss-v1
  const setup1 = nextUint32(a0, "setup");
  const deck1 = nextUint32(a0, "deck");
  assert.equal(a1.value, 1717055635);
  assert.equal(a2.value, 2308605615);
  assert.equal(a3.value, 1940358035);
  assert.equal(setup1.value, 3777875539);
  assert.equal(deck1.value, 3688573780);
});

test("named streams (setup, dice, deck) are completely independent", () => {
  const rng0 = createRng("abcdef0123456789abcdef0123456789");

  const d1 = nextUint32(rng0, "dice");
  assert.equal(d1.next.streams.dice.draws, 1);
  assert.equal(d1.next.streams.setup.draws, 0);
  assert.equal(d1.next.streams.deck.draws, 0);

  // Advancing setup and deck does not alter dice's next output
  const afterSetup = nextUint32(d1.next, "setup").next;
  const afterDeck = nextUint32(afterSetup, "deck").next;
  const d2A = nextUint32(d1.next, "dice");
  const d2B = nextUint32(afterDeck, "dice");
  assert.equal(d2A.value, d2B.value);
});

test("guaranteed outcomes and trivial shuffles consume 0 raw RNG outputs", () => {
  const rng0 = createRng(42);
  const singleInt = nextInt(rng0, 5, 5, "dice");
  assert.equal(singleInt.value, 5);
  assert.equal(getTotalDraws(singleInt.next), 0);

  const emptyShuffle = shuffle(rng0, [], "deck");
  assert.deepEqual(emptyShuffle.value, []);
  assert.equal(getTotalDraws(emptyShuffle.next), 0);

  const singletonShuffle = shuffle(rng0, ["only"], "deck");
  assert.deepEqual(singletonShuffle.value, ["only"]);
  assert.equal(getTotalDraws(singletonShuffle.next), 0);
});

test("shuffle performs canonical top-down Fisher-Yates without mutating input", () => {
  const input = [1, 2, 3, 4, 5, 6, 7, 8];
  const rng0 = createRng("deadbeef00000000cafebabe11111111");
  const s1 = shuffle(rng0, input, "deck");
  const s2 = shuffle(rng0, input, "deck");

  assert.deepEqual(input, [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.deepEqual(s1.value, s2.value);
  assert.deepEqual([...s1.value].sort((a, b) => a - b), input);
  assert.ok(s1.next.streams.deck.draws >= input.length - 1);
  assert.equal(s1.next.streams.dice.draws, 0);
});

test("snapshotRng and restoreRng round-trip cleanly and reject all-zero stream states", () => {
  const rng0 = createRng("11223344556677889900aabbccddeeff");
  const rng1 = rollDie(rng0, 6).next;
  const json = JSON.stringify(snapshotRng(rng1));
  const restored = restoreRng(JSON.parse(json));

  assert.equal(nextUint32(rng1, "dice").value, nextUint32(restored, "dice").value);

  const badZero = JSON.parse(json) as { streams: { dice: { s: number[] } } };
  badZero.streams.dice.s = [0, 0, 0, 0];
  assert.throws(() => restoreRng(badZero), RangeError);
});

test("rollDie and nextFloat stay within bounds and show reasonable uniform distribution", () => {
  let rng = createRng("00000000000000000000000000000000");
  const counts = [0, 0, 0, 0, 0, 0];
  const total = 6000;
  for (let i = 0; i < total; i += 1) {
    const draw = rollDie(rng, 6);
    assert.ok(draw.value >= 1 && draw.value <= 6);
    counts[draw.value - 1]! += 1;
    rng = draw.next;
  }
  for (const c of counts) {
    assert.ok(c > 850 && c < 1150, `Unexpected die face count: ${c}`);
  }

  const f = nextFloat(rng);
  assert.ok(f.value >= 0 && f.value < 1);
});

test("nextInt and rollDie validate bounds", () => {
  const rng = createRng(7);
  assert.throws(() => nextInt(rng, 5, 3), RangeError);
  assert.throws(() => rollDie(rng, 1), RangeError);
  assert.throws(() => nextInt(rng, 0, 0x100000000), RangeError);
});

test("C-P2-8: restoreRng and nextUint32 enforce safe-integer draw counts and prevent counter/total overflow", () => {
  const base = createRng(42);
  const unsafeSingle = {
    ...base,
    streams: {
      ...base.streams,
      dice: { ...base.streams.dice, draws: Number.MAX_SAFE_INTEGER + 2 },
    },
  };
  assert.throws(() => restoreRng(unsafeSingle), RangeError);

  const unsafeTotal = {
    ...base,
    streams: {
      setup: { ...base.streams.setup, draws: Number.MAX_SAFE_INTEGER },
      dice: { ...base.streams.dice, draws: 1 },
      deck: { ...base.streams.deck, draws: 0 },
    },
  };
  assert.throws(() => restoreRng(unsafeTotal), RangeError);

  const atLimit = {
    ...base,
    streams: {
      ...base.streams,
      dice: { ...base.streams.dice, draws: Number.MAX_SAFE_INTEGER },
    },
  };
  assert.throws(() => nextUint32(atLimit, "dice"), RangeError);
});
