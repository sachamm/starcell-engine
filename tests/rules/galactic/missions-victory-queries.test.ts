import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { canonicalStringify } from "../../../engine/core/canonical.js";
import {
  advanceGalacticSubPhase,
  applyGalacticAction,
  authorizeOrbitalStrikeAttempt,
  computeGalacticTerritorialVp,
  evaluateGalacticVictory,
  finishInsurgentPlayerTurn,
  GALACTIC_DECISION_KINDS,
  GALACTIC_DECISION_REGISTRY,
  type GalacticState,
  isOperativeExcludedByQuestioning,
  isPrisonerHealingBlocked,
  resolveGalacticIntelligenceCompletion,
  resolveOrbitalStrikeWithRoll,
  resolveQuestionPrisonerMissionCompletion,
  resolveResourceTheftMissionCompletion,
  resolveSpecialQuestMissionCompletion,
  runHegemonyCheckpoint,
  skipUnavailableTaxation,
  validateGalacticAction,
  validateOperativeAvailableForMission,
} from "../../../engine/rules/galactic/index.js";
import {
  createGalacticRulesQuerySet,
  explainGalacticVictory,
  explainStrategicAssignment,
  explainUpkeepObligations,
  GALACTIC_QUERY_NAMES,
  previewAtrocityBacklash,
  previewTaxation,
} from "../../../engine/rules/queries/galactic-queries.js";
import { createGalacticTestState } from "./test-fixture.js";

describe("Milestone 2B — Galactic Missions, VictoryConditionAST & 5 Pure Queries", () => {
  it("exports all 18 Tier 3 DecisionKinds and 5 Tier 3 pure queries", () => {
    assert.equal(GALACTIC_DECISION_KINDS.length, 18);
    assert.equal(Object.keys(GALACTIC_DECISION_REGISTRY).length, 18);
    assert.equal(GALACTIC_QUERY_NAMES.length, 5);
    const qs = createGalacticRulesQuerySet();
    for (const name of GALACTIC_QUERY_NAMES) {
      assert.equal(typeof qs[name], "function");
    }
  });

  it("resolves all 5 Tier 3 Galactic missions (questionPrisoner, chooseIntelReward role-split, resourceTheft, orbitalStrike, specialQuest)", () => {
    let state = createGalacticTestState({
      stage: "pt2_hegemony",
      setupStage: "complete",
      insurgentResources: 195,
    });
    state = {
      ...state,
      activeRole: "hegemony",
      subPhase: "missions",
      hq: { ...state.hq, locationPlanetId: "p_05", locationEnvironId: "env_p_05" },
      planetarySecrets: {
        p_18: {
          planetId: "p_18",
          secretId: "sec_cache",
          secretType: "cache",
          revealed: false,
          inspectedByRoles: [],
          permanentlyRemoved: false,
          removableByArchive: false,
          rebellionResourceExempt: false,
          oneShot: true,
          consumed: false,
        },
      },
      units: {
        u_heg_hidden: {
          id: "u_heg_hidden",
          templateId: "heg_vet",
          role: "hegemony",
          provinceId: "prov_1",
          planetId: "p_06",
          environId: "env_p_06",
          status: "on_map",
          revealed: false,
        },
      },
    };

    // 1. Question Prisoner: start excludes guard/prisoner & disturbs prisoner (blocking healing)
    state = applyGalacticAction(state, {
      kind: "galactic.questionPrisoner",
      interrogatorId: "op_heg_1",
      prisonerId: "op_ins_prisoner",
      mode: "start",
    }).state;
    assert.equal(isOperativeExcludedByQuestioning(state, "op_heg_1"), true);
    assert.equal(isOperativeExcludedByQuestioning(state, "op_heg_guard"), true);
    assert.equal(isOperativeExcludedByQuestioning(state, "op_ins_prisoner"), true);
    assert.equal(isPrisonerHealingBlocked(state, "op_ins_prisoner"), true);

    // Excluded interrogator & guard cannot execute other missions while questioning is active
    assert.equal(
      validateGalacticAction(state, {
        kind: "galactic.orbitalStrike",
        actorRole: "hegemony",
        operativeId: "op_heg_1",
        targetPlanetId: "p_06",
        targetEnvironId: "env_p_06",
        attributeUsed: "spaceLeadership",
      }).valid,
      false,
    );
    assert.equal(
      validateGalacticAction(state, {
        kind: "galactic.orbitalStrike",
        actorRole: "hegemony",
        operativeId: "op_heg_guard",
        targetPlanetId: "p_06",
        targetEnvironId: "env_p_06",
        attributeUsed: "spaceLeadership",
      }).valid,
      false,
    );

    // Suspended questioning allows owner-controlled healing choice & clears relationship
    state = applyGalacticAction(state, {
      kind: "galactic.questionPrisoner",
      interrogatorId: "op_heg_1",
      prisonerId: "op_ins_prisoner",
      mode: "suspend_and_heal_choice",
      allowPrisonerHealing: true,
    }).state;
    assert.equal(state.operatives["op_ins_prisoner"]?.wounds, 1);

    // Cannot resolve or re-suspend without re-starting questioning
    assert.equal(
      validateGalacticAction(state, {
        kind: "galactic.questionPrisoner",
        interrogatorId: "op_heg_1",
        prisonerId: "op_ins_prisoner",
        mode: "resolve",
      }).valid,
      false,
    );

    // Re-start and attempt resolve without a successful Question Prisoner mission completion -> rejected
    state = applyGalacticAction(state, {
      kind: "galactic.questionPrisoner",
      interrogatorId: "op_heg_1",
      prisonerId: "op_ins_prisoner",
      mode: "start",
    }).state;
    assert.equal(
      validateGalacticAction(state, {
        kind: "galactic.questionPrisoner",
        interrogatorId: "op_heg_1",
        prisonerId: "op_ins_prisoner",
        mode: "resolve",
      }).valid,
      false,
    );

    // Record successful Question Prisoner mission completion, then resolve once -> yields Hegemony HQ intel gain
    state = resolveQuestionPrisonerMissionCompletion(state, {
      interrogatorId: "op_heg_1",
      prisonerId: "op_ins_prisoner",
    }).state;
    state = applyGalacticAction(state, {
      kind: "galactic.questionPrisoner",
      interrogatorId: "op_heg_1",
      prisonerId: "op_ins_prisoner",
      mode: "resolve",
    }).state;
    assert.equal(state.hq.intelGainCount, 1);
    assert.equal(state.hq.excludedPlanetFacts.length, 2);
    assert.equal(state.pendingQuestioningResolution, null);

    // Repeating start -> resolve without a fresh mission completion is rejected (no infinite intel loop)
    state = applyGalacticAction(state, {
      kind: "galactic.questionPrisoner",
      interrogatorId: "op_heg_1",
      prisonerId: "op_ins_prisoner",
      mode: "start",
    }).state;
    assert.equal(
      validateGalacticAction(state, {
        kind: "galactic.questionPrisoner",
        interrogatorId: "op_heg_1",
        prisonerId: "op_ins_prisoner",
        mode: "resolve",
      }).valid,
      false,
    );
    // Clean up questioning relationship before proceeding
    state = applyGalacticAction(state, {
      kind: "galactic.questionPrisoner",
      interrogatorId: "op_heg_1",
      prisonerId: "op_ins_prisoner",
      mode: "suspend_and_heal_choice",
      allowPrisonerHealing: false,
    }).state;

    // 2. Galactic Intelligence role-split: Hegemony gets automatic exclusions (no interactive picker)
    state = resolveGalacticIntelligenceCompletion(state, "hegemony", { operativeId: "op_heg_1" }).state;
    assert.equal(state.pendingIntelRewardRole, null);
    assert.equal(state.hq.intelGainCount, 2);
    assert.equal(state.hq.excludedPlanetFacts.length, 4);

    // Insurgent gets 3-way reward picker: peek next unrevealed Strategic Assignment card ONLY (role-private)
    state = resolveGalacticIntelligenceCompletion(state, "insurgent", { operativeId: "op_ins_1" }).state;
    assert.equal(state.pendingIntelRewardRole, "insurgent");
    state = applyGalacticAction(state, {
      kind: "galactic.chooseIntelReward",
      reward: { kind: "peek_next_assignment" },
    }).state;
    assert.equal(state.strategicAssignments.insurgentPeekedCardId, "sa_01");
    assert.equal(state.pendingIntelRewardRole, null);

    // Exhausting all 3 intel reward sources resolves cleanly without deadlocking pendingIntelRewardRole
    const exhaustedIntelState = {
      ...state,
      planetarySecrets: {},
      units: {},
      strategicAssignments: { ...state.strategicAssignments, nextIndex: 14 },
    };
    const noRewardRes = resolveGalacticIntelligenceCompletion(exhaustedIntelState, "insurgent", {
      operativeId: "op_ins_1",
    });
    assert.equal(noRewardRes.state.pendingIntelRewardRole, null);
    assert.equal(noRewardRes.detail?.["rewardAvailable"], false);

    // 3. Resource Theft requires a pending successful mission resolution, consumes it,
    // derives authoritative yield from planet taxValue, and respects 199 cap
    assert.equal(
      validateGalacticAction(state, {
        kind: "galactic.resourceTheft",
        operativeId: "op_ins_1",
        targetPlanetId: "p_01",
        deductFromHegemony: true,
      }).valid,
      false,
    );
    state = resolveResourceTheftMissionCompletion(state, {
      operativeId: "op_ins_1",
      targetPlanetId: "p_01",
    }).state;
    // Mismatched target planet is rejected while pending resolution targets p_01
    assert.equal(
      validateGalacticAction(state, {
        kind: "galactic.resourceTheft",
        operativeId: "op_ins_1",
        targetPlanetId: "p_02",
        deductFromHegemony: true,
      }).valid,
      false,
    );
    state = applyGalacticAction(state, {
      kind: "galactic.resourceTheft",
      operativeId: "op_ins_1",
      targetPlanetId: "p_01", // taxValue 5
      deductFromHegemony: true,
    }).state;
    assert.equal(state.resources.insurgent, 199);
    assert.equal(state.pendingResourceTheft, null);
    // Repeated submission without a new pending resolution is rejected
    assert.equal(
      validateGalacticAction(state, {
        kind: "galactic.resourceTheft",
        operativeId: "op_ins_1",
        targetPlanetId: "p_01",
        deductFromHegemony: true,
      }).valid,
      false,
    );

    // 4. Orbital Strike requires and consumes an authorized attempt; supports partial suppression vs zero-success counterfire
    // p_06 has pdbLevel 1 up -> authoritative difficulty = 7; op_ins_1 navigation = 3
    assert.equal(
      validateGalacticAction(state, {
        kind: "galactic.orbitalStrike",
        actorRole: "insurgent",
        operativeId: "op_ins_1",
        targetPlanetId: "p_06",
        targetEnvironId: "env_p_06",
        attributeUsed: "navigation",
      }).valid,
      false,
    );
    const strikeAuthState = authorizeOrbitalStrikeAttempt(state, {
      actorRole: "insurgent",
      operativeId: "op_ins_1",
      targetPlanetId: "p_06",
      targetEnvironId: "env_p_06",
    }).state;
    const partial = resolveOrbitalStrikeWithRoll(
      strikeAuthState,
      {
        kind: "galactic.orbitalStrike",
        actorRole: "insurgent",
        operativeId: "op_ins_1",
        targetPlanetId: "p_06",
        targetEnvironId: "env_p_06",
        attributeUsed: "navigation",
      },
      3, // 3 + 3 = 6 (>= 5, < 7 -> partial_suppression)
    );
    assert.equal(partial.detail?.["outcomeBand"], "partial_suppression");
    assert.equal(partial.state.environs["env_p_06"]?.suppressed, true);
    assert.equal(partial.state.operatives["op_ins_1"]?.detected, false);
    assert.equal(partial.state.pendingOrbitalStrike, null);
    // Repeated submission without a fresh authorized attempt is rejected
    assert.equal(
      validateGalacticAction(partial.state, {
        kind: "galactic.orbitalStrike",
        actorRole: "insurgent",
        operativeId: "op_ins_1",
        targetPlanetId: "p_06",
        targetEnvironId: "env_p_06",
        attributeUsed: "navigation",
      }).valid,
      false,
    );

    // Environ suppression expires cleanly at PT4 end-of-turn checkpoint
    const afterPt4 = runHegemonyCheckpoint({ ...partial.state, stage: "pt4_hegemony" }).state;
    assert.equal(afterPt4.environs["env_p_06"]?.suppressed, false);

    const zeroSuccess = resolveOrbitalStrikeWithRoll(
      strikeAuthState,
      {
        kind: "galactic.orbitalStrike",
        actorRole: "insurgent",
        operativeId: "op_ins_1",
        targetPlanetId: "p_06",
        targetEnvironId: "env_p_06",
        attributeUsed: "navigation",
      },
      1, // 1 + 3 = 4 (< 5 -> zero_success_counterfire)
    );
    assert.equal(zeroSuccess.detail?.["outcomeBand"], "zero_success_counterfire");
    assert.equal(zeroSuccess.state.operatives["op_ins_1"]?.detected, true);
    assert.equal(zeroSuccess.state.operatives["op_ins_1"]?.wounds, 1);

    // 5. Special Quest requires a pending successful mission completion, checks prerequisites/flags,
    // and consumes the completion when awarding flags & rewards
    assert.equal(
      validateGalacticAction(state, {
        kind: "galactic.specialQuest",
        questId: "quest_1",
        operativeId: "op_ins_1",
        targetPlanetId: "p_05",
      }).valid,
      false,
    );
    assert.equal(
      validateGalacticAction(createGalacticTestState({ stage: "setup" }), {
        kind: "galactic.specialQuest",
        questId: "quest_1",
        operativeId: "op_ins_1",
        targetPlanetId: "p_05",
      }).valid,
      false,
    );
    assert.throws(() =>
      resolveSpecialQuestMissionCompletion(state, {
        questId: "quest_2",
        operativeId: "op_ins_1",
        targetPlanetId: "p_05",
      }),
    );
    state = resolveSpecialQuestMissionCompletion(state, {
      questId: "quest_1",
      operativeId: "op_ins_1",
      targetPlanetId: "p_05",
    }).state;
    state = applyGalacticAction(state, {
      kind: "galactic.specialQuest",
      questId: "quest_1",
      operativeId: "op_ins_1",
      targetPlanetId: "p_05",
    }).state;
    assert.equal(state.questProgress.flags["quest_1_done"], true);
    assert.equal(state.pendingSpecialQuest, null);
    // quest_2 still requires its own successful mission completion
    assert.equal(
      validateGalacticAction(state, {
        kind: "galactic.specialQuest",
        questId: "quest_2",
        operativeId: "op_ins_1",
        targetPlanetId: "p_05",
      }).valid,
      false,
    );
    state = resolveSpecialQuestMissionCompletion(state, {
      questId: "quest_2",
      operativeId: "op_ins_1",
      targetPlanetId: "p_05",
    }).state;
    assert.equal(
      validateGalacticAction(state, {
        kind: "galactic.specialQuest",
        questId: "quest_2",
        operativeId: "op_ins_1",
        targetPlanetId: "p_05",
      }).valid,
      true,
    );
    state = applyGalacticAction(state, {
      kind: "galactic.specialQuest",
      questId: "quest_2",
      operativeId: "op_ins_1",
      targetPlanetId: "p_05",
    }).state;
    assert.equal(state.questProgress.flags["quest_2_done"], true);
    assert.equal(state.pendingSpecialQuest, null);

    // Inherited Object.prototype planetId ("constructor") is rejected without corrupting resources
    assert.throws(() =>
      resolveResourceTheftMissionCompletion(state, {
        operativeId: "op_ins_1",
        targetPlanetId: "constructor",
      }),
    );
    assert.equal(
      validateGalacticAction(state, {
        kind: "galactic.resourceTheft",
        operativeId: "op_ins_1",
        targetPlanetId: "constructor",
      }).valid,
      false,
    );

    // Simultaneous mandatory decisions (archive trap + intel reward) resolve sequentially without deadlock
    const dualMandatory = {
      ...state,
      pendingArchiveTrapPlanetId: "p_18",
      pendingIntelRewardRole: "insurgent" as const,
      planetarySecrets: {
        ...state.planetarySecrets,
        p_18: {
          planetId: "p_18",
          secretId: "sec_trap",
          secretType: "trap" as const,
          revealed: true,
          inspectedByRoles: ["insurgent" as const],
          permanentlyRemoved: false,
          removableByArchive: true,
          rebellionResourceExempt: true,
          oneShot: true,
          consumed: false,
        },
      },
    };
    // Unrelated actions and intel reward are blocked until archive trap is removed first
    assert.equal(
      validateGalacticAction(dualMandatory, {
        kind: "galactic.chooseIntelReward",
        reward: { kind: "peek_next_assignment" },
      }).valid,
      false,
    );
    const afterTrap = applyGalacticAction(dualMandatory, {
      kind: "galactic.archiveRemoveTrap",
      planetId: "p_18",
    }).state;
    assert.equal(afterTrap.pendingArchiveTrapPlanetId, null);
    const afterIntel = applyGalacticAction(afterTrap, {
      kind: "galactic.chooseIntelReward",
      reward: { kind: "peek_next_assignment" },
    }).state;
    assert.equal(afterIntel.pendingIntelRewardRole, null);

    // skipUnavailableTaxation succeeds when scheduled province capital is lost, and rejects when taxable
    const lostCapTax = createGalacticTestState({ turn: 2, stage: "resource_administration" });
    assert.throws(() => skipUnavailableTaxation(lostCapTax));
    const skippedTax = skipUnavailableTaxation({
      ...lostCapTax,
      planets: {
        ...lostCapTax.planets,
        p_01: { ...lostCapTax.planets["p_01"]!, actualController: "insurgent" },
      },
    }).state;
    assert.equal(skippedTax.resourceAdminSubStage, "upkeep");

    // Default HQ relocation recheck rejects devastated destination environ and retains origin
    const relocState = createGalacticTestState({
      hqMode: "relocatable_extension",
      stage: "pt2_hegemony",
      setupStage: "complete",
    });
    const relocChecked = runHegemonyCheckpoint({
      ...relocState,
      hq: {
        ...relocState.hq,
        locationPlanetId: "p_05",
        locationEnvironId: "env_p_05",
        inTransitDestinationPlanetId: "p_06",
        inTransitDestinationEnvironId: "env_p_06",
      },
      environs: {
        ...relocState.environs,
        env_p_06: { ...relocState.environs["env_p_06"]!, devastated: true },
      },
    }).state;
    assert.equal(relocChecked.hq.locationPlanetId, "p_05");
    assert.equal(relocChecked.hq.inTransitDestinationPlanetId, null);

    // Immediate victory fires directly through applyGalacticAction when exposed HQ + 0 planets becomes true
    const liveHqExpose = createGalacticTestState({
      hqMode: "fixed_baseline",
      stage: "resource_administration",
      setupStage: "complete",
    });
    const immediateWinState = applyGalacticAction(
      {
        ...liveHqExpose,
        upkeepCompletedThisTurn: true,
        resourceAdminSubStage: "purchase",
        purchaseCompletedByRole: { hegemony: true, insurgent: false },
        hq: { ...liveHqExpose.hq, locationPlanetId: "p_05", locationEnvironId: "env_p_05", revealed: false },
      },
      {
        kind: "galactic.purchaseUnits",
        role: "insurgent",
        purchases: [{ unitTemplateId: "ins_urban_cell", planetId: "p_05", environId: "env_p_05" }],
      },
    ).state;
    assert.equal(immediateWinState.stage, "game_over");
    assert.equal(immediateWinState.outcome?.winner, "hegemony");
    assert.equal(immediateWinState.outcome?.reason, "instant_exposed_hq_zero_planets");
    assert.equal(
      validateGalacticAction(immediateWinState, {
        kind: "galactic.resourceTheft",
        operativeId: "op_ins_1",
        targetPlanetId: "p_01",
      }).valid,
      false,
    );
  });

  it("evaluates closed VictoryConditionAST: non-stacking planetClassWeights, 26 VP threshold, Turn 20 deadline, exposed-HQ conjunction, and terminalPrecedence", () => {
    let state = createGalacticTestState({ turn: 10, turnLimit: 20 });

    // p_01 is BOTH centralSeat AND firstProvinceCapital AND provincialCapital -> scores ONLY 5 VP (non-stacking!)
    // p_02 is otherCapital -> 4 VP
    // p_03 is otherCapital -> 4 VP
    // p_04 is starFaringHomeworld -> 3 VP
    // p_05..p_14 (10 standard planets) -> 10 * 1 = 10 VP
    // Total = 5 + 4 + 4 + 3 + 10 = 26 VP!
    const planets = { ...state.planets };
    for (let i = 1; i <= 14; i += 1) {
      const pid = `p_${String(i).padStart(2, "0")}`;
      planets[pid] = {
        ...planets[pid]!,
        actualController: "insurgent",
        controlState: "insurgent_controlled",
      };
    }
    state = { ...state, planets };
    assert.equal(computeGalacticTerritorialVp(state, "insurgent"), 26);

    // At PT2/PT4 checkpoint (end_of_hegemony_player_turn), Insurgent wins at >= 26 VP
    const territorialWin = evaluateGalacticVictory(state, "end_of_hegemony_player_turn");
    assert.equal(territorialWin?.winner, "insurgent");
    assert.equal(territorialWin?.reason, "insurgent_territorial_threshold");

    // Exposed-HQ conjunction: HQ revealed alone while controlling >= 1 planet NEVER wins
    const hqRevealedWithPlanet: typeof state = {
      ...state,
      hq: { ...state.hq, revealed: true },
    };
    assert.equal(evaluateGalacticVictory(hqRevealedWithPlanet, "immediate"), null);

    // Exact conjunction: hqRevealed === true AND insurgentControlledPlanetCount === 0 -> Hegemony instant win
    const zeroPlanetsState = createGalacticTestState({ turn: 10, turnLimit: 20 });
    const exposedZero: typeof zeroPlanetsState = {
      ...zeroPlanetsState,
      hq: { ...zeroPlanetsState.hq, revealed: true },
    };
    const exposedWin = evaluateGalacticVictory(exposedZero, "immediate");
    assert.equal(exposedWin?.winner, "hegemony");
    assert.equal(exposedWin?.reason, "instant_exposed_hq_zero_planets");

    // Variant flag disableExposedHqInstantDefeat disables exposed-HQ instant defeat
    const variantDisabled = createGalacticTestState({
      turn: 10,
      turnLimit: 20,
      variantFlags: { disableExposedHqInstantDefeat: true },
    });
    assert.equal(
      evaluateGalacticVictory(
        { ...variantDisabled, hq: { ...variantDisabled.hq, revealed: true } },
        "immediate",
      ),
      null,
    );

    // terminalPrecedence: instant_all_operatives_neutralized beats instant_exposed_hq_zero_planets
    const allOpsNeutralized: typeof exposedZero = {
      ...exposedZero,
      operatives: {
        ...exposedZero.operatives,
        op_ins_1: { ...exposedZero.operatives["op_ins_1"]!, lane: "eliminated" },
      },
    };
    const precedenceWin = evaluateGalacticVictory(allOpsNeutralized, "immediate");
    assert.equal(precedenceWin?.winner, "hegemony");
    assert.equal(precedenceWin?.reason, "instant_all_operatives_neutralized");

    // Turn 20 deadline with < 26 VP -> Hegemony wins
    const deadlineState = createGalacticTestState({ turn: 20, turnLimit: 20 });
    const deadlineWin = evaluateGalacticVictory(deadlineState, "end_of_game_turn");
    assert.equal(deadlineWin?.winner, "hegemony");
    assert.equal(deadlineWin?.reason, "turn_deadline_hegemony");
  });

  it("computes exact previews/explanations for all 5 Tier 3 pure queries", () => {
    const taxPreview = previewTaxation({
      turn: 2,
      provinceId: "prov_2",
      provincialCapitalLost: false,
      centralGovernmentSeatLost: false,
      currentHegemonyResources: 95,
      planets: [
        { planetId: "p_09", taxValue: 5, loyalty: 0, controlState: "hegemony_controlled" },
        { planetId: "p_10", taxValue: 5, loyalty: 0, controlState: "hegemony_controlled" },
      ],
      ratesByPlanetId: { p_09: "full", p_10: "reduced" },
    });
    assert.equal(taxPreview.kind, "exact");
    assert.equal(taxPreview.value.totalCollectedRaw, 8); // 5 + ceil(5/2)=3
    assert.equal(taxPreview.value.resultingHegemonyResources, 99);

    const upkeepExp = explainUpkeepObligations({
      role: "hegemony",
      availableResources: 0,
      units: [
        {
          unitId: "u1",
          templateId: "heg_elite",
          role: "hegemony",
          upkeepCost: 3,
          unpaidUpkeepBehavior: "replace_or_remove",
          replacementUnitId: "heg_vet",
        },
      ],
      pdbs: [{ planetId: "p_01", pdbLevel: 2, upkeepCost: 2 }],
      forcePoolCounts: { heg_vet: 1 },
    });
    assert.equal(upkeepExp.kind, "exact");
    assert.equal(upkeepExp.value.selectionValid, true);
    assert.equal(upkeepExp.value.unpaidUnits[0]?.outcome, "downgrade_to_veteran");
    assert.equal(upkeepExp.value.unpaidPdbs[0]?.toLevel, 1);

    // Unaffordable selected upkeep is flagged explicitly (parity with validatePayUpkeep)
    const unaffordableUpkeep = explainUpkeepObligations({
      role: "hegemony",
      availableResources: 4,
      units: [
        { unitId: "u1", templateId: "heg_elite", role: "hegemony", upkeepCost: 3 },
        { unitId: "u2", templateId: "heg_elite", role: "hegemony", upkeepCost: 3 },
      ],
      pdbs: [],
      forcePoolCounts: {},
      selectedPaidUnitIds: ["u1", "u2"],
    });
    assert.equal(unaffordableUpkeep.kind, "exact");
    assert.equal(unaffordableUpkeep.value.selectionValid, false);
    assert.ok(unaffordableUpkeep.value.selectionInvalidReason !== null);

    const assignExp = explainStrategicAssignment({
      turn: 3,
      activeCard: { id: "sa_01", name: "Directive 1", provinceIds: ["prov_1", "prov_2"] },
      hqDisclosedOnTurn: 3,
      deckExhausted: false,
      remainingCardsInQueue: 13,
      candidateProvinceId: "prov_3",
      candidateSystemHasCapitalOrSeatOrHomeworld: false,
    });
    assert.equal(assignExp.kind, "exact");
    assert.equal(assignExp.value.restrictionsActive, true);
    assert.equal(assignExp.value.restrictionsLiftTurn, 4);
    assert.equal(assignExp.value.restrictedMovementAllowedInCandidateSystem, false);

    const atrocityPrev = previewAtrocityBacklash({
      atrocityKind: "destroy_planet",
      planetId: "p_05",
      environId: null,
      planetIsDestroyed: false,
      planetCurrentLoyalty: 0,
      planetWasInsurgentControlled: true,
      planetCurrentVpValue: 4,
      actingUnitCapabilities: ["destroy_planet"],
      opportunityAlreadyUsed: false,
      targetHasRevealedHq: true,
      affectedProvincePlanetIds: ["p_06", "p_07"],
      militaryUnitsInTarget: 2,
      operativesInTarget: 1,
    });
    assert.equal(atrocityPrev.kind, "exact");
    assert.equal(atrocityPrev.value.eligible, true);
    assert.equal(atrocityPrev.value.resultingPlanetVp, 0);
    assert.equal(atrocityPrev.value.irreversiblePlanetDestruction, true);

    const victoryExp = explainGalacticVictory({
      viewerRole: "hegemony",
      turn: 5,
      turnLimit: 20,
      turnSlot: 2,
      evaluationWindow: "end_of_hegemony_player_turn",
      hqMode: "relocatable_extension",
      knownHqRevealed: true,
      planets: [
        {
          planetId: "p_01",
          isDestroyed: false,
          controlState: "insurgent_controlled",
          actualController: "insurgent",
          loyalty: -2,
          isCentralGovernmentSeat: true,
          isFirstProvinceCapital: true,
          isProvincialCapital: true,
          isStarFaringHomeworld: false,
        },
      ],
      operatives: [{ id: "op_ins_1", role: "insurgent", lane: "mission_stack" }],
    });
    assert.equal(victoryExp.kind, "exact");
    assert.equal(victoryExp.value.insurgentTerritorialVp, 5);
    // Under relocatable_extension for Hegemony viewer, live HQ status is hidden (null)
    assert.equal(victoryExp.value.exposedHqZeroPlanetsEligible, null);
  });

  it("evaluates custom VictoryConditionAST rule IDs dynamically in explainGalacticVictory with parity to evaluateGalacticVictory", () => {
    const customAst = {
      instantPredicates: [
        {
          id: "custom_instant_hq_exposed",
          winner: "hegemony" as const,
          evaluationWindow: "immediate" as const,
          condition: {
            kind: "all_of" as const,
            predicates: [
              { kind: "hq_revealed" as const },
              { kind: "controlled_planet_count" as const, role: "insurgent" as const, op: "eq" as const, count: 0 },
            ],
          },
        },
      ],
      runningTerritorialSchedule: {
        id: "custom_territorial_win",
        role: "insurgent" as const,
        evaluationWindow: "end_of_hegemony_player_turn" as const,
        threshold: 5,
        weights: {
          centralSeat: 5,
          firstProvinceCapital: 5,
          otherCapital: 4,
          starFaringHomeworld: 3,
          standardPlanet: 1,
        },
      },
      endOfGameScoring: {
        id: "custom_deadline_eval",
        turnDeadline: 12,
        evaluationWindow: "end_of_game_turn" as const,
        deadlineScoreThreshold: { role: "insurgent" as const, minScore: 10 },
        tieBreaker: "hegemony" as const,
        schedules: [
          {
            scoringRole: "insurgent" as const,
            metric: "controlled_planets_weighted" as const,
            subject: { kind: "all_planets" as const },
            weight: 1,
          },
        ],
      },
      terminalPrecedence: [
        "custom_instant_hq_exposed",
        "custom_territorial_win",
        "custom_deadline_eval",
      ],
    };

    // 1. Custom instant predicate matches
    const instantRes = explainGalacticVictory({
      viewerRole: "insurgent",
      turn: 4,
      turnLimit: 12,
      turnSlot: 2,
      evaluationWindow: "immediate",
      hqMode: "fixed_baseline",
      knownHqRevealed: true,
      planets: [],
      operatives: [{ id: "op_ins_1", role: "insurgent", lane: "mission_stack" }],
      victoryConditionAst: customAst,
    });
    assert.equal(instantRes.kind, "exact");
    assert.equal(instantRes.value.projectedWinnerNow, "hegemony");
    assert.equal(instantRes.value.projectedReasonNow, "custom_instant_hq_exposed");

    // 2. Custom running territorial schedule matches at end_of_hegemony_player_turn (and NOT at immediate)
    const planetsWithSeat = [
      {
        planetId: "p_01",
        isDestroyed: false,
        controlState: "insurgent_controlled" as const,
        actualController: "insurgent" as const,
        loyalty: -2 as const,
        isCentralGovernmentSeat: true,
        isFirstProvinceCapital: true,
        isProvincialCapital: true,
        isStarFaringHomeworld: false,
      },
    ];
    const territorialImmediate = explainGalacticVictory({
      viewerRole: "insurgent",
      turn: 4,
      turnLimit: 12,
      turnSlot: 2,
      evaluationWindow: "immediate",
      hqMode: "fixed_baseline",
      knownHqRevealed: false,
      planets: planetsWithSeat,
      operatives: [{ id: "op_ins_1", role: "insurgent", lane: "mission_stack" }],
      victoryConditionAst: customAst,
    });
    assert.equal(territorialImmediate.kind, "exact");
    assert.equal(territorialImmediate.value.projectedWinnerNow, null);

    const territorialCheckpoint = explainGalacticVictory({
      viewerRole: "insurgent",
      turn: 4,
      turnLimit: 12,
      turnSlot: 2,
      evaluationWindow: "end_of_hegemony_player_turn",
      hqMode: "fixed_baseline",
      knownHqRevealed: false,
      planets: planetsWithSeat,
      operatives: [{ id: "op_ins_1", role: "insurgent", lane: "mission_stack" }],
      victoryConditionAst: customAst,
    });
    assert.equal(territorialCheckpoint.kind, "exact");
    assert.equal(territorialCheckpoint.value.projectedWinnerNow, "insurgent");
    assert.equal(territorialCheckpoint.value.projectedReasonNow, "custom_territorial_win");

    // 3. Custom end-of-game deadline rule matches at turn >= 12 & end_of_game_turn
    const deadlineRes = explainGalacticVictory({
      viewerRole: "hegemony",
      turn: 12,
      turnLimit: 12,
      turnSlot: 4,
      evaluationWindow: "end_of_game_turn",
      hqMode: "fixed_baseline",
      knownHqRevealed: false,
      planets: [],
      operatives: [{ id: "op_ins_1", role: "insurgent", lane: "mission_stack" }],
      victoryConditionAst: customAst,
    });
    assert.equal(deadlineRes.kind, "exact");
    assert.equal(deadlineRes.value.projectedWinnerNow, "hegemony");
    assert.equal(deadlineRes.value.projectedReasonNow, "custom_deadline_eval");

    // Hidden HQ status affecting end-of-game scoring returns `unknown` instead of a false exact win
    const hqScoreAst = {
      instantPredicates: [],
      endOfGameScoring: {
        id: "hq_score_deadline",
        turnDeadline: 12,
        evaluationWindow: "end_of_game_turn" as const,
        deadlineScoreThreshold: { role: "insurgent" as const, minScore: 1 },
        tieBreaker: "hegemony" as const,
        schedules: [
          {
            scoringRole: "insurgent" as const,
            metric: "hq_revealed_status" as const,
            subject: { kind: "role" as const, role: "insurgent" as const },
            weight: 1,
          },
          {
            scoringRole: "insurgent" as const,
            metric: "controlled_planets_weighted" as const,
            subject: { kind: "all_planets" as const },
            weight: 1,
          },
        ],
      },
      terminalPrecedence: ["hq_score_deadline"],
    };
    const uncertainRes = explainGalacticVictory({
      viewerRole: "hegemony",
      turn: 12,
      turnLimit: 12,
      turnSlot: 4,
      evaluationWindow: "end_of_game_turn",
      hqMode: "relocatable_extension",
      knownHqRevealed: null,
      planets: [],
      operatives: [{ id: "op_ins_1", role: "insurgent", lane: "mission_stack" }],
      victoryConditionAst: hqScoreAst,
    });
    assert.deepEqual(uncertainRes, { kind: "unknown", reason: "unrevealed_target_state" });

    // When Insurgent already clears the threshold regardless of HQ status, result remains `exact`
    const certainRes = explainGalacticVictory({
      viewerRole: "hegemony",
      turn: 12,
      turnLimit: 12,
      turnSlot: 4,
      evaluationWindow: "end_of_game_turn",
      hqMode: "relocatable_extension",
      knownHqRevealed: null,
      planets: [
        {
          planetId: "p_05",
          isDestroyed: false,
          controlState: "insurgent_controlled",
          actualController: "insurgent",
          loyalty: -2,
          isCentralGovernmentSeat: false,
          isFirstProvinceCapital: false,
          isProvincialCapital: false,
          isStarFaringHomeworld: false,
        },
      ],
      operatives: [{ id: "op_ins_1", role: "insurgent", lane: "mission_stack" }],
      victoryConditionAst: hqScoreAst,
    });
    assert.equal(certainRes.kind, "exact");
    assert.equal(certainRes.value.projectedWinnerNow, "insurgent");
    assert.equal(certainRes.value.projectedReasonNow, "hq_score_deadline");
  });

  it("matches previewAtrocityBacklash military loss ranges to applyDeclareAtrocity acting-unit exemption and enemy-only devastation filter", () => {
    // 1. destroy_planet: acting unit is exempt from elimination
    let destroyState = createGalacticTestState({
      turn: 4,
      stage: "pt2_hegemony",
      setupStage: "complete",
    });
    destroyState = {
      ...destroyState,
      subPhase: "missions",
      atrocityOpportunity: {
        active: true,
        triggerRole: "insurgent",
        planetId: "p_05",
        environId: "env_p_05",
        usedThisOpportunity: false,
      },
      units: {
        u_dread: {
          id: "u_dread",
          templateId: "heg_dreadnought",
          role: "hegemony",
          provinceId: "prov_1",
          planetId: "p_05",
          environId: "env_p_05",
          status: "on_map",
          revealed: true,
        },
        u_ins_1: {
          id: "u_ins_1",
          templateId: "ins_urban_cell",
          role: "insurgent",
          provinceId: "prov_1",
          planetId: "p_05",
          environId: "env_p_05",
          status: "on_map",
          revealed: true,
        },
      },
    };
    const destroyPreview = previewAtrocityBacklash({
      atrocityKind: "destroy_planet",
      planetId: "p_05",
      environId: null,
      planetIsDestroyed: false,
      planetCurrentLoyalty: 0,
      planetWasInsurgentControlled: false,
      planetCurrentVpValue: 1,
      actingUnitCapabilities: ["destroy_planet"],
      opportunityAlreadyUsed: false,
      targetHasRevealedHq: false,
      affectedProvincePlanetIds: ["p_06"],
      militaryUnitsInTarget: 2, // acting unit + 1 other unit
      operativesInTarget: 0,
    });
    const destroyApplied = applyGalacticAction(destroyState, {
      kind: "galactic.declareAtrocity",
      actorRole: "hegemony",
      unitId: "u_dread",
      atrocityKind: "destroy_planet",
      planetId: "p_05",
      environId: null,
    });
    const destroyEliminatedCount = Object.values(destroyApplied.state.units).filter(
      (u) => u.status === "eliminated",
    ).length;
    assert.equal(destroyEliminatedCount, 1);
    assert.equal(destroyPreview.kind, "exact");
    assert.deepEqual(destroyPreview.value.estimatedMilitaryLossRange, [1, 1]);

    // 2. devastate_environ: friendly-only environ suffers 0 losses; enemy-occupied environ suffers up to 2 enemy losses
    const devastateFriendlyOnlyState = {
      ...destroyState,
      units: {
        u_elite: {
          id: "u_elite",
          templateId: "heg_elite",
          role: "hegemony" as const,
          provinceId: "prov_1",
          planetId: "p_05",
          environId: "env_p_05",
          status: "on_map" as const,
          revealed: true,
        },
        u_vet_friendly: {
          id: "u_vet_friendly",
          templateId: "heg_vet",
          role: "hegemony" as const,
          provinceId: "prov_1",
          planetId: "p_05",
          environId: "env_p_05",
          status: "on_map" as const,
          revealed: true,
        },
      },
    };
    const friendlyOnlyPreview = previewAtrocityBacklash({
      atrocityKind: "devastate_environ",
      planetId: "p_05",
      environId: "env_p_05",
      planetIsDestroyed: false,
      planetCurrentLoyalty: 0,
      planetWasInsurgentControlled: false,
      planetCurrentVpValue: 1,
      actingUnitCapabilities: ["devastate_environ"],
      opportunityAlreadyUsed: false,
      targetHasRevealedHq: false,
      affectedProvincePlanetIds: ["p_06"],
      militaryUnitsInTarget: 2,
      friendlyMilitaryUnitsInTarget: 2,
      enemyMilitaryUnitsInTarget: 0,
      operativesInTarget: 0,
    });
    const friendlyOnlyUnknownCompPreview = previewAtrocityBacklash({
      atrocityKind: "devastate_environ",
      planetId: "p_05",
      environId: "env_p_05",
      planetIsDestroyed: false,
      planetCurrentLoyalty: 0,
      planetWasInsurgentControlled: false,
      planetCurrentVpValue: 1,
      actingUnitCapabilities: ["devastate_environ"],
      opportunityAlreadyUsed: false,
      targetHasRevealedHq: false,
      affectedProvincePlanetIds: ["p_06"],
      militaryUnitsInTarget: 2,
      operativesInTarget: 0,
    });
    const friendlyOnlyApplied = applyGalacticAction(devastateFriendlyOnlyState, {
      kind: "galactic.declareAtrocity",
      actorRole: "hegemony",
      unitId: "u_elite",
      atrocityKind: "devastate_environ",
      planetId: "p_05",
      environId: "env_p_05",
    });
    const friendlyOnlyEliminated = Object.values(friendlyOnlyApplied.state.units).filter(
      (u) => u.status === "eliminated",
    ).length;
    assert.equal(friendlyOnlyEliminated, 0);
    assert.equal(friendlyOnlyPreview.kind, "exact");
    assert.equal(friendlyOnlyUnknownCompPreview.kind, "exact");
    assert.deepEqual(friendlyOnlyPreview.value.estimatedMilitaryLossRange, [0, 0]);
    assert.ok(
      friendlyOnlyUnknownCompPreview.value.estimatedMilitaryLossRange[0] <= friendlyOnlyEliminated &&
        friendlyOnlyEliminated <= friendlyOnlyUnknownCompPreview.value.estimatedMilitaryLossRange[1],
    );
  });

  it("selects Orbital Strike casualties in canonical unit ID order across insertion orders and canonicalStringify round-trip", () => {
    const base = createGalacticTestState({ turn: 3, stage: "pt1_insurgent", setupStage: "complete" });
    const zEnemy = {
      id: "z_enemy",
      templateId: "heg_vet",
      role: "hegemony" as const,
      provinceId: "prov_1",
      planetId: "p_01",
      environId: "env_p_01",
      status: "on_map" as const,
      revealed: true,
    };
    const aEnemy = { ...zEnemy, id: "a_enemy" };
    const rawState = authorizeOrbitalStrikeAttempt(
      {
        ...base,
        units: { z_enemy: zEnemy, a_enemy: aEnemy },
      },
      {
        actorRole: "insurgent",
        operativeId: "op_ins_1",
        targetPlanetId: "p_01",
        targetEnvironId: "env_p_01",
      },
    ).state;
    const roundTripped = JSON.parse(canonicalStringify(rawState));
    const strikeAction = {
      kind: "galactic.orbitalStrike" as const,
      actorRole: "insurgent" as const,
      operativeId: "op_ins_1",
      targetPlanetId: "p_01",
      targetEnvironId: "env_p_01",
      attributeUsed: "spaceLeadership" as const,
    };
    const rawRes = resolveOrbitalStrikeWithRoll(rawState, strikeAction, 6);
    const rtRes = resolveOrbitalStrikeWithRoll(roundTripped, strikeAction, 6);
    assert.equal(rawRes.detail?.["eliminatedUnitId"], "a_enemy");
    assert.equal(rtRes.detail?.["eliminatedUnitId"], "a_enemy");
    assert.equal(rawRes.state.units["a_enemy"]?.status, "eliminated");
    assert.equal(rawRes.state.units["z_enemy"]?.status, "on_map");
    assert.equal(rtRes.state.units["a_enemy"]?.status, "eliminated");
    assert.equal(rtRes.state.units["z_enemy"]?.status, "on_map");
  });

  it("allocates upkeep preview replacements in canonical unit order and limits disableExposedHqInstantDefeat to instant_exposed_hq_zero_planets", () => {
    // 1. explainUpkeepObligations allocates limited veteran replacement pool in sorted unitId order (matching applyPayUpkeep)
    const preview = explainUpkeepObligations({
      role: "hegemony",
      availableResources: 0,
      units: [
        {
          unitId: "z_elite",
          templateId: "heg_elite",
          role: "hegemony",
          upkeepCost: 3,
          unpaidUpkeepBehavior: "replace_or_remove",
          replacementUnitId: "heg_vet",
        },
        {
          unitId: "a_elite",
          templateId: "heg_elite",
          role: "hegemony",
          upkeepCost: 3,
          unpaidUpkeepBehavior: "replace_or_remove",
          replacementUnitId: "heg_vet",
        },
      ],
      pdbs: [],
      forcePoolCounts: { heg_vet: 1 },
    });
    assert.equal(preview.kind, "exact");
    const byId = new Map(preview.value.unpaidUnits.map((u) => [u.unitId, u.outcome]));
    assert.equal(byId.get("a_elite"), "downgrade_to_veteran");
    assert.equal(byId.get("z_elite"), "remove_permanently");

    // 2. disableExposedHqInstantDefeat suppresses instant_exposed_hq_zero_planets only, not custom any_of rules mentioning hq_revealed
    const customAst = {
      instantPredicates: [
        {
          id: "instant_exposed_hq_zero_planets",
          winner: "hegemony" as const,
          evaluationWindow: "immediate" as const,
          condition: {
            kind: "all_of" as const,
            predicates: [
              { kind: "hq_revealed" as const },
              { kind: "controlled_planet_count" as const, role: "insurgent" as const, op: "eq" as const, count: 0 },
            ],
          },
        },
        {
          id: "custom_hegemony_domination_or_hq",
          winner: "hegemony" as const,
          evaluationWindow: "immediate" as const,
          condition: {
            kind: "any_of" as const,
            predicates: [
              { kind: "all_planets_controlled" as const, role: "hegemony" as const },
              { kind: "hq_revealed" as const },
            ],
          },
        },
      ],
      terminalPrecedence: ["instant_exposed_hq_zero_planets", "custom_hegemony_domination_or_hq"],
    };

    const hegControlsAll = createGalacticTestState({
      turn: 5,
      turnLimit: 20,
      variantFlags: { disableExposedHqInstantDefeat: true },
    });
    const winState = {
      ...hegControlsAll,
      hq: { ...hegControlsAll.hq, revealed: true },
      victoryConditionAst: customAst,
    };
    const authOutcome = evaluateGalacticVictory(winState, "immediate");
    assert.equal(authOutcome?.winner, "hegemony");
    assert.equal(authOutcome?.reason, "custom_hegemony_domination_or_hq");

    const queryOutcome = explainGalacticVictory({
      viewerRole: "insurgent",
      turn: 5,
      turnLimit: 20,
      turnSlot: 1,
      evaluationWindow: "immediate",
      hqMode: "fixed_baseline",
      knownHqRevealed: true,
      planets: Object.values(winState.planets).map((p) => ({
        planetId: p.id,
        isDestroyed: p.politicalState === "destroyed",
        controlState: p.controlState,
        actualController: p.actualController,
        loyalty: p.loyalty,
        isCentralGovernmentSeat: p.isCentralGovernmentSeat,
        isFirstProvinceCapital: p.isFirstProvinceCapital,
        isProvincialCapital: p.isProvincialCapital,
        isStarFaringHomeworld: p.isStarFaringHomeworld,
      })),
      operatives: Object.values(winState.operatives).map((op) => ({
        id: op.id,
        role: op.role,
        lane: op.lane,
      })),
      victoryConditionAst: customAst,
      ruleset: winState.ruleset,
    });
    assert.equal(queryOutcome.kind, "exact");
    assert.equal(queryOutcome.value.projectedWinnerNow, "hegemony");
    assert.equal(queryOutcome.value.projectedReasonNow, "custom_hegemony_domination_or_hq");
  });

  it("consumes prisoner healing opportunity on suspension so start/suspend loops cannot heal repeatedly within the same Player Turn", () => {
    let state: GalacticState = {
      ...createGalacticTestState({
        stage: "pt2_hegemony",
        setupStage: "complete",
      }),
      activeRole: "hegemony",
      subPhase: "missions",
    };

    // Cycle 1: start -> suspend with allowPrisonerHealing: true reduces wounds 2 -> 1
    state = applyGalacticAction(state, {
      kind: "galactic.questionPrisoner",
      interrogatorId: "op_heg_1",
      prisonerId: "op_ins_prisoner",
      mode: "start",
    }).state;
    state = applyGalacticAction(state, {
      kind: "galactic.questionPrisoner",
      interrogatorId: "op_heg_1",
      prisonerId: "op_ins_prisoner",
      mode: "suspend_and_heal_choice",
      allowPrisonerHealing: true,
    }).state;
    assert.equal(state.operatives["op_ins_prisoner"]?.wounds, 1);
    assert.equal(state.operatives["op_ins_prisoner"]?.healingConsumedThisTurn, true);
    assert.equal(isPrisonerHealingBlocked(state, "op_ins_prisoner"), true);

    // Cycle 2 in the SAME Player Turn: start -> suspend with allowPrisonerHealing: true does NOT heal again
    state = applyGalacticAction(state, {
      kind: "galactic.questionPrisoner",
      interrogatorId: "op_heg_1",
      prisonerId: "op_ins_prisoner",
      mode: "start",
    }).state;
    const secondSuspend = applyGalacticAction(state, {
      kind: "galactic.questionPrisoner",
      interrogatorId: "op_heg_1",
      prisonerId: "op_ins_prisoner",
      mode: "suspend_and_heal_choice",
      allowPrisonerHealing: true,
    });
    assert.equal(secondSuspend.state.operatives["op_ins_prisoner"]?.wounds, 1);
    assert.equal(secondSuspend.beats[0]?.detail?.["healed"], false);

    // Advancing past the Player Turn resets healingConsumedThisTurn so healing works on the next turn
    const pt3State = runHegemonyCheckpoint(secondSuspend.state).state;
    assert.equal(pt3State.operatives["op_ins_prisoner"]?.healingConsumedThisTurn, false);
    const pt4Hegemony = finishInsurgentPlayerTurn(pt3State).state;
    const nextTurnState = advanceGalacticSubPhase(pt4Hegemony, "missions").state;
    const nextStart = applyGalacticAction(nextTurnState, {
      kind: "galactic.questionPrisoner",
      interrogatorId: "op_heg_1",
      prisonerId: "op_ins_prisoner",
      mode: "start",
    }).state;
    const nextHeal = applyGalacticAction(nextStart, {
      kind: "galactic.questionPrisoner",
      interrogatorId: "op_heg_1",
      prisonerId: "op_ins_prisoner",
      mode: "suspend_and_heal_choice",
      allowPrisonerHealing: true,
    }).state;
    assert.equal(nextHeal.operatives["op_ins_prisoner"]?.wounds, 0);
  });

  it("matches explainStrategicAssignment emergencyMovePermitted to VAR-OB-04 destination eligibility", () => {
    const activeCard = { id: "sa_01", name: "Directive 1", provinceIds: ["prov_1", "prov_2"] };
    const capOutside = explainStrategicAssignment({
      turn: 3,
      activeCard,
      hqDisclosedOnTurn: null,
      deckExhausted: false,
      remainingCardsInQueue: 13,
      candidateProvinceId: "prov_3",
      candidateSystemHasCapitalOrSeatOrHomeworld: true,
      restrictEmergencyCrossProvinceMove: true,
    });
    assert.equal(capOutside.kind, "exact");
    assert.equal(capOutside.value.emergencyMovePermitted, true);

    const nonCapOutside = explainStrategicAssignment({
      turn: 3,
      activeCard,
      hqDisclosedOnTurn: null,
      deckExhausted: false,
      remainingCardsInQueue: 13,
      candidateProvinceId: "prov_3",
      candidateSystemHasCapitalOrSeatOrHomeworld: false,
      restrictEmergencyCrossProvinceMove: true,
    });
    assert.equal(nonCapOutside.kind, "exact");
    assert.equal(nonCapOutside.value.emergencyMovePermitted, false);

    const namedProv = explainStrategicAssignment({
      turn: 3,
      activeCard,
      hqDisclosedOnTurn: null,
      deckExhausted: false,
      remainingCardsInQueue: 13,
      candidateProvinceId: "prov_1",
      candidateSystemHasCapitalOrSeatOrHomeworld: false,
      restrictEmergencyCrossProvinceMove: true,
    });
    assert.equal(namedProv.kind, "exact");
    assert.equal(namedProv.value.emergencyMovePermitted, true);
  });

  it("upgrades temporarily revealed units in the selected stack to non-turn-limited visibility on reveal_hegemony_stack", () => {
    const base = createGalacticTestState({
      turn: 3,
      stage: "pt4_hegemony",
      setupStage: "complete",
    });
    const state = {
      ...base,
      pendingIntelRewardRole: "insurgent" as const,
      units: {
        u_concealed: {
          id: "u_concealed",
          templateId: "heg_vet",
          role: "hegemony" as const,
          provinceId: "prov_1",
          planetId: "p_06",
          environId: "env_p_06",
          status: "on_map" as const,
          revealed: false,
          revealedUntilTurnEnd: false,
        },
        u_temp_revealed: {
          id: "u_temp_revealed",
          templateId: "heg_elite",
          role: "hegemony" as const,
          provinceId: "prov_1",
          planetId: "p_06",
          environId: "env_p_06",
          status: "on_map" as const,
          revealed: true,
          revealedUntilTurnEnd: true,
        },
      },
    };
    const afterIntel = applyGalacticAction(state, {
      kind: "galactic.chooseIntelReward",
      reward: { kind: "reveal_hegemony_stack", environId: "env_p_06" },
    }).state;
    assert.equal(afterIntel.units["u_concealed"]?.revealed, true);
    assert.equal(afterIntel.units["u_concealed"]?.revealedUntilTurnEnd, false);
    assert.equal(afterIntel.units["u_temp_revealed"]?.revealed, true);
    assert.equal(afterIntel.units["u_temp_revealed"]?.revealedUntilTurnEnd, false);

    // PT4 end-of-turn cleanup must preserve visibility for BOTH units
    const afterPt4 = runHegemonyCheckpoint(afterIntel).state;
    assert.equal(afterPt4.units["u_concealed"]?.revealed, true);
    assert.equal(afterPt4.units["u_temp_revealed"]?.revealed, true);
  });

  it("supports explicit cancellation of optional pending mission prompts (abort / skip / defer)", () => {
    const base = createGalacticTestState({
      turn: 3,
      stage: "pt1_insurgent",
      setupStage: "complete",
      insurgentResources: 12,
    });
    const state = {
      ...base,
      questCatalog: {
        q_opt: { id: "q_opt", setFlags: ["flag_opt"], rewardResources: 5 },
      },
      pendingOrbitalStrike: {
        actorRole: "insurgent" as const,
        operativeId: "op_ins_1",
        targetPlanetId: "p_01",
        targetEnvironId: "env_p_01",
      },
      pendingResourceTheft: {
        operativeId: "op_ins_1",
        targetPlanetId: "p_01",
      },
      pendingSpecialQuest: {
        questId: "q_opt",
        operativeId: "op_ins_1",
        targetPlanetId: "p_01",
      },
    };

    const aborted = applyGalacticAction(state, {
      kind: "galactic.orbitalStrike",
      actorRole: "insurgent",
      operativeId: "op_ins_1",
      targetPlanetId: "p_01",
      targetEnvironId: "env_p_01",
      attributeUsed: "spaceLeadership",
      abort: true,
    });
    assert.equal(aborted.state.pendingOrbitalStrike, null);
    assert.equal(aborted.state.environs["env_p_01"]?.suppressed, false);
    assert.equal(aborted.state.operatives["op_ins_1"]?.wounds, 0);
    assert.deepEqual(aborted.state.rng, state.rng);
    assert.equal(aborted.beats[0]?.kind, "galactic.orbital_strike_aborted");

    const skipped = applyGalacticAction(aborted.state, {
      kind: "galactic.resourceTheft",
      operativeId: "op_ins_1",
      targetPlanetId: "p_01",
      skip: true,
    });
    assert.equal(skipped.state.pendingResourceTheft, null);
    assert.equal(skipped.state.resources.insurgent, 12);
    assert.equal(skipped.beats[0]?.kind, "galactic.resource_theft_skipped");

    const deferred = applyGalacticAction(skipped.state, {
      kind: "galactic.specialQuest",
      questId: "q_opt",
      operativeId: "op_ins_1",
      targetPlanetId: "p_01",
      defer: true,
    });
    assert.equal(deferred.state.pendingSpecialQuest, null);
    assert.equal(deferred.state.resources.insurgent, 12);
    assert.equal(deferred.state.questProgress.completedQuestIds.length, 0);
    assert.equal(deferred.state.questProgress.flags["flag_opt"], undefined);
    assert.equal(deferred.beats[0]?.kind, "galactic.special_quest_deferred");
  });

  it("discloses concealed unit identity permanently when Orbital Strike eliminates a unit while leaving survivors concealed", () => {
    const base = createGalacticTestState({
      turn: 3,
      stage: "pt1_insurgent",
      setupStage: "complete",
    });
    const strikeState = {
      ...base,
      operatives: {
        ...base.operatives,
        op_ins_1: { ...base.operatives["op_ins_1"]!, spaceLeadership: 2 },
      },
      pendingOrbitalStrike: {
        actorRole: "insurgent" as const,
        operativeId: "op_ins_1",
        targetPlanetId: "p_01",
        targetEnvironId: "env_p_01",
      },
      units: {
        a_heg_elite: {
          id: "a_heg_elite",
          templateId: "heg_elite",
          role: "hegemony" as const,
          provinceId: "prov_1",
          planetId: "p_01",
          environId: "env_p_01",
          status: "on_map" as const,
          revealed: false,
        },
        z_heg_vet: {
          id: "z_heg_vet",
          templateId: "heg_vet",
          role: "hegemony" as const,
          provinceId: "prov_1",
          planetId: "p_01",
          environId: "env_p_01",
          status: "on_map" as const,
          revealed: false,
        },
      },
    };
    const res = resolveOrbitalStrikeWithRoll(
      strikeState,
      {
        kind: "galactic.orbitalStrike",
        actorRole: "insurgent",
        operativeId: "op_ins_1",
        targetPlanetId: "p_01",
        targetEnvironId: "env_p_01",
        attributeUsed: "spaceLeadership",
      },
      6,
    );
    const expectedDisclosure = {
      unitId: "a_heg_elite",
      templateId: "heg_elite",
      role: "hegemony",
      environCombat: 4,
      spaceCombat: 2,
      revealed: true,
      revealedOnElimination: true,
    };
    assert.equal(res.state.units["a_heg_elite"]?.status, "eliminated");
    assert.equal(res.state.units["a_heg_elite"]?.revealed, true);
    assert.equal(res.state.units["a_heg_elite"]?.revealedUntilTurnEnd, false);
    assert.equal(res.state.units["z_heg_vet"]?.revealed, false);
    assert.deepEqual(res.beats[0]?.detail["eliminatedUnit"], expectedDisclosure);
    assert.deepEqual(res.detail?.["eliminatedUnit"], expectedDisclosure);
  });

  it("inherits runningTerritorialSchedule.weights in endOfGameScoring when planetClassWeights is omitted", () => {
    const customWeights = {
      centralSeat: 5,
      firstProvinceCapital: 4,
      otherCapital: 3,
      starFaringHomeworld: 2,
      standardPlanet: 2,
    };
    const customAst = {
      instantPredicates: [],
      runningTerritorialSchedule: {
        id: "custom_running",
        role: "insurgent" as const,
        evaluationWindow: "end_of_hegemony_player_turn" as const,
        threshold: 100,
        weights: customWeights,
      },
      endOfGameScoring: {
        id: "custom_deadline",
        turnDeadline: 20,
        evaluationWindow: "end_of_game_turn" as const,
        deadlineScoreThreshold: { role: "insurgent" as const, minScore: 2 },
        tieBreaker: "hegemony" as const,
        schedules: [
          {
            scoringRole: "insurgent" as const,
            metric: "controlled_planets_weighted" as const,
            subject: { kind: "all_planets" as const },
            weight: 1,
          },
        ],
      },
      terminalPrecedence: ["custom_running", "custom_deadline"],
    };

    const base = createGalacticTestState({ turn: 20, turnLimit: 20 });
    const state = {
      ...base,
      planets: {
        ...base.planets,
        p_05: {
          ...base.planets["p_05"]!,
          controlState: "insurgent_controlled" as const,
          actualController: "insurgent" as const,
        },
      },
      victoryConditionAst: customAst,
    };

    const authOutcome = evaluateGalacticVictory(state, "end_of_game_turn");
    assert.equal(authOutcome?.winner, "insurgent");
    assert.equal(authOutcome?.reason, "custom_deadline");
    assert.equal(authOutcome?.insurgentTerritorialVp, 2);

    const queryOutcome = explainGalacticVictory({
      viewerRole: "insurgent",
      turn: 20,
      turnLimit: 20,
      turnSlot: 4,
      evaluationWindow: "end_of_game_turn",
      hqMode: "fixed_baseline",
      knownHqRevealed: false,
      planets: Object.values(state.planets).map((p) => ({
        planetId: p.id,
        isDestroyed: p.politicalState === "destroyed",
        controlState: p.controlState,
        actualController: p.actualController,
        loyalty: p.loyalty,
        isCentralGovernmentSeat: p.isCentralGovernmentSeat,
        isFirstProvinceCapital: p.isFirstProvinceCapital,
        isProvincialCapital: p.isProvincialCapital,
        isStarFaringHomeworld: p.isStarFaringHomeworld,
      })),
      operatives: Object.values(state.operatives).map((op) => ({
        id: op.id,
        role: op.role,
        lane: op.lane,
      })),
      victoryConditionAst: customAst,
    });
    assert.equal(queryOutcome.kind, "exact");
    assert.equal(queryOutcome.value.projectedWinnerNow, "insurgent");
    assert.equal(queryOutcome.value.projectedReasonNow, "custom_deadline");
    assert.equal(queryOutcome.value.insurgentTerritorialVp, 2);
  });

  it("returns downgraded templates to the simulated pool in explainUpkeepObligations for chained replacements", () => {
    const preview = explainUpkeepObligations({
      role: "hegemony",
      availableResources: 0,
      units: [
        {
          unitId: "a",
          templateId: "tpl_A",
          role: "hegemony",
          upkeepCost: 3,
          unpaidUpkeepBehavior: "replace_or_remove",
          replacementUnitId: "tpl_B",
        },
        {
          unitId: "b",
          templateId: "tpl_C",
          role: "hegemony",
          upkeepCost: 4,
          unpaidUpkeepBehavior: "replace_or_remove",
          replacementUnitId: "tpl_A",
        },
      ],
      pdbs: [],
      forcePoolCounts: { tpl_B: 1, tpl_A: 0 },
    });
    assert.equal(preview.kind, "exact");
    const byId = new Map(preview.value.unpaidUnits.map((u) => [u.unitId, u]));
    assert.equal(byId.get("a")?.outcome, "downgrade_to_veteran");
    assert.equal(byId.get("a")?.replacementTemplateId, "tpl_B");
    assert.equal(byId.get("b")?.outcome, "downgrade_to_veteran");
    assert.equal(byId.get("b")?.replacementTemplateId, "tpl_A");

    // Verify exact parity with authoritative applyPayUpkeep on the same chained replacement setup.
    const base = createGalacticTestState({
      turn: 2,
      stage: "resource_administration",
      setupStage: "complete",
      hegemonyResources: 0,
    });
    const chainedState = {
      ...base,
      resourceAdminSubStage: "upkeep" as const,
      unitTemplates: {
        ...base.unitTemplates,
        tpl_A: {
          ...base.unitTemplates["heg_elite"]!,
          id: "tpl_A",
          upkeepCost: 3,
          unpaidUpkeepBehavior: "replace_or_remove" as const,
          replacementUnitId: "tpl_B",
        },
        tpl_B: {
          ...base.unitTemplates["heg_vet"]!,
          id: "tpl_B",
          upkeepCost: 1,
          unpaidUpkeepBehavior: "remove" as const,
        },
        tpl_C: {
          ...base.unitTemplates["heg_elite"]!,
          id: "tpl_C",
          upkeepCost: 4,
          unpaidUpkeepBehavior: "replace_or_remove" as const,
          replacementUnitId: "tpl_A",
        },
      },
      unitPool: { tpl_B: 1, tpl_A: 0, tpl_C: 0 },
      units: {
        a: {
          id: "a",
          templateId: "tpl_A",
          role: "hegemony" as const,
          provinceId: "prov_1",
          planetId: "p_05",
          environId: "env_p_05",
          status: "on_map" as const,
          revealed: true,
        },
        b: {
          id: "b",
          templateId: "tpl_C",
          role: "hegemony" as const,
          provinceId: "prov_1",
          planetId: "p_05",
          environId: "env_p_05",
          status: "on_map" as const,
          revealed: true,
        },
      },
    };
    const applied = applyGalacticAction(chainedState, {
      kind: "galactic.payUpkeep",
      paidUnitIds: [],
      paidPdbPlanetIds: [],
    }).state;
    assert.equal(applied.units["a"]?.status, "on_map");
    assert.equal(applied.units["a"]?.templateId, "tpl_B");
    assert.equal(applied.units["b"]?.status, "on_map");
    assert.equal(applied.units["b"]?.templateId, "tpl_A");
    assert.equal(applied.unitPool["tpl_B"], 0);
    assert.equal(applied.unitPool["tpl_A"], 0);
    assert.equal(applied.unitPool["tpl_C"], 1);
  });

  it("requires mission_stack membership for Galactic mission operatives", () => {
    const base = createGalacticTestState({
      turn: 3,
      stage: "pt1_insurgent",
      setupStage: "complete",
    });
    const milOpState = {
      ...base,
      operatives: {
        ...base.operatives,
        op_ins_1: {
          ...base.operatives["op_ins_1"]!,
          lane: "military_stack" as const,
        },
        op_heg_1: {
          ...base.operatives["op_heg_1"]!,
          lane: "military_stack" as const,
        },
      },
    };

    assert.equal(validateOperativeAvailableForMission(milOpState, "op_ins_1", "insurgent").valid, false);
    assert.throws(() =>
      authorizeOrbitalStrikeAttempt(milOpState, {
        actorRole: "insurgent",
        operativeId: "op_ins_1",
        targetPlanetId: "p_05",
        targetEnvironId: "env_p_05",
      }),
    );

    const withPendingMissions = {
      ...milOpState,
      pendingOrbitalStrike: {
        actorRole: "insurgent" as const,
        operativeId: "op_ins_1",
        targetPlanetId: "p_05",
        targetEnvironId: "env_p_05",
      },
      pendingResourceTheft: {
        operativeId: "op_ins_1",
        targetPlanetId: "p_05",
      },
      pendingSpecialQuest: {
        questId: "quest_1",
        operativeId: "op_ins_1",
        targetPlanetId: "p_05",
      },
    };
    assert.equal(
      validateGalacticAction(withPendingMissions, {
        kind: "galactic.orbitalStrike",
        actorRole: "insurgent",
        operativeId: "op_ins_1",
        targetPlanetId: "p_05",
        targetEnvironId: "env_p_05",
        attributeUsed: "navigation",
      }).valid,
      false,
    );
    assert.equal(
      validateGalacticAction(withPendingMissions, {
        kind: "galactic.resourceTheft",
        operativeId: "op_ins_1",
        targetPlanetId: "p_05",
      }).valid,
      false,
    );
    assert.equal(
      validateGalacticAction(withPendingMissions, {
        kind: "galactic.specialQuest",
        questId: "quest_1",
        operativeId: "op_ins_1",
        targetPlanetId: "p_05",
      }).valid,
      false,
    );
    const hegMilOpState = {
      ...withPendingMissions,
      stage: "pt2_hegemony" as const,
      activeRole: "hegemony" as const,
      subPhase: "missions",
    };
    const questionMilRes = validateGalacticAction(hegMilOpState, {
      kind: "galactic.questionPrisoner",
      interrogatorId: "op_heg_1",
      prisonerId: "op_ins_prisoner",
      mode: "start",
    });
    assert.equal(questionMilRes.valid, false);
    assert.match(questionMilRes.reason ?? "", /mission_stack/i);

    // Same operative in mission_stack succeeds
    const missionStackState = {
      ...base,
      operatives: {
        ...base.operatives,
        op_ins_1: { ...base.operatives["op_ins_1"]!, lane: "mission_stack" as const },
      },
    };
    assert.equal(
      validateOperativeAvailableForMission(missionStackState, "op_ins_1", "insurgent").valid,
      true,
    );
    assert.doesNotThrow(() =>
      authorizeOrbitalStrikeAttempt(missionStackState, {
        actorRole: "insurgent",
        operativeId: "op_ins_1",
        targetPlanetId: "p_05",
        targetEnvironId: "env_p_05",
      }),
    );
  });

  it("propagates zero-success Orbital Strike counterfire detection to co-located friendly mission_stack operatives", () => {
    const base = createGalacticTestState({
      turn: 3,
      stage: "pt1_insurgent",
      setupStage: "complete",
    });
    const stateWithStack = {
      ...base,
      operatives: {
        ...base.operatives,
        op_ins_1: {
          ...base.operatives["op_ins_1"]!,
          planetId: "p_05",
          environId: "env_p_05",
          lane: "mission_stack" as const,
          detected: false,
          wounds: 0,
        },
        op_ins_co_mission: {
          ...base.operatives["op_ins_1"]!,
          id: "op_ins_co_mission",
          planetId: "p_05",
          environId: "env_p_05",
          lane: "mission_stack" as const,
          detected: false,
        },
        op_ins_co_mil: {
          ...base.operatives["op_ins_1"]!,
          id: "op_ins_co_mil",
          planetId: "p_05",
          environId: "env_p_05",
          lane: "military_stack" as const,
          detected: false,
        },
        op_ins_other_env: {
          ...base.operatives["op_ins_1"]!,
          id: "op_ins_other_env",
          planetId: "p_06",
          environId: "env_p_06",
          lane: "mission_stack" as const,
          detected: false,
        },
      },
    };
    const authorized = authorizeOrbitalStrikeAttempt(stateWithStack, {
      actorRole: "insurgent",
      operativeId: "op_ins_1",
      targetPlanetId: "p_01", // PDB 2 up -> difficulty 8; roll 1 + nav 3 = 4 -> counterfire
      targetEnvironId: "env_p_01",
    }).state;
    const res = resolveOrbitalStrikeWithRoll(
      authorized,
      {
        kind: "galactic.orbitalStrike",
        actorRole: "insurgent",
        operativeId: "op_ins_1",
        targetPlanetId: "p_01",
        targetEnvironId: "env_p_01",
        attributeUsed: "navigation",
      },
      1,
    );
    assert.equal(res.detail?.["outcomeBand"], "zero_success_counterfire");
    assert.equal(res.state.operatives["op_ins_1"]?.wounds, 1);
    assert.equal(res.state.operatives["op_ins_1"]?.detected, true);
    assert.equal(res.state.operatives["op_ins_co_mission"]?.detected, true);
    assert.equal(res.state.operatives["op_ins_co_mil"]?.detected, false);
    assert.equal(res.state.operatives["op_ins_other_env"]?.detected, false);
  });

  it("gates galactic.questionPrisoner initiation, suspension, and resolution to the Hegemony mission window", () => {
    const startAction = {
      kind: "galactic.questionPrisoner" as const,
      interrogatorId: "op_heg_1",
      prisonerId: "op_ins_prisoner",
      mode: "start" as const,
    };

    // Exact repro: Insurgent PT1 mission window rejects start and leaves prisoner undisturbed
    const pt1Ins = {
      ...createGalacticTestState({ stage: "pt1_insurgent", setupStage: "complete" }),
      activeRole: "insurgent" as const,
      subPhase: "missions",
    };
    assert.equal(validateGalacticAction(pt1Ins, startAction).valid, false);
    assert.throws(() => applyGalacticAction(pt1Ins, startAction));
    assert.equal(pt1Ins.operatives["op_ins_prisoner"]?.disturbedThisTurn, false);
    assert.equal(isPrisonerHealingBlocked(pt1Ins, "op_ins_prisoner"), false);

    // Other invalid windows: PT3 Insurgent, PT2 non-mission subPhases, and resource_administration
    const invalidStates = [
      {
        ...createGalacticTestState({ stage: "pt3_insurgent", setupStage: "complete" }),
        activeRole: "insurgent" as const,
        subPhase: "missions",
      },
      {
        ...createGalacticTestState({ stage: "pt2_hegemony", setupStage: "complete" }),
        activeRole: "hegemony" as const,
        subPhase: "start",
      },
      {
        ...createGalacticTestState({ stage: "pt2_hegemony", setupStage: "complete" }),
        activeRole: "hegemony" as const,
        subPhase: "movement",
      },
      {
        ...createGalacticTestState({ stage: "pt2_hegemony", setupStage: "complete" }),
        activeRole: "hegemony" as const,
        subPhase: "opposing_search",
      },
      {
        ...createGalacticTestState({ stage: "resource_administration", setupStage: "complete" }),
        activeRole: "hegemony" as const,
        subPhase: "missions",
      },
    ];
    for (const invalidState of invalidStates) {
      assert.equal(validateGalacticAction(invalidState, startAction).valid, false);
    }

    // Valid windows: pt2_hegemony ("missions") and pt4_hegemony ("mission")
    const pt4Mission = {
      ...createGalacticTestState({ stage: "pt4_hegemony", setupStage: "complete" }),
      activeRole: "hegemony" as const,
      subPhase: "mission",
    };
    assert.equal(validateGalacticAction(pt4Mission, startAction).valid, true);

    const pt2Mission = {
      ...createGalacticTestState({ stage: "pt2_hegemony", setupStage: "complete" }),
      activeRole: "hegemony" as const,
      subPhase: "missions",
    };
    assert.equal(validateGalacticAction(pt2Mission, startAction).valid, true);
    const started = applyGalacticAction(pt2Mission, startAction).state;
    assert.equal(started.operatives["op_ins_prisoner"]?.disturbedThisTurn, true);

    // Transition to PT3 (Insurgent turn): suspend and resolve (plus completion helper) rejected
    const pt3AfterCheckpoint = runHegemonyCheckpoint(started).state;
    assert.equal(pt3AfterCheckpoint.stage, "pt3_insurgent");
    assert.equal(
      validateGalacticAction(pt3AfterCheckpoint, {
        kind: "galactic.questionPrisoner",
        interrogatorId: "op_heg_1",
        prisonerId: "op_ins_prisoner",
        mode: "suspend_and_heal_choice",
        allowPrisonerHealing: true,
      }).valid,
      false,
    );
    assert.throws(() =>
      resolveQuestionPrisonerMissionCompletion(pt3AfterCheckpoint, {
        interrogatorId: "op_heg_1",
        prisonerId: "op_ins_prisoner",
      }),
    );
    assert.equal(
      validateGalacticAction(pt3AfterCheckpoint, {
        kind: "galactic.questionPrisoner",
        interrogatorId: "op_heg_1",
        prisonerId: "op_ins_prisoner",
        mode: "resolve",
      }).valid,
      false,
    );

    // Advance into PT4 Hegemony mission window: both suspension and completion+resolution succeed
    const pt4Heg = advanceGalacticSubPhase(
      finishInsurgentPlayerTurn(pt3AfterCheckpoint).state,
      "missions",
    ).state;
    assert.equal(
      validateGalacticAction(pt4Heg, {
        kind: "galactic.questionPrisoner",
        interrogatorId: "op_heg_1",
        prisonerId: "op_ins_prisoner",
        mode: "suspend_and_heal_choice",
        allowPrisonerHealing: true,
      }).valid,
      true,
    );
    const completed = resolveQuestionPrisonerMissionCompletion(pt4Heg, {
      interrogatorId: "op_heg_1",
      prisonerId: "op_ins_prisoner",
    }).state;
    const resolved = applyGalacticAction(completed, {
      kind: "galactic.questionPrisoner",
      interrogatorId: "op_heg_1",
      prisonerId: "op_ins_prisoner",
      mode: "resolve",
    }).state;
    assert.equal(resolved.hq.intelGainCount, 1);
    assert.equal(resolved.pendingQuestioningResolution, null);
  });
});
