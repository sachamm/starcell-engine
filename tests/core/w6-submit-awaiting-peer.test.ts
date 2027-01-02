import assert from "node:assert/strict";
import test from "node:test";
import type { SeatClient, SeatResult, SeatSubmitResult } from "../../engine/core/client.js";
import { LocalGameHost } from "../../engine/core/host.js";
import { LocalSeatClient } from "../../engine/core/local-client.js";
import { createRngForTier } from "../../engine/core/rng-adapter.js";
import type { ConcedeResult, PlayerSession, SessionSubmitResult } from "../../engine/core/session.js";
import { createInitialProvinceClock } from "../../engine/rules/province/fsm.js";
import { FixtureSeatClient } from "../../engine/ui/app/fixture-client.js";
import { createTestGameState } from "../rules/effects/test-helpers.js";

function fixture() {
  return new FixtureSeatClient({
    mode: "fixtures", role: "insurgent", scenarioId: "scn_spark", seed: "1", presetId: "u1_orbital",
  });
}

test("seat submissions distinguish pending acknowledgements, resolved views and errors", async () => {
  function read(result: SeatSubmitResult<"insurgent">) {
    if (!result.ok) return result.code;
    if ("awaitingPeer" in result) return result.awaitingPeer;
    return [result.view.role, result.observed.revision, result.beats.length];
  }
  const { view, observed } = await fixture().getView();
  assert.equal(read({ ok: true, awaitingPeer: true }), true);
  assert.deepEqual(read({ ok: true, view, observed, beats: [] }), ["insurgent", observed.revision, 0]);
  assert.equal(read({ ok: false, code: "STALE_REVISION", message: "Stale" }), "STALE_REVISION");
});

test("session submissions distinguish pending acknowledgements, batches and errors", () => {
  function read(result: SessionSubmitResult) {
    if (!result.ok) return result.code;
    if ("awaitingPeer" in result) return result.awaitingPeer;
    return result.batch;
  }
  const batch = new LocalGameHost(createTestGameState()).getObservationBatch("insurgent", 0);
  assert.equal(read({ ok: true, awaitingPeer: true }), true);
  assert.equal(read({ ok: true, batch }), batch);
  assert.equal(read({ ok: false, code: "INVALID_ACTION", message: "Invalid" }), "INVALID_ACTION");
});

test("only submit and submitDecision admit pending acknowledgements", () => {
  type Same<A, B> = [A, B] extends [B, A] ? true : false;
  type Seat = SeatClient<"insurgent">;
  const contracts: [
    Same<ReturnType<Seat["submit"]>, Promise<SeatSubmitResult<"insurgent">>>,
    Same<ReturnType<PlayerSession["submitDecision"]>, Promise<SessionSubmitResult>>,
    Same<ReturnType<Seat["undo"]>, Promise<SeatResult<"insurgent">>>,
    Same<ReturnType<NonNullable<Seat["rewindPhase"]>>, Promise<SeatResult<"insurgent">>>,
    Same<ReturnType<PlayerSession["concede"]>, Promise<ConcedeResult>>,
  ] = [true, true, true, true, true];
  assert.ok(contracts.every(Boolean));
});

test("local focus is bound to the current seat and listed Province hub kinds", async () => {
  const initial = createTestGameState({ province: { clock: createInitialProvinceClock() } });
  const prompt = {
    role: "insurgent", kind: "ops.reorganize", promptId: "hub",
    context: { availableKinds: ["ops.reorganize", "ops.prisoners"] },
  } as const;
  const host = new LocalGameHost({
    ...initial,
    rng: createRngForTier("province", 1),
    activeDecisionWindow: { mode: "single", prompt },
  });
  const seat = new LocalSeatClient(host, "insurgent");
  assert.equal(await new LocalSeatClient(host, "hegemony").focusHubTab("ops.prisoners"), false);
  assert.equal(await seat.focusHubTab("ops.prisoners"), true);
  assert.equal(await seat.focusHubTab("loss.allocate"), false);
  assert.equal(host.getWireDecisionRequest("insurgent")?.kind, "ops.prisoners");

  const ordinary = new LocalGameHost({
    ...initial,
    rng: createRngForTier("province", 1),
    activeDecisionWindow: { mode: "single", prompt: { ...prompt, context: {} } },
  });
  assert.equal(await new LocalSeatClient(ordinary, "insurgent").focusHubTab(prompt.kind), false);
});

test("fixture focus leaves a non-hub prompt unchanged", async () => {
  const seat = fixture();
  const before = await seat.getView();
  assert.equal(await seat.focusHubTab("ops.prisoners"), false);
  assert.deepEqual(await seat.getView(), before);
});
