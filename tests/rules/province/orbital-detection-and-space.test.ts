import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { StarSystemDef } from "../../../engine/core/campaign.js";
import {
  allocateSpaceLosses,
  applyDriftRecovery,
  applyIntraSystemSpaceMove,
  buildHyperjumpProfile,
  buildOrbitalDetectionProfile,
  buildRakingFireProfile,
  buildSpaceCombatProfile,
  commitOrbitalInterception,
  findShortestSpaceRoute,
  getLegalDriftRecoverySystems,
  loadGroundUnitsOntoCarrier,
  reorganizeOrbitUnits,
  resolveFleetDetachAttack,
  resolveHyperjumpRoll,
  resolveOrbitalDetectionRoll,
  resolveRakingFireRoll,
  resolveSpaceCombatRound,
  transferCharacterInSpace,
  unloadGroundUnitsFromCarrier,
  validateDeclareSpaceBattle,
  type SpaceOperativeLink,
  type SpaceUnitState,
} from "../../../engine/rules/province/index.js";

function makeSpaceUnit(overrides: Partial<SpaceUnitState> = {}): SpaceUnitState {
  return {
    unitId: "ship_01",
    templateId: "cruiser",
    role: "hegemony",
    systemId: "sys_alpha",
    planetId: "planet_a",
    spaceCombat: 4,
    environCombat: 0,
    navigationRating: 3,
    transportCapacity: 2,
    loadedGroundUnitIds: [],
    canInterceptInOrbit: true,
    canRakeFire: true,
    isIntercepting: false,
    interceptionConsumedThisTurn: false,
    interceptionGroupId: null,
    driftState: "none",
    driftedFromSystemId: null,
    movedThisPhase: false,
    attackedPdbThisTurn: false,
    damaged: false,
    ...overrides,
  };
}

describe("Province Orbital Detection Boundary Suite (ERR-05)", () => {
  const MANDATORY_BOUNDARIES = [0, 2, 3, 4, 5, 7, 8, 10, 11, 12, 13] as const;

  it("verifies Level 0 up, down/absent, scanner -1, doubly suppressed, and L1-2 up across mandatory boundaries 0,2,3,4,5,7,8,10,11,12,13", () => {
    // 1. Operational Level 0 PDB `up`: downgrades Dd/E to D; +1 leftward shift per complete 3 (2->3 first shift)
    const expectedL0UpShift: Readonly<Record<number, number>> = {
      0: 0, 2: 0, 3: 1, 4: 1, 5: 1, 7: 2, 8: 2, 10: 3, 11: 3, 12: 4, 13: 4,
    };
    for (const str of MANDATORY_BOUNDARIES) {
      const profile = buildOrbitalDetectionProfile({
        maneuver: 3,
        pilotNavigation: 3,
        pdbLevel: 0,
        pdbStatus: "up",
        alreadyDetected: false,
        orbitalUnits: str > 0 ? [{ unitId: "u1", spaceCombat: str, isIntercepting: false }] : [],
      });
      assert.equal(profile.posture, "pdb_level_0_up");
      assert.equal(profile.skipped, false);
      assert.equal(profile.level0Downgrade, true);
      assert.equal(profile.orbitalShiftLeft, expectedL0UpShift[str], `L0 up shift mismatch at strength ${str}`);
    }

    // 2. `down` or absent PDB: requires 5 for L0 detection; +1 shift per additional 3 (5/8/11; 7 = +0)
    for (const str of MANDATORY_BOUNDARIES) {
      const profile = buildOrbitalDetectionProfile({
        maneuver: 3,
        pilotNavigation: 3,
        pdbLevel: 0,
        pdbStatus: "down",
        alreadyDetected: false,
        orbitalUnits: str > 0 ? [{ unitId: "u1", spaceCombat: str, isIntercepting: false }] : [],
      });
      assert.equal(profile.posture, "pdb_down_or_absent");
      if (str < 5) {
        assert.equal(profile.skipped, true, `down PDB should skip at strength ${str}`);
        assert.equal(profile.consumesRng, false);
      } else {
        assert.equal(profile.skipped, false, `down PDB should detect at strength ${str}`);
        const expectedShift = Math.floor((str - 5) / 3);
        assert.equal(profile.orbitalShiftLeft, expectedShift, `down PDB shift mismatch at ${str}`);
      }
    }
    // Explicit spot checks: 7 -> +0 shift, 8 -> +1 shift, 11 -> +2 shift
    assert.equal(
      buildOrbitalDetectionProfile({
        maneuver: 3, pilotNavigation: 3, pdbLevel: null, pdbStatus: "absent", alreadyDetected: false,
        orbitalUnits: [{ unitId: "u1", spaceCombat: 7, isIntercepting: false }],
      }).orbitalShiftLeft,
      0,
    );
    assert.equal(
      buildOrbitalDetectionProfile({
        maneuver: 3, pilotNavigation: 3, pdbLevel: null, pdbStatus: "absent", alreadyDetected: false,
        orbitalUnits: [{ unitId: "u1", spaceCombat: 8, isIntercepting: false }],
      }).orbitalShiftLeft,
      1,
    );

    // 3. Scanner -1 on Level 0 `up` -> effectively `down` (5 needed)
    const scannerL0Up4 = buildOrbitalDetectionProfile({
      maneuver: 3, pilotNavigation: 3, pdbLevel: 0, pdbStatus: "up", alreadyDetected: false,
      scannerPdbShift: -1,
      orbitalUnits: [{ unitId: "u1", spaceCombat: 4, isIntercepting: false }],
    });
    assert.equal(scannerL0Up4.posture, "pdb_down_or_absent");
    assert.equal(scannerL0Up4.skipped, true);

    const scannerL0Up5 = buildOrbitalDetectionProfile({
      maneuver: 3, pilotNavigation: 3, pdbLevel: 0, pdbStatus: "up", alreadyDetected: false,
      scannerPdbShift: -1,
      orbitalUnits: [{ unitId: "u1", spaceCombat: 5, isIntercepting: false }],
    });
    assert.equal(scannerL0Up5.posture, "pdb_down_or_absent");
    assert.equal(scannerL0Up5.skipped, false);
    assert.equal(scannerL0Up5.orbitalShiftLeft, 0);

    // 4. Scanner -1 on Level 0 `down` -> doubly suppressed (10 needed, 12 -> +0 shift, 13 -> +1 shift)
    for (const str of MANDATORY_BOUNDARIES) {
      const profile = buildOrbitalDetectionProfile({
        maneuver: 3, pilotNavigation: 3, pdbLevel: 0, pdbStatus: "down", alreadyDetected: false,
        scannerPdbShift: -1,
        orbitalUnits: str > 0 ? [{ unitId: "u1", spaceCombat: str, isIntercepting: false }] : [],
      });
      assert.equal(profile.posture, "doubly_suppressed");
      if (str < 10) {
        assert.equal(profile.skipped, true, `doubly suppressed should skip at ${str}`);
      } else {
        assert.equal(profile.skipped, false, `doubly suppressed should detect at ${str}`);
        assert.equal(profile.orbitalShiftLeft, Math.floor((str - 10) / 3));
      }
    }
    assert.equal(
      buildOrbitalDetectionProfile({
        maneuver: 3, pilotNavigation: 3, pdbLevel: 0, pdbStatus: "down", alreadyDetected: false,
        scannerPdbShift: -1,
        orbitalUnits: [{ unitId: "u1", spaceCombat: 12, isIntercepting: false }],
      }).orbitalShiftLeft,
      0,
    );
    assert.equal(
      buildOrbitalDetectionProfile({
        maneuver: 3, pilotNavigation: 3, pdbLevel: 0, pdbStatus: "down", alreadyDetected: false,
        scannerPdbShift: -1,
        orbitalUnits: [{ unitId: "u1", spaceCombat: 13, isIntercepting: false }],
      }).orbitalShiftLeft,
      1,
    );

    // 5. Operational Level 1-2 PDB `up` retains exceptional Dd/E outcomes; Level 0 downgrades them to D
    const l2Up = buildOrbitalDetectionProfile({
      maneuver: 0, pilotNavigation: 1, pdbLevel: 2, pdbStatus: "up", alreadyDetected: false,
      orbitalUnits: [],
    });
    const l2Roll = resolveOrbitalDetectionRoll(l2Up, 6);
    assert.equal(l2Roll.outcome, "E");

    const l0Up = buildOrbitalDetectionProfile({
      maneuver: 0, pilotNavigation: 1, pdbLevel: 0, pdbStatus: "up", alreadyDetected: false,
      orbitalUnits: [],
    });
    const l0Roll = resolveOrbitalDetectionRoll(l0Up, 6);
    assert.equal(l0Roll.rawCell?.outcome, "E");
    assert.equal(l0Roll.outcome, "D");

    // 6. Intercepting units are STRICTLY excluded from orbital detection strength
    const exclProfile = buildOrbitalDetectionProfile({
      maneuver: 3, pilotNavigation: 3, pdbLevel: 0, pdbStatus: "down", alreadyDetected: false,
      orbitalUnits: [
        { unitId: "u_int", spaceCombat: 10, isIntercepting: true },
        { unitId: "u_norm", spaceCombat: 4, isIntercepting: false },
      ],
    });
    assert.equal(exclProfile.eligibleOrbitalStrength, 4);
    assert.equal(exclProfile.excludedInterceptorStrength, 10);
    assert.equal(exclProfile.skipped, true);
  });
});

describe("Province Hyperjump, Drift, Interception, Space Combat, Carriers & ERR-04", () => {
  const systems: readonly StarSystemDef[] = [
    {
      id: "sys_alpha",
      name: "Alpha",
      spaceRoutes: [
        { toSystemId: "sys_beta", jumpDistance: 2, hazardModifier: 1 }, // weight 3
        { toSystemId: "sys_gamma", jumpDistance: 1, hazardModifier: 0 }, // weight 1
      ],
      planets: [
        { id: "planet_a", name: "Planet A", earlyStart: 0, lateStart: 0, defaultPdbLevel: 1, environs: [] },
        { id: "planet_b", name: "Planet B", earlyStart: 0, lateStart: 0, defaultPdbLevel: 0, environs: [] },
      ],
    },
    {
      id: "sys_gamma",
      name: "Gamma",
      spaceRoutes: [
        { toSystemId: "sys_beta", jumpDistance: 1, hazardModifier: 0 }, // total via gamma = 2
      ],
      planets: [],
    },
    {
      id: "sys_beta",
      name: "Beta",
      spaceRoutes: [],
      planets: [
        { id: "planet_c", name: "Planet C", earlyStart: 0, lateStart: 0, defaultPdbLevel: 1, environs: [] },
      ],
    },
  ];

  it("computes weighted shortest hyperjump route and resolves minor/deep drift + compulsory recovery", () => {
    const route = findShortestSpaceRoute(systems, "sys_alpha", "sys_beta");
    assert.equal(route.reachable, true);
    assert.deepEqual(route.path, ["sys_alpha", "sys_gamma", "sys_beta"]);
    assert.equal(route.totalDifficulty, 2);

    const profile = buildHyperjumpProfile({
      stackNavigationRatings: [2, 4],
      routeDifficulty: route.totalDifficulty,
    });
    assert.equal(profile.minStackNavigation, 2);
    assert.equal(resolveHyperjumpRoll(profile, 1).outcome, "arrived");
    assert.equal(resolveHyperjumpRoll(profile, 4).outcome, "minor_drift");
    assert.equal(resolveHyperjumpRoll(profile, 6).outcome, "deep_drift");

    // Drifting unit cannot execute space.move before compulsory recovery
    const minorUnit = makeSpaceUnit({ driftState: "minor_drift", driftedFromSystemId: "sys_alpha" });
    assert.equal(applyIntraSystemSpaceMove(minorUnit, "planet_b", systems).ok, false);
    assert.deepEqual(getLegalDriftRecoverySystems(systems, "minor_drift", "sys_alpha"), [
      "sys_alpha",
      "sys_beta",
      "sys_gamma",
    ]);

    // Intra-system orbital move rejects planets in another system and allows same-system planets
    const alphaUnit = makeSpaceUnit({ systemId: "sys_alpha", planetId: "planet_a", driftState: "none" });
    const crossSysMove = applyIntraSystemSpaceMove(alphaUnit, "planet_c", systems);
    assert.equal(crossSysMove.ok, false);
    if (!crossSysMove.ok) {
      assert.equal(crossSysMove.code, "DESTINATION_NOT_IN_CURRENT_SYSTEM");
    }
    const sameSysMove = applyIntraSystemSpaceMove(alphaUnit, "planet_b", systems);
    assert.equal(sameSysMove.ok, true);
    if (sameSysMove.ok) {
      assert.equal(sameSysMove.unit.planetId, "planet_b");
      assert.equal(sameSysMove.unit.movedThisPhase, true);
    }

    // Deep drift restricts recovery strictly to origin system
    const deepUnit = makeSpaceUnit({ driftState: "deep_drift", driftedFromSystemId: "sys_alpha" });
    assert.deepEqual(getLegalDriftRecoverySystems(systems, "deep_drift", "sys_alpha"), ["sys_alpha"]);
    assert.equal(applyDriftRecovery(deepUnit, "sys_beta", null, systems).ok, false);
    const samePhaseDrift = applyDriftRecovery(
      makeSpaceUnit({ driftState: "minor_drift", driftedFromSystemId: "sys_alpha", movedThisPhase: true }),
      "sys_beta",
      null,
      systems,
    );
    assert.equal(samePhaseDrift.ok, false);
    if (!samePhaseDrift.ok) {
      assert.equal(samePhaseDrift.code, "DRIFT_RECOVERY_NEXT_TURN_ONLY");
    }
    const badPlanetDrift = applyDriftRecovery(deepUnit, "sys_alpha", "planet_c", systems);
    assert.equal(badPlanetDrift.ok, false);
    if (!badPlanetDrift.ok) {
      assert.equal(badPlanetDrift.code, "ILLEGAL_DRIFT_RECOVERY_PLANET");
    }
    const recovered = applyDriftRecovery(deepUnit, "sys_alpha", "planet_a", systems);
    assert.equal(recovered.ok, true);
    if (recovered.ok) {
      assert.equal(recovered.unit.driftState, "none");
    }
  });

  it("enforces interception rules, space combat ordering, carrier cargo loss, raking fire, and ERR-04 transfer", () => {
    const u1 = makeSpaceUnit({ unitId: "h1", spaceCombat: 4, loadedGroundUnitIds: ["g1", "g2"] });
    const u2 = makeSpaceUnit({ unitId: "h2", spaceCombat: 3 });
    const allUnits = { h1: u1, h2: u2 };

    // Stationary interception rejected when flag is false
    const statDisabled = commitOrbitalInterception({
      kind: "stationary",
      allowStationaryOrbitalInterception: false,
      planetId: "planet_a",
      stackUnitIds: ["h1"],
      allUnits,
      newInterceptionGroupId: "grp_1",
    });
    assert.equal(statDisabled.ok, false);

    // Voluntary reinforcement of active interception stack rejected
    const noReinforce = commitOrbitalInterception({
      kind: "entry_exit",
      allowStationaryOrbitalInterception: true,
      planetId: "planet_a",
      stackUnitIds: ["h2"],
      allUnits,
      existingActiveInterceptionGroupId: "grp_1",
      newInterceptionGroupId: "grp_2",
    });
    assert.equal(noReinforce.ok, false);

    // Duplicate unit IDs in interception commitment are rejected so strength cannot be double-counted
    const dupIntercept = commitOrbitalInterception({
      kind: "entry_exit",
      allowStationaryOrbitalInterception: true,
      planetId: "planet_a",
      stackUnitIds: ["h1", "h1"],
      allUnits,
      newInterceptionGroupId: "grp_dup",
    });
    assert.equal(dupIntercept.ok, false);
    if (!dupIntercept.ok) {
      assert.equal(dupIntercept.code, "DUPLICATE_UNIT_ID");
    }

    // Whole-stack entry/exit interception succeeds and consumes interceptors for turn
    const committed = commitOrbitalInterception({
      kind: "entry_exit",
      allowStationaryOrbitalInterception: true,
      planetId: "planet_a",
      stackUnitIds: ["h1", "h2"],
      allUnits,
      newInterceptionGroupId: "grp_1",
    });
    assert.equal(committed.ok, true);
    if (committed.ok) {
      assert.equal(committed.updatedUnits.every((u) => u.isIntercepting && u.interceptionConsumedThisTurn), true);
      const reorged = reorganizeOrbitUnits(committed.updatedUnits);
      assert.equal(reorged.every((u) => !u.isIntercepting && !u.interceptionConsumedThisTurn), true);
    }

    // Space combat ordering: blocked while mandatory intercepted battles pending or after PDB attack
    assert.equal(
      validateDeclareSpaceBattle({
        pendingMandatoryInterceptedBattles: 1,
        attackerUnits: [u1],
        defenderUnits: [u2],
      }).ok,
      false,
    );
    assert.equal(
      validateDeclareSpaceBattle({
        pendingMandatoryInterceptedBattles: 0,
        attackerUnits: [makeSpaceUnit({ attackedPdbThisTurn: true })],
        defenderUnits: [u2],
      }).ok,
      false,
    );

    // Space combat + carrier destruction destroys loaded ground units
    const scProfile = buildSpaceCombatProfile({
      attackerUnits: [u1],
      defenderUnits: [u2],
      attackerSpaceLeadership: 2,
      defenderSpaceLeadership: 1,
    });
    const scRound = resolveSpaceCombatRound(scProfile, 6, 1);
    assert.ok(scRound.defenderLossBudget > 0);
    const alloc = allocateSpaceLosses({
      availableUnits: [u1, u2],
      selectedUnitIds: ["h1"],
      lossBudget: 4,
    });
    assert.equal(alloc.ok, true);
    if (alloc.ok) {
      assert.deepEqual(alloc.destroyedCargoUnitIds, ["g1", "g2"]);
    }

    // Global optimal whole-unit loss allocation: strengths [4, 3, 3] with budget 6 requires [3, 3] (=6), rejecting [4] (=4)
    const s4 = makeSpaceUnit({ unitId: "s4", spaceCombat: 4 });
    const s3a = makeSpaceUnit({ unitId: "s3a", spaceCombat: 3 });
    const s3b = makeSpaceUnit({ unitId: "s3b", spaceCombat: 3 });
    const suboptimalAlloc = allocateSpaceLosses({
      availableUnits: [s4, s3a, s3b],
      selectedUnitIds: ["s4"],
      lossBudget: 6,
    });
    assert.equal(suboptimalAlloc.ok, false);
    if (!suboptimalAlloc.ok) {
      assert.equal(suboptimalAlloc.code, "INCOMPLETE_LOSS_ALLOCATION");
    }
    const optimalAlloc = allocateSpaceLosses({
      availableUnits: [s4, s3a, s3b],
      selectedUnitIds: ["s3a", "s3b"],
      lossBudget: 6,
    });
    assert.equal(optimalAlloc.ok, true);
    if (optimalAlloc.ok) {
      assert.equal(optimalAlloc.spentStrength, 6);
    }

    // One-sided raking fire & fleet detachment attack
    const rake = resolveRakingFireRoll(buildRakingFireProfile(6, 3), 5);
    assert.equal(rake.firerLossBudget, 0);
    assert.equal(rake.survivorsContinueMovement, true);
    const detach = resolveFleetDetachAttack({
      detachmentStrength: 4,
      transportShields: 2,
      withdrawRequested: false,
      die: 4,
    });
    assert.equal(detach.outcome, "destroyed");
    assert.equal(detach.roundsResolved, 1);

    // Carrier load/unload capacity & duplicate unit ID enforcement
    const carrier = makeSpaceUnit({ transportCapacity: 2, loadedGroundUnitIds: [] });
    const dupLoad = loadGroundUnitsOntoCarrier(carrier, ["g1", "g1"]);
    assert.equal(dupLoad.ok, false);
    if (!dupLoad.ok) {
      assert.equal(dupLoad.code, "DUPLICATE_UNIT_ID");
    }
    assert.equal(loadGroundUnitsOntoCarrier(carrier, ["g1", "g2", "g3"]).ok, false);
    const loaded = loadGroundUnitsOntoCarrier(carrier, ["g1"]);
    assert.equal(loaded.ok, true);
    if (loaded.ok) {
      const dupUnload = unloadGroundUnitsFromCarrier(loaded.carrier, ["g1", "g1"]);
      assert.equal(dupUnload.ok, false);
      if (!dupUnload.ok) {
        assert.equal(dupUnload.code, "DUPLICATE_UNIT_ID");
      }
      const unloaded = unloadGroundUnitsFromCarrier(loaded.carrier, ["g1"]);
      assert.equal(unloaded.ok, true);
    }

    // ERR-04: Space character transfer only to units stacked with at start of turn
    const op: SpaceOperativeLink = {
      operativeId: "op_1",
      role: "insurgent",
      startOfTurnMilitaryUnitIds: ["h1"],
      currentMilitaryUnitId: "h1",
      spaceLeadership: 2,
      groundLeadership: 1,
      navigation: 2,
      intelligence: 2,
      diplomacy: 2,
      eliteOfficer: false,
      homePlanetIds: [],
      royalAffiliationIds: [],
    };
    assert.equal(transferCharacterInSpace(op, "h1").ok, true);
    const err04 = transferCharacterInSpace(op, "h2");
    assert.equal(err04.ok, false);
    if (!err04.ok) {
      assert.equal(err04.code, "ERR04_NOT_STACKED_AT_TURN_START");
    }
  });
});
