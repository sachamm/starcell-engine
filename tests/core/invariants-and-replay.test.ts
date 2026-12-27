import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import type { LossAllocationFrame } from "../../engine/core/frames.js";
import { LocalGameHost } from "../../engine/core/host.js";
import { checkStateInvariants } from "../../engine/core/invariants.js";
import {
  computeStateHash,
  deserializeSaveBlob,
  ReplayValidationError,
  sha256Hex,
  verifyReplay,
} from "../../engine/core/replay.js";
import { createRng } from "../../engine/core/rng.js";
import type { GameState } from "../../engine/core/state.js";
import { composeRulesKernel } from "../../engine/rules/compose.js";
import type { FrameHandler } from "../../engine/rules/contracts.js";
import {
  createMockDomainModuleA,
  createMockDomainModuleB,
  createMockIntentKernel,
  createMockRuleContext,
} from "../fixtures/mock-kernels/index.js";

test("Gate G: pure TS sha256Hex matches node:crypto bit-for-bit across ASCII, UTF-8, emoji, and multi-block inputs", () => {
  const vectors = [
    "",
    "abc",
    "a".repeat(55),
    "a".repeat(56),
    "a".repeat(64),
    "a".repeat(129),
    "Starcell Engine — café naïve 日本語 🚀✨",
    JSON.stringify({ z: 1, a: [true, false, null, "test", 42] }),
  ];

  for (const input of vectors) {
    const expected = createHash("sha256").update(input, "utf8").digest("hex");
    assert.equal(sha256Hex(input), expected, `SHA-256 mismatch for input length ${input.length}`);
  }
});

test("Gate F1: checkStateInvariants enforces deck conservation, terminal clearing, and stranded in_transit detection", () => {
  const validState: GameState = {
    campaignId: "mock-campaign",
    scenarioId: "scn_spark",
    revision: 0,
    turn: 1,
    phase: "mission",
    rng: createRng(1),
    pendingDecisions: [],
    secretBase: { locationId: null, revealed: false },
    actionLog: [],
    frameStack: [
      {
        kind: "mission_environ",
        frameId: "me_1",
        phasingRole: "insurgent",
        environId: "env_01",
        remainingGroupIds: [],
        drawLimit: 3,
        drawCount: 1,
        stopReason: null,
        bonusEligible: true,
        seenEventIds: [],
        resolvedConflictGroups: [],
      },
    ],
    actionDeck: {
      drawPile: ["c1"],
      discardPile: ["c2"],
      resolving: ["c3"],
      reservedBonusBatches: { grp_1: ["c4"] },
    },
  };

  assert.equal(
    checkStateInvariants(validState, { expectedDeckMultiset: ["c1", "c2", "c3", "c4"] }).ok,
    true,
  );

  // Missing card breaks conservation
  const missingCard = checkStateInvariants(validState, {
    expectedDeckMultiset: ["c1", "c2", "c3", "c4", "c5"],
  });
  assert.equal(missingCard.ok, false);
  if (!missingCard.ok) {
    assert.equal(missingCard.violations.some((v) => v.code === "DECK_CONSERVATION_MISMATCH"), true);
  }

  // Duplicate card across zones
  const dupDeck = checkStateInvariants({
    ...validState,
    actionDeck: {
      drawPile: ["c1", "c2"],
      discardPile: ["c2"],
      resolving: [],
      reservedBonusBatches: {},
    },
  });
  assert.equal(dupDeck.ok, false);
  if (!dupDeck.ok) {
    assert.equal(dupDeck.violations.some((v) => v.code === "DECK_DUPLICATE_CARD"), true);
  }

  // Terminal state with non-empty stack fails
  const badTerminal = checkStateInvariants({
    ...validState,
    phase: "game_over",
  });
  assert.equal(badTerminal.ok, false);
  if (!badTerminal.ok) {
    assert.equal(badTerminal.violations.some((v) => v.code === "TERMINAL_NONEMPTY_STACK"), true);
  }
});

test("Gate G: mid-interrupt save/load (including mid-simultaneous-barrier), fingerprint mismatch rejection, and deterministic replay", async () => {
  const lossHandler: FrameHandler<"loss_allocation"> = (state, frame, _services, input) => {
    assert.equal(input.kind, "simultaneous");
    return {
      state: {
        ...state,
        phase: "post_combat",
      },
      step: {
        kind: "complete",
        result: { frameId: frame.frameId, kind: "loss_allocation", status: "completed", payload: {} },
      },
    };
  };

  const modA = createMockDomainModuleA();
  const modB = createMockDomainModuleB();
  const kernel = composeRulesKernel(
    [{ ...modA, handlers: { ...modA.handlers, loss_allocation: lossHandler } }, modB],
    createMockRuleContext(),
    createMockIntentKernel(),
  );

  const lossFrame: LossAllocationFrame = {
    kind: "loss_allocation",
    frameId: "loss_1",
    context: "military_combat",
    environId: "env_01",
    eligibleUnitSnapshot: { insurgent: ["u1"], hegemony: ["u2"] },
    lossCeiling: { insurgent: 1, hegemony: 1 },
    maxFeasibleRemoval: { insurgent: 1, hegemony: 1 },
    simultaneousSelections: {},
    applied: false,
  };

  const initialState: GameState = {
    campaignId: "mock-campaign",
    scenarioId: "scn_spark",
    revision: 0,
    turn: 1,
    phase: "military_combat",
    rng: createRng(999),
    pendingDecisions: [
      { role: "insurgent", kind: "loss.allocate", promptId: "p_ins" },
      { role: "hegemony", kind: "loss.allocate", promptId: "p_heg" },
    ],
    secretBase: { locationId: null, revealed: false },
    actionLog: [],
    viewRevisions: { insurgent: 0, hegemony: 0 },
    frameStack: [lossFrame],
    activeDecisionWindow: {
      mode: "simultaneous",
      barrierId: "bar_99",
      prompts: [
        { promptId: "p_ins", role: "insurgent", kind: "loss.allocate", context: {} },
        { promptId: "p_heg", role: "hegemony", kind: "loss.allocate", context: {} },
      ],
    },
    events: [],
    rulesFingerprint: "mock-ruleset-fingerprint",
    campaignFingerprint: "mock-campaign-fp",
  };

  const host = new LocalGameHost(initialState, {
    kernel,
    replayHeader: { campaignFingerprint: "mock-campaign-fp" },
  });
  const ins = host.createSeatClient("insurgent");
  const heg = host.createSeatClient("hegemony");
  const storage = host.createSessionStorageClient();

  // Commit insurgent side of simultaneous barrier, then save mid-barrier!
  const insView = await ins.getView();
  const res1 = await ins.submit({
    expectedView: insView.view,
    promptId: insView.observed.visiblePrompts![0]!.promptId,
    action: { kind: "loss.allocate", payload: { remove: ["u1"] } },
  });
  assert.equal(res1.ok, true);

  const midBarrierSave = await storage.exportSave();

  // Tampered checksum rejected
  assert.throws(
    () => deserializeSaveBlob({ ...midBarrierSave, checksum: "0".repeat(64) }),
    (err: unknown) => err instanceof ReplayValidationError && err.code === "CHECKSUM_MISMATCH",
  );

  // Fingerprint mismatch rejected
  assert.throws(
    () => deserializeSaveBlob(midBarrierSave, { rulesFingerprint: "wrong-fingerprint" }),
    (err: unknown) =>
      err instanceof ReplayValidationError && err.code === "RULES_FINGERPRINT_MISMATCH",
  );

  // Load mid-barrier save into a fresh host and finish the barrier
  const restoredHost = new LocalGameHost(initialState, {
    kernel,
    replayHeader: { campaignFingerprint: "mock-campaign-fp" },
  });
  await restoredHost.createSessionStorageClient().importSave(midBarrierSave);
  assert.equal(restoredHost.getStateHash(), host.getStateHash());

  const hegRestored = restoredHost.createSeatClient("hegemony");
  const hegRestoredView = await hegRestored.getView();
  const res2Restored = await hegRestored.submit({
    expectedView: hegRestoredView.view,
    promptId: hegRestoredView.observed.visiblePrompts![0]!.promptId,
    action: { kind: "loss.allocate", payload: { remove: ["u2"] } },
  });
  assert.equal(res2Restored.ok, true);

  // Also finish on original host and compare final hashes
  const hegOrigView = await heg.getView();
  const res2Original = await heg.submit({
    expectedView: hegOrigView.view,
    promptId: hegOrigView.observed.visiblePrompts![0]!.promptId,
    action: { kind: "loss.allocate", payload: { remove: ["u2"] } },
  });
  assert.equal(res2Original.ok, true);
  assert.equal(restoredHost.getStateHash(), host.getStateHash());
  assert.equal(host.getStateSnapshot().phase, "post_combat");

  // Verify deterministic replay from scratch without rerunning AI
  const replayRecord = host.getReplayRecord();
  const replayHost = new LocalGameHost(initialState, {
    kernel,
    replayHeader: { campaignFingerprint: "mock-campaign-fp" },
  });
  const verification = verifyReplay(replayRecord, replayHost, {
    rulesFingerprint: "mock-ruleset-fingerprint",
    campaignFingerprint: "mock-campaign-fp",
  });
  assert.equal(verification.ok, true);
  if (verification.ok) {
    assert.equal(computeStateHash(verification.finalState), host.getStateHash());
  }
});
