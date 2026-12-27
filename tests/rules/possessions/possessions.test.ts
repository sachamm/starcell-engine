import assert from "node:assert/strict";
import test from "node:test";
import {
  activatePossessionMode,
  canActivatePossessionMode,
  countPossessionPassengerSlots,
  disposeDetectionElimination,
  disposeExclusiveTransportIfUnstacked,
  disposeOperativeEquipment,
  disposeReturnToDeck,
  findEligibleEliteOfficerTransportRecipients,
  grantReplacementStandardTransport,
  operativeCombatPossessionModifier,
  rearrangePossessionsAndTransports,
  rollPerCombatBreakdowns,
} from "../../../engine/rules/possessions/index.js";
import { createTestGameState, createTestRuleContext } from "../effects/test-helpers.js";

test("Appendix B.1 all 5 disposal paths work deterministically", () => {
  const ctx = createTestRuleContext();
  const base = createTestGameState();

  // Path 1: Return to deck
  const p1 = disposeReturnToDeck(base, { kind: "possession", id: "synth_shield" }, "insurgent");
  assert.equal(p1.state.board!.possessions["synth_shield"]!.zone, "deck");
  assert.equal(p1.state.board!.possessions["synth_shield"]!.ownerOperativeId, null);

  // Path 2: Detection E permanently removes transport, aboard operatives, and their possessions
  const p2 = disposeDetectionElimination(base, "tr_heg_excl", ["op_ins_1"], "hegemony");
  assert.equal(p2.state.board!.transports["tr_heg_excl"]!.zone, "removed");
  assert.equal(p2.state.board!.operatives["op_ins_1"]!.lane, "eliminated");
  assert.equal(p2.state.board!.possessions["synth_shield"]!.zone, "removed");

  // Path 3: Operative killed in Environ -> non-transport possessions permanently removed
  const p3 = disposeOperativeEquipment(base, "op_ins_1", "killed", ctx);
  assert.equal(p3.state.board!.possessions["synth_shield"]!.zone, "removed");

  // Path 4: Operative captured in Environ -> non-transport possessions confiscated permanently
  const p4 = disposeOperativeEquipment(base, "op_ins_1", "captured", ctx, { captorRole: "hegemony" });
  assert.equal(p4.state.board!.possessions["synth_shield"]!.zone, "confiscated");
  assert.equal(p4.state.board!.possessions["synth_shield"]!.confiscatedByRole, "hegemony");

  // Path 5: Exclusive Hegemony officer transport unstacked -> permanently removed
  const unstacked = createTestGameState({
    operatives: {
      ...base.board!.operatives,
      op_heg_1: { ...base.board!.operatives["op_heg_1"]!, environId: "env_wild" },
    },
  });
  const p5 = disposeExclusiveTransportIfUnstacked(unstacked, "tr_heg_excl", ctx);
  assert.equal(p5.removed, true);
  assert.equal(p5.state.board!.transports["tr_heg_excl"]!.zone, "removed");
});

test("ERR-18 faq vs as_printed classification changes passenger slots and companion capacity", () => {
  const faqCtx = createTestRuleContext({ possessionClassification: "faq" });
  const printedCtx = createTestRuleContext({ possessionClassification: "as_printed" });
  const state = createTestGameState({
    possessions: {
      synth_droid: {
        id: "synth_droid",
        zone: "owned",
        ownerOperativeId: "op_ins_2",
        confiscatedByRole: null,
        usedThisPhaseCount: {},
        declaredInContext: null,
      },
    },
  });

  // Under FAQ, synth_droid is an object (0 passenger slots); under as_printed, companion (1 slot)
  assert.equal(countPossessionPassengerSlots(state, "op_ins_2", faqCtx), 0);
  assert.equal(countPossessionPassengerSlots(state, "op_ins_2", printedCtx), 1);
});

test("ERR-07 single_use, ERR-08 usesPerPhase:1, activationWindows gating, and undeclared passive zero-effect", () => {
  const ctx = createTestRuleContext();
  const state = createTestGameState();

  // Undeclared passive items have ZERO effect until explicitly declared
  const undeclared = operativeCombatPossessionModifier.evaluate(
    state,
    { combatSide: "defender", combatMode: "firefight", declaredItemIds: [] },
    ctx,
  );
  assert.equal(undeclared["woundReductionBeforeFirefight"], 0);

  const declared = operativeCombatPossessionModifier.evaluate(
    state,
    { combatSide: "defender", combatMode: "firefight", declaredItemIds: ["synth_shield"] },
    ctx,
  );
  assert.equal(declared["woundReductionBeforeFirefight"], 1);

  // activationWindows gating: synth_cache claim_ship cannot activate in search phase
  const wrongPhase = canActivatePossessionMode(state, "synth_cache", "claim_ship", {
    trigger: "on_activated_use",
    activeTurnRole: "insurgent",
    currentPhase: "search",
    evalContext: { ruleContext: ctx, actorRole: "insurgent", environId: "env_urban" },
  });
  assert.equal(wrongPhase.ok, false);

  // ERR-07: synth_cache claim_ship succeeds in mission phase, excludes prototype, returns to deck
  const claimed = activatePossessionMode(state, "synth_cache", "claim_ship", {
    trigger: "on_activated_use",
    activeTurnRole: "insurgent",
    currentPhase: "mission",
    evalContext: { ruleContext: ctx, actorRole: "insurgent", environId: "env_urban" },
  });
  assert.equal(claimed.state.board!.possessions["synth_cache"]!.zone, "deck");
  assert.equal(claimed.state.board!.operatives["op_ins_2"]!.transportId, "tr_ins_1");

  // ERR-08: synth_disruptor usesPerPhase: 1 blocks second use in same phase
  const firstUse = activatePossessionMode(state, "synth_disruptor", "disable_enemy", {
    trigger: "on_activated_use",
    activeTurnRole: "insurgent",
    currentPhase: "movement",
    evalContext: { ruleContext: ctx, actorRole: "insurgent", environId: "env_urban" },
  });
  assert.equal(firstUse.state.board!.operatives["op_heg_1"]!.disabledThisPhase, true);
  if (firstUse.state.board!.possessions["synth_disruptor"]!.zone === "owned") {
    const secondCheck = canActivatePossessionMode(firstUse.state, "synth_disruptor", "disable_enemy", {
      trigger: "on_activated_use",
      activeTurnRole: "insurgent",
      currentPhase: "movement",
      evalContext: { ruleContext: ctx, actorRole: "insurgent", environId: "env_urban" },
    });
    assert.equal(secondCheck.ok, false);
  }
});

test("RUL-16 per_combat breakdown cadence, ERR-11 rearrangement, and SS-POS-13 elite officer replacement", () => {
  const ctx = createTestRuleContext();
  const state = createTestGameState();

  // RUL-16: rollPerCombatBreakdowns rolls once at end of combat for per_combat items
  const bd = rollPerCombatBreakdowns(state, ["synth_bodyguard"], ctx);
  assert.equal(bd.events.length >= 1, true);
  assert.equal(bd.events[0]!.kind, "possession.breakdown_roll");

  // ERR-11: Hegemony cannot rearrange possession cards; exclusive transport cannot be reassigned
  const badHeg = rearrangePossessionsAndTransports(
    state,
    "hegemony",
    { synth_shield: "op_heg_1" },
    {},
    ctx,
  );
  assert.equal(badHeg.ok, false);

  const badExcl = rearrangePossessionsAndTransports(
    state,
    "hegemony",
    {},
    { tr_heg_excl: "op_heg_2" },
    ctx,
  );
  assert.equal(badExcl.ok, false);

  // SS-POS-13: Elite officer receives replacement standard transport when Hegemony transports < starting
  const lostShipState = createTestGameState({
    transports: {
      ...state.board!.transports,
      tr_heg_excl: { ...state.board!.transports["tr_heg_excl"]!, zone: "removed", ownerOperativeId: null, environId: null },
    },
    operatives: {
      ...state.board!.operatives,
      op_heg_1: { ...state.board!.operatives["op_heg_1"]!, transportId: null },
    },
  });
  const eligible = findEligibleEliteOfficerTransportRecipients(lostShipState, ctx);
  assert.deepEqual(eligible.map((o) => o.id), ["op_heg_1"]);
  const replaced = grantReplacementStandardTransport(lostShipState, "op_heg_1", ctx);
  assert.equal(replaced.transportId, "tr_heg_std");
  assert.equal(replaced.state.board!.operatives["op_heg_1"]!.transportId, "tr_heg_std");
});
