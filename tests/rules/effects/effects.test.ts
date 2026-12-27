import assert from "node:assert/strict";
import test from "node:test";
import {
  evaluateCondition,
  executeEffects,
  expireModifiersForPhase,
} from "../../../engine/rules/effects/index.js";
import { evaluateBonusDrawFormula } from "../../../engine/rules/queries/tables.js";
import { createTestGameState, createTestRuleContext } from "./test-helpers.js";

test("Appendix A Condition evaluator covers loyalty_favors lock, active_operatives_lte_starting_count, and co_assigned D+C reachability", () => {
  const ctx = createTestRuleContext();
  const state = createTestGameState();
  const baseEval = { ruleContext: ctx, actorRole: "insurgent" as const, environId: "env_urban", planetId: "planet_01" };

  assert.equal(evaluateCondition({ kind: "loyalty_favors", side: "hegemony" }, state, baseEval), true);
  assert.equal(evaluateCondition({ kind: "loyalty_favors", side: "insurgent" }, state, baseEval), false);
  assert.equal(evaluateCondition({ kind: "active_operatives_lte_starting_count" }, state, baseEval), true);

  // Locked loyalty in rebellion -> loyalty_favors MUST return false
  const rebState = createTestGameState({
    planets: {
      planet_01: { ...state.board!.planets["planet_01"]!, controlState: "rebellion", loyalty: -2 },
    },
  });
  assert.equal(evaluateCondition({ kind: "loyalty_favors", side: "insurgent" }, rebState, baseEval), false);
  assert.equal(evaluateCondition({ kind: "loyalty_favors", side: "hegemony" }, rebState, baseEval), false);

  // co_assigned_mission_can_reach_loyalty combining D (max 2) + C (max 4) from patriotic (+2) to unrest (-2)
  const patState = createTestGameState({
    planets: {
      planet_01: { ...state.board!.planets["planet_01"]!, loyalty: 2 },
    },
    missionGroups: {
      grp_d: {
        id: "grp_d",
        role: "insurgent",
        environId: "env_urban",
        missionCode: "D",
        memberIds: ["op_ins_1"],
        isCamp: false,
        targetOperativeId: null,
        declaredPossessionIds: [],
        accumulatedLetters: 0,
        banked: false,
        aborted: false,
        searchedThisPhase: false,
        completed: false,
      },
      grp_c: {
        id: "grp_c",
        role: "insurgent",
        environId: "env_urban",
        missionCode: "C",
        memberIds: ["op_ins_2"],
        isCamp: false,
        targetOperativeId: null,
        declaredPossessionIds: [],
        accumulatedLetters: 0,
        banked: false,
        aborted: false,
        searchedThisPhase: false,
        completed: false,
      },
    },
  });
  // D alone (max 2) from +2 only reaches 0, NOT -2
  assert.equal(
    evaluateCondition({ kind: "co_assigned_mission_can_reach_loyalty", codes: ["D"], level: -2 }, patState, baseEval),
    false,
  );
  // D + C combined (2 + 4 = 6) from +2 reaches -2!
  assert.equal(
    evaluateCondition({ kind: "co_assigned_mission_can_reach_loyalty", codes: ["D", "C"], level: -2 }, patState, baseEval),
    true,
  );
});

test("Atomic base-owner binding preserves 2 S Sabotage level reduction even when setting base down shifts control to neither", () => {
  const ctx = createTestRuleContext();
  // Hegemony controlled with base UP, ONLY Insurgent military on planet:
  // Before 2 S: actualController === "hegemony" (base is UP).
  // After step 1 (set_pdb_status down): actualController becomes "neither"!
  // Step 2 (modify_pdb_level -1) MUST STILL execute because owner was bound atomically for the enclosing list!
  const state = createTestGameState({
    planets: {
      planet_01: {
        id: "planet_01",
        controlState: "hegemony_controlled",
        loyalty: 0,
        coupMarker: false,
        pdbLevel: 2,
        pdbStatus: "up",
        popularSurgeEnvironId: null,
        environIds: ["env_urban", "env_wild"],
      },
    },
    units: {
      u_i1: { id: "u_i1", templateId: "u_ins_gar", role: "insurgent", environId: "env_urban", status: "on_map", originEnvironId: "env_urban", movedThisSegment: false, reactedThisSegment: false, revealed: true },
    },
  });

  const res = executeEffects(
    [
      { kind: "set_pdb_status", owner: "opponent", status: "down" },
      { kind: "modify_pdb_level", owner: "opponent", delta: -1 },
    ],
    state,
    { ruleContext: ctx, actorRole: "insurgent", environId: "env_urban", planetId: "planet_01" },
  );

  const planet = res.state.board!.planets["planet_01"]!;
  assert.equal(planet.pdbStatus, "down");
  assert.equal(planet.pdbLevel, 1);
});

test("ignore_event uses:'first' consumes once per Environ Mission Phase, and choose_one skips when none feasible", () => {
  const ctx = createTestRuleContext();
  const state = createTestGameState();
  const evalCtx = {
    ruleContext: ctx,
    actorRole: "insurgent" as const,
    environId: "env_urban",
    groupId: "grp_1",
    eventTags: ["creature"],
  };

  const first = executeEffects([{ kind: "ignore_event", eventTags: ["creature"], uses: "first" }], state, evalCtx);
  assert.equal(first.sideEffects[0]?.kind === "ignore_event" && first.sideEffects[0].consumed, true);

  const second = executeEffects([{ kind: "ignore_event", eventTags: ["creature"], uses: "first" }], first.state, evalCtx);
  assert.equal(second.sideEffects[0]?.kind === "ignore_event" && second.sideEffects[0].consumed, false);

  // choose_one skips cleanly when no option is feasible
  const skipped = executeEffects(
    [
      {
        kind: "choose_one",
        chooser: "non_phasing",
        onNoneFeasible: "skip",
        options: [
          {
            id: "impossible",
            feasibleWhen: { kind: "has_coup_marker", expected: true },
            effects: [{ kind: "set_intel_objective" }],
          },
        ],
      },
    ],
    state,
    evalCtx,
  );
  assert.equal(skipped.state.board!.intelObjective.insurgent, false);
});

test("subvert_enemy_units withholds on overstack, eliminate_enemy_units enforces staticMilitiaOnly, and BonusDrawFormula floors at 0", () => {
  const ctx = createTestRuleContext();
  // Environ size is 3; fill 3 insurgent units so spawned unit MUST be withheld (onOverStack: "withhold")
  const state = createTestGameState({
    units: {
      u_h_mil: { id: "u_h_mil", templateId: "u_heg_mil", role: "hegemony", environId: "env_urban", status: "on_map", originEnvironId: "env_urban", movedThisSegment: false, reactedThisSegment: false, revealed: true },
      u_h_pat: { id: "u_h_pat", templateId: "u_heg_pat", role: "hegemony", environId: "env_urban", status: "on_map", originEnvironId: "env_urban", movedThisSegment: false, reactedThisSegment: false, revealed: false },
      u_i1: { id: "u_i1", templateId: "u_ins_gar", role: "insurgent", environId: "env_urban", status: "on_map", originEnvironId: "env_urban", movedThisSegment: false, reactedThisSegment: false, revealed: true },
      u_i2: { id: "u_i2", templateId: "u_ins_gar", role: "insurgent", environId: "env_urban", status: "on_map", originEnvironId: "env_urban", movedThisSegment: false, reactedThisSegment: false, revealed: true },
      u_i3: { id: "u_i3", templateId: "u_ins_gar", role: "insurgent", environId: "env_urban", status: "on_map", originEnvironId: "env_urban", movedThisSegment: false, reactedThisSegment: false, revealed: true },
    },
  });

  const subRes = executeEffects(
    [
      {
        kind: "subvert_enemy_units",
        chooser: "non_phasing",
        removeOptions: [{ unitCategory: "patrol", count: 1 }],
        spawnUnitCategory: "insurgent_mobile",
        matchEnvironType: true,
        onOverStack: "withhold",
      },
    ],
    state,
    { ruleContext: ctx, actorRole: "insurgent", environId: "env_urban" },
  );
  assert.equal(subRes.state.board!.units["u_h_pat"]!.status, "eliminated");
  assert.equal(subRes.state.board!.units["u_h_pat"]!.revealed, true); // RUL-19
  const withheld = Object.values(subRes.state.board!.units).filter((u) => u.status === "withheld");
  assert.equal(withheld.length, 1);

  // staticMilitiaOnly eliminates only static 1-0 militia, never mobile patrol
  const elimRes = executeEffects(
    [{ kind: "eliminate_enemy_units", maxUnits: 2, staticMilitiaOnly: true, targetScope: "environ", chooser: "phasing" }],
    state,
    { ruleContext: ctx, actorRole: "insurgent", environId: "env_urban" },
  );
  assert.equal(elimRes.state.board!.units["u_h_mil"]!.status, "eliminated");
  assert.equal(elimRes.state.board!.units["u_h_pat"]!.status, "on_map");

  // BonusDrawFormula: exact actor_relative_loyalty sign convention + floor >= 0
  const dipFormula = {
    terms: [
      { kind: "max_group_stat" as const, stat: "diplomacy" as const, coefficient: 1 },
      { kind: "actor_relative_loyalty" as const, coefficient: 1 },
    ],
  };
  // Insurgent on patriotic (+2) planet with Diplomacy 1 -> 1 + (-2) = -1 -> floored to 0
  assert.equal(
    evaluateBonusDrawFormula(dipFormula, {
      role: "insurgent",
      isCamp: false,
      groupSize: 1,
      loyalty: 2,
      coupRating: null,
      maxGroupStat: () => 1,
    }),
    0,
  );
  // Hegemony on patriotic (+2) planet with Diplomacy 1 -> 1 + (+2) = 3
  assert.equal(
    evaluateBonusDrawFormula(dipFormula, {
      role: "hegemony",
      isCamp: false,
      groupSize: 1,
      loyalty: 2,
      coupRating: null,
      maxGroupStat: () => 1,
    }),
    3,
  );
});

test("ERR-19 blocks boosting 0-rated stat and RUL-18 kills wounded operative when temporary Endurance expires", () => {
  const ctx = createTestRuleContext();
  const state = createTestGameState({
    operatives: {
      ...createTestGameState().board!.operatives,
      op_ins_2: {
        ...createTestGameState().board!.operatives["op_ins_2"]!,
        wounds: 3, // base endurance is 3; temporarily alive only with +2 endurance
      },
    },
  });

  // op_ins_2 has combat: 0 -> ERR-19 must NOT add modifier
  const blocked = executeEffects(
    [
      {
        kind: "modify_stat",
        stat: "owner_choice",
        delta: 2,
        requireBasePositive: true,
        appliesTo: "owner",
        duration: "until_next_same_segment",
      },
    ],
    state,
    {
      ruleContext: ctx,
      actorRole: "insurgent",
      actorOperativeId: "op_ins_2",
      choices: { chosenStat: "combat" },
    },
  );
  assert.equal(blocked.state.board!.operatives["op_ins_2"]!.activeModifiers.length, 0);

  // Boosting endurance (+2 -> effective 5) succeeds, then expiring it kills op_ins_2 (wounds 3 >= base 3)
  const boosted = executeEffects(
    [
      {
        kind: "modify_stat",
        stat: "endurance",
        delta: 2,
        requireBasePositive: true,
        appliesTo: "owner",
        duration: "phase",
      },
    ],
    state,
    { ruleContext: ctx, actorRole: "insurgent", actorOperativeId: "op_ins_2" },
  );
  assert.equal(boosted.state.board!.operatives["op_ins_2"]!.activeModifiers.length, 1);

  const expired = expireModifiersForPhase(boosted.state, ["phase"], {
    ruleContext: ctx,
    actorRole: "insurgent",
  });
  assert.equal(expired.state.board!.operatives["op_ins_2"]!.lane, "eliminated");
});
