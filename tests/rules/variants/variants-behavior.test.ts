import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
  type RulesTier,
  type RulesetConfig,
} from "../../../engine/core/config.js";
import type { PdbStatus } from "../../../engine/core/ids.js";
import type { MilitaryPresenceKind } from "../../../engine/core/planet-control.js";
import {
  classifyGraduatedVpLadder,
  computeDefensiveEncounterShipOffense,
  evaluateControlConversion,
  evaluateDistributedMilitiaRecruitment,
  evaluateEmergencyCrossProvinceMove,
  evaluateExposedHqInstantDefeat,
  evaluateGraduatedEndgame,
  evaluateHomeworldPropagation,
  evaluateLandingBlockadeEligibility,
  evaluateLargeBattleCasualtyScaling,
  evaluateMissionEventAndAbortShield,
  evaluateMobileVisibilityAfterMove,
  evaluateRebellionPropagationEligibility,
  evaluateRevisedAtrocity,
  evaluateSovereignActivationAndPolitics,
  resolveDiceBasedMissionCheck,
  resolveOperativeEliminationReplacement,
  resolveRevisedSecretOrGalacticEvent,
  resolveUnifiedOrbitalBattle,
  resolveUnitDependentSquadProfile,
  resolveVariants,
  type ResolvedVariants,
  type SourceMilitaryUnitClass,
  type VariantFlagName,
} from "../../../engine/rules/variants/index.js";

function resolvedWith(
  tier: RulesTier,
  flags: Partial<Record<VariantFlagName, boolean>> = {},
  extra: Partial<RulesetConfig> = {},
): ResolvedVariants {
  const cfg: RulesetConfig = {
    ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
    tier,
    ...extra,
    variantFlags: {
      ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG.variantFlags,
      ...flags,
    },
  };
  return resolveVariants(cfg);
}

test("VAR-OB-01: persistInspectedMobileVisibility retains reveal across move until explicit reset", () => {
  const std = resolvedWith("star_system");
  const varOn = resolvedWith("star_system", { persistInspectedMobileVisibility: true });

  // Standard reconceals immediately on move
  const stdMove = evaluateMobileVisibilityAfterMove(
    {
      isMobileUnit: true,
      wasRevealedBeforeEvent: true,
      inspectedByOpponent: true,
      trigger: "move",
    },
    std,
  );
  assert.equal(stdMove.remainsRevealed, false);
  assert.equal(stdMove.reason, "standard_reconceal_on_move");

  // VAR-OB-01 persists inspected mobile unit across move
  const varMove = evaluateMobileVisibilityAfterMove(
    {
      isMobileUnit: true,
      wasRevealedBeforeEvent: true,
      inspectedByOpponent: true,
      trigger: "move",
    },
    varOn,
  );
  assert.equal(varMove.remainsRevealed, true);
  assert.equal(varMove.reason, "persisted_inspected_mobile_across_move");

  // Explicit reset triggers clear visibility even with VAR-OB-01
  for (const trigger of ["reorganize", "turn_end", "combat_resolution", "explicit_conceal"] as const) {
    const reset = evaluateMobileVisibilityAfterMove(
      {
        isMobileUnit: true,
        wasRevealedBeforeEvent: true,
        inspectedByOpponent: true,
        trigger,
      },
      varOn,
    );
    assert.equal(reset.remainsRevealed, false);
    assert.equal(reset.reason, "explicit_reset_fired");
  }
});

test("VAR-OB-02: alternateControlConversion enforces insurgent_only and ignores PDB up", () => {
  const std = resolvedWith("star_system");
  const varOn = resolvedWith("star_system", { alternateControlConversion: true });

  const presences: readonly MilitaryPresenceKind[] = [
    "insurgent_only",
    "zero",
    "both",
    "hegemony_only",
  ];
  const statuses: readonly PdbStatus[] = ["up", "down"];

  for (const pdbStatus of statuses) {
    for (const militaryPresence of presences) {
      const stdRes = evaluateControlConversion(
        { controlState: "rebellion", pdbStatus, militaryPresence },
        std,
      );
      const varRes = evaluateControlConversion(
        { controlState: "rebellion", pdbStatus, militaryPresence },
        varOn,
      );

      const expectedStd =
        pdbStatus === "up" && (militaryPresence === "insurgent_only" || militaryPresence === "zero");
      const expectedVar = militaryPresence === "insurgent_only";

      assert.equal(stdRes.convertsToInsurgentControlled, expectedStd);
      assert.equal(varRes.convertsToInsurgentControlled, expectedVar);
    }
  }

  // Explicit key assertions from spec:
  // 1. insurgent_only + PDB down DOES convert
  assert.equal(
    evaluateControlConversion(
      { controlState: "rebellion", pdbStatus: "down", militaryPresence: "insurgent_only" },
      varOn,
    ).convertsToInsurgentControlled,
    true,
  );
  // 2. empty (zero) + PDB up does NOT convert
  assert.equal(
    evaluateControlConversion(
      { controlState: "rebellion", pdbStatus: "up", militaryPresence: "zero" },
      varOn,
    ).convertsToInsurgentControlled,
    false,
  );
  // 3. mixed occupation (both) does NOT convert
  assert.equal(
    evaluateControlConversion(
      { controlState: "rebellion", pdbStatus: "up", militaryPresence: "both" },
      varOn,
    ).convertsToInsurgentControlled,
    false,
  );
});

test("VAR-OB-03: rebellionPropagationEligibility expands to qualifying secondary star-faring worlds", () => {
  const std = resolvedWith("province");
  const varOn = resolvedWith("province", { rebellionPropagationEligibility: true });

  const input = {
    sourcePlanetId: "planet_src",
    sharedPopulationId: "pop_starfarer",
    candidates: [
      {
        planetId: "planet_primary",
        starFaringPopulations: ["pop_starfarer"],
        isPrimaryNeighbor: true,
        isSecondaryStarFaringWorld: false,
        loyalty: 0 as const,
        controlState: "hegemony_controlled" as const,
        isProvincialCapital: false,
      },
      {
        planetId: "planet_secondary_ok",
        starFaringPopulations: ["pop_starfarer"],
        isPrimaryNeighbor: false,
        isSecondaryStarFaringWorld: true,
        loyalty: -1 as const,
        controlState: "hegemony_controlled" as const,
        isProvincialCapital: false,
      },
      {
        planetId: "planet_secondary_capital",
        starFaringPopulations: ["pop_starfarer"],
        isPrimaryNeighbor: false,
        isSecondaryStarFaringWorld: true,
        loyalty: -1 as const,
        controlState: "hegemony_controlled" as const,
        isProvincialCapital: true,
      },
      {
        planetId: "planet_secondary_loyal",
        starFaringPopulations: ["pop_starfarer"],
        isPrimaryNeighbor: false,
        isSecondaryStarFaringWorld: true,
        loyalty: 1 as const,
        controlState: "hegemony_controlled" as const,
        isProvincialCapital: false,
      },
    ],
  };

  const stdRes = evaluateRebellionPropagationEligibility(input, std);
  assert.deepEqual(stdRes.eligiblePlanetIds, ["planet_primary"]);
  assert.deepEqual(stdRes.expandedSecondaryPlanetIds, []);

  const varRes = evaluateRebellionPropagationEligibility(input, varOn);
  assert.deepEqual(varRes.eligiblePlanetIds, ["planet_primary", "planet_secondary_ok"]);
  assert.deepEqual(varRes.expandedSecondaryPlanetIds, ["planet_secondary_ok"]);
  assert.ok(varRes.excludedPlanetIds.includes("planet_secondary_capital"));
  assert.ok(varRes.excludedPlanetIds.includes("planet_secondary_loyal"));
});

test("VAR-OB-04: restrictEmergencyCrossProvinceMove restricts outside-assignment destinations", () => {
  const std = resolvedWith("galactic");
  const varOn = resolvedWith("galactic", { restrictEmergencyCrossProvinceMove: true });

  const nonPermitted = {
    originProvinceId: "prov_a",
    destinationProvinceId: "prov_c",
    activeAssignmentProvinceIds: ["prov_a", "prov_b"] as const,
    destinationIsProvincialCapital: false,
    destinationIsStarFaringHomeworld: false,
    destinationIsCentralSeat: false,
    hqDisclosedPriorGameTurn: false,
  };

  assert.equal(evaluateEmergencyCrossProvinceMove(nonPermitted, std).allowed, true);
  assert.equal(evaluateEmergencyCrossProvinceMove(nonPermitted, varOn).allowed, false);
  assert.equal(
    evaluateEmergencyCrossProvinceMove(nonPermitted, varOn).reason,
    "restricted_non_permitted_world",
  );

  // Moving FROM outside province C INTO an ordinary world inside active assignment province A is allowed
  const intoAssignment = evaluateEmergencyCrossProvinceMove(
    {
      ...nonPermitted,
      originProvinceId: "prov_c",
      destinationProvinceId: "prov_a",
    },
    varOn,
  );
  assert.equal(intoAssignment.allowed, true);
  assert.equal(intoAssignment.reason, "within_active_assignment");

  // Permitted strategic worlds (capital / homeworld / central seat) are allowed
  assert.equal(
    evaluateEmergencyCrossProvinceMove(
      { ...nonPermitted, destinationIsProvincialCapital: true },
      varOn,
    ).allowed,
    true,
  );
  assert.equal(
    evaluateEmergencyCrossProvinceMove(
      { ...nonPermitted, destinationIsStarFaringHomeworld: true },
      varOn,
    ).allowed,
    true,
  );
  // Prior-turn HQ disclosure lifts restrictions
  assert.equal(
    evaluateEmergencyCrossProvinceMove(
      { ...nonPermitted, hqDisclosedPriorGameTurn: true },
      varOn,
    ).allowed,
    true,
  );
});

test("VAR-OB-05: disableExposedHqInstantDefeat removes predicate and suppresses Inference (b)", () => {
  const std = resolvedWith("galactic", {}, { hqMode: "fixed_baseline" });
  const varOn = resolvedWith(
    "galactic",
    { disableExposedHqInstantDefeat: true },
    { hqMode: "fixed_baseline" },
  );
  const superseded = resolvedWith(
    "galactic",
    {
      disableExposedHqInstantDefeat: true,
      graduatedEndgameWithoutInstantVictory: true,
    },
    { hqMode: "fixed_baseline" },
  );

  const exposedZero = { hqRevealed: true, insurgentControlledPlanetCount: 0 };

  const stdRes = evaluateExposedHqInstantDefeat(exposedZero, std);
  assert.equal(stdRes.predicateActive, true);
  assert.equal(stdRes.triggered, true);
  assert.equal(stdRes.winner, "hegemony");
  assert.equal(stdRes.permittedPublicInferenceBEnabled, true);
  assert.equal(stdRes.beliefOverlayContributionEnabled, true);

  const varRes = evaluateExposedHqInstantDefeat(exposedZero, varOn);
  assert.equal(varRes.predicateActive, false);
  assert.equal(varRes.triggered, false);
  assert.equal(varRes.winner, null);
  assert.equal(varRes.permittedPublicInferenceBEnabled, false);
  assert.equal(varRes.beliefOverlayContributionEnabled, false);
  assert.equal(varRes.suppressedBy, "VAR-OB-05");

  const supRes = evaluateExposedHqInstantDefeat(exposedZero, superseded);
  assert.equal(supRes.triggered, false);
  assert.equal(supRes.suppressedBy, "VAR-EO-14");

  // Disabled HQ mode independently disables HQ predicate and Permitted Public Inference (b)
  const disabledHq = resolvedWith("galactic", {}, { hqMode: "disabled" });
  const disabledRes = evaluateExposedHqInstantDefeat(exposedZero, disabledHq);
  assert.equal(disabledRes.predicateActive, false);
  assert.equal(disabledRes.triggered, false);
  assert.equal(disabledRes.permittedPublicInferenceBEnabled, false);
  assert.equal(disabledRes.beliefOverlayContributionEnabled, false);
});

test("VAR-EO-01: permanentOperativeEliminationWithCappedSubs tracks graveyard and caps subs", () => {
  const std = resolvedWith("star_system");
  const varOn = resolvedWith("star_system", {
    permanentOperativeEliminationWithCappedSubs: true,
  });

  const callerGraveyard = ["op_prior"];
  const stdRes = resolveOperativeEliminationReplacement(
    {
      eliminatedOperativeId: "op_1",
      permanentlyEliminatedIds: callerGraveyard,
      availableSubstituteIds: ["sub_b", "sub_a"],
      substitutesUsedSoFar: 0,
      maxSubstitutes: 1,
    },
    std,
  );
  assert.equal(stdRes.permanentlyRemoved, false);
  assert.equal(stdRes.capReached, false);
  // Purity regression: caller-owned array must remain mutable
  assert.equal(Object.isFrozen(callerGraveyard), false);
  callerGraveyard.push("op_caller_mutation");
  assert.deepEqual(stdRes.nextPermanentlyEliminatedIds, ["op_prior"]);

  const firstElim = resolveOperativeEliminationReplacement(
    {
      eliminatedOperativeId: "op_1",
      permanentlyEliminatedIds: [],
      availableSubstituteIds: ["sub_b", "sub_a"],
      substitutesUsedSoFar: 0,
      maxSubstitutes: 1,
    },
    varOn,
  );
  assert.equal(firstElim.permanentlyRemoved, true);
  assert.deepEqual(firstElim.nextPermanentlyEliminatedIds, ["op_1"]);
  assert.equal(firstElim.replacementOperativeId, "sub_a");
  assert.equal(firstElim.nextSubstitutesUsed, 1);
  assert.equal(firstElim.substitutesRemaining, 0);
  assert.equal(firstElim.capReached, true);

  const secondElim = resolveOperativeEliminationReplacement(
    {
      eliminatedOperativeId: "sub_a",
      permanentlyEliminatedIds: firstElim.nextPermanentlyEliminatedIds,
      availableSubstituteIds: ["sub_b"],
      substitutesUsedSoFar: firstElim.nextSubstitutesUsed,
      maxSubstitutes: 1,
    },
    varOn,
  );
  assert.equal(secondElim.replacementOperativeId, null);
  assert.equal(secondElim.capReached, true);
  assert.deepEqual(secondElim.nextPermanentlyEliminatedIds, ["op_1", "sub_a"]);
});

test("VAR-EO-02: largeBattleCasualtyScaling scales losses above large-battle thresholds", () => {
  const std = resolvedWith("star_system");
  const varOn = resolvedWith("star_system", { largeBattleCasualtyScaling: true });

  // Column 5 (1-1), die 4 => base 2/2
  const small = evaluateLargeBattleCasualtyScaling(
    { columnIndex: 5, die: 4, attackerStrength: 6, defenderStrength: 6 },
    varOn,
  );
  assert.equal(small.scalingTier, "standard");
  assert.equal(small.attackerLoss, 2);
  assert.equal(small.defenderLoss, 2);

  const large = evaluateLargeBattleCasualtyScaling(
    { columnIndex: 5, die: 4, attackerStrength: 12, defenderStrength: 12 },
    varOn,
  );
  assert.equal(large.scalingTier, "large");
  assert.equal(large.multiplier, 1.5);
  assert.equal(large.attackerLoss, 3);
  assert.equal(large.defenderLoss, 3);

  const massive = evaluateLargeBattleCasualtyScaling(
    { columnIndex: 5, die: 4, attackerStrength: 20, defenderStrength: 20 },
    varOn,
  );
  assert.equal(massive.scalingTier, "massive");
  assert.equal(massive.attackerLoss, 4);
  assert.equal(massive.defenderLoss, 4);

  const colossal = evaluateLargeBattleCasualtyScaling(
    { columnIndex: 5, die: 4, attackerStrength: 30, defenderStrength: 25 },
    varOn,
  );
  assert.equal(colossal.scalingTier, "colossal");
  assert.equal(colossal.attackerLoss, 6);
  assert.equal(colossal.defenderLoss, 6);

  // Disabled keeps 1x even on colossal battles
  const stdColossal = evaluateLargeBattleCasualtyScaling(
    { columnIndex: 5, die: 4, attackerStrength: 30, defenderStrength: 25 },
    std,
  );
  assert.equal(stdColossal.multiplier, 1);
  assert.equal(stdColossal.attackerLoss, 2);

  // Zero losses remain zero under scaling (col 5, die 1 => 4/0)
  const zeroLoss = evaluateLargeBattleCasualtyScaling(
    { columnIndex: 5, die: 1, attackerStrength: 30, defenderStrength: 25 },
    varOn,
  );
  assert.equal(zeroLoss.attackerLoss, 12);
  assert.equal(zeroLoss.defenderLoss, 0);
});

test("VAR-EO-03: unitDependentSquadGeneration derives profiles from source unit class", () => {
  const std = resolvedWith("star_system");
  const varOn = resolvedWith("star_system", { unitDependentSquadGeneration: true });

  const classes: readonly SourceMilitaryUnitClass[] = [
    "militia",
    "patrol",
    "line",
    "elite",
    "insurgent_garrison",
    "insurgent_mobile",
  ];
  for (const unitClass of classes) {
    const stdRes = resolveUnitDependentSquadProfile(
      { militaryStrength: 4, sourceUnitClass: unitClass, hasLeader: true },
      std,
    );
    assert.equal(stdRes.mode, "baseline_strength_chart");
    assert.equal(stdRes.combat, 8);
    assert.equal(stdRes.endurance, 8); // 6 + 2 leader bonus
  }

  const militia = resolveUnitDependentSquadProfile(
    { militaryStrength: 4, sourceUnitClass: "militia", hasLeader: false },
    varOn,
  );
  const elite = resolveUnitDependentSquadProfile(
    { militaryStrength: 4, sourceUnitClass: "elite", hasLeader: false },
    varOn,
  );
  assert.equal(militia.mode, "unit_dependent");
  assert.equal(militia.combat, 6);
  assert.equal(militia.endurance, 5);
  assert.equal(elite.combat, 10);
  assert.equal(elite.endurance, 8);
});

test("VAR-EO-04: diceBasedMissionResolution replaces C3 bonus draws with dice-table check", () => {
  const std = resolvedWith("star_system");
  const varOn = resolvedWith("star_system", { diceBasedMissionResolution: true });

  const stdRes = resolveDiceBasedMissionCheck(
    { missionCode: "D", checkAttribute: "diplomacy", attributeRating: 3, die: 1 },
    std,
  );
  assert.equal(stdRes.mode, "card_deck");
  assert.equal(stdRes.suppressesBonusDraws, false);

  const critSuccess = resolveDiceBasedMissionCheck(
    { missionCode: "D", checkAttribute: "diplomacy", attributeRating: 3, die: 1 },
    varOn,
  );
  assert.equal(critSuccess.mode, "dice_table");
  assert.equal(critSuccess.suppressesBonusDraws, true);
  assert.equal(critSuccess.successThreshold, 4);
  assert.equal(critSuccess.succeeded, true);
  assert.equal(critSuccess.bonusLettersEarned, 2);

  const normalSuccess = resolveDiceBasedMissionCheck(
    { missionCode: "D", checkAttribute: "diplomacy", attributeRating: 3, die: 4 },
    varOn,
  );
  assert.equal(normalSuccess.succeeded, true);
  assert.equal(normalSuccess.bonusLettersEarned, 1);

  const fail = resolveDiceBasedMissionCheck(
    { missionCode: "D", checkAttribute: "diplomacy", attributeRating: 3, die: 5 },
    varOn,
  );
  assert.equal(fail.succeeded, false);
  assert.equal(fail.bonusLettersEarned, 0);
});

test("VAR-EO-05: expandedMissionEventsAndAbortShield absorbs first abort trigger only", () => {
  const std = resolvedWith("star_system");
  const varOn = resolvedWith("star_system", { expandedMissionEventsAndAbortShield: true });

  // Standard aborts immediately
  const stdAbort = evaluateMissionEventAndAbortShield(
    {
      eventTrigger: "abort_trigger",
      groupQualifiesForAbortShield: true,
      abortShieldAlreadyConsumed: false,
    },
    std,
  );
  assert.equal(stdAbort.missionAborted, true);
  assert.equal(stdAbort.abortShieldAbsorbedTrigger, false);

  // First abort trigger absorbed by shield
  const firstAbort = evaluateMissionEventAndAbortShield(
    {
      eventTrigger: "abort_trigger",
      groupQualifiesForAbortShield: true,
      abortShieldAlreadyConsumed: false,
    },
    varOn,
  );
  assert.equal(firstAbort.missionAborted, false);
  assert.equal(firstAbort.abortShieldAbsorbedTrigger, true);
  assert.equal(firstAbort.abortShieldConsumed, true);
  assert.equal(firstAbort.resolvedOutcome, "abort_absorbed_by_shield");

  // Second abort trigger after shield consumed aborts normally
  const secondAbort = evaluateMissionEventAndAbortShield(
    {
      eventTrigger: "abort_trigger",
      groupQualifiesForAbortShield: true,
      abortShieldAlreadyConsumed: true,
    },
    varOn,
  );
  assert.equal(secondAbort.missionAborted, true);
  assert.equal(secondAbort.abortShieldAbsorbedTrigger, false);

  // Expanded branch active
  const opp = evaluateMissionEventAndAbortShield(
    {
      eventTrigger: "expanded_opportunity",
      groupQualifiesForAbortShield: false,
      abortShieldAlreadyConsumed: false,
    },
    varOn,
  );
  assert.equal(opp.expandedBranchActive, true);
  assert.equal(opp.resolvedOutcome, "expanded_opportunity_resolved");
});

test("VAR-EO-06: alternateLandingBlockadeEligibility filters orbital ship classes", () => {
  const std = resolvedWith("province");
  const varOn = resolvedWith("province", { alternateLandingBlockadeEligibility: true });

  const input = {
    landingUnitCount: 4,
    defendingOrbitalShips: [
      { unitId: "ship_cap", shipClass: "capital_warship" as const, spaceCombat: 5, damaged: false },
      { unitId: "ship_int", shipClass: "interceptor" as const, spaceCombat: 2, damaged: false },
      { unitId: "ship_dmg", shipClass: "cruiser" as const, spaceCombat: 3, damaged: true },
      { unitId: "ship_car", shipClass: "transport_carrier" as const, spaceCombat: 1, damaged: false },
    ],
  };

  const stdRes = evaluateLandingBlockadeEligibility(input, std);
  assert.deepEqual(stdRes.eligibleBlockadingShipIds, ["ship_cap", "ship_dmg", "ship_int"]);
  assert.equal(stdRes.maxUnitsBlocked, 3);
  assert.equal(stdRes.moverSelectsBlockedUnits, true);

  const varRes = evaluateLandingBlockadeEligibility(input, varOn);
  assert.deepEqual(varRes.eligibleBlockadingShipIds, ["ship_cap"]);
  assert.equal(varRes.maxUnitsBlocked, 1);
  assert.equal(varRes.moverSelectsBlockedUnits, true);
});

test("VAR-EO-07: shipOffenseInDefensiveEncounters adds ship offense in defensive encounters", () => {
  const std = resolvedWith("province");
  const varOn = resolvedWith("province", { shipOffenseInDefensiveEncounters: true });

  const input = {
    encounterKind: "defensive_detection" as const,
    transportOffenseRating: 3,
    transportShieldsRating: 2,
    transportDamaged: false,
    pilotNavigation: 2,
  };

  const stdRes = computeDefensiveEncounterShipOffense(input, std);
  assert.equal(stdRes.offenseContributes, false);
  assert.equal(stdRes.effectiveOffenseContribution, 0);
  assert.equal(stdRes.effectiveDefenseTotal, 2);

  const varRes = computeDefensiveEncounterShipOffense(input, varOn);
  assert.equal(varRes.offenseContributes, true);
  assert.equal(varRes.effectiveOffenseContribution, 3);
  assert.equal(varRes.effectiveDefenseTotal, 5);

  // Damaged ship does not contribute offense
  const damagedRes = computeDefensiveEncounterShipOffense(
    { ...input, transportDamaged: true },
    varOn,
  );
  assert.equal(damagedRes.offenseContributes, false);
});

test("VAR-EO-08: unifiedOrbitalBattlesAndPdbParticipation unifies stacks and adds PDB", () => {
  const std = resolvedWith("province");
  const varOn = resolvedWith("province", {
    unifiedOrbitalBattlesAndPdbParticipation: true,
  });

  const input = {
    attackingSpaceStrength: 10,
    defendingSpaceStrength: 4,
    entryExitInterceptorStrength: 3,
    stationaryInterceptorStrength: 2,
    defenderPdbLevel: 2 as const,
    defenderPdbStatus: "up" as const,
  };

  const stdRes = resolveUnifiedOrbitalBattle(input, std);
  assert.equal(stdRes.mode, "separate_interception_stacks");
  assert.equal(stdRes.battleCount, 3);
  assert.equal(stdRes.pdbParticipates, false);
  assert.equal(stdRes.combinedDefenderStrength, 9);

  const varRes = resolveUnifiedOrbitalBattle(input, varOn);
  assert.equal(varRes.mode, "unified_orbital_battle");
  assert.equal(varRes.suppressesSeparateInterceptionStacks, true);
  assert.equal(varRes.battleCount, 1);
  assert.equal(varRes.pdbParticipates, true);
  assert.equal(varRes.pdbStrengthContribution, 6);
  assert.equal(varRes.combinedDefenderStrength, 15);
});

test("VAR-EO-09: alternateHomeworldPropagation enables bidirectional homeworld cascades", () => {
  const std = resolvedWith("province");
  const varOn = resolvedWith("province", { alternateHomeworldPropagation: true });

  const nodes = [
    {
      planetId: "planet_colony",
      starFaringPopulations: ["pop_a"],
      isHomeworldForPopulations: [],
      isProvincialCapital: false,
    },
    {
      planetId: "planet_home",
      starFaringPopulations: ["pop_a"],
      isHomeworldForPopulations: ["pop_a"],
      isProvincialCapital: false,
    },
    {
      planetId: "planet_other_colony",
      starFaringPopulations: ["pop_a"],
      isHomeworldForPopulations: [],
      isProvincialCapital: false,
    },
  ];

  // From colony -> standard skips homeworld; VAR-EO-09 includes homeworld
  const stdFromColony = evaluateHomeworldPropagation(
    { sourcePlanetId: "planet_colony", populationId: "pop_a", nodes },
    std,
  );
  assert.deepEqual(stdFromColony.targetPlanetIds, ["planet_other_colony"]);

  const varFromColony = evaluateHomeworldPropagation(
    { sourcePlanetId: "planet_colony", populationId: "pop_a", nodes },
    varOn,
  );
  assert.deepEqual(varFromColony.targetPlanetIds, ["planet_home", "planet_other_colony"]);
  assert.equal(varFromColony.homeworldOriginAmplified, false);

  // From homeworld -> VAR-EO-09 marks origin amplified
  const varFromHome = evaluateHomeworldPropagation(
    { sourcePlanetId: "planet_home", populationId: "pop_a", nodes },
    varOn,
  );
  assert.equal(varFromHome.homeworldOriginAmplified, true);
  assert.deepEqual(varFromHome.targetPlanetIds, ["planet_colony", "planet_other_colony"]);

  // Unrelated population not present on source planet must return empty in both modes
  const nodesWithPopB = [
    ...nodes,
    {
      planetId: "planet_pop_b_home",
      starFaringPopulations: ["pop_b"],
      isHomeworldForPopulations: ["pop_b"],
      isProvincialCapital: false,
    },
  ];
  assert.deepEqual(
    evaluateHomeworldPropagation(
      { sourcePlanetId: "planet_colony", populationId: "pop_b", nodes: nodesWithPopB },
      std,
    ).targetPlanetIds,
    [],
  );
  assert.deepEqual(
    evaluateHomeworldPropagation(
      { sourcePlanetId: "planet_colony", populationId: "pop_b", nodes: nodesWithPopB },
      varOn,
    ).targetPlanetIds,
    [],
  );
});

test("VAR-EO-10: expandedSovereignActivationAndPolitics expands eligibility without rebellion", () => {
  const std = resolvedWith("province");
  const varOn = resolvedWith("province", { expandedSovereignActivationAndPolitics: true });

  const input = {
    summoningRole: "insurgent" as const,
    planetControlState: "rebellion_stopped" as const,
    planetLoyalty: 0 as const,
    regionalThresholdMet: true,
    sovereignAlreadyActive: false,
  };

  const stdRes = evaluateSovereignActivationAndPolitics(input, std);
  assert.equal(stdRes.activationEligible, false);
  assert.equal(stdRes.immediateLoyaltyShift, 0);
  assert.equal(stdRes.triggersRebellion, false);
  assert.equal(stdRes.preActivationAssassinationVisible, false);

  const varRes = evaluateSovereignActivationAndPolitics(input, varOn);
  assert.equal(varRes.activationEligible, true);
  assert.equal(varRes.immediateLoyaltyShift, -2);
  assert.equal(varRes.triggersRebellion, false);
  assert.equal(varRes.preActivationAssassinationVisible, true);
});

test("VAR-EO-11: revisedSecretsAndEvents applies revised tables for secrets and galactic events", () => {
  const std = resolvedWith("galactic");
  const varOn = resolvedWith("galactic", { revisedSecretsAndEvents: true });

  const cacheStd = resolveRevisedSecretOrGalacticEvent(
    { kind: "planetary_secret", secretType: "cache", baseResourceDelta: 8, baseLoyaltyDelta: 0 },
    std,
  );
  const cacheVar = resolveRevisedSecretOrGalacticEvent(
    { kind: "planetary_secret", secretType: "cache", baseResourceDelta: 8, baseLoyaltyDelta: 0 },
    varOn,
  );
  assert.equal(cacheStd.tableProfile, "standard");
  assert.equal(cacheStd.resourceDelta, 8);
  assert.equal(cacheVar.tableProfile, "revised_overhaul");
  assert.equal(cacheVar.resourceDelta, 6);

  const navEventVar = resolveRevisedSecretOrGalacticEvent(
    {
      kind: "galactic_event",
      eventCategory: "navigation_anomaly",
      baseDuration: "permanent",
      baseIntensity: 3,
    },
    varOn,
  );
  assert.equal(navEventVar.duration, "until_game_turn_end");
});

test("VAR-EO-12: distributedMilitiaRecruitment allows multi-environ placement for FP and RP", () => {
  const std = resolvedWith("province");
  const varOn = resolvedWith("province", { distributedMilitiaRecruitment: true });

  const multiInput = {
    economySource: "province_fp" as const,
    eligibleFriendlyEnvironIds: ["env_1", "env_2", "env_3"],
    designatedCapitalEnvironId: "env_1",
    placements: [
      { environId: "env_1", count: 1 },
      { environId: "env_2", count: 2 },
    ],
    maxPerEnviron: 2,
  };

  assert.equal(evaluateDistributedMilitiaRecruitment(multiInput, std).allowed, false);
  const varRes = evaluateDistributedMilitiaRecruitment(multiInput, varOn);
  assert.equal(varRes.allowed, true);
  assert.equal(varRes.totalUnitsPlaced, 3);

  // Per-environ cap enforced
  const overCap = evaluateDistributedMilitiaRecruitment(
    { ...multiInput, economySource: "galactic_rp", maxPerEnviron: 1 },
    varOn,
  );
  assert.equal(overCap.allowed, false);
  assert.equal(overCap.reason, "exceeds_per_environ_cap");

  // Fractional and negative placement counts are rejected explicitly
  const fractional = evaluateDistributedMilitiaRecruitment(
    { ...multiInput, placements: [{ environId: "env_1", count: 0.5 }] },
    varOn,
  );
  assert.equal(fractional.allowed, false);
  assert.equal(fractional.reason, "invalid_placement_count");

  const negative = evaluateDistributedMilitiaRecruitment(
    {
      ...multiInput,
      placements: [
        { environId: "env_1", count: 1 },
        { environId: "env_2", count: -1 },
      ],
    },
    varOn,
  );
  assert.equal(negative.allowed, false);
  assert.equal(negative.reason, "invalid_placement_count");
});

test("VAR-EO-13: revisedAtrocityTargetingAndDestruction protects central seat and scales backlash", () => {
  const std = resolvedWith("galactic");
  const varOn = resolvedWith("galactic", { revisedAtrocityTargetingAndDestruction: true });

  const centralSeatDestroy = {
    capability: "destroy_planet" as const,
    targetIsInsurgentControlledOrRebellion: true,
    targetContainsRevealedHq: false,
    targetIsCentralSeat: true,
    priorAtrocitiesThisMatch: 1,
  };

  assert.equal(evaluateRevisedAtrocity(centralSeatDestroy, std).targetEligible, true);
  const blocked = evaluateRevisedAtrocity(centralSeatDestroy, varOn);
  assert.equal(blocked.targetEligible, false);
  assert.equal(blocked.reason, "central_seat_protected");

  const validDestroy = evaluateRevisedAtrocity(
    { ...centralSeatDestroy, targetIsCentralSeat: false, priorAtrocitiesThisMatch: 2 },
    varOn,
  );
  assert.equal(validDestroy.targetEligible, true);
  assert.equal(validDestroy.planetDestroyed, true);
  assert.equal(validDestroy.territorialVpAfter, "zero");
  assert.equal(validDestroy.provinceLoyaltyBacklash, -4);
});

test("VAR-EO-14: graduatedEndgameWithoutInstantVictory disables instant wins and uses VP ladder", () => {
  const std = resolvedWith("galactic", {}, { hqMode: "fixed_baseline" });
  const varOn = resolvedWith(
    "galactic",
    { graduatedEndgameWithoutInstantVictory: true },
    { hqMode: "fixed_baseline" },
  );

  // Mid-match with all operatives neutralized + exposed HQ + 0 planets:
  // Standard ends immediately; VAR-EO-14 continues!
  const midMatch = {
    insurgentTerritorialVp: 18,
    gameTurn: 10,
    turnLimit: 20,
    allInsurgentOperativesNeutralized: true,
    hqRevealed: true,
    insurgentControlledPlanetCount: 0,
  };
  const stdMid = evaluateGraduatedEndgame(midMatch, std);
  assert.equal(stdMid.gameEnded, true);
  assert.equal(stdMid.terminalReason, "instant_all_operatives_neutralized");

  const varMid = evaluateGraduatedEndgame(midMatch, varOn);
  assert.equal(varMid.gameEnded, false);
  assert.equal(varMid.instantVictoriesSuppressed, true);
  assert.equal(varMid.permittedPublicInferenceBEnabled, false);

  // At turn deadline, evaluates graduated VP ladder
  const endDraw = evaluateGraduatedEndgame({ ...midMatch, gameTurn: 20 }, varOn);
  assert.equal(endDraw.gameEnded, true);
  assert.equal(endDraw.winner, "draw");
  assert.equal(endDraw.ladderTier, "draw");

  // Verify disabled hqMode suppresses exposed-HQ instant defeat & inference in evaluateGraduatedEndgame too
  const disabledHq = resolvedWith("galactic", {}, { hqMode: "disabled" });
  const hqDisabledEndgame = evaluateGraduatedEndgame(
    { ...midMatch, allInsurgentOperativesNeutralized: false },
    disabledHq,
  );
  assert.equal(hqDisabledEndgame.gameEnded, false);
  assert.equal(hqDisabledEndgame.permittedPublicInferenceBEnabled, false);

  // Verify all 7 ladder tiers
  assert.equal(classifyGraduatedVpLadder(32).tier, "decisive_insurgent");
  assert.equal(classifyGraduatedVpLadder(26).tier, "substantive_insurgent");
  assert.equal(classifyGraduatedVpLadder(21).tier, "marginal_insurgent");
  assert.equal(classifyGraduatedVpLadder(16).tier, "draw");
  assert.equal(classifyGraduatedVpLadder(11).tier, "marginal_hegemony");
  assert.equal(classifyGraduatedVpLadder(6).tier, "substantive_hegemony");
  assert.equal(classifyGraduatedVpLadder(2).tier, "decisive_hegemony");
});
