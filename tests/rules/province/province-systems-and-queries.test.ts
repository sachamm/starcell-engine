import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createInitialHqState, destroyHqTier2 } from "../../../engine/rules/hq/index.js";
import {
  advanceProvinceClock,
  buildDeterminedAssaultProfile,
  computeHomeworldRoyaltyBonus,
  createInitialProvinceClock,
  deployProvinceReinforcement,
  evaluateDominoCascade,
  evaluateVictoryConditionAst,
  evaluateProvincePredicate,
  recurringProvinceFp,
  type VictorySnapshot,
  expireUnspentForcePoints,
  getProvincePhaseRailLabels,
  isSovereignEligibleForPreActivationAssassination,
  purchaseProvinceUnits,
  removeSovereignOnCapture,
  resolveDeterminedAssaultRoll,
  resolveEndOfHegemonyCheckpoint,
  resolveOrbitalLandingBlockade,
  resolveOrbitalPrisonerRescue,
  resolvePossessionRepair,
  resolveSummonSovereign,
  TIER2_DECISION_CATALOG,
  TIER2_DECISION_KINDS,
  validateDeterminedAssault,
  validateTier2DecisionRole,
  type ProvinceState,
  type SovereignRuntimeState,
} from "../../../engine/rules/province/index.js";
import {
  binomialAtLeastK,
  hypergeometricAtLeastK,
  canRecruitSubstitute,
  previewDeterminedAssault,
  previewDominoCascade,
  previewHqDisclosure,
  previewHqRelocation,
  previewHqSweep,
  previewHyperjump,
  previewOrbitalInterception,
  previewOrbitalLanding,
  previewRakingFire,
  previewRepairCheck,
  previewSpaceCombat,
  TIER2_QUERY_NAMES,
} from "../../../engine/rules/queries/province-queries.js";

describe("Province FSM, Landings, Determined Assault, Economy, Domino, Sovereigns, Repair & 11 Pure Queries", () => {
  it("advances Province FSM with static HQ Transit Init rail label and strict checkpoint order", () => {
    const rail = getProvincePhaseRailLabels("relocatable_extension", 1, true);
    assert.ok(rail.some((r) => r.label === "HQ Transit Init"));
    const statIdx = rail.findIndex((r) => r.phase === "stationary_interception");
    const scIdx = rail.findIndex((r) => r.phase === "space_combat");
    assert.ok(statIdx >= 0 && scIdx > statIdx);

    let clock = createInitialProvinceClock();
    const seen: string[] = [clock.phase];
    for (let i = 0; i < 45; i++) {
      clock = advanceProvinceClock(clock, {
        hqMode: "relocatable_extension",
        allowStationaryOrbitalInterception: true,
      });
      seen.push(clock.phase);
      if (clock.gameTurn === 2 && clock.phase === "reinforcements_and_fp") break;
    }
    assert.ok(seen.includes("setup_hq_select"));
    assert.ok(seen.includes("hq_transit_init"));
    assert.ok(seen.includes("control_checkpoint_recheck"));
    assert.ok(seen.includes("control_checkpoint_victory"));
    assert.ok(seen.includes("control_checkpoint_cooldown"));
    assert.equal(clock.playerTurnOrdinal, 3);
  });

  it("enforces 1-for-1 mover-selected landing blockade and Determined Assault constraints & doubled losses", () => {
    const blockade = resolveOrbitalLandingBlockade({
      planetId: "p1",
      targetEnvironId: "e1",
      landingUnitIds: ["u1", "u2", "u3"],
      opposingOrbitalBlockerCount: 2,
      landingPriorityOrder: ["u2", "u1", "u3"],
    });
    assert.equal(blockade.ok, true);
    if (blockade.ok) {
      assert.deepEqual(blockade.blockedUnitIds, ["u1", "u3"]);
      assert.deepEqual(blockade.landedUnitIds, ["u2"]);
    }

    // Determined Assault rejections: defender cannot declare, PDB excluded, unit strength < 3 rejected
    assert.equal(
      validateDeterminedAssault({
        declarerRole: "hegemony",
        attackerRole: "insurgent",
        attackingUnits: [{ unitId: "u1", environCombat: 3 }],
        targetIsPdb: false,
      }).ok,
      false,
    );
    assert.equal(
      validateDeterminedAssault({
        declarerRole: "insurgent",
        attackerRole: "insurgent",
        attackingUnits: [{ unitId: "u1", environCombat: 4 }],
        targetIsPdb: true,
      }).ok,
      false,
    );
    assert.equal(
      validateDeterminedAssault({
        declarerRole: "insurgent",
        attackerRole: "insurgent",
        attackingUnits: [
          { unitId: "u1", environCombat: 4 },
          { unitId: "u2", environCombat: 2 },
        ],
        targetIsPdb: false,
      }).ok,
      false,
    );

    // Valid Determined Assault: +2 favorable column shift and DOUBLED losses for BOTH sides
    assert.equal(
      validateDeterminedAssault({
        declarerRole: "insurgent",
        attackerRole: "insurgent",
        attackingUnits: [
          { unitId: "u1", environCombat: 3 },
          { unitId: "u2", environCombat: 3 },
        ],
        targetIsPdb: false,
      }).ok,
      true,
    );
    const daProfile = buildDeterminedAssaultProfile({
      attackerRole: "insurgent",
      attackerStrength: 6,
      defenderStrength: 6,
      attackerLeaderRating: 0,
      defenderLeaderRating: 0,
      insurgentMatchesEnvironType: false,
      environActionSection: "urban",
      hegemonyHasLeader: true,
      isRebellionCombat: false,
      insurgentHasLeader: true,
    });
    assert.equal(daProfile.baseColumnKey, "1-1");
    assert.equal(daProfile.finalColumnKey, "1-3");
    const daRes = resolveDeterminedAssaultRoll(daProfile, 3, 2);
    assert.equal(daRes.doubledAttackerLoss, daRes.rawAttackerLoss * 2);
    assert.equal(daRes.doubledDefenderLoss, daRes.rawDefenderLoss * 2);
    assert.ok(daRes.doubledAttackerLoss > 0 && daRes.doubledDefenderLoss === 0);
  });

  it("enforces Province FP expiry and Tier 2 HQ destruction deployment boundary", () => {
    const state: ProvinceState = {
      clock: createInitialProvinceClock(),
      hqMode: "relocatable_extension",
      allowStationaryOrbitalInterception: false,
      hq: destroyHqTier2(
        createInitialHqState({ mode: "relocatable_extension", tier: "province", startingPrivateBalance: 6 }),
      ),
      planets: {
        p1: {
          planetId: "p1",
          systemId: "s1",
          provinceId: "prov_1",
          loyalty: 0,
          controlState: "hegemony_controlled",
          pdbLevel: 1,
          pdbStatus: "up",
          pdbTemporarilySuppressed: false,
          isProvincialCapital: false,
          starFaringPopulations: [],
          orbitalRescueUsedThisPhase: false,
          sovereignId: null,
        },
        p_other_sys: {
          planetId: "p_other_sys",
          systemId: "s2",
          provinceId: "prov_1",
          loyalty: 0,
          controlState: "hegemony_controlled",
          pdbLevel: 1,
          pdbStatus: "up",
          pdbTemporarilySuppressed: false,
          isProvincialCapital: false,
          starFaringPopulations: [],
          orbitalRescueUsedThisPhase: false,
          sovereignId: null,
        },
      },
      spaceUnits: {},
      spaceOperatives: {},
      economy: {
        forcePointsByRole: { insurgent: 10, hegemony: 8 },
        poolRemainingByTemplate: { inf_1: 5 },
        pendingOffMapReinforcements: [
          { id: "r_too_many", role: "insurgent", unitTemplateId: "inf_1", count: 6, elite: false, entrySystemId: "s1" },
          { id: "r_valid", role: "insurgent", unitTemplateId: "inf_1", count: 2, elite: false, entrySystemId: "s1" },
        ],
      },
      sovereigns: {},
    };

    // Reinforcement deployment enforces configured entrySystemId and remaining force-pool limits atomically
    const wrongEntrySys = deployProvinceReinforcement(state, {
      reinforcementId: "r_valid",
      role: "insurgent",
      targetPlanetId: "p_other_sys",
    });
    assert.equal(wrongEntrySys.ok, false);
    if (!wrongEntrySys.ok) {
      assert.equal(wrongEntrySys.code, "ENTRY_SYSTEM_MISMATCH");
    }
    const exhaustedReinf = deployProvinceReinforcement(state, {
      reinforcementId: "r_too_many",
      role: "insurgent",
      targetPlanetId: "p1",
    });
    assert.equal(exhaustedReinf.ok, false);
    if (!exhaustedReinf.ok) {
      assert.equal(exhaustedReinf.code, "FORCE_POOL_EXHAUSTED");
    }
    const validReinf = deployProvinceReinforcement(state, {
      reinforcementId: "r_valid",
      role: "insurgent",
      targetPlanetId: "p1",
    });
    assert.equal(validReinf.ok, true);
    if (validReinf.ok) {
      assert.equal(validReinf.deployedCount, 2);
      assert.equal(validReinf.economy.poolRemainingByTemplate["inf_1"], 3);
    }

    // HQ-origin deployment barred after permanent HQ destruction
    assert.equal(
      purchaseProvinceUnits(state, {
        role: "insurgent",
        unitTemplateId: "inf_1",
        count: 1,
        unitForcePointCost: 2,
        deploymentSource: "hq_origin",
        unitTemplate: { id: "inf_1", role: "insurgent", category: "militia", forcePointCost: 2 },
      }).ok,
      false,
    );
    // Non-HQ purchase & local uprising militia preserved
    assert.equal(
      purchaseProvinceUnits(state, {
        role: "insurgent",
        unitTemplateId: "inf_1",
        count: 1,
        unitForcePointCost: 2,
        deploymentSource: "non_hq_purchase",
        unitTemplate: { id: "inf_1", role: "insurgent", category: "militia", forcePointCost: 2 },
      }).ok,
      true,
    );
    assert.equal(
      purchaseProvinceUnits(state, {
        role: "insurgent",
        unitTemplateId: "inf_1",
        count: 1,
        unitForcePointCost: 2,
        deploymentSource: "uprising_militia",
        unitTemplate: { id: "inf_1", role: "insurgent", category: "militia", forcePointCost: 2 },
      }).ok,
      true,
    );

    const expired = expireUnspentForcePoints(state.economy);
    assert.deepEqual(expired.expiredByRole, { insurgent: 10, hegemony: 8 });
    assert.deepEqual(expired.economy.forcePointsByRole, { insurgent: 0, hegemony: 0 });

    // End-of-Hegemony checkpoint expires BOTH public and private Province FP before victory eval & on returned HQ
    let victoryPrivateBalance = -1;
    const cp = resolveEndOfHegemonyCheckpoint(state, {
      hqCheckpoint: { destinationSite: null, rollArrivalOutcome: () => ({ kind: "undetected" }) },
      evaluateVictory: (s) => {
        victoryPrivateBalance = s.hq.insurgentPrivateBalance;
        return s.economy.forcePointsByRole.insurgent;
      },
    });
    assert.equal(cp.victoryResult, 0);
    assert.equal(victoryPrivateBalance, 0);
    assert.equal(cp.state.hq.insurgentPrivateBalance, 0);
  });

  it("evaluates 3-family star-faring domino propagation with homeworld, capital, deduplication & secondary cascade rules", () => {
    const context = {
      planets: [
        { planetId: "p_source", loyalty: 0 as const, controlState: "hegemony_controlled" as const, isProvincialCapital: false, starFaringPopulations: ["pop_a", "pop_b"] },
        { planetId: "p_colony", loyalty: -1 as const, controlState: "hegemony_controlled" as const, isProvincialCapital: false, starFaringPopulations: ["pop_a", "pop_b"] },
        { planetId: "p_homeworld", loyalty: 1 as const, controlState: "hegemony_controlled" as const, isProvincialCapital: false, starFaringPopulations: ["pop_a"] },
        { planetId: "p_capital", loyalty: 1 as const, controlState: "hegemony_controlled" as const, isProvincialCapital: true, starFaringPopulations: ["pop_a"] },
      ],
      populationHomeworlds: { pop_a: ["p_homeworld"] },
    };

    // Family 1: Diplomacy/Coup shift < 2 does NOT trigger
    const noTrig = evaluateDominoCascade(
      { family: "diplomacy_or_coup_shift_gte_2", sourcePlanetId: "p_source", direction: "toward_insurgent", shiftMagnitude: 1 },
      context,
    );
    assert.equal(noTrig.triggered, false);

    // Family 1: Diplomacy/Coup shift >= 2 triggers; deduplicates multi-pop p_colony to 1 shift; protects homeworld & capital
    const fam1 = evaluateDominoCascade(
      { family: "diplomacy_or_coup_shift_gte_2", sourcePlanetId: "p_source", direction: "toward_insurgent", shiftMagnitude: 2 },
      context,
    );
    assert.equal(fam1.triggered, true);
    assert.equal(fam1.shifts.length, 1);
    assert.equal(fam1.shifts[0]?.targetPlanetId, "p_colony");
    assert.equal(fam1.shifts[0]?.afterLoyalty, -2);
    assert.equal(fam1.delayedSecondaryTriggers.length, 0);
    assert.ok(fam1.skipped.some((s) => s.planetId === "p_homeworld" && s.reason === "population_homeworld_exception"));
    assert.ok(fam1.skipped.some((s) => s.planetId === "p_capital" && s.reason === "provincial_capital_protected"));

    // Queued delayed secondary trigger executes cleanly against updated state (wave 2)
    const secondaryContext = {
      planets: [
        { planetId: "p_source", loyalty: 0 as const, controlState: "hegemony_controlled" as const, isProvincialCapital: false, starFaringPopulations: ["pop_a"] },
        { planetId: "p_colony", loyalty: -2 as const, controlState: "hegemony_controlled" as const, isProvincialCapital: false, starFaringPopulations: ["pop_a", "pop_b"] },
        { planetId: "p_peer_b", loyalty: 0 as const, controlState: "hegemony_controlled" as const, isProvincialCapital: false, starFaringPopulations: ["pop_b"] },
      ],
      populationHomeworlds: { pop_a: ["p_source"] },
    };
    const conversion = evaluateDominoCascade({
      family: "insurgent_control_acquired", sourcePlanetId: "p_source", direction: "toward_insurgent",
    }, secondaryContext);
    assert.equal(conversion.delayedSecondaryTriggers.length, 1);
    const secondaryRes = evaluateDominoCascade(conversion.delayedSecondaryTriggers[0]!, secondaryContext);
    assert.equal(secondaryRes.triggered, true);
    assert.ok(
      secondaryRes.shifts.some(
        (s) => s.targetPlanetId === "p_peer_b" && s.wave === 2 && s.afterLoyalty === -1,
      ),
    );

    // Family 2 (rebellion start/stop) & Family 3 (Insurgent control acquisition)
    const fam2 = evaluateDominoCascade(
      { family: "rebellion_start_or_stop", sourcePlanetId: "p_source", direction: "toward_hegemony" },
      context,
    );
    assert.equal(fam2.triggered, true);
    assert.equal(fam2.shifts[0]?.afterLoyalty, 0);

    const fam3 = evaluateDominoCascade(
      { family: "insurgent_control_acquired", sourcePlanetId: "p_source", direction: "toward_insurgent" },
      context,
    );
    assert.equal(fam3.triggered, true);
  });

  it("verifies Sovereigns, Homeworlds/Royalty, Possession Repair, and Orbital Prisoner Rescue", () => {
    const sov: SovereignRuntimeState = {
      sovereignId: "sov_1",
      provinceId: "prov_1",
      homePlanetId: "p1",
      activationThreshold: 3,
      alignmentEligibility: ["insurgent"],
      localRecruitmentBonus: 2,
      activeRole: null,
      activated: false,
      capturedOrRemoved: false,
      assassinated: false,
    };
    assert.equal(isSovereignEligibleForPreActivationAssassination(sov), true);
    assert.equal(
      resolveSummonSovereign({
        sovereign: sov,
        role: "hegemony",
        regionalControlledOrRebelliousCount: 3,
        currentHomePlanetLoyalty: 0,
        succeeded: true,
      }).ok,
      false,
    );
    const summoned = resolveSummonSovereign({
      sovereign: sov,
      role: "insurgent",
      regionalControlledOrRebelliousCount: 3,
      currentHomePlanetLoyalty: -1,
      succeeded: true,
    });
    assert.equal(summoned.ok, true);
    if (summoned.ok) {
      assert.equal(summoned.afterLoyalty, -2);
      assert.equal(summoned.triggersRebellion, false);
      assert.equal(summoned.triggersDomino, false);
      assert.equal(removeSovereignOnCapture(summoned.sovereign).capturedOrRemoved, true);
    }

    const hw = computeHomeworldRoyaltyBonus({
      planetId: "p1",
      planetSovereignId: "sov_1",
      homePlanetIds: ["p1", "p2"],
      royalAffiliationIds: ["sov_1"],
      baseLeadership: 1, missionCode: "E",
    });
    assert.equal(hw.missionDrawDelta, 2);
    assert.equal(hw.leadershipBonus, 1);

    // Repair checks: navigation for transport, intelligence for possession, no elite bonus, caps
    const repShip = resolvePossessionRepair({
      isStartOfMissionPhase: true,
      itemId: "tr_1",
      itemKind: "transport",
      damaged: true,
      nonRepairable: false,
      itemAlreadyAttemptedThisPhase: false,
      repairerId: "op_1",
      repairerAttemptsThisPhase: 0,
      repairerNavigation: 3,
      repairerIntelligence: 1,
      repairerIsElite: true,
      die: 4,
    });
    assert.equal(repShip.ok, true);
    if (repShip.ok) {
      assert.equal(repShip.checkStat, "navigation");
      assert.equal(repShip.targetNumber, 3);
      assert.equal(repShip.repaired, false);
    }
    assert.equal(
      resolvePossessionRepair({
        isStartOfMissionPhase: true,
        itemId: "item_1",
        itemKind: "possession",
        damaged: true,
        nonRepairable: true,
        itemAlreadyAttemptedThisPhase: false,
        repairerId: "op_1",
        repairerAttemptsThisPhase: 0,
        repairerNavigation: 2,
        repairerIntelligence: 3,
        repairerIsElite: false,
        die: 1,
      }).ok,
      false,
    );

    // Orbital prisoner rescue: 1/planet/phase cap, bonus_only, failure chain
    const rescueFail = resolveOrbitalPrisonerRescue({
      role: "insurgent",
      planetId: "p1",
      orbitalRescueAlreadyUsedOnPlanetThisPhase: false,
      hasFriendlyPersonalTransport: true,
      pilotOwnsTransport: true,
      pilotNavigation: 3,
      transportDamaged: false,
      passengerCapacity: 3,
      passengerIds: ["op_2"],
      friendlyPrisonerInOrbit: true, maneuver: 3, transportOffense: 1, mishapDie: 5,
      missionSucceeded: false,
    });
    assert.equal(rescueFail.ok, true);
    if (rescueFail.ok) {
      assert.equal(rescueFail.drawMode, "bonus_only");
      assert.equal(rescueFail.bonusDraws, 7);
      assert.equal(rescueFail.mishap, "destroyed_captured");
    }
    assert.equal(
      resolveOrbitalPrisonerRescue({
        role: "insurgent",
        planetId: "p1",
        orbitalRescueAlreadyUsedOnPlanetThisPhase: true,
        hasFriendlyPersonalTransport: true,
        pilotOwnsTransport: true,
        pilotNavigation: 3,
        transportDamaged: false,
        passengerCapacity: 3,
        passengerIds: ["op_2"],
        friendlyPrisonerInOrbit: true, maneuver: 3, transportOffense: 1, mishapDie: 5,
        missionSucceeded: true,
      }).ok,
      false,
    );
  });

  it("exports all 27 Tier 2 DecisionKinds and all 11 Tier 2/M2A pure queries", () => {
    assert.equal(TIER2_DECISION_KINDS.length, 27);
    assert.equal(Object.keys(TIER2_DECISION_CATALOG).length, 27);
    assert.equal(validateTier2DecisionRole("hq.sweep", "hegemony").ok, true);
    assert.equal(validateTier2DecisionRole("hq.sweep", "insurgent").ok, false);
    assert.equal(validateTier2DecisionRole("province.orbitalRescue", "insurgent").ok, true);
    assert.equal(validateTier2DecisionRole("province.orbitalRescue", "hegemony").ok, true);

    assert.equal(TIER2_QUERY_NAMES.length, 11);

    // Verify all 11 pure queries with numerical & parity assertions + pre-review regressions
    const q1 = previewHyperjump({
      systems: [
        { id: "s1", name: "S1", spaceRoutes: [{ toSystemId: "s2", jumpDistance: 2 }], planets: [] },
        { id: "s2", name: "S2", spaceRoutes: [], planets: [] },
      ],
      fromSystemId: "s1",
      toSystemId: "s2",
      stackNavigationRatings: [3],
    });
    assert.equal(q1.kind, "exact");
    if (q1.kind === "exact") {
      assert.deepEqual(q1.value.path, ["s1", "s2"]);
      assert.equal(q1.value.totalDifficulty, 2);
      assert.deepEqual(q1.value.arrivalProbability, { numerator: 1, denominator: 1 });
      assert.deepEqual(q1.value.minorDriftProbability, { numerator: 0, denominator: 1 });
      assert.deepEqual(q1.value.deepDriftProbability, { numerator: 0, denominator: 1 });
    }
    // Pre-review P2 regression: identical unknown endpoints must NOT return an exact preview
    const q1Unknown = previewHyperjump({
      systems: [{ id: "s1", name: "S1", spaceRoutes: [], planets: [] }],
      fromSystemId: "sys_missing",
      toSystemId: "sys_missing",
      stackNavigationRatings: [3],
    });
    assert.equal(q1Unknown.kind, "unknown");

    const q2 = previewOrbitalInterception({
      kind: "entry_exit",
      allowStationaryOrbitalInterception: true,
      eligibleInterceptorUnitIds: ["u1"],
      totalInterceptorStrength: 4,
      targetStackStrength: 4,
      alreadyActiveInterceptionStack: false,
    });
    assert.equal(q2.kind, "exact");
    if (q2.kind === "exact") {
      assert.equal(q2.value.legal, true);
      assert.equal(q2.value.excludesFromOrbitalDetection, true);
    }

    const q3 = previewSpaceCombat({
      attackerSpaceStrength: 6,
      defenderSpaceStrength: 3,
      attackerSpaceLeadership: 2,
      defenderSpaceLeadership: 1,
    });
    assert.equal(q3.kind, "exact");
    if (q3.kind === "exact") {
      assert.equal(q3.value.baseColumnKey, "2-1");
      assert.equal(q3.value.finalColumnKey, "3-1");
      assert.deepEqual(q3.value.attackerLossRange, [0, 3]);
      assert.deepEqual(q3.value.defenderLossRange, [2, 5]);
    }

    const q4 = previewRakingFire({ pdbLevel: 1, targetStrength: 2 });
    assert.equal(q4.kind, "exact");
    if (q4.kind === "exact") {
      assert.equal(q4.value.finalColumnKey, "2-1");
      assert.deepEqual(q4.value.firerLossRange, [0, 0]);
      assert.deepEqual(q4.value.targetLossRange, [1, 4]);
    }

    const q5 = previewOrbitalLanding({ landingUnitIds: ["g1", "g2", "g3"], opposingOrbitalBlockerCount: 1 });
    assert.equal(q5.kind, "exact");
    if (q5.kind === "exact") {
      assert.equal(q5.value.totalLandingUnits, 3);
      assert.equal(q5.value.requiredBlockedCount, 1);
      assert.equal(q5.value.guaranteedLandedCount, 2);
    }
    // Pre-review P3 regression: duplicate landing IDs rejected
    assert.equal(
      previewOrbitalLanding({ landingUnitIds: ["g1", "g1"], opposingOrbitalBlockerCount: 1 }).kind,
      "unknown",
    );

    const q6 = previewDeterminedAssault({
      declarerRole: "insurgent",
      attackerRole: "insurgent",
      attackingUnitStrengths: [3, 4],
      defenderStrength: 4,
      targetIsPdb: false,
    });
    assert.equal(q6.kind, "exact");
    if (q6.kind === "exact") {
      assert.equal(q6.value.eligible, true);
      assert.equal(q6.value.baseColumnKey, "1-1");
      assert.equal(q6.value.finalColumnKey, "1-3");
      assert.deepEqual(q6.value.doubledAttackerLossRange, [6, 10]);
      assert.deepEqual(q6.value.doubledDefenderLossRange, [0, 4]);
    }

    const q7 = previewDominoCascade({
      family: "insurgent_control_acquired",
      sourcePlanetId: "p1",
      direction: "toward_insurgent",
      planets: [
        { planetId: "p1", loyalty: -2, controlState: "insurgent_controlled", isProvincialCapital: false, starFaringPopulations: ["pop1"] },
        { planetId: "p2", loyalty: 0, controlState: "hegemony_controlled", isProvincialCapital: false, starFaringPopulations: ["pop1"] },
      ],
      populationHomeworlds: {},
    });
    assert.equal(q7.kind, "exact");
    if (q7.kind === "exact") {
      assert.equal(q7.value.triggered, true);
      assert.equal(q7.value.affectedPlanets.length, 1);
      assert.equal(q7.value.affectedPlanets[0]?.afterLoyalty, -1);
    }

    const q8 = previewRepairCheck({
      itemKind: "possession",
      damaged: true,
      nonRepairable: false,
      repairerNavigation: 1,
      repairerIntelligence: 3,
      repairerIsElite: true,
    });
    assert.equal(q8.kind, "exact");
    if (q8.kind === "exact") {
      assert.equal(q8.value.checkStat, "intelligence");
      assert.equal(q8.value.targetNumber, 3);
      assert.deepEqual(q8.value.successProbability, { numerator: 1, denominator: 2 });
    }

    const q9 = previewHqRelocation({
      viewerRole: "insurgent",
      hqMode: "relocatable_extension",
      tier: "province",
      hqDestroyed: false,
      alreadyInTransit: false,
      isStartOfInsurgentCharacterMovement: true,
      cooldownRemainingPlayerTurns: 0,
      insurgentPrivateBalance: 4,
      destinationEligible: true,
      hasEligibleOwnerTransport: true,
    });
    assert.equal(q9.kind, "exact");
    if (q9.kind === "exact") {
      assert.equal(q9.value.eligible, true);
      assert.equal(q9.value.cost, 2);
      assert.equal(q9.value.cooldownOnSuccessPlayerTurns, 4);
      assert.equal(q9.value.cooldownOnInterruptPlayerTurns, 2);
    }

    const q9Override = previewHqRelocation({
      viewerRole: "insurgent",
      hqMode: "relocatable_extension",
      tier: "province",
      hqDestroyed: false,
      alreadyInTransit: false,
      isStartOfInsurgentCharacterMovement: true,
      cooldownRemainingPlayerTurns: 0,
      insurgentPrivateBalance: 4,
      destinationEligible: true,
      hasEligibleOwnerTransport: true,
      hqRelocationCooldownPlayerTurns: 6,
      hqRelocationInterruptionCooldownPlayerTurns: 3,
    });
    assert.equal(q9Override.kind, "exact");
    if (q9Override.kind === "exact") {
      assert.equal(q9Override.value.cooldownOnSuccessPlayerTurns, 6);
      assert.equal(q9Override.value.cooldownOnInterruptPlayerTurns, 3);
      assert.equal(q9Override.value.breakdown.terms[0]?.delta, 6);
      assert.equal(q9Override.value.breakdown.terms[1]?.delta, 3);
    }
    // Hegemony never gets Insurgent's private HQ relocation preview
    assert.equal(
      previewHqRelocation({
        viewerRole: "hegemony",
        hqMode: "relocatable_extension",
        tier: "province",
        hqDestroyed: false,
        alreadyInTransit: false,
        isStartOfInsurgentCharacterMovement: true,
        cooldownRemainingPlayerTurns: 0,
        insurgentPrivateBalance: 4,
        destinationEligible: true,
        hasEligibleOwnerTransport: true,
      }).kind,
      "unknown",
    );

    const q10 = previewHqDisclosure({
      viewerRole: "insurgent",
      hqMode: "relocatable_extension",
      wasPreviouslyRevealed: true,
      departureOutcome: { kind: "undetected" },
      arrivalOutcome: { kind: "undetected" },
      kind: "relocation",
      courierOutcome: "undamaged",
      destinationRecheckPassed: true,
    });
    assert.equal(q10.kind, "exact");
    if (q10.kind === "exact") {
      assert.equal(q10.value.silentClearBeforeVictory, true);
      assert.equal(q10.value.resultingHqRevealed, false);
    }

    const q11 = previewHqSweep({
      environId: "env_1",
      isPubliclyHqEligible: true,
      environHidingCapacity: 3,
      environSearchModifier: 1,
      rawSearchStrength: 9,
      mode: "military",
    });
    assert.equal(q11.kind, "exact");
    if (q11.kind === "exact") {
      assert.equal(q11.value.effectiveHiding, 5);
      assert.equal(q11.value.effectiveSearchValue, 10);
    }
  });
});

describe("Province victory, income and exact odds", () => {
  const snapshot: VictorySnapshot = {
    clock: { ...createInitialProvinceClock(), phase: "control_checkpoint_victory", gameTurn: 2, turnSlot: 2 },
    planets: ["p1", "p2", "p3"].map(planetId => ({
      planetId, actualController: "insurgent", loyalty: -2, controlState: "insurgent_controlled",
    })),
    units: ["on_map", "in_orbit", "in_drift", "loaded_cargo", "in_transit", "withheld",
      "off_map_reserve", "pool", "eliminated"].map(status => ({ role: "insurgent", status })),
    operatives: [],
  };

  it("executes instant_insurgent_all_planets only when the entire active map is held", () => {
    const id = "instant_insurgent_all_planets";
    const ast = {
      instantPredicates: [{ id, winner: "insurgent", evaluationWindow: "immediate",
        condition: { kind: "all_planets_controlled", role: "insurgent" } }],
      terminalPrecedence: [id],
    } as const;
    const outcome = evaluateVictoryConditionAst(snapshot, ast, "immediate");
    assert.equal(outcome?.winningPredicateId, id);
    assert.equal(outcome?.winner, "insurgent");
    assert.equal(evaluateVictoryConditionAst({ ...snapshot, planets: [] }, ast, "immediate"), null);
    assert.equal(evaluateVictoryConditionAst({ ...snapshot, planets: [
      ...snapshot.planets, { ...snapshot.planets[0]!, planetId: "p4", actualController: "neither" },
    ] }, ast, "immediate"), null);
    assert.ok(evaluateProvincePredicate(snapshot, { kind: "active_military_unit_count", role: "insurgent", op: "eq", count: 7 }));
    assert.equal(evaluateProvincePredicate(snapshot, {
      kind: "multi_named_planets_plus_others_controlled", role: "insurgent", planetIds: ["p1", "p2"], otherCount: 2,
    }), false);
  });

  it("preserves signed cancellation and respects precedence and the deadline", () => {
    const ast = {
      instantPredicates: [{ id: "other", evaluationWindow: "end_of_hegemony_player_turn", winner: "hegemony",
        condition: { kind: "any_planet_controlled", role: "insurgent" } }],
      terminalPrecedence: ["deadline", "other"],
      endOfGameScoring: {
        id: "deadline", evaluationWindow: "end_of_game_turn", turnDeadline: 2, tieBreaker: "hegemony",
        deadlineScoreThreshold: { role: "insurgent", minScore: 2 },
        schedules: [Number.MAX_SAFE_INTEGER, 2, -Number.MAX_SAFE_INTEGER].map(weight => ({
          scoringRole: "insurgent", metric: "named_planet_subset_controlled",
          subject: { kind: "named_planet_ids", planetIds: ["p1"] }, weight,
        } as const)),
      },
    } as const;
    assert.equal(evaluateVictoryConditionAst(snapshot, ast, "immediate"), null);
    assert.equal(evaluateVictoryConditionAst(snapshot, ast, "end_of_game_turn")?.finalVp.insurgent, 2);
    assert.equal(evaluateVictoryConditionAst(snapshot, ast, "end_of_game_turn")?.winner, "insurgent");
    assert.equal(evaluateVictoryConditionAst({ ...snapshot, clock: { ...snapshot.clock, gameTurn: 1 } },
      ast, "end_of_game_turn")?.winner, "hegemony");
  });

  it("computes exact reduced odds including oversized 36-row tails", () => {
    const odds = binomialAtLeastK(11, 5, 1);
    assert.equal(odds.exactNumerator, "106213226945862305");
    assert.equal(odds.exactDenominator, "131621703842267136");
    assert.deepEqual(hypergeometricAtLeastK(4, 2, 2, 1), { numerator: 5, denominator: 6 });
  });

  it("uses system quotas without a star-faring population and protects central seats", () => {
    const planets = ["a", "b", "c", "d"].map(planetId => ({
      planetId, systemId: "s", isCentralSeat: planetId === "d", loyalty: 0 as const,
      controlState: "hegemony_controlled" as const, isProvincialCapital: false, starFaringPopulations: [],
    }));
    const context = { planets, populationHomeworlds: {} };
    const trigger = { sourcePlanetId: "a", direction: "toward_insurgent" } as const;
    assert.equal(evaluateDominoCascade({ ...trigger, family: "diplomacy_or_coup_shift_gte_2", shiftMagnitude: 2 }, context).shifts.length, 1);
    assert.deepEqual(evaluateDominoCascade({ ...trigger, family: "rebellion_start_or_stop" }, context)
      .shifts.map(x => x.targetPlanetId), ["b", "c"]);
    assert.equal(evaluateDominoCascade({ ...trigger, family: "insurgent_control_acquired" },
      { ...context, selections: [] }).shifts.length, 0);
  });

  it("suppresses destination confirmation for a destroyed courier", () => {
    const disclosure = previewHqDisclosure({ kind: "relocation", viewerRole: "insurgent",
      hqMode: "relocatable_extension", wasPreviouslyRevealed: true, destinationRecheckPassed: true,
      departureOutcome: { kind: "undetected" }, arrivalOutcome: { kind: "destroyed" }, courierOutcome: "destroyed_at_arrival" });
    assert.equal(disclosure.kind, "exact");
    assert.equal(disclosure.value.emitsArrivalSighting, true);
    assert.equal(disclosure.value.appendsImmutableConfirmation, false);
    assert.equal(disclosure.value.resultingHqRevealed, true);
    assert.equal(disclosure.value.silentClearBeforeVictory, false);
  });

  it("uses the omitted-burst fallback and counts prisoners toward living caps", () => {
    assert.equal(recurringProvinceFp({ mode: "scenario_schedule", hegemony: { turn1: 0, perTurnAfterTurn1: 1 },
      insurgent: { turn1: 0, perTurnAfterTurn1: 4, allowedEntrySystemIds: [] } }, "insurgent", 3), 4);
    assert.equal(canRecruitSubstitute({ role: "insurgent", totalEliminated: 1, retiredSubstituteCount: 0,
      operatives: [{ role: "insurgent", lane: "prisoner" }], caps: { maxTotalOperatives: 1, maxConcurrentSubstitutes: 1 } }), false);
  });
});
