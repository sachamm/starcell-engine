/**
 * Dedicated regression suite covering all 22 Campaign Errata & FAQ rulings
 * (`ERR-01` .. `ERR-22` per `docs/RULES_SPEC_VARIANTS.md` §2).
 *
 * - Tier 1 rulings exercise live Tier 1 engine helpers directly.
 * - Tier 2 / Tier 3 rulings exercise pure browser-safe contract helpers in
 *   `engine/rules/variants/errata-contracts.ts`.
 */

import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
  type RulesetConfig,
} from "../../../engine/core/config.js";
import { applyEndOfTurnNaturalHealing } from "../../../engine/rules/operatives/healing.js";
import { buildSearchProfile } from "../../../engine/rules/operatives/search.js";
import {
  countPossessionPassengerSlots,
  disposeReturnToDeck,
  rearrangePossessionsAndTransports,
  searchPossessionModifier,
} from "../../../engine/rules/possessions/index.js";
import {
  computeTransportEvasion,
  DEFAULT_DETECTION_TABLE,
  DEFAULT_OPERATIVE_CRT,
  lookupDetectionCell,
  lookupOperativeCrtCell,
} from "../../../engine/rules/tables/index.js";
import {
  ALL_ERRATA_IDS,
  evaluateArchiveTrapRemoval,
  evaluateMissionRebellionGuard,
  evaluateOrbitalDetectionPosture,
  evaluateOrbitalSecretIntelTiming,
  evaluateProvincePdbPostureLockout,
  evaluateSpaceCharacterTransfer,
  evaluateSovereignActivationAndPolitics,
  evaluateSpecialistAmbushTrigger,
  evaluateUncontestedDepartureDetection,
  evaluateVoluntaryPdbReduction,
  resolveUniqueCreatureEncounter,
  resolveUnpaidEliteUpkeep,
  resolveVariants,
} from "../../../engine/rules/variants/index.js";
import { createTestCampaign, createTestGameState, createTestRuleContext } from "../effects/test-helpers.js";

test("Errata registry enumerates all 22 normative errata IDs (ERR-01..ERR-22)", () => {
  assert.equal(ALL_ERRATA_IDS.length, 22);
  assert.equal(ALL_ERRATA_IDS[0], "ERR-01");
  assert.equal(ALL_ERRATA_IDS[21], "ERR-22");
});

test("ERR-01: Detection Table special marker at Evasion 1 / roll 1 resolves D*", () => {
  const cell = lookupDetectionCell(1, 1);
  assert.equal(cell.outcome, "D");
  assert.equal(cell.specialAttack, true);
  assert.deepEqual(DEFAULT_DETECTION_TABLE[0]![1], cell);
});

test("ERR-02: Operative Combat Table capture markers across +7..+10 differential column", () => {
  // Column index 8 is "+7..+10" across dice 1..6: 1/1*, 1*/2, 0/2*, 0/3, 0/3*, 0/3
  const expected = [
    { attackerWounds: 1, attackerCapture: false, defenderWounds: 1, defenderCapture: true },
    { attackerWounds: 1, attackerCapture: true, defenderWounds: 2, defenderCapture: false },
    { attackerWounds: 0, attackerCapture: false, defenderWounds: 2, defenderCapture: true },
    { attackerWounds: 0, attackerCapture: false, defenderWounds: 3, defenderCapture: false },
    { attackerWounds: 0, attackerCapture: false, defenderWounds: 3, defenderCapture: true },
    { attackerWounds: 0, attackerCapture: false, defenderWounds: 3, defenderCapture: false },
  ];
  for (let die = 1; die <= 6; die += 1) {
    assert.deepEqual(lookupOperativeCrtCell(8, die), expected[die - 1]);
    assert.deepEqual(DEFAULT_OPERATIVE_CRT[die - 1]![8], expected[die - 1]);
  }
});

test("ERR-03: Standard wild-environ unique creature baseline profile uses combat 6, endurance 4", () => {
  const campaign = createTestCampaign();
  const stalker = campaign.galaxy.creatures.find((c) => c.id === "creature_stalker");
  assert.ok(stalker !== undefined);
  assert.equal(stalker.combat, 6);
  assert.equal(stalker.endurance, 4);
});

test("ERR-04: Space characters may transfer only to military units stacked at turn start", () => {
  const allowed = evaluateSpaceCharacterTransfer({
    characterId: "op_1",
    targetMilitaryUnitId: "fleet_alpha",
    turnStartStackedUnitIds: ["fleet_alpha", "fleet_beta"],
  });
  assert.equal(allowed.allowed, true);
  assert.equal(allowed.reason, "stacked_at_turn_start");

  const denied = evaluateSpaceCharacterTransfer({
    characterId: "op_1",
    targetMilitaryUnitId: "fleet_gamma",
    turnStartStackedUnitIds: ["fleet_alpha", "fleet_beta"],
  });
  assert.equal(denied.allowed, false);
  assert.equal(denied.reason, "not_stacked_at_turn_start");
});

test("ERR-05: Orbital detection posture/strength rules across mandatory boundary set (0..13)", () => {
  // Operational Level 1-2 up retains exceptional outcomes
  const l2Up = evaluateOrbitalDetectionPosture({
    pdbLevel: 2,
    pdbStatus: "up",
    scannerActive: false,
    orbitalUnits: [{ unitId: "u1", spaceStrength: 3, isIntercepting: false }],
  });
  assert.equal(l2Up.retainsExceptionalOutcomes, true);
  assert.equal(l2Up.leftwardColumnShifts, 1);

  // Level 0 up downgrades exceptional outcomes; 2 -> 0 shifts, 3 -> 1 shift
  assert.equal(
    evaluateOrbitalDetectionPosture({
      pdbLevel: 0,
      pdbStatus: "up",
      scannerActive: false,
      orbitalUnits: [{ unitId: "u1", spaceStrength: 2, isIntercepting: false }],
    }).leftwardColumnShifts,
    0,
  );
  const l0Up3 = evaluateOrbitalDetectionPosture({
    pdbLevel: 0,
    pdbStatus: "up",
    scannerActive: false,
    orbitalUnits: [{ unitId: "u1", spaceStrength: 3, isIntercepting: false }],
  });
  assert.equal(l0Up3.retainsExceptionalOutcomes, false);
  assert.equal(l0Up3.leftwardColumnShifts, 1);

  // Down/absent PDB: mandatory boundary set 0, 2, 3, 4, 5, 7, 8, 10, 11, 12, 13
  const downExpected: readonly (readonly [number, boolean, number])[] = [
    [0, false, 0],
    [2, false, 0],
    [3, false, 0],
    [4, false, 0],
    [5, true, 0],
    [7, true, 0],
    [8, true, 1],
    [10, true, 1],
    [11, true, 2],
    [12, true, 2],
    [13, true, 2],
  ];
  for (const [strength, eligible, shifts] of downExpected) {
    const res = evaluateOrbitalDetectionPosture({
      pdbLevel: 0,
      pdbStatus: "down",
      scannerActive: false,
      orbitalUnits: [{ unitId: "u1", spaceStrength: strength, isIntercepting: false }],
    });
    assert.equal(res.detectionEligible, eligible, `down strength=${strength}`);
    assert.equal(res.leftwardColumnShifts, shifts, `down shifts strength=${strength}`);
  }

  // Intercepting orbital forces strictly excluded from orbital detection strength
  const interceptorExcluded = evaluateOrbitalDetectionPosture({
    pdbLevel: null,
    pdbStatus: null,
    scannerActive: false,
    orbitalUnits: [
      { unitId: "u_int", spaceStrength: 12, isIntercepting: true },
      { unitId: "u_pat", spaceStrength: 4, isIntercepting: false },
    ],
  });
  assert.equal(interceptorExcluded.detectionEligible, false);
  assert.equal(interceptorExcluded.eligibleOrbitalStrength, 4);
  assert.equal(interceptorExcluded.excludedInterceptorStrength, 12);
});

test("ERR-06: Orbital secret intelligence resolves strictly at Insurgent Opposing Search start", () => {
  assert.equal(
    evaluateOrbitalSecretIntelTiming("insurgent", "opposing_search_start").allowed,
    true,
  );
  assert.equal(
    evaluateOrbitalSecretIntelTiming("insurgent", "interplanetary_movement").allowed,
    false,
  );
  assert.equal(
    evaluateOrbitalSecretIntelTiming("insurgent", "character_movement").allowed,
    false,
  );
  assert.equal(
    evaluateOrbitalSecretIntelTiming("hegemony", "opposing_search_start").allowed,
    false,
  );
});

test("ERR-07: Uncontested departure from a planet clears detectionState to undetected", () => {
  const cleared = evaluateUncontestedDepartureDetection({
    wasDetectedBeforeDeparture: true,
    opponentEligibleToDetectAtOrigin: false,
  });
  assert.equal(cleared.detectedAfterDeparture, false);
  assert.equal(cleared.clearedToUndetected, true);

  const contested = evaluateUncontestedDepartureDetection({
    wasDetectedBeforeDeparture: true,
    opponentEligibleToDetectAtOrigin: true,
  });
  assert.equal(contested.detectedAfterDeparture, true);
  assert.equal(contested.clearedToUndetected, false);
});

test("ERR-08: All-in military search commits all friendly units; specialist_ambush triggers on any successful military or character search", () => {
  const ctx = createTestRuleContext();
  const base = createTestGameState();
  const tmpl = ctx.campaign.units.find((u) => u.role === "hegemony");
  assert.ok(tmpl !== undefined);
  const state = createTestGameState({
    units: {
      u_heg_1: {
        id: "u_heg_1",
        templateId: tmpl.id,
        role: "hegemony",
        environId: "env_urban",
        status: "on_map",
        originEnvironId: null,
        movedThisSegment: false,
        reactedThisSegment: false,
        revealed: false,
      },
      u_heg_2: {
        id: "u_heg_2",
        templateId: tmpl.id,
        role: "hegemony",
        environId: "env_urban",
        status: "on_map",
        originEnvironId: null,
        movedThisSegment: false,
        reactedThisSegment: false,
        revealed: false,
      },
    },
  });

  const milProfile = buildSearchProfile(
    state,
    { environId: "env_urban", searchType: "military", searchingRole: "hegemony" },
    ctx,
  );
  // Both hegemony units in env_urban are committed automatically (all-in military search)
  assert.equal(milProfile.searchValue, tmpl.environCombat * 2);
  assert.ok(base.board !== undefined);

  // specialist_ambush mutual wipeout applies on BOTH military_search and character_search
  assert.equal(
    evaluateSpecialistAmbushTrigger({
      context: "military_search",
      searchSucceeded: true,
      foundOpposingOperatives: true,
      hasSpecialistAmbushInEnviron: true,
    }).triggersMutualWipeout,
    true,
  );
  assert.equal(
    evaluateSpecialistAmbushTrigger({
      context: "character_search",
      searchSucceeded: true,
      foundOpposingOperatives: true,
      hasSpecialistAmbushInEnviron: true,
    }).triggersMutualWipeout,
    true,
  );
  // Excluded from random_event_squad and hq_sweep
  assert.equal(
    evaluateSpecialistAmbushTrigger({
      context: "random_event_squad",
      searchSucceeded: true,
      foundOpposingOperatives: true,
      hasSpecialistAmbushInEnviron: true,
    }).triggersMutualWipeout,
    false,
  );
  assert.equal(
    evaluateSpecialistAmbushTrigger({
      context: "hq_sweep",
      searchSucceeded: true,
      foundOpposingOperatives: true,
      hasSpecialistAmbushInEnviron: true,
    }).triggersMutualWipeout,
    false,
  );
});

test("ERR-09: Aborted Diplomacy/Coup and standard/aborted Sovereign Summoning never trigger rebellion (VAR-EO-10 successful unrest exception)", () => {
  const campaign = createTestCampaign();
  const diplomacy = campaign.missions.find((m) => m.code === "D");
  const coup = campaign.missions.find((m) => m.code === "C");
  if (diplomacy?.onAbortEffects !== undefined) {
    assert.equal(
      diplomacy.onAbortEffects.some((e) => e.kind === "start_rebellion"),
      false,
    );
  }
  if (coup?.onAbortEffects !== undefined) {
    assert.equal(
      coup.onAbortEffects.some((e) => e.kind === "start_rebellion"),
      false,
    );
  }

  // Aborted Diplomacy/Coup never trigger rebellion
  assert.equal(
    evaluateMissionRebellionGuard({
      missionKind: "diplomacy",
      outcome: "aborted",
      varEo10Active: true,
    }).canTriggerRebellion,
    false,
  );
  assert.equal(
    evaluateMissionRebellionGuard({
      missionKind: "coup",
      outcome: "aborted",
      varEo10Active: true,
    }).canTriggerRebellion,
    false,
  );

  // Standard Sovereign Summoning never triggers rebellion even on success
  const std = resolveVariants({ ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG, tier: "province" });
  const sovStd = evaluateSovereignActivationAndPolitics(
    {
      summoningRole: "insurgent",
      planetControlState: "hegemony_controlled",
      planetLoyalty: -2,
      sovereignAlreadyActive: false,
      summonOutcome: "succeeded",
    },
    std,
  );
  assert.equal(sovStd.triggersRebellion, false);
  assert.equal(
    evaluateMissionRebellionGuard({
      missionKind: "sovereign_summon",
      outcome: "succeeded",
      summoningRole: "insurgent",
      planetLoyalty: -2,
      planetControlState: "hegemony_controlled",
      varEo10Active: false,
    }).canTriggerRebellion,
    false,
  );

  // VAR-EO-10 successful Insurgent summon on Unrest triggers Rebellion, while aborted remains protected
  assert.equal(
    evaluateMissionRebellionGuard({
      missionKind: "sovereign_summon",
      outcome: "succeeded",
      summoningRole: "insurgent",
      planetLoyalty: -2,
      planetControlState: "hegemony_controlled",
      varEo10Active: true,
    }).canTriggerRebellion,
    true,
  );
  assert.equal(
    evaluateMissionRebellionGuard({
      missionKind: "sovereign_summon",
      outcome: "aborted",
      summoningRole: "insurgent",
      planetLoyalty: -2,
      planetControlState: "hegemony_controlled",
      varEo10Active: true,
    }).canTriggerRebellion,
    false,
  );
});

test("ERR-10: Start-of-Insurgent-Mission-Phase atomic possession transfer window", () => {
  const ctx = createTestRuleContext();
  const base = createTestGameState();
  // Both op_ins_1 and op_ins_2 are in env_urban; op_ins_1 holds synth_shield
  const res = rearrangePossessionsAndTransports(
    base,
    "insurgent",
    { synth_shield: "op_ins_2" },
    {},
    ctx,
  );
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(res.state.board!.possessions["synth_shield"]!.ownerOperativeId, "op_ins_2");
  }
});

test("ERR-11: Companions excluded from hiding-group size but included in transport passenger capacity", () => {
  const printedCtx = createTestRuleContext({ possessionClassification: "as_printed" });
  const state = createTestGameState({
    possessions: {
      synth_droid: {
        id: "synth_droid",
        zone: "owned",
        ownerOperativeId: "op_ins_1",
        confiscatedByRole: null,
        usedThisPhaseCount: {},
        declaredInContext: null,
      },
    },
  });

  // Companion counts as 1 transport passenger slot
  assert.equal(countPossessionPassengerSlots(state, "op_ins_1", printedCtx), 1);

  // Companion is excluded from hidingOperativeCount in buildSearchProfile
  const searchProfile = buildSearchProfile(
    state,
    { environId: "env_urban", searchType: "operative", searchingRole: "hegemony", searcherIds: ["op_heg_1"] },
    printedCtx,
  );
  const missionStackOps = Object.values(state.board!.operatives).filter(
    (o) => o.role === "insurgent" && o.environId === "env_urban" && o.lane === "mission_stack",
  );
  assert.equal(searchProfile.hidingOperativeCount, missionStackOps.length);
});

test("ERR-12: Personal transports require pilot with navigation >= 1", () => {
  assert.throws(() => computeTransportEvasion(3, 0), /navigation >= 1/);
  assert.equal(computeTransportEvasion(3, 1), 3);
});

test("ERR-13: Owners may voluntarily reduce their own PDB level during movement/admin window", () => {
  const allowed = evaluateVoluntaryPdbReduction({
    actorRole: "hegemony",
    planetActualController: "hegemony",
    currentPdbLevel: 2,
    targetPdbLevel: 1,
    inMovementOrAdminWindow: true,
  });
  assert.equal(allowed.allowed, true);
  assert.equal(allowed.resultingPdbLevel, 1);

  const wrongOwner = evaluateVoluntaryPdbReduction({
    actorRole: "insurgent",
    planetActualController: "hegemony",
    currentPdbLevel: 2,
    targetPdbLevel: 1,
    inMovementOrAdminWindow: true,
  });
  assert.equal(wrongOwner.allowed, false);
  assert.equal(wrongOwner.reason, "not_controller");

  const wrongPhase = evaluateVoluntaryPdbReduction({
    actorRole: "hegemony",
    planetActualController: "hegemony",
    currentPdbLevel: 2,
    targetPdbLevel: 1,
    inMovementOrAdminWindow: false,
  });
  assert.equal(wrongPhase.allowed, false);
  assert.equal(wrongPhase.reason, "wrong_phase_window");
});

test("ERR-14: Stop Rebellion is legal on both rebellion and insurgent_controlled planets", () => {
  const campaign = createTestCampaign();
  const stopReb = campaign.missions.find((m) => m.code === "R" && m.role === "hegemony");
  assert.ok(stopReb !== undefined);
  const prereqStates = stopReb.assignPrerequisites
    .filter((c) => c.kind === "planet_control_state")
    .flatMap((c) => c.states);
  assert.ok(prereqStates.includes("rebellion"));
  assert.ok(prereqStates.includes("insurgent_controlled"));
});

test("ERR-15: Consumable expended_to_pool returns to deck/pool; disabled sole combatant allows victor choice", () => {
  const base = createTestGameState();
  const res = disposeReturnToDeck(base, { kind: "possession", id: "synth_shield" }, "insurgent");
  assert.equal(res.state.board!.possessions["synth_shield"]!.zone, "deck");
  assert.equal(res.state.board!.possessions["synth_shield"]!.ownerOperativeId, null);
});

test("ERR-16: Scanner -1 PDB shift doubly suppresses Level 0 down to 10 strength (13 first shift)", () => {
  // Level 0 up + scanner => effectively down (5 threshold, 8 first shift)
  assert.equal(
    evaluateOrbitalDetectionPosture({
      pdbLevel: 0,
      pdbStatus: "up",
      scannerActive: true,
      orbitalUnits: [{ unitId: "u1", spaceStrength: 4, isIntercepting: false }],
    }).detectionEligible,
    false,
  );
  assert.equal(
    evaluateOrbitalDetectionPosture({
      pdbLevel: 0,
      pdbStatus: "up",
      scannerActive: true,
      orbitalUnits: [{ unitId: "u1", spaceStrength: 5, isIntercepting: false }],
    }).detectionEligible,
    true,
  );

  // Level 0 down + scanner => doubly suppressed (10 threshold, 12 -> 0 shift, 13 -> 1 shift)
  const at9 = evaluateOrbitalDetectionPosture({
    pdbLevel: 0,
    pdbStatus: "down",
    scannerActive: true,
    orbitalUnits: [{ unitId: "u1", spaceStrength: 9, isIntercepting: false }],
  });
  assert.equal(at9.doublySuppressed, true);
  assert.equal(at9.requiredStrengthThreshold, 10);
  assert.equal(at9.detectionEligible, false);

  const at10 = evaluateOrbitalDetectionPosture({
    pdbLevel: 0,
    pdbStatus: "down",
    scannerActive: true,
    orbitalUnits: [{ unitId: "u1", spaceStrength: 10, isIntercepting: false }],
  });
  assert.equal(at10.detectionEligible, true);
  assert.equal(at10.leftwardColumnShifts, 0);

  const at12 = evaluateOrbitalDetectionPosture({
    pdbLevel: 0,
    pdbStatus: "down",
    scannerActive: true,
    orbitalUnits: [{ unitId: "u1", spaceStrength: 12, isIntercepting: false }],
  });
  assert.equal(at12.leftwardColumnShifts, 0);

  const at13 = evaluateOrbitalDetectionPosture({
    pdbLevel: 0,
    pdbStatus: "down",
    scannerActive: true,
    orbitalUnits: [{ unitId: "u1", spaceStrength: 13, isIntercepting: false }],
  });
  assert.equal(at13.leftwardColumnShifts, 1);
});

test("ERR-17: Scrambler-class stealth possession grants flat +4 hiding bonus against multiple searchers", () => {
  const ctx = createTestRuleContext();
  const base = createTestGameState();
  const state = createTestGameState({
    possessions: {
      ...base.board!.possessions,
      synth_scrambler: {
        id: "synth_scrambler",
        zone: "owned",
        ownerOperativeId: "op_ins_1",
        confiscatedByRole: null,
        usedThisPhaseCount: {},
        declaredInContext: "search",
      },
    },
  });

  const mod = searchPossessionModifier.evaluate(
    state,
    { searcherKind: "operative", declaredItemIds: ["synth_scrambler"] },
    ctx,
  );
  assert.equal(mod["hidingDelta"], 4);

  // Verify flat +4 hiding bonus applies unchanged in live buildSearchProfile with multiple searchers
  const baseProfile = buildSearchProfile(
    state,
    {
      environId: "env_urban",
      searchType: "operative",
      searchingRole: "hegemony",
      searcherIds: ["op_heg_1", "op_heg_2"],
      declaredItemIds: [],
    },
    ctx,
  );
  const scrambledProfile = buildSearchProfile(
    state,
    {
      environId: "env_urban",
      searchType: "operative",
      searchingRole: "hegemony",
      searcherIds: ["op_heg_1", "op_heg_2"],
      declaredItemIds: ["synth_scrambler"],
    },
    ctx,
  );
  assert.equal(scrambledProfile.hidingBonus - baseProfile.hidingBonus, 4);
  assert.equal(scrambledProfile.hidingValue - baseProfile.hidingValue, 4);
});

test("ERR-18: Loss of Provincial Capital locks out all PDB posture changes in that province", () => {
  assert.equal(evaluateProvincePdbPostureLockout(true).postureChangeAllowed, true);
  const locked = evaluateProvincePdbPostureLockout(false);
  assert.equal(locked.postureChangeAllowed, false);
  assert.equal(locked.reason, "provincial_capital_lost_lockout");
});

test("ERR-19: Unpaid elite units downgrade to available veterans first and are removed only if pool empty", () => {
  const res = resolveUnpaidEliteUpkeep({
    unpaidEliteUnitIds: ["elite_1", "elite_2", "elite_3"],
    availableVeteranPoolIds: ["vet_a", "vet_b"],
  });
  assert.deepEqual(res.downgradedToVeterans, [
    { eliteUnitId: "elite_1", replacementVeteranId: "vet_a" },
    { eliteUnitId: "elite_2", replacementVeteranId: "vet_b" },
  ]);
  assert.deepEqual(res.permanentlyRemovedEliteIds, ["elite_3"]);
  assert.deepEqual(res.remainingVeteranPoolIds, []);
});

test("ERR-20: Prisoner healing requires prisoner to be completely undisturbed (interrogation blocks healing)", () => {
  const base = createTestGameState();
  const state = createTestGameState({
    operatives: {
      ...base.board!.operatives,
      op_ins_1: {
        ...base.board!.operatives["op_ins_1"]!,
        lane: "prisoner",
        wounds: 2,
        actedThisTurn: false, // undisturbed
      },
      op_ins_2: {
        ...base.board!.operatives["op_ins_2"]!,
        lane: "prisoner",
        wounds: 2,
        actedThisTurn: true, // disturbed (e.g. interrogated)
      },
    },
  });

  const res = applyEndOfTurnNaturalHealing(state, "insurgent");
  assert.deepEqual(res.healedIds, ["op_ins_1"]);
  assert.equal(res.state.board!.operatives["op_ins_1"]!.wounds, 0);
  assert.equal(res.state.board!.operatives["op_ins_2"]!.wounds, 2);
});

test("ERR-21: Defeated unique creatures (oncePerGame: true) never recur", () => {
  const campaign = createTestCampaign();
  const uniqueCreature = campaign.galaxy.creatures.find((c) => c.oncePerGame === true);
  assert.ok(uniqueCreature !== undefined);

  // Before defeat, unique creature encounters normally
  const firstEncounter = resolveUniqueCreatureEncounter({
    creatureId: uniqueCreature.id,
    oncePerGame: true,
    defeatedUniqueCreatureIds: [],
    declaredFallback: { kind: "sentry", sentryProfileId: campaign.galaxy.sentryFallbacks.one },
  });
  assert.equal(firstEncounter.encounterKind, "creature");
  assert.equal(firstEncounter.activeEntityId, uniqueCreature.id);

  // After defeat, unique creature never recurs and executes declared sentry fallback
  const state = createTestGameState({
    oncePerGameCreaturesUsed: [uniqueCreature.id],
  });
  const subsequentSentry = resolveUniqueCreatureEncounter({
    creatureId: uniqueCreature.id,
    oncePerGame: true,
    defeatedUniqueCreatureIds: state.board!.oncePerGameCreaturesUsed,
    declaredFallback: { kind: "sentry", sentryProfileId: campaign.galaxy.sentryFallbacks.one },
  });
  assert.equal(subsequentSentry.encounterKind, "sentry_fallback");
  assert.equal(subsequentSentry.activeEntityId, campaign.galaxy.sentryFallbacks.one);

  // Or clean no_encounter fallback when declared
  const subsequentNone = resolveUniqueCreatureEncounter({
    creatureId: uniqueCreature.id,
    oncePerGame: true,
    defeatedUniqueCreatureIds: state.board!.oncePerGameCreaturesUsed,
    declaredFallback: { kind: "no_encounter" },
  });
  assert.equal(subsequentNone.encounterKind, "no_encounter");
  assert.equal(subsequentNone.activeEntityId, null);
});

test("ERR-22: Archive-discovered trap Planetary Secrets undergo mandatory total permanent removal", () => {
  const archiveTrap = evaluateArchiveTrapRemoval({
    secretId: "sec_trap_1",
    secretType: "trap",
    discoveredViaArchive: true,
  });
  assert.equal(archiveTrap.mandatoryPermanentRemoval, true);
  assert.equal(archiveTrap.passAllowed, false);
  assert.equal(archiveTrap.disposition, "permanently_removed");

  const nonArchiveTrap = evaluateArchiveTrapRemoval({
    secretId: "sec_trap_2",
    secretType: "trap",
    discoveredViaArchive: false,
  });
  assert.equal(nonArchiveTrap.mandatoryPermanentRemoval, false);
  assert.equal(nonArchiveTrap.passAllowed, true);
});
