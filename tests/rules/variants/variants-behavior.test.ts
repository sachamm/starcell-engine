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
  DEFAULT_SUBSTITUTE_CAPS_BY_ROLE,
  ORDERED_2D6_EXPANDED_KEYS,
  buildOrdered2d6Table,
  classifyGraduatedVpLadder,
  computeDefensiveEncounterShipOffense,
  computeOrdered2d6BinomialTailOdds,
  evaluateControlConversion,
  evaluateDistributedMilitiaRecruitment,
  evaluateEmergencyCrossProvinceMove,
  evaluateExposedHqInstantDefeat,
  evaluateGraduatedEndgame,
  evaluateHomeworldSubstitution,
  evaluateLandingBlockadeEligibility,
  evaluateLargeBattleCasualtyScaling,
  evaluateMissionEventAndAbortShield,
  evaluateMissionVariantMatrix,
  evaluateMobileVisibilityAfterMove,
  evaluateRebellionPropagationEligibility,
  evaluateRevisedAtrocity,
  evaluateSovereignActivationAndPolitics,
  evaluateSubstitutePoolEligibility,
  isLivingOperativeLane,
  isSpecialistAmbushMutualWipeout,
  resolveOperativeEliminationUnlock,
  resolveOrdered2d6MissionRoll,
  resolveRevisedSecretOrGalacticEvent,
  resolveUnifiedOrbitalBattle,
  resolveUnitDependentSquadProfile,
  resolveVariants,
  type Ordered2d6Row,
  type ResolvedVariants,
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

test("VAR-OB-01: persistInspectedMobileVisibility retains reveal across move and end_of_hyperjump until explicit reset", () => {
  const std = resolvedWith("star_system");
  const varOn = resolvedWith("star_system", { persistInspectedMobileVisibility: true });

  // Standard reconceals immediately on move and end_of_hyperjump
  for (const trigger of ["move", "end_of_hyperjump"] as const) {
    const stdMove = evaluateMobileVisibilityAfterMove(
      {
        isMobileUnit: true,
        wasRevealedBeforeEvent: true,
        inspectedByOpponent: true,
        trigger,
      },
      std,
    );
    assert.equal(stdMove.remainsRevealed, false);
    assert.equal(stdMove.reason, "standard_reconceal_on_move");

    const varMove = evaluateMobileVisibilityAfterMove(
      {
        isMobileUnit: true,
        wasRevealedBeforeEvent: true,
        inspectedByOpponent: true,
        trigger,
      },
      varOn,
    );
    assert.equal(varMove.remainsRevealed, true);
    assert.equal(varMove.reason, "persisted_inspected_mobile_across_move");
  }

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

test("VAR-OB-02: alternateControlConversion enforces insurgent_only and ignores PDB up across all tiers", () => {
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

test("VAR-OB-03: rebellionPropagationEligibility lets F2 Start Rebellion Domino place Unrest (-2) into Rebellion (Stop Rebellion barred)", () => {
  const std = resolvedWith("province");
  const varOn = resolvedWith("province", { rebellionPropagationEligibility: true });

  const candidates = [
    {
      planetId: "planet_unrest",
      starFaringPopulations: ["pop_starfarer"],
      loyalty: -2 as const,
      controlState: "hegemony_controlled" as const,
      isProvincialCapital: false,
    },
    {
      planetId: "planet_dissent",
      starFaringPopulations: ["pop_starfarer"],
      loyalty: -1 as const,
      controlState: "hegemony_controlled" as const,
      isProvincialCapital: false,
    },
    {
      planetId: "planet_capital_unrest",
      starFaringPopulations: ["pop_starfarer"],
      loyalty: -2 as const,
      controlState: "hegemony_controlled" as const,
      isProvincialCapital: true,
    },
    {
      planetId: "planet_already_rebellion",
      starFaringPopulations: ["pop_starfarer"],
      loyalty: -2 as const,
      controlState: "rebellion" as const,
      isProvincialCapital: false,
    },
  ];

  // Standard Start Rebellion: Unrest (-2) cannot enter Rebellion via Domino
  const stdStart = evaluateRebellionPropagationEligibility(
    {
      dominoKind: "start_rebellion",
      sourcePlanetId: "planet_src",
      sharedPopulationId: "pop_starfarer",
      candidates,
    },
    std,
  );
  assert.deepEqual(stdStart.rebellionEligiblePlanetIds, []);
  assert.deepEqual(stdStart.loyaltyShiftEligiblePlanetIds, ["planet_dissent"]);
  assert.ok(stdStart.excludedPlanetIds.includes("planet_unrest"));

  // VAR-OB-03 Start Rebellion: Unrest (-2) non-capital world enters Rebellion
  const varStart = evaluateRebellionPropagationEligibility(
    {
      dominoKind: "start_rebellion",
      sourcePlanetId: "planet_src",
      sharedPopulationId: "pop_starfarer",
      candidates,
    },
    varOn,
  );
  assert.deepEqual(varStart.rebellionEligiblePlanetIds, ["planet_unrest"]);
  assert.deepEqual(varStart.loyaltyShiftEligiblePlanetIds, ["planet_dissent"]);
  assert.ok(varStart.excludedPlanetIds.includes("planet_capital_unrest"));
  assert.ok(varStart.excludedPlanetIds.includes("planet_already_rebellion"));

  // VAR-OB-03 Stop Rebellion: still barred from entering/exiting Rebellion
  const varStop = evaluateRebellionPropagationEligibility(
    {
      dominoKind: "stop_rebellion",
      sourcePlanetId: "planet_src",
      sharedPopulationId: "pop_starfarer",
      candidates,
    },
    varOn,
  );
  assert.deepEqual(varStop.rebellionEligiblePlanetIds, []);
  assert.deepEqual(varStop.loyaltyShiftEligiblePlanetIds, ["planet_unrest", "planet_dissent"]);
  assert.ok(varStop.excludedPlanetIds.includes("planet_already_rebellion"));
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

  const disabledHq = resolvedWith("galactic", {}, { hqMode: "disabled" });
  const disabledRes = evaluateExposedHqInstantDefeat(exposedZero, disabledHq);
  assert.equal(disabledRes.predicateActive, false);
  assert.equal(disabledRes.triggered, false);
  assert.equal(disabledRes.permittedPublicInferenceBEnabled, false);
  assert.equal(disabledRes.beliefOverlayContributionEnabled, false);
});

test("VAR-EO-01: permanentOperativeEliminationWithCappedSubs unlocks reserve pool with role caps and living-operative counting", () => {
  const std = resolvedWith("province");
  const varOn = resolvedWith("province", {
    permanentOperativeEliminationWithCappedSubs: true,
  });

  // Default role caps: 20/5 Insurgent, 12/3 Hegemony
  assert.deepEqual(DEFAULT_SUBSTITUTE_CAPS_BY_ROLE.insurgent, {
    maxTotalOperatives: 20,
    maxConcurrentSubstitutes: 5,
  });
  assert.deepEqual(DEFAULT_SUBSTITUTE_CAPS_BY_ROLE.hegemony, {
    maxTotalOperatives: 12,
    maxConcurrentSubstitutes: 3,
  });

  // Exact living-operative lane check (includes in_transit, in_orbit, in_drift, prisoner; excludes eliminated)
  for (const lane of ["reserve", "on_map", "in_transit", "in_orbit", "in_drift", "prisoner"] as const) {
    assert.equal(isLivingOperativeLane(lane), true);
  }
  assert.equal(isLivingOperativeLane("eliminated"), false);

  // Elimination unlocks 1 substitute in reserve pool — NEVER an automatic immediate swap
  const ordDeath = resolveOperativeEliminationUnlock(
    {
      eliminatedOperativeId: "op_1",
      role: "insurgent",
      wasSubstitute: false,
      totalEliminatedBefore: 0,
      totalSubstitutesRecruitedSoFar: 0,
      retiredSubstituteCountBefore: 0,
    },
    varOn,
  );
  assert.equal(ordDeath.permanentlyRemoved, true);
  assert.equal(ordDeath.automaticImmediateSwap, false);
  assert.equal(ordDeath.unlockedInReservePool, true);
  assert.equal(ordDeath.nextAvailableSubstitutes, 1);
  assert.equal(ordDeath.nextRetiredSubstituteCountForRole, 0);
  assert.equal(ordDeath.freesConcurrentSubstituteSlot, false);

  // Substitute death increments retiredSubstituteCountForRole and frees concurrent slot
  const subDeath = resolveOperativeEliminationUnlock(
    {
      eliminatedOperativeId: "sub_tpl1_1",
      role: "insurgent",
      wasSubstitute: true,
      totalEliminatedBefore: 1,
      totalSubstitutesRecruitedSoFar: 1,
      retiredSubstituteCountBefore: 0,
    },
    varOn,
  );
  assert.equal(subDeath.nextRetiredSubstituteCountForRole, 1);
  assert.equal(subDeath.freesConcurrentSubstituteSlot, true);
  assert.equal(subDeath.nextAvailableSubstitutes, 1);

  // Recruitment allowed ONLY via mission_G or gain_ally; ordinary reserve never blocked
  const baseRoster = [
    { operativeId: "op_1", role: "hegemony" as const, lane: "on_map" as const, isSubstitute: false },
    { operativeId: "op_2", role: "hegemony" as const, lane: "in_transit" as const, isSubstitute: false },
    { operativeId: "op_3", role: "hegemony" as const, lane: "in_orbit" as const, isSubstitute: false },
    { operativeId: "op_4", role: "hegemony" as const, lane: "in_drift" as const, isSubstitute: false },
    { operativeId: "op_5", role: "hegemony" as const, lane: "prisoner" as const, isSubstitute: false },
    { operativeId: "op_dead", role: "hegemony" as const, lane: "eliminated" as const, isSubstitute: false },
    { operativeId: "sub_1", role: "hegemony" as const, lane: "reserve" as const, isSubstitute: true },
  ];

  const eligibleG = evaluateSubstitutePoolEligibility(
    {
      role: "hegemony",
      recruitmentSource: "mission_G",
      roster: baseRoster,
      totalEliminatedForRole: 2,
      totalSubstitutesRecruitedForRole: 1,
      substituteTemplateIds: ["tpl_sub_h1", "tpl_sub_h2", "tpl_sub_h3"],
    },
    varOn,
  );
  assert.equal(eligibleG.canRecruitSubstitute, true);
  assert.equal(eligibleG.livingOperativesCount, 6);
  assert.equal(eligibleG.livingSubstitutesCount, 1);
  assert.equal(eligibleG.availableSubstitutes, 1);
  assert.equal(eligibleG.ordinaryReserveBlocked, false);

  const invalidSource = evaluateSubstitutePoolEligibility(
    {
      role: "hegemony",
      recruitmentSource: "other",
      roster: baseRoster,
      totalEliminatedForRole: 2,
      totalSubstitutesRecruitedForRole: 1,
      substituteTemplateIds: ["tpl_sub_h1"],
    },
    varOn,
  );
  assert.equal(invalidSource.canRecruitSubstitute, false);
  assert.equal(invalidSource.reason, "invalid_recruitment_source");

  // Concurrent substitute cap reached blocks substitute recruitment without blocking ordinary reserve
  const concurrentCapHit = evaluateSubstitutePoolEligibility(
    {
      role: "hegemony",
      recruitmentSource: "gain_ally",
      roster: [
        ...baseRoster,
        { operativeId: "sub_2", role: "hegemony" as const, lane: "on_map" as const, isSubstitute: true },
        { operativeId: "sub_3", role: "hegemony" as const, lane: "in_orbit" as const, isSubstitute: true },
      ],
      totalEliminatedForRole: 5,
      totalSubstitutesRecruitedForRole: 3,
      substituteTemplateIds: ["tpl_sub_h1"],
    },
    varOn,
  );
  assert.equal(concurrentCapHit.canRecruitSubstitute, false);
  assert.equal(concurrentCapHit.reason, "concurrent_substitute_cap_reached");
  assert.equal(concurrentCapHit.ordinaryReserveBlocked, false);

  // Disabled variant never recruits substitutes
  const stdRes = evaluateSubstitutePoolEligibility(
    {
      role: "hegemony",
      recruitmentSource: "mission_G",
      roster: baseRoster,
      totalEliminatedForRole: 2,
      totalSubstitutesRecruitedForRole: 0,
      substituteTemplateIds: ["tpl_sub_h1"],
    },
    std,
  );
  assert.equal(stdRes.canRecruitSubstitute, false);
  assert.equal(stdRes.reason, "variant_inactive");
});

test("VAR-EO-02: largeBattleCasualtyScaling applies 2x at >=20 and 3x at >=40 (4x/6x with Determined Assault) in Environ and space combat", () => {
  const std = resolvedWith("province");
  const varOn = resolvedWith("province", { largeBattleCasualtyScaling: true });

  // Column 5 (1-1), die 4 => base 2/2
  const below20 = evaluateLargeBattleCasualtyScaling(
    { columnIndex: 5, die: 4, attackerStrength: 10, defenderStrength: 9, battleKind: "environ" },
    varOn,
  );
  assert.equal(below20.scalingTier, "standard");
  assert.equal(below20.multiplier, 1);
  assert.equal(below20.attackerLoss, 2);
  assert.equal(below20.defenderLoss, 2);

  // Total 20 => 2x
  const at20 = evaluateLargeBattleCasualtyScaling(
    { columnIndex: 5, die: 4, attackerStrength: 10, defenderStrength: 10, battleKind: "space" },
    varOn,
  );
  assert.equal(at20.battleKind, "space");
  assert.equal(at20.scalingTier, "large");
  assert.equal(at20.multiplier, 2);
  assert.equal(at20.attackerLoss, 4);
  assert.equal(at20.defenderLoss, 4);

  // Total 40 => 3x
  const at40 = evaluateLargeBattleCasualtyScaling(
    { columnIndex: 5, die: 4, attackerStrength: 20, defenderStrength: 20, battleKind: "environ" },
    varOn,
  );
  assert.equal(at40.scalingTier, "massive");
  assert.equal(at40.multiplier, 3);
  assert.equal(at40.attackerLoss, 6);
  assert.equal(at40.defenderLoss, 6);

  // Multiplicative with Determined Assault: 4x at >=20, 6x at >=40
  const da20 = evaluateLargeBattleCasualtyScaling(
    {
      columnIndex: 5,
      die: 4,
      attackerStrength: 12,
      defenderStrength: 10,
      determinedAssault: true,
    },
    varOn,
  );
  assert.equal(da20.multiplier, 4);
  assert.equal(da20.attackerLoss, 8);
  assert.equal(da20.defenderLoss, 8);

  const da40 = evaluateLargeBattleCasualtyScaling(
    {
      columnIndex: 5,
      die: 4,
      attackerStrength: 25,
      defenderStrength: 20,
      determinedAssault: true,
    },
    varOn,
  );
  assert.equal(da40.multiplier, 6);
  assert.equal(da40.attackerLoss, 12);
  assert.equal(da40.defenderLoss, 12);

  // Disabled keeps 1x (or 2x with Determined Assault) even at >=40
  const std40 = evaluateLargeBattleCasualtyScaling(
    { columnIndex: 5, die: 4, attackerStrength: 25, defenderStrength: 20 },
    std,
  );
  assert.equal(std40.multiplier, 1);
  assert.equal(std40.attackerLoss, 2);

  // Zero losses remain zero under scaling (col 5, die 1 => 4/0)
  const zeroLoss = evaluateLargeBattleCasualtyScaling(
    { columnIndex: 5, die: 1, attackerStrength: 25, defenderStrength: 20 },
    varOn,
  );
  assert.equal(zeroLoss.attackerLoss, 12);
  assert.equal(zeroLoss.defenderLoss, 0);
});

test("VAR-EO-03: unitDependentSquadGeneration uses (E-S) profile table, 4-step ranking, random-event rules, post-elimination, and unlisted fallback", () => {
  const std = resolvedWith("province");
  const varOn = resolvedWith("province", { unitDependentSquadGeneration: true });

  // Search: excludes specialist_ambush and loaded_cargo; picks best by (1) combat, (2) endurance (+2 leader), (3) environCombat, (4) creationOrdinal
  const searchRes = resolveUnitDependentSquadProfile(
    {
      source: "search",
      candidates: [
        { unitId: "u_spec", environCombat: 1, spaceCombat: 1, unitClass: "specialist_ambush", creationOrdinal: 1 },
        { unitId: "u_cargo", environCombat: 1, spaceCombat: 0, status: "loaded_cargo", creationOrdinal: 2 },
        { unitId: "u_patrol", environCombat: 3, spaceCombat: 2, creationOrdinal: 3 }, // 6/6
        { unitId: "u_elite_a", environCombat: 5, spaceCombat: 4, hasStackedLeader: false, creationOrdinal: 5 }, // 12/8
        { unitId: "u_elite_b", environCombat: 5, spaceCombat: 4, hasStackedLeader: true, creationOrdinal: 6 }, // 12/10 (wins on endurance!)
      ],
    },
    varOn,
  );
  assert.equal(searchRes.mode, "unit_dependent");
  assert.equal(searchRes.skipped, false);
  assert.equal(searchRes.selectedUnitId, "u_elite_b");
  assert.equal(searchRes.combat, 12);
  assert.equal(searchRes.endurance, 10);
  assert.equal(searchRes.hasLeaderBonus, true);
  assert.deepEqual(searchRes.eligibleGeneratorIds, ["u_patrol", "u_elite_a", "u_elite_b"]);

  // Random-event squad: NEVER applies leader +2; selects by randomIndex in creationOrdinal order
  const randRes = resolveUnitDependentSquadProfile(
    {
      source: "random_event",
      randomIndex: 1,
      candidates: [
        { unitId: "u_late", environCombat: 4, spaceCombat: 5, hasStackedLeader: true, creationOrdinal: 10 }, // 10/10 (no +2!)
        { unitId: "u_early", environCombat: 1, spaceCombat: 0, hasStackedLeader: true, creationOrdinal: 2 }, // 4/4
      ],
    },
    varOn,
  );
  assert.equal(randRes.selectedUnitId, "u_late");
  assert.equal(randRes.combat, 10);
  assert.equal(randRes.endurance, 10);
  assert.equal(randRes.hasLeaderBonus, false);

  // Post-elimination: best surviving opposing unit; skipped cleanly when 0 survive
  const postElim = resolveUnitDependentSquadProfile(
    {
      source: "post_elimination",
      candidates: [
        { unitId: "u_mil", environCombat: 1, spaceCombat: 0, creationOrdinal: 1 }, // 4/4
        { unitId: "u_heavy", environCombat: 5, spaceCombat: 4, creationOrdinal: 2 }, // 12/8
      ],
    },
    varOn,
  );
  assert.equal(postElim.selectedUnitId, "u_heavy");
  assert.equal(postElim.combat, 12);
  assert.equal(postElim.endurance, 8);

  const mutualElim = resolveUnitDependentSquadProfile(
    {
      source: "post_elimination",
      candidates: [
        { unitId: "u_spec_only", environCombat: 1, spaceCombat: 1, unitClass: "specialist_ambush", creationOrdinal: 1 },
      ],
    },
    varOn,
  );
  assert.equal(mutualElim.skipped, true);
  assert.equal(mutualElim.reason, "no_eligible_generators");

  // Unlisted (E-S) profile: deterministic fallback on non-strict; throws on strictProvinceValidation
  const fallbackRes = resolveUnitDependentSquadProfile(
    {
      source: "search",
      candidates: [{ unitId: "u_custom", environCombat: 6, spaceCombat: 0, creationOrdinal: 1 }],
    },
    varOn,
  );
  assert.equal(fallbackRes.usedUnlistedProfileFallback, true);
  assert.equal(fallbackRes.combat, 10); // baseline 5-7 tier => 10/6
  assert.equal(fallbackRes.endurance, 6);

  assert.throws(() =>
    resolveUnitDependentSquadProfile(
      {
        source: "search",
        strictProvinceValidation: true,
        candidates: [{ unitId: "u_custom", environCombat: 6, spaceCombat: 0, creationOrdinal: 1 }],
      },
      varOn,
    ),
  );

  // specialist_ambush mutual wipeout applies strictly on search, never random_event/post_elimination/hq_sweep
  assert.equal(isSpecialistAmbushMutualWipeout("search", true, true), true);
  assert.equal(isSpecialistAmbushMutualWipeout("random_event", true, true), false);
  assert.equal(isSpecialistAmbushMutualWipeout("post_elimination", true, true), false);
  assert.equal(isSpecialistAmbushMutualWipeout("hq_sweep", true, true), false);

  // Standard (VAR-EO-03 off) uses baseline strength chart + optional elite +2
  const stdRes = resolveUnitDependentSquadProfile(
    {
      source: "search",
      hegemonyHasElite: true,
      candidates: [
        { unitId: "u1", environCombat: 2, spaceCombat: 1, hasStackedLeader: true, creationOrdinal: 1 },
        { unitId: "u2", environCombat: 2, spaceCombat: 1, creationOrdinal: 2 },
      ],
    },
    std,
  );
  assert.equal(stdRes.mode, "baseline_strength_chart");
  assert.equal(stdRes.combat, 10); // 3-4 tier (8) + 2 elite
  assert.equal(stdRes.endurance, 8); // 6 + 2 leader
});

test("VAR-EO-04: diceBasedMissionResolution uses 36-row ordered-2d6 table (30 base + 6 expandedDiceRows) and exact BigInt odds", () => {
  const std = resolvedWith("province");
  const diceOnly = resolvedWith("province", { diceBasedMissionResolution: true });
  const diceAndExpanded = resolvedWith("province", {
    diceBasedMissionResolution: true,
    expandedMissionEventsAndAbortShield: true,
  });

  const baseRows = Array.from({ length: 30 }, (_, i) => ({
    sections: {
      urban: { missionLetters: i === 0 ? (["D"] as const) : ([] as const), eventId: i === 0 ? "ev_base" : null },
      wild: { missionLetters: i === 0 ? (["J"] as const) : ([] as const) },
      special: { missionLetters: [] as const },
    },
  }));
  const expandedRows: Ordered2d6Row[] = ORDERED_2D6_EXPANDED_KEYS.map((rowKey) => ({
    rowKey,
    sections: {
      urban: {
        missionLetters: rowKey === 61 ? (["D"] as const) : ([] as const),
        expandedEventKind: rowKey === 61 ? "no_abort_mission" : null,
      },
      wild: {
        missionLetters: rowKey === 61 ? (["J"] as const) : ([] as const),
        expandedEventKind: rowKey === 61 ? "gain_ally" : null,
      },
      special: {
        missionLetters: rowKey === 61 ? (["J"] as const) : ([] as const),
      },
    },
  }));
  const table = buildOrdered2d6Table(baseRows, expandedRows);

  // Disabled -> card_deck mode
  const stdRoll = resolveOrdered2d6MissionRoll(
    { missionCode: "D", actionSection: "urban", colouredDie: 1, whiteDie: 1, table },
    std,
  );
  assert.equal(stdRoll.mode, "card_deck");
  assert.equal(stdRoll.suppressesBonusDraws, false);

  // (VAR-EO-04=true, VAR-EO-05=false): row 61 yields mission letter D, ignores expanded event
  const row61DiceOnly = resolveOrdered2d6MissionRoll(
    { missionCode: "D", actionSection: "urban", colouredDie: 6, whiteDie: 1, table },
    diceOnly,
  );
  assert.equal(row61DiceOnly.mode, "dice_table_36");
  assert.equal(row61DiceOnly.suppressesBonusDraws, true);
  assert.equal(row61DiceOnly.rowKey, 61);
  assert.equal(row61DiceOnly.matchedLetters, 1);
  assert.deepEqual(row61DiceOnly.triggeredExpandedEvents, []);

  // (VAR-EO-04=true, VAR-EO-05=true): row 61 yields mission letter D AND executes expanded event
  const row61Both = resolveOrdered2d6MissionRoll(
    { missionCode: "D", actionSection: "urban", colouredDie: 6, whiteDie: 1, table },
    diceAndExpanded,
  );
  assert.equal(row61Both.matchedLetters, 1);
  assert.deepEqual(row61Both.triggeredExpandedEvents, ["no_abort_mission"]);

  // Orbital Rescue J reads ALL 3 sections and ignores ALL events (even with VAR-EO-05 on)
  const rescueJ = resolveOrdered2d6MissionRoll(
    {
      missionCode: "J",
      actionSection: "urban",
      colouredDie: 6,
      whiteDie: 1,
      table,
      readAllSections: true,
    },
    diceAndExpanded,
  );
  assert.equal(rescueJ.matchedLetters, 2);
  assert.deepEqual(rescueJ.matchedSections, ["wild", "special"]);
  assert.deepEqual(rescueJ.triggeredEventIds, []);
  assert.deepEqual(rescueJ.triggeredExpandedEvents, []);

  // Exact BigInt binomial-tail odds (incl. overflow-boundary oracle n=11, K=5, k=1)
  const overflowOracle = computeOrdered2d6BinomialTailOdds(11, 5, 1);
  assert.equal(overflowOracle.exactNumerator, "106213226945862305");
  assert.equal(overflowOracle.exactDenominator, "131621703842267136");

  // Exact k=2 check: n=2, K=6 (1/6), k=2 => 1/36
  const twoHits = computeOrdered2d6BinomialTailOdds(2, 6, 2);
  assert.equal(twoHits.exactNumerator, "1");
  assert.equal(twoHits.exactDenominator, "36");
});

test("VAR-EO-05: expandedMissionEventsAndAbortShield handles 4-state matrix and absorbs ALL subsequent random-event aborts (1st AND 2nd)", () => {
  const f_f = resolvedWith("province");
  const t_f = resolvedWith("province", { diceBasedMissionResolution: true });
  const f_t = resolvedWith("province", { expandedMissionEventsAndAbortShield: true });
  const t_t = resolvedWith("province", {
    diceBasedMissionResolution: true,
    expandedMissionEventsAndAbortShield: true,
  });

  // Complete 4-state matrix
  assert.deepEqual(evaluateMissionVariantMatrix(f_f), {
    resolutionMode: "card_deck",
    usesExpandedDiceRows: false,
    expandedEventsEnabled: false,
    abortShieldEnabled: false,
  });
  assert.deepEqual(evaluateMissionVariantMatrix(t_f), {
    resolutionMode: "dice_table_36",
    usesExpandedDiceRows: true,
    expandedEventsEnabled: false,
    abortShieldEnabled: false,
  });
  assert.deepEqual(evaluateMissionVariantMatrix(f_t), {
    resolutionMode: "card_deck",
    usesExpandedDiceRows: false,
    expandedEventsEnabled: true,
    abortShieldEnabled: true,
  });
  assert.deepEqual(evaluateMissionVariantMatrix(t_t), {
    resolutionMode: "dice_table_36",
    usesExpandedDiceRows: true,
    expandedEventsEnabled: true,
    abortShieldEnabled: true,
  });

  // Standard aborts immediately
  const stdAbort = evaluateMissionEventAndAbortShield(
    { eventTrigger: "abort_mission", abortShieldActive: true },
    f_f,
  );
  assert.equal(stdAbort.missionAborted, true);
  assert.equal(stdAbort.abortShieldAbsorbedTrigger, false);

  // no_abort_mission activates per-group abortShieldActive (idempotent)
  const activate = evaluateMissionEventAndAbortShield(
    { eventTrigger: "no_abort_mission", abortShieldActive: false },
    f_t,
  );
  assert.equal(activate.abortShieldActive, true);
  assert.equal(activate.resolvedOutcome, "abort_shield_activated");
  assert.equal(activate.eventVisibility, "owner_only");

  // 1st random-event abort absorbed — shield stays active!
  const firstAbort = evaluateMissionEventAndAbortShield(
    { eventTrigger: "abort_mission", abortShieldActive: activate.abortShieldActive },
    f_t,
  );
  assert.equal(firstAbort.missionAborted, false);
  assert.equal(firstAbort.abortShieldActive, true);
  assert.equal(firstAbort.abortShieldAbsorbedTrigger, true);
  assert.equal(firstAbort.eventVisibility, "owner_only");
  assert.equal(firstAbort.resolvedOutcome, "abort_absorbed_by_shield");

  // 2nd random-event abort ALSO absorbed for the entire mission duration!
  const secondAbort = evaluateMissionEventAndAbortShield(
    { eventTrigger: "abort_mission", abortShieldActive: firstAbort.abortShieldActive },
    f_t,
  );
  assert.equal(secondAbort.missionAborted, false);
  assert.equal(secondAbort.abortShieldActive, true);
  assert.equal(secondAbort.abortShieldAbsorbedTrigger, true);
  assert.equal(secondAbort.eventVisibility, "owner_only");
  assert.equal(secondAbort.resolvedOutcome, "abort_absorbed_by_shield");

  // Structural aborts (last-member loss, operative elimination, etc.) NEVER shielded!
  for (const cause of [
    "last_member_lost",
    "operative_eliminated",
    "leader_transfer_emptied",
    "modifier_expiry_emptied",
  ] as const) {
    const structural = evaluateMissionEventAndAbortShield(
      { eventTrigger: "abort_mission", abortShieldActive: true, abortCause: cause },
      f_t,
    );
    assert.equal(structural.missionAborted, true);
    assert.equal(structural.abortShieldAbsorbedTrigger, false);
    assert.equal(structural.resolvedOutcome, "mission_aborted_structural");
  }

  // gain_ally and find_possession resolve when VAR-EO-05 is on, ignored when off or on J
  assert.equal(
    evaluateMissionEventAndAbortShield(
      { eventTrigger: "gain_ally", abortShieldActive: false },
      t_t,
    ).resolvedOutcome,
    "gain_ally_resolved",
  );
  assert.equal(
    evaluateMissionEventAndAbortShield(
      { eventTrigger: "find_possession", abortShieldActive: false },
      t_t,
    ).resolvedOutcome,
    "find_possession_resolved",
  );
  assert.equal(
    evaluateMissionEventAndAbortShield(
      { eventTrigger: "gain_ally", abortShieldActive: false, isOrbitalRescueJ: true },
      t_t,
    ).resolvedOutcome,
    "ignored_on_orbital_rescue",
  );
});

test("VAR-EO-06: alternateLandingBlockadeEligibility widens opposing blockers to intercepted units while excluding specialist_ambush and loaded_cargo", () => {
  const std = resolvedWith("province");
  const varOn = resolvedWith("province", { alternateLandingBlockadeEligibility: true });

  const input = {
    movingRole: "insurgent" as const,
    landingUnitCount: 5,
    orbitalUnits: [
      { unitId: "heg_unint", role: "hegemony" as const, status: "in_orbit" as const, orbitalStackKind: "unintercepted" as const, unitClass: "line" },
      { unitId: "heg_int", role: "hegemony" as const, status: "in_orbit" as const, orbitalStackKind: "intercepted" as const, unitClass: "line" },
      { unitId: "heg_spec_unint", role: "hegemony" as const, status: "in_orbit" as const, orbitalStackKind: "unintercepted" as const, unitClass: "specialist_ambush" },
      { unitId: "heg_spec_int", role: "hegemony" as const, status: "in_orbit" as const, orbitalStackKind: "intercepted" as const, unitClass: "specialist_ambush" },
      { unitId: "heg_cargo", role: "hegemony" as const, status: "loaded_cargo" as const, orbitalStackKind: "unintercepted" as const, unitClass: "militia" },
      { unitId: "ins_mover", role: "insurgent" as const, status: "in_orbit" as const, orbitalStackKind: "unintercepted" as const, unitClass: "line" },
    ],
  };

  // Standard: only unintercepted opposing in_orbit units; loaded_cargo excluded from public count; specialist_ambush excluded from host blockers
  const stdRes = evaluateLandingBlockadeEligibility(input, std);
  assert.equal(stdRes.blockingRole, "hegemony");
  assert.equal(stdRes.publicEnemyBlockCandidateCount, 2); // heg_unint + heg_spec_unint (not cargo, not intercepted)
  assert.deepEqual(stdRes.eligibleBlockadingUnitIds, ["heg_unint"]);
  assert.equal(stdRes.maxUnitsBlocked, 1);
  assert.equal(stdRes.widensMovers, false);

  // VAR-EO-06: includes intercepted opposing in_orbit units; STILL excludes loaded_cargo and specialist_ambush
  const varRes = evaluateLandingBlockadeEligibility(input, varOn);
  assert.equal(varRes.blockingRole, "hegemony");
  assert.equal(varRes.publicEnemyBlockCandidateCount, 4); // heg_unint, heg_int, heg_spec_unint, heg_spec_int (not cargo!)
  assert.deepEqual(varRes.eligibleBlockadingUnitIds, ["heg_unint", "heg_int"]);
  assert.equal(varRes.maxUnitsBlocked, 2);
  assert.equal(varRes.widensMovers, false);
});

test("VAR-EO-07: shipOffenseInDefensiveEncounters computes effectiveShields = shields + offense when piloted and undamaged", () => {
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
  assert.equal(stdRes.effectiveShields, 2);
  assert.equal(stdRes.effectiveDefenseTotal, 2);

  const varRes = computeDefensiveEncounterShipOffense(input, varOn);
  assert.equal(varRes.offenseContributes, true);
  assert.equal(varRes.effectiveOffenseContribution, 3);
  assert.equal(varRes.effectiveShields, 5);
  assert.equal(varRes.effectiveDefenseTotal, 5);

  // Damaged ship contributes 0 offense
  const damagedRes = computeDefensiveEncounterShipOffense(
    { ...input, transportDamaged: true },
    varOn,
  );
  assert.equal(damagedRes.offenseContributes, false);
  assert.equal(damagedRes.effectiveShields, 2);

  // Unpiloted (navigation 0) contributes 0 offense
  const unpilotedRes = computeDefensiveEncounterShipOffense(
    { ...input, pilotNavigation: 0 },
    varOn,
  );
  assert.equal(unpilotedRes.offenseContributes, false);
  assert.equal(unpilotedRes.effectiveShields, 2);
});

test("VAR-EO-08: unifiedOrbitalBattlesAndPdbParticipation implements two-branch non-conflicting unified orbital battle", () => {
  const std = resolvedWith("province");
  const varOn = resolvedWith("province", {
    unifiedOrbitalBattlesAndPdbParticipation: true,
  });

  // Branch A: interception stack formed -> mandatory unified battle, defending up L2 PDB aids -3, no Step 4 afterward
  const branchA = resolveUnifiedOrbitalBattle(
    {
      phasingRole: "insurgent",
      interceptionStackFormed: true,
      allPhasingOrbitalUnitsIntercepted: true,
      phasingHasOffensiveOrbitalUnit: true,
      nonPhasingHasOffensiveOrbitalUnit: true,
      phasingOrbitalSpaceCombat: 6,
      nonPhasingOrbitalSpaceCombat: 8,
      defenderPdbLevel: 2,
      defenderPdbStatus: "up",
      defenderControlsPdb: true,
    },
    varOn,
  );
  assert.equal(branchA.mode, "unified_orbital_battle");
  assert.equal(branchA.branch, "A_interception");
  assert.equal(branchA.targetKind, "interception");
  assert.equal(branchA.mandatory, true);
  assert.equal(branchA.passAllowed, false);
  assert.equal(branchA.attackerRole, "hegemony"); // all Phasing intercepted -> Non-Phasing attacks
  assert.equal(branchA.defenderRole, "insurgent");
  assert.equal(branchA.allOrbitalUnitsParticipate, true);
  assert.equal(branchA.pdbAidsDefender, true);
  assert.equal(branchA.pdbColumnShift, -3);
  assert.equal(branchA.allowsStep4PdbAttackAfterward, false);
  assert.equal(branchA.maxCombatsInOrbitThisSegment, 1);

  // Branch A zero-strength attacker fallback: nominal attacker lacks offensive unit -> opposing side attacks
  const branchAFallback = resolveUnifiedOrbitalBattle(
    {
      phasingRole: "insurgent",
      interceptionStackFormed: true,
      allPhasingOrbitalUnitsIntercepted: false,
      phasingHasOffensiveOrbitalUnit: false,
      nonPhasingHasOffensiveOrbitalUnit: true,
      phasingOrbitalSpaceCombat: 0,
      nonPhasingOrbitalSpaceCombat: 4,
      defenderPdbLevel: 1,
      defenderPdbStatus: "up",
      defenderControlsPdb: true,
    },
    varOn,
  );
  assert.equal(branchAFallback.attackerRole, "hegemony");
  assert.equal(branchAFallback.pdbColumnShift, -1);

  // Branch B(i): no interception stack -> optional open_fleet unified battle with defending up L1 PDB (-1), bars Step 4
  const branchBOpen = resolveUnifiedOrbitalBattle(
    {
      phasingRole: "insurgent",
      interceptionStackFormed: false,
      allPhasingOrbitalUnitsIntercepted: false,
      phasingHasOffensiveOrbitalUnit: true,
      nonPhasingHasOffensiveOrbitalUnit: true,
      phasingOrbitalSpaceCombat: 5,
      nonPhasingOrbitalSpaceCombat: 4,
      defenderPdbLevel: 1,
      defenderPdbStatus: "up",
      defenderControlsPdb: true,
      openFleetBattleDeclaredBy: "insurgent",
    },
    varOn,
  );
  assert.equal(branchBOpen.branch, "B_open_fleet");
  assert.equal(branchBOpen.targetKind, "open_fleet");
  assert.equal(branchBOpen.mandatory, false);
  assert.equal(branchBOpen.pdbColumnShift, -1);
  assert.equal(branchBOpen.allowsStep4PdbAttackAfterward, false);

  // Branch B(ii): no open_fleet declared -> optional Phasing Step 4 PDB attack
  const branchBPdb = resolveUnifiedOrbitalBattle(
    {
      phasingRole: "insurgent",
      interceptionStackFormed: false,
      allPhasingOrbitalUnitsIntercepted: false,
      phasingHasOffensiveOrbitalUnit: true,
      nonPhasingHasOffensiveOrbitalUnit: false,
      phasingOrbitalSpaceCombat: 5,
      nonPhasingOrbitalSpaceCombat: 0,
      defenderPdbLevel: 2,
      defenderPdbStatus: "up",
      defenderControlsPdb: true,
      openFleetBattleDeclaredBy: null,
      phasingDeclaresPdbAttack: true,
    },
    varOn,
  );
  assert.equal(branchBPdb.branch, "B_pdb_only");
  assert.equal(branchBPdb.targetKind, "pdb");
  assert.equal(branchBPdb.attackerRole, "insurgent");

  // Standard (VAR-EO-08 off) uses separate interception stacks
  const stdRes = resolveUnifiedOrbitalBattle(
    {
      phasingRole: "insurgent",
      interceptionStackFormed: true,
      allPhasingOrbitalUnitsIntercepted: false,
      phasingHasOffensiveOrbitalUnit: true,
      nonPhasingHasOffensiveOrbitalUnit: true,
      phasingOrbitalSpaceCombat: 6,
      nonPhasingOrbitalSpaceCombat: 4,
      defenderPdbLevel: 2,
      defenderPdbStatus: "up",
      defenderControlsPdb: true,
    },
    std,
  );
  assert.equal(stdRes.mode, "separate_interception_stacks");
  assert.equal(stdRes.useUnifiedOrbitalBattle, false);
  assert.equal(stdRes.pdbAidsDefender, false);
});

test("VAR-EO-09: alternateHomeworldPropagation allows homeworld substitution when Domino grants 2 distinct planet shifts", () => {
  const std = resolvedWith("province");
  const varOn = resolvedWith("province", { alternateHomeworldPropagation: true });

  const eligibleInput = {
    populationId: "pop_a",
    homeworldPlanetId: "planet_home",
    eligibleDistinctPlanetIds: ["planet_col_1", "planet_col_2"],
    grantedShiftCountForPopulation: 2,
  };

  // Standard: substitution disallowed
  const stdRes = evaluateHomeworldSubstitution(eligibleInput, std);
  assert.equal(stdRes.substitutionAllowed, false);
  assert.equal(stdRes.reason, "variant_inactive");

  // VAR-EO-09 with 2 distinct shifts -> allowed
  const varRes = evaluateHomeworldSubstitution(eligibleInput, varOn);
  assert.equal(varRes.substitutionAllowed, true);
  assert.equal(varRes.consumesDistinctPlanetShifts, 2);
  assert.deepEqual(varRes.homeworldSubstitution, {
    populationId: "pop_a",
    homeworldPlanetId: "planet_home",
  });

  // Only 1 distinct shift granted -> disallowed
  const onlyOne = evaluateHomeworldSubstitution(
    { ...eligibleInput, grantedShiftCountForPopulation: 1 },
    varOn,
  );
  assert.equal(onlyOne.substitutionAllowed, false);
  assert.equal(onlyOne.reason, "requires_two_distinct_planet_shifts");

  // Capital homeworld immune -> disallowed
  const immuneHome = evaluateHomeworldSubstitution(
    { ...eligibleInput, homeworldIsProvincialCapital: true },
    varOn,
  );
  assert.equal(immuneHome.substitutionAllowed, false);
  assert.equal(immuneHome.reason, "homeworld_immune_or_inactive");
});

test("VAR-EO-10: expandedSovereignActivationAndPolitics allows any control state, Unrest Rebellion, F2 Stop Rebellion Domino, and all-summoned ±2 Diplomacy", () => {
  const std = resolvedWith("province");
  const varOn = resolvedWith("province", { expandedSovereignActivationAndPolitics: true });

  // Insurgent summon on Unrest (-2) hegemony_controlled: barred in standard, triggers Rebellion + F2 Start Rebellion Domino in VAR-EO-10
  const unrestInput = {
    summoningRole: "insurgent" as const,
    planetControlState: "hegemony_controlled" as const,
    planetLoyalty: -2 as const,
    sovereignAlreadyActive: false,
    summonOutcome: "succeeded" as const,
  };
  const stdUnrest = evaluateSovereignActivationAndPolitics(unrestInput, std);
  assert.equal(stdUnrest.activationEligible, false);
  assert.equal(stdUnrest.triggersRebellion, false);

  const varUnrest = evaluateSovereignActivationAndPolitics(unrestInput, varOn);
  assert.equal(varUnrest.activationEligible, true);
  assert.equal(varUnrest.resultingControlState, "rebellion");
  assert.equal(varUnrest.triggersRebellion, true);
  assert.equal(varUnrest.triggersF2StartRebellionDomino, true);
  assert.equal(varUnrest.diplomacyModifierForController, 2);
  assert.equal(varUnrest.diplomacyModifierForOpponent, -2);
  assert.equal(varUnrest.alwaysDetectedForAssassination, true);
  assert.equal(varUnrest.unsearchableWhenAlone, true);
  assert.equal(varUnrest.exposedToPostEliminationSquadAttack, true);
  assert.equal(varUnrest.permanentlyRemovedOnCapture, true);

  // Aborted summon under VAR-EO-10 NEVER triggers Rebellion (ERR-09)
  const abortedUnrest = evaluateSovereignActivationAndPolitics(
    { ...unrestInput, summonOutcome: "aborted" },
    varOn,
  );
  assert.equal(abortedUnrest.triggersRebellion, false);
  assert.equal(abortedUnrest.triggersF2StartRebellionDomino, false);

  // Hegemony summon on rebellion / insurgent_controlled flips directly to rebellion_stopped + reconciles inactive loyalty + F2 Stop Rebellion Domino
  const hegOnReb = evaluateSovereignActivationAndPolitics(
    {
      summoningRole: "hegemony",
      planetControlState: "insurgent_controlled",
      planetLoyalty: -2,
      sovereignAlreadyActive: false,
      summonOutcome: "succeeded",
    },
    varOn,
  );
  assert.equal(hegOnReb.activationEligible, true);
  assert.equal(hegOnReb.resultingControlState, "rebellion_stopped");
  assert.equal(hegOnReb.reconcilesInactiveLoyalty, true);
  assert.equal(hegOnReb.triggersF2StopRebellionDomino, true);
  assert.equal(hegOnReb.diplomacyModifierForController, 2);
  assert.equal(hegOnReb.diplomacyModifierForOpponent, -2);

  // Removed/captured sovereign grants 0 Diplomacy modifier
  const removed = evaluateSovereignActivationAndPolitics(
    { ...hegOnReb, summoningRole: "hegemony", planetControlState: "hegemony_controlled", planetLoyalty: 0, sovereignAlreadyActive: true, sovereignRemovedOrCaptured: true },
    varOn,
  );
  assert.equal(removed.diplomacyModifierForController, 0);
  assert.equal(removed.diplomacyModifierForOpponent, 0);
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

test("VAR-EO-12: distributedMilitiaRecruitment is Galactic-only and allows multi-environ placement for RP", () => {
  // Province rejects VAR-EO-12 as inapplicable
  const provRejected = resolvedWith("province", { distributedMilitiaRecruitment: true });
  assert.equal(provRejected.valid, false);
  assert.equal(provRejected.active["VAR-EO-12"], false);

  const std = resolvedWith("galactic");
  const varOn = resolvedWith("galactic", { distributedMilitiaRecruitment: true });
  assert.equal(varOn.valid, true);
  assert.equal(varOn.active["VAR-EO-12"], true);

  const multiInput = {
    economySource: "galactic_rp" as const,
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

  const overCap = evaluateDistributedMilitiaRecruitment(
    { ...multiInput, maxPerEnviron: 1 },
    varOn,
  );
  assert.equal(overCap.allowed, false);
  assert.equal(overCap.reason, "exceeds_per_environ_cap");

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

  const endDraw = evaluateGraduatedEndgame({ ...midMatch, gameTurn: 20 }, varOn);
  assert.equal(endDraw.gameEnded, true);
  assert.equal(endDraw.winner, "draw");
  assert.equal(endDraw.ladderTier, "draw");

  const disabledHq = resolvedWith("galactic", {}, { hqMode: "disabled" });
  const hqDisabledEndgame = evaluateGraduatedEndgame(
    { ...midMatch, allInsurgentOperativesNeutralized: false },
    disabledHq,
  );
  assert.equal(hqDisabledEndgame.gameEnded, false);
  assert.equal(hqDisabledEndgame.permittedPublicInferenceBEnabled, false);

  assert.equal(classifyGraduatedVpLadder(32).tier, "decisive_insurgent");
  assert.equal(classifyGraduatedVpLadder(26).tier, "substantive_insurgent");
  assert.equal(classifyGraduatedVpLadder(21).tier, "marginal_insurgent");
  assert.equal(classifyGraduatedVpLadder(16).tier, "draw");
  assert.equal(classifyGraduatedVpLadder(11).tier, "marginal_hegemony");
  assert.equal(classifyGraduatedVpLadder(6).tier, "substantive_hegemony");
  assert.equal(classifyGraduatedVpLadder(2).tier, "decisive_hegemony");
});
