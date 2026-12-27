import assert from "node:assert/strict";
import test from "node:test";
import { createRng, nextFloat, nextInt, rollDie } from "../engine/core/rng.js";

test("createRng + nextFloat are deterministic and immutable", () => {
  const a0 = createRng(123456);
  const b0 = createRng(123456);

  const a1 = nextFloat(a0);
  const a2 = nextFloat(a1.next);

  const b1 = nextFloat(b0);
  const b2 = nextFloat(b1.next);

  assert.equal(a1.value, b1.value);
  assert.equal(a2.value, b2.value);
  assert.equal(a0.draws, 0);
  assert.equal(a1.next.draws, 1);
  assert.equal(a2.next.draws, 2);
});

test("rollDie stays within inclusive [1, sides] bounds", () => {
  let rng = createRng(42);
  for (let i = 0; i < 200; i += 1) {
    const draw = rollDie(rng, 6);
    assert.ok(draw.value >= 1 && draw.value <= 6);
    rng = draw.next;
  }
});

test("nextInt validates bounds", () => {
  const rng = createRng(7);
  assert.throws(() => nextInt(rng, 5, 3), RangeError);
  assert.throws(() => rollDie(rng, 1), RangeError);
  assert.throws(() => nextInt(rng, 0, 0x100000000), RangeError);
});
