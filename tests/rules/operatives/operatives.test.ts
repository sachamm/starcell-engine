import { CREATURE_SOAK_FIXTURES } from "../../support/creature-soak-fixtures.js";
import assert from "node:assert/strict";
import test from "node:test";
import type { OperativeCombatFrame, SearchFrame } from "../../../engine/core/frames.js";
import { getTotalDrawsAny } from "../../../engine/core/rng-adapter.js";
import {
  applyEndOfTurnNaturalHealing,
  applyStartOfTurnActiveHealing,
  buildOperativeCombatProfile,
  buildSearchProfile,
  handleOperativeCombatFrame,
  handleSearchFrame,
} from "../../../engine/rules/operatives/index.js";
import { applyShieldAndMode, lookupOperativeCrt } from "../../../engine/rules/queries/tables.js";
import { createTestGameState, createTestRuleContext, createTestServices } from "../effects/test-helpers.js";

test("SearchFrame conducts sequential searches (ERR-09 all military reveal), RUL-04 0-RNG on Search 0, ERR-15 +4 hiding", () => {
  const ctx = createTestRuleContext();
  const services = createTestServices(ctx);
  const state = createTestGameState();

  // RUL-04: Search value 0 is impossible and consumes 0 RNG draws
  const zeroProfile = buildSearchProfile(
    state,
    { environId: "env_wild", searchType: "military", searchingRole: "hegemony" },
    ctx,
  );
  assert.equal(zeroProfile.searchValue, 0);
  assert.equal(zeroProfile.consumesRng, false);
  assert.equal(zeroProfile.foundProbability.numerator, 0);

  // ERR-15: ecm_scrambler adds +4 hiding value
  const baseProfile = buildSearchProfile(
    state,
    { environId: "env_urban", searchType: "military", searchingRole: "hegemony" },
    ctx,
  );
  const scrambledProfile = buildSearchProfile(
    state,
    {
      environId: "env_urban",
      searchType: "military",
      searchingRole: "hegemony",
      declaredItemIds: ["synth_scrambler"],
    },
    ctx,
  );
  assert.equal(scrambledProfile.hidingValue, baseProfile.hidingValue + 4);

  // SearchFrame flow: enter -> search.declare (military, reveals ALL units per ERR-09) -> search.respond
  const searchFrame: SearchFrame = {
    kind: "search",
    frameId: "src_1",
    searchingRole: "hegemony",
    targetEnvironId: "env_urban",
    targetGroupId: null,
    remainingSearchTypes: ["military", "operative"],
    chosenOrder: [],
    detachedOperativeIds: [],
    revealedMilitaryGrantIds: [],
    consumedSearcherIds: [],
    returnStage: "choose_order",
  };

  const s1 = handleSearchFrame(state, searchFrame, services, { kind: "enter" });
  assert.equal(s1.step.kind, "await");
  assert.equal(s1.step.decision.mode, "single");
  assert.equal(s1.step.decision.prompt.kind, "search.declare");

  const s2 = handleSearchFrame(s1.state, searchFrame, services, {
    kind: "action",
    role: "hegemony",
    action: { kind: "search.declare", payload: { searchType: "military", leaderId: "op_heg_1" } },
  });
  assert.equal(s2.step.kind, "await");
  assert.equal(s2.step.decision.mode, "single");
  assert.equal(s2.step.decision.prompt.kind, "search.respond");
  // ERR-09: Both hegemony units u_h1 and u_h2 got end_of_search RevealGrants!
  assert.equal((s2.state.revealGrants ?? []).length, 2);
});

test("OperativeCombatFrame enforces shield-before-firefight, ERR-03, ERR-17, RUL-06, RUL-17, and non-combat creature oncePerGame", () => {
  const ctx = createTestRuleContext();
  const services = createTestServices(ctx);
  const state = createTestGameState();

  // Shield before firefight x2 order
  const shieldMath = applyShieldAndMode(3, 1, "firefight");
  assert.equal(shieldMath.finalWounds, 4);
  assert.equal(shieldMath.explanation, "Table 3 -> shield -1 = 2 -> firefight x2 = 4");

  // ERR-03: Column +7..+10 (index 8) exact capture marks across rows 1..6
  assert.equal(lookupOperativeCrt(8, 1).rightCapture, true);
  assert.equal(lookupOperativeCrt(8, 2).leftCapture, true);
  assert.equal(lookupOperativeCrt(8, 3).rightCapture, true);
  assert.equal(lookupOperativeCrt(8, 4).rightCapture, false);
  assert.equal(lookupOperativeCrt(8, 5).rightCapture, true);
  assert.equal(lookupOperativeCrt(8, 6).rightCapture, false);

  // RUL-06: Failed active break-off shifts +1 column right
  const noFail = buildOperativeCombatProfile(
    state,
    {
      source: "operatives",
      environId: "env_urban",
      attackerIds: ["op_heg_1"],
      activeDefenderIds: ["op_ins_1"],
      mode: "hand_to_hand",
      objective: "kill",
      failedActiveBreakOff: false,
    },
    ctx,
  );
  const withFail = buildOperativeCombatProfile(
    state,
    {
      source: "operatives",
      environId: "env_urban",
      attackerIds: ["op_heg_1"],
      activeDefenderIds: ["op_ins_1"],
      mode: "hand_to_hand",
      objective: "kill",
      failedActiveBreakOff: true,
    },
    ctx,
  );
  assert.equal(withFail.finalColumn, noFail.finalColumn + 1);

  // RUL-17: ecm_scrambler halves hostile_residents combat rounded down (5 / 2 = 2)
  const resScaled = buildOperativeCombatProfile(
    state,
    {
      source: "hostile_residents",
      environId: "env_urban",
      speciesId: "species_civic",
      activeDefenderIds: ["op_ins_1"],
      defenderDeclaredItemIds: ["synth_scrambler"],
    },
    ctx,
  );
  assert.equal(resScaled.attackerCombat, 2);

  // ERR-17: Disabled sole defender triggers `opcombat.resolveDisabled`
  const disabledState = createTestGameState({
    operatives: {
      ...state.board!.operatives,
      op_ins_1: { ...state.board!.operatives["op_ins_1"]!, disabledThisPhase: true },
    },
  });
  const disabledFrame: OperativeCombatFrame = {
    kind: "operative_combat",
    frameId: "opc_dis",
    source: "operatives",
    environId: "env_urban",
    attackerRole: "hegemony",
    defenderRole: "insurgent",
    attackerIds: ["op_heg_1"],
    defenderIds: ["op_ins_1"],
    activeDefenderIds: ["op_ins_1"],
    inactiveDefenderIds: [],
    round: 1,
    weaponMode: "hand_to_hand",
    objective: "kill",
    posture: null,
    modifiers: {},
    rolls: null,
    pendingWoundAllocations: {},
    combatCaptiveIds: [],
    returnStage: "posture",
  };
  const err17Step = handleOperativeCombatFrame(disabledState, disabledFrame, services, { kind: "enter" });
  assert.equal(err17Step.step.kind, "await");
  assert.equal(err17Step.step.decision.mode, "single");
  assert.equal(err17Step.step.decision.prompt.kind, "opcombat.resolveDisabled");

  const resolvedDisabled = handleOperativeCombatFrame(
    err17Step.state,
    { ...disabledFrame, returnStage: "resolve_disabled" },
    services,
    { kind: "action", role: "hegemony", action: { kind: "opcombat.resolveDisabled", payload: { choice: "capture" } } },
  );
  assert.equal(resolvedDisabled.step.kind, "complete");
  assert.equal(resolvedDisabled.state.board!.operatives["op_ins_1"]!.lane, "prisoner");

  // Non-combat creature with oncePerGame runs onEncounter and skips second trigger
  const nonCombatFrame: OperativeCombatFrame = {
    kind: "operative_combat",
    frameId: "opc_nc",
    source: "creature",
    environId: "env_wild",
    attackerRole: null,
    defenderRole: "insurgent",
    attackerIds: ["creature_noncombat"],
    defenderIds: ["op_ins_1"],
    activeDefenderIds: ["op_ins_1"],
    inactiveDefenderIds: [],
    round: 1,
    weaponMode: null,
    objective: "kill",
    posture: null,
    modifiers: { creatureId: "creature_noncombat" },
    rolls: null,
    pendingWoundAllocations: {},
    combatCaptiveIds: [],
    returnStage: "engage",
  };
  const nc1 = handleOperativeCombatFrame(state, nonCombatFrame, services, { kind: "enter" });
  assert.equal(nc1.step.kind, "complete");
  assert.equal(nc1.state.board!.operatives["op_ins_1"]!.wounds, 1);
  assert.equal(nc1.state.board!.oncePerGameCreaturesUsed.includes("creature_noncombat"), true);
  const drawsBefore = getTotalDrawsAny(nc1.state.rng);
  const nc2 = handleOperativeCombatFrame(nc1.state, nonCombatFrame, services, { kind: "enter" });
  assert.equal(nc2.step.kind, "complete");
  assert.equal(nc2.state.board!.operatives["op_ins_1"]!.wounds, 1);
  assert.equal(getTotalDrawsAny(nc2.state.rng), drawsBefore);
});

test("Creature round hooks affect the encountered mission group before combat ends", () => {
  const ctx = createTestRuleContext();
  const services = createTestServices({ ...ctx, campaign: { ...ctx.campaign,
    galaxy: { ...ctx.campaign.galaxy, creatures: CREATURE_SOAK_FIXTURES } } });
  const base = createTestGameState().board!;
  const state = createTestGameState({ operatives: { ...base.operatives,
    op_ins_1: { ...base.operatives["op_ins_1"]!, environId: "env_wild" },
  }, missionGroups: { group: {
    id: "group", role: "insurgent", environId: "env_wild", missionCode: "D",
    memberIds: ["op_ins_1"], isCamp: false, targetOperativeId: null, declaredPossessionIds: [],
    accumulatedLetters: 0, banked: false, aborted: false, searchedThisPhase: false, completed: false,
  } } });
  for (const [creatureId, round, totalAttWounds] of [
    ["cr_armored_behemoth", 3, 0], ["cr_swarm_grower", 1, 4],
  ] as const) {
    const result = handleOperativeCombatFrame(state, {
      kind: "operative_combat", frameId: "encounter", source: "creature", environId: "env_wild",
      attackerRole: null, defenderRole: "insurgent", attackerIds: [creatureId], defenderIds: ["op_ins_1"],
      activeDefenderIds: ["op_ins_1"], inactiveDefenderIds: [], round, weaponMode: "hand_to_hand",
      objective: "kill", posture: null, rolls: null, pendingWoundAllocations: {}, combatCaptiveIds: [],
      returnStage: "allocate_wounds", modifiers: { creatureId, groupId: "group", pendingRoundOutcome: {
        totalDefWounds: 0, totalAttWounds, totalCaptures: 0, columnLabel: "0", lastAttRoll: 1,
      } },
    }, services, { kind: "action", role: "insurgent",
      action: { kind: "opcombat.allocateWounds", payload: { allocations: { op_ins_1: 0 } } } });
    assert.equal(result.step.kind, "complete");
    const group = result.state.board!.missionGroups["group"]!;
    assert.equal(group.aborted, round === 3);
    assert.equal(group.bonusDrawDelta ?? 0, round === 1 ? 1 : 0);
  }
});

test("Natural healing heals wounded prisoners (ERR-21) and Medic active healing heals same stack only", () => {
  const ctx = createTestRuleContext();
  const base = createTestGameState();
  const woundedState = createTestGameState({
    operatives: {
      ...base.board!.operatives,
      op_ins_1: { ...base.board!.operatives["op_ins_1"]!, wounds: 2, actedThisTurn: false },
      op_ins_2: { ...base.board!.operatives["op_ins_2"]!, lane: "prisoner", wounds: 2, actedThisTurn: false },
    },
  });

  // Active healing heals op_ins_1 in mission_stack, NOT prisoner op_ins_2
  const active = applyStartOfTurnActiveHealing(
    woundedState,
    "insurgent",
    { kind: "medic", operativeId: "op_ins_1" },
    ctx,
  );
  assert.equal(active.state.board!.operatives["op_ins_1"]!.wounds, 0);
  assert.equal(active.state.board!.operatives["op_ins_2"]!.wounds, 2);

  // Natural healing at end of turn heals prisoner op_ins_2 (ERR-21)!
  const natural = applyEndOfTurnNaturalHealing(active.state, "insurgent");
  assert.deepEqual(natural.healedIds, ["op_ins_2"]);
  assert.equal(natural.state.board!.operatives["op_ins_2"]!.wounds, 0);
});
