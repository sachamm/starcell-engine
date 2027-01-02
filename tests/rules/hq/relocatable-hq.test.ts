import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildLegalHqRelocations,
  buildLegalHqSweeps,
  computeHqEffectiveHiding,
  createInitialHqState,
  decrementHqCooldown,
  destroyHqTier2,
  handleHqInitiateRelocation,
  HQ_DECISION_KINDS,
  initiateHqRelocation,
  interruptHqRelocation,
  projectHqStateForRole,
  resolveEndOfHegemonyTurnCheckpoint,
  resolveHqSweep,
  sampleAutomaticHostExclusions,
  selectSetupHq,
  validateHqRelocationInit,
  type HqSiteCandidate,
} from "../../../engine/rules/hq/index.js";
import { createWs3aTestHarness } from "../politics/test-fixture.js";
import { createRngV2, type SeededRngV2State } from "../../../engine/core/rng-v2.js";
import type { GameState, UnitState } from "../../../engine/core/state.js";
import type { HandlerServices } from "../../../engine/rules/contracts.js";
import type { ProvinceBoard } from "../../../engine/rules/province/types.js";
import { DETECTION_COLUMNS } from "../../../engine/rules/queries/tables/detection.js";
import { HIDING_ROWS, SEARCH_COLUMNS } from "../../../engine/rules/queries/tables/search.js";
import { handleProvinceHqTransitFrame as run, getHqCooldownConfig, latchProvinceCourierInterruption,
  packOrbitalDependants, sampleRoutedHqExclusions, resolveProvinceHqOrigin, rolloverHqFacts,
  createTransportSighting, HQ_IMMUTABLE_FACT_CAP } from "../../../engine/rules/hq/index.js";

function makeSite(overrides: Partial<HqSiteCandidate> = {}): HqSiteCandidate {
  return {
    environId: "env_a1",
    planetId: "planet_a",
    systemId: "sys_alpha",
    hqForbiddenSystem: false,
    isPopulationHomeworld: false,
    hasActiveSecret: false,
    isHqEligible: true,
    occupiedByHegemonyMilitary: false,
    previouslySwept: false,
    hidingCapacity: 3,
    searchModifier: 0,
    ...overrides,
  };
}

describe("Shared Hidden HQ Subsystem (relocatable_extension)", () => {
  it("enforces setup eligibility exclusions (forbidden system, homeworld, active secret)", () => {
    const base = createInitialHqState({ mode: "relocatable_extension", tier: "province" });

    assert.equal(selectSetupHq(base, makeSite({ hqForbiddenSystem: true })).ok, false);
    assert.equal(selectSetupHq(base, makeSite({ isPopulationHomeworld: true })).ok, false);
    assert.equal(selectSetupHq(base, makeSite({ hasActiveSecret: true })).ok, false);
    assert.equal(selectSetupHq(base, makeSite({ isHqEligible: false })).ok, false);
    assert.equal(selectSetupHq(base, makeSite({ occupiedByHegemonyMilitary: true })).ok, false);

    const ok = selectSetupHq(base, makeSite({ environId: "env_a1", planetId: "planet_a" }));
    assert.equal(ok.ok, true);
    if (ok.ok) {
      assert.equal(ok.state.locationEnvironId, "env_a1");
      assert.equal(ok.state.hqRevealed, false);
    }
  });

  it("enforces relocation timing, private non-refundable cost (2 FP T2 / 4 RP T3), prior sweeps allowed, and pilot/transport rules", () => {
    const origin = makeSite({ environId: "env_origin", planetId: "planet_origin" });
    const destSwept = makeSite({
      environId: "env_dest",
      planetId: "planet_dest",
      previouslySwept: true,
      occupiedByHegemonyMilitary: false,
    });
    const destOccupied = makeSite({
      environId: "env_occ",
      planetId: "planet_occ",
      occupiedByHegemonyMilitary: true,
    });

    const placedT2 = selectSetupHq(
      createInitialHqState({ mode: "relocatable_extension", tier: "province", startingPrivateBalance: 3 }),
      origin,
    );
    assert.equal(placedT2.ok, true);
    if (!placedT2.ok) return;

    // Wrong timing rejected
    const wrongTiming = initiateHqRelocation(placedT2.state, {
      destination: destSwept,
      transportId: "tr_01",
      pilotId: "op_01",
      pilotNavigation: 2,
      pilotOwnsTransport: true,
      transportDamaged: false,
      currentTurn: 1,
      currentPlayerTurnOrdinal: 1,
      isStartOfInsurgentCharacterMovement: false,
      departureOutcome: { kind: "undetected" },
    });
    assert.equal(wrongTiming.ok, false);

    // Occupied by Hegemony military rejected
    const occRes = initiateHqRelocation(placedT2.state, {
      destination: destOccupied,
      transportId: "tr_01",
      pilotId: "op_01",
      pilotNavigation: 2,
      pilotOwnsTransport: true,
      transportDamaged: false,
      currentTurn: 1,
      currentPlayerTurnOrdinal: 1,
      isStartOfInsurgentCharacterMovement: true,
      departureOutcome: { kind: "undetected" },
    });
    assert.equal(occRes.ok, false);

    // Pilot nav < 1 rejected
    const lowNav = initiateHqRelocation(placedT2.state, {
      destination: destSwept,
      transportId: "tr_01",
      pilotId: "op_01",
      pilotNavigation: 0,
      pilotOwnsTransport: true,
      transportDamaged: false,
      currentTurn: 1,
      currentPlayerTurnOrdinal: 1,
      isStartOfInsurgentCharacterMovement: true,
      departureOutcome: { kind: "undetected" },
    });
    assert.equal(lowNav.ok, false);

    // Previously swept destination IS eligible; debits 2 FP privately
    const okT2 = initiateHqRelocation(placedT2.state, {
      destination: destSwept,
      transportId: "tr_01",
      pilotId: "op_01",
      pilotNavigation: 1,
      pilotOwnsTransport: true,
      transportDamaged: false,
      currentTurn: 1,
      currentPlayerTurnOrdinal: 1,
      isStartOfInsurgentCharacterMovement: true,
      departureOutcome: { kind: "undetected" },
    });
    assert.equal(okT2.ok, true);
    if (okT2.ok) {
      assert.equal(okT2.costDebited, 2);
      assert.equal(okT2.state.insurgentPrivateBalance, 1);
      assert.equal(okT2.state.cooldownRemainingPlayerTurns, 4);
      assert.equal(okT2.state.nextEligiblePlayerTurnOrdinal, 5);
      // Physically remains at origin while in transit
      assert.equal(okT2.state.locationEnvironId, "env_origin");
      assert.equal(okT2.state.inTransit?.destinationEnvironId, "env_dest");
    }

    // Tier 3 Galactic costs 4 RP and sets 8-Player-Turn cooldown
    const placedT3 = selectSetupHq(
      createInitialHqState({ mode: "relocatable_extension", tier: "galactic", startingPrivateBalance: 5 }),
      origin,
    );
    assert.equal(placedT3.ok, true);
    if (!placedT3.ok) return;
    const okT3 = initiateHqRelocation(placedT3.state, {
      destination: destSwept,
      transportId: "tr_01",
      pilotId: "op_01",
      pilotNavigation: 2,
      pilotOwnsTransport: true,
      transportDamaged: false,
      currentTurn: 2,
      currentPlayerTurnOrdinal: 5,
      isStartOfInsurgentCharacterMovement: true,
      departureOutcome: { kind: "undetected" },
    });
    assert.equal(okT3.ok, true);
    if (okT3.ok) {
      assert.equal(okT3.costDebited, 4);
      assert.equal(okT3.state.insurgentPrivateBalance, 1);
      assert.equal(okT3.state.cooldownRemainingPlayerTurns, 8);
      assert.equal(okT3.state.nextEligiblePlayerTurnOrdinal, 13);
    }
  });

  it("verifies all 8 cells of the 2x4 detected relocation matrix and strict recheck -> victory -> decrement order", () => {
    const origin = makeSite({ environId: "env_orig", planetId: "planet_orig" });
    const dest = makeSite({ environId: "env_dest", planetId: "planet_dest" });

    const cases: readonly {
      readonly wasRevealed: boolean;
      readonly dep: boolean;
      readonly arr: boolean;
      readonly expectRevealed: boolean;
      readonly expectSilentClear: boolean;
      readonly expectConfirmationFact: boolean;
      readonly expectDepFact: boolean;
      readonly expectArrFact: boolean;
    }[] = [
      // Row 1: Previously Unrevealed (hqRevealed === false)
      { wasRevealed: false, dep: false, arr: false, expectRevealed: false, expectSilentClear: false, expectConfirmationFact: false, expectDepFact: false, expectArrFact: false },
      { wasRevealed: false, dep: true, arr: false, expectRevealed: false, expectSilentClear: false, expectConfirmationFact: false, expectDepFact: true, expectArrFact: false },
      { wasRevealed: false, dep: false, arr: true, expectRevealed: false, expectSilentClear: false, expectConfirmationFact: false, expectDepFact: false, expectArrFact: true },
      { wasRevealed: false, dep: true, arr: true, expectRevealed: false, expectSilentClear: false, expectConfirmationFact: false, expectDepFact: true, expectArrFact: true },
      // Row 2: Previously Revealed (hqRevealed === true)
      { wasRevealed: true, dep: false, arr: false, expectRevealed: false, expectSilentClear: true, expectConfirmationFact: false, expectDepFact: false, expectArrFact: false },
      { wasRevealed: true, dep: true, arr: false, expectRevealed: true, expectSilentClear: false, expectConfirmationFact: true, expectDepFact: true, expectArrFact: false },
      { wasRevealed: true, dep: false, arr: true, expectRevealed: true, expectSilentClear: false, expectConfirmationFact: true, expectDepFact: false, expectArrFact: true },
      { wasRevealed: true, dep: true, arr: true, expectRevealed: true, expectSilentClear: false, expectConfirmationFact: true, expectDepFact: true, expectArrFact: true },
    ];

    for (const c of cases) {
      const placed = selectSetupHq(
        createInitialHqState({ mode: "relocatable_extension", tier: "province", startingPrivateBalance: 4 }),
        origin,
      );
      assert.equal(placed.ok, true);
      if (!placed.ok) continue;

      let state = placed.state;
      if (c.wasRevealed) {
        // Reveal via HQ Sweep first so a prior immutable confirmation fact exists
        const sweep = resolveHqSweep(state, {
          site: origin,
          mode: "character",
          searcherIds: ["op_h1"],
          rawSearchStrength: 23,
          isHegemonyOpposingSearchPhase: true,
          alreadySearchedByGroupInEnviron: false,
          currentTurn: 1,
          currentPlayerTurnOrdinal: 1,
          die: 1,
        });
        assert.equal(sweep.ok, true);
        if (sweep.ok) {
          state = sweep.state;
          assert.equal(state.hqRevealed, true);
        }
      }
      const priorFactCount = state.hegemonyImmutableFacts.length;

      const init = initiateHqRelocation(state, {
        destination: dest,
        transportId: "tr_01",
        pilotId: "op_01",
        pilotNavigation: 2,
        pilotOwnsTransport: true,
        transportDamaged: false,
        currentTurn: 2,
        currentPlayerTurnOrdinal: 3,
        isStartOfInsurgentCharacterMovement: true,
        departureOutcome: { kind: c.dep ? "detected_undamaged" : "undetected" },
      });
      assert.equal(init.ok, true);
      if (!init.ok) continue;

      // End of Insurgent Player Turn decrements cooldown 4 -> 3
      const afterInsurgentEnd = decrementHqCooldown(init.state);
      assert.equal(afterInsurgentEnd.cooldownRemainingPlayerTurns, 3);

      // End of Hegemony Player Turn Control Checkpoint:
      // Must evaluate victory AFTER recheck (seeing new hqRevealed) and BEFORE cooldown decrement (3 -> 2)
      let victoryObservedRevealed: boolean | null = null;
      let victoryObservedCooldown: number | null = null;
      const checkpoint = resolveEndOfHegemonyTurnCheckpoint(afterInsurgentEnd, {
        currentTurn: 2,
        currentPlayerTurnOrdinal: 4,
        destinationSite: dest,
        rollArrivalOutcome: () => ({ kind: c.arr ? "detected_undamaged" : "undetected" }),
        evaluateVictory: (s) => {
          victoryObservedRevealed = s.hqRevealed;
          victoryObservedCooldown = s.cooldownRemainingPlayerTurns;
          return { hqRevealedAtEval: s.hqRevealed };
        },
      });

      assert.deepEqual(checkpoint.stepOrder, ["recheck", "victory", "decrement"]);
      assert.equal(checkpoint.transitStatus, "completed");
      assert.equal(checkpoint.arrivalRollExecuted, true);
      assert.equal(checkpoint.silentClearOccurred, c.expectSilentClear);
      assert.equal(checkpoint.state.locationEnvironId, "env_dest");
      assert.equal(checkpoint.state.hqRevealed, c.expectRevealed);
      assert.equal(victoryObservedRevealed, c.expectRevealed);
      // Cooldown was still 3 during victory eval, then decremented to 2
      assert.equal(victoryObservedCooldown, 3);
      assert.equal(checkpoint.state.cooldownRemainingPlayerTurns, 2);

      // Prior immutable facts are NEVER erased
      assert.ok(checkpoint.state.hegemonyImmutableFacts.length >= priorFactCount);

      const hasDepFact = checkpoint.state.hegemonyImmutableFacts.some(
        (f) => f.kind === "detected_transport_departure" && f.planetId === "planet_orig",
      );
      const hasArrFact = checkpoint.state.hegemonyImmutableFacts.some(
        (f) => f.kind === "detected_transport_arrival" && f.planetId === "planet_dest",
      );
      const hasDestConfirm = checkpoint.state.hegemonyImmutableFacts.some(
        (f) => f.kind === "hq_confirmed" && f.environId === "env_dest",
      );
      assert.equal(hasDepFact, c.expectDepFact);
      assert.equal(hasArrFact, c.expectArrFact);
      assert.equal(hasDestConfirm, c.expectConfirmationFact);
    }
  });

  it("handles failed destination recheck & interruption cooldown without arrival roll or refund", () => {
    const origin = makeSite({ environId: "env_orig", planetId: "planet_orig" });
    const dest = makeSite({ environId: "env_dest", planetId: "planet_dest" });
    const placed = selectSetupHq(
      createInitialHqState({ mode: "relocatable_extension", tier: "province", startingPrivateBalance: 2 }),
      origin,
    );
    assert.equal(placed.ok, true);
    if (!placed.ok) return;

    const init = initiateHqRelocation(placed.state, {
      destination: dest,
      transportId: "tr_01",
      pilotId: "op_01",
      pilotNavigation: 2,
      pilotOwnsTransport: true,
      transportDamaged: false,
      currentTurn: 1,
      currentPlayerTurnOrdinal: 1,
      isStartOfInsurgentCharacterMovement: true,
      departureOutcome: { kind: "undetected" },
    });
    assert.equal(init.ok, true);
    if (!init.ok) return;

    // Destination becomes occupied by Hegemony military before checkpoint
    let arrivalRollCalled = false;
    const occupiedDest = makeSite({
      environId: "env_dest",
      planetId: "planet_dest",
      occupiedByHegemonyMilitary: true,
    });
    const cp = resolveEndOfHegemonyTurnCheckpoint(decrementHqCooldown(init.state), {
      currentTurn: 1,
      currentPlayerTurnOrdinal: 2,
      destinationSite: occupiedDest,
      rollArrivalOutcome: () => {
        arrivalRollCalled = true;
        return { kind: "detected_undamaged" };
      },
    });

    assert.equal(cp.transitStatus, "failed_recheck");
    assert.equal(cp.arrivalRollExecuted, false);
    assert.equal(arrivalRollCalled, false);
    assert.equal(cp.state.locationEnvironId, "env_orig");
    assert.equal(cp.state.insurgentPrivateBalance, 0); // non-refundable
    assert.equal(cp.emittedFacts.length, 0);
    // Interruption cooldown was set to 2, then decremented by 1 at step 3 -> 1
    assert.equal(cp.state.cooldownRemainingPlayerTurns, 1);

    // Direct interruption at origin (T3 Galactic) sets 4-turn cooldown
    const placedT3 = selectSetupHq(
      createInitialHqState({ mode: "relocatable_extension", tier: "galactic", startingPrivateBalance: 4 }),
      origin,
    );
    assert.equal(placedT3.ok, true);
    if (!placedT3.ok) return;
    const initT3 = initiateHqRelocation(placedT3.state, {
      destination: dest,
      transportId: "tr_01",
      pilotId: "op_01",
      pilotNavigation: 2,
      pilotOwnsTransport: true,
      transportDamaged: false,
      currentTurn: 1,
      currentPlayerTurnOrdinal: 1,
      isStartOfInsurgentCharacterMovement: true,
      departureOutcome: { kind: "undetected" },
    });
    assert.equal(initT3.ok, true);
    if (!initT3.ok) return;
    const interrupted = interruptHqRelocation(initT3.state, 2);
    assert.equal(interrupted.inTransit, null);
    assert.equal(interrupted.cooldownRemainingPlayerTurns, 4);
    assert.equal(interrupted.nextEligiblePlayerTurnOrdinal, 6);
  });

  it("enforces zero-oracle HQ Sweep legality, exact EffectiveHiding formula, and uniform negative_hq_search", () => {
    const siteA = makeSite({ environId: "env_a1", planetId: "planet_a", hidingCapacity: 4, searchModifier: 1 });
    const siteB = makeSite({ environId: "env_b1", planetId: "planet_b", hidingCapacity: 4, searchModifier: 1 });
    assert.equal(computeHqEffectiveHiding(4, 2), 6);

    const hqAtA = selectSetupHq(
      createInitialHqState({ mode: "relocatable_extension", tier: "province" }),
      siteA,
    );
    const hqAtB = selectSetupHq(
      createInitialHqState({ mode: "relocatable_extension", tier: "province" }),
      siteB,
    );
    assert.equal(hqAtA.ok && hqAtB.ok, true);
    if (!hqAtA.ok || !hqAtB.ok) return;

    const sweepCtx = {
      sites: [siteA, siteB],
      isHegemonyOpposingSearchPhase: true,
      searchGroupsByEnviron: {
        env_a1: [{ mode: "character" as const, searcherIds: ["op_h1"], rawSearchStrength: 7, alreadySearched: false }],
        env_b1: [{ mode: "military" as const, searcherIds: ["u_h1", "u_h2"], rawSearchStrength: 10, alreadySearched: false }],
      },
      currentTurn: 1,
      currentPlayerTurnOrdinal: 1,
    };

    // Zero legality oracle: legal HQ Sweep sets are bit-identical regardless of where HQ sits
    const legalWhenAtA = buildLegalHqSweeps(hqAtA.state, sweepCtx);
    const legalWhenAtB = buildLegalHqSweeps(hqAtB.state, sweepCtx);
    assert.deepEqual(legalWhenAtA, legalWhenAtB);
    assert.equal(legalWhenAtA.length, 2);

    // Character sweep on empty siteB emits uniform negative_hq_search and auto-detects searcher
    const missOnEmpty = resolveHqSweep(hqAtA.state, {
      site: siteB,
      mode: "character",
      searcherIds: ["op_h1"],
      rawSearchStrength: 10,
      isHegemonyOpposingSearchPhase: true,
      alreadySearchedByGroupInEnviron: false,
      currentTurn: 1,
      currentPlayerTurnOrdinal: 1,
      die: 1,
    });
    assert.equal(missOnEmpty.ok, true);
    if (missOnEmpty.ok) {
      assert.equal(missOnEmpty.effectiveHiding, 6);
      assert.equal(missOnEmpty.effectiveSearchValue, 11);
      assert.equal(missOnEmpty.found, false);
      assert.equal(missOnEmpty.revealedHq, false);
      assert.deepEqual(missOnEmpty.autoDetectedSearcherIds, ["op_h1"]);
      assert.equal(missOnEmpty.emittedFact.kind, "negative_hq_search");
      assert.equal(missOnEmpty.emittedFact.publicSearchStrength, 11);
    }

    // Military sweep on actual HQ siteA reveals all military searchers and reveals HQ on hit
    const hitOnHq = resolveHqSweep(hqAtA.state, {
      site: siteA,
      mode: "military",
      searcherIds: ["u_h1", "u_h2"],
      rawSearchStrength: 10,
      isHegemonyOpposingSearchPhase: true,
      alreadySearchedByGroupInEnviron: false,
      currentTurn: 1,
      currentPlayerTurnOrdinal: 1,
      die: 1,
    });
    assert.equal(hitOnHq.ok, true);
    if (hitOnHq.ok) {
      assert.equal(hitOnHq.found, true);
      assert.equal(hitOnHq.revealedHq, true);
      assert.deepEqual(hitOnHq.revealedMilitaryIds, ["u_h1", "u_h2"]);
      assert.equal(hitOnHq.state.hqRevealed, true);
      assert.equal(hitOnHq.emittedFact.kind, "hq_confirmed");
    }
  });

  it("enforces Tier 2 permanent HQ destruction, role projection isolation, and automatic exclusions", () => {
    const origin = makeSite({ environId: "env_a1", planetId: "planet_a" });
    const dest = makeSite({ environId: "env_b1", planetId: "planet_b" });
    const placed = selectSetupHq(
      createInitialHqState({ mode: "relocatable_extension", tier: "province", startingPrivateBalance: 6 }),
      origin,
    );
    assert.equal(placed.ok, true);
    if (!placed.ok) return;

    const init = initiateHqRelocation(placed.state, {
      destination: dest,
      transportId: "tr_01",
      pilotId: "op_01",
      pilotNavigation: 2,
      pilotOwnsTransport: true,
      transportDamaged: false,
      currentTurn: 1,
      currentPlayerTurnOrdinal: 1,
      isStartOfInsurgentCharacterMovement: true,
      departureOutcome: { kind: "undetected" },
    });
    assert.equal(init.ok, true);
    if (!init.ok) return;

    // Role projection: Hegemony NEVER sees live hqRevealed, location, transit, or private balance
    const hegView = projectHqStateForRole(init.state, "hegemony");
    assert.equal(hegView.role, "hegemony");
    assert.equal(hegView.fixedBaselineDisclosed, null);
    assert.equal("hqRevealed" in hegView, false);
    assert.equal("privateBalance" in hegView, false);
    assert.equal("inTransit" in hegView, false);

    // Automatic host exclusions never exclude the actual HQ planet
    const excl = sampleAutomaticHostExclusions(
      init.state,
      ["planet_a", "planet_b", "planet_c", "planet_d"],
      () => 0,
      { currentTurn: 1, currentPlayerTurnOrdinal: 1, count: 2 },
    );
    assert.equal(excl.newlyExcludedPlanetIds.length, 2);
    assert.equal(excl.newlyExcludedPlanetIds.includes("planet_a"), false);

    // Tier 2 permanent destruction cancels transit and bars HQ-origin FP deployments
    const destroyed = destroyHqTier2(excl.state);
    assert.equal(destroyed.destroyed, true);
    assert.equal(destroyed.hqRevealed, true);
    assert.equal(destroyed.inTransit, null);
    assert.equal(destroyed.hqOriginDeploymentsProhibited, true);
    assert.deepEqual(HQ_DECISION_KINDS, ["hq.setupSelect", "hq.initiateRelocation", "hq.sweep"]);
  });

  it("enforces per-transport destination reachability in enumeration and validation", () => {
    const origin = makeSite({ environId: "env_orig", planetId: "planet_a", systemId: "sys_alpha" });
    const reachableDest = makeSite({ environId: "env_near", planetId: "planet_b", systemId: "sys_beta" });
    const unreachableDest = makeSite({ environId: "env_far", planetId: "planet_c", systemId: "sys_isolated" });
    const placed = selectSetupHq(
      createInitialHqState({ mode: "relocatable_extension", tier: "province", startingPrivateBalance: 4 }),
      origin,
    );
    assert.equal(placed.ok, true);
    if (!placed.ok) return;

    const ctx = {
      sites: [origin, reachableDest, unreachableDest],
      transports: [
        {
          transportId: "tr_01",
          pilotId: "op_01",
          pilotNavigation: 2,
          pilotOwnsTransport: true,
          transportDamaged: false,
          reachableSystemIds: ["sys_alpha", "sys_beta"],
        },
      ],
      currentTurn: 1,
      currentPlayerTurnOrdinal: 1,
      isStartOfInsurgentCharacterMovement: true,
    };

    const legal = buildLegalHqRelocations(placed.state, ctx);
    assert.equal(legal.length, 1);
    assert.equal(legal[0]?.destinationEnvironId, "env_near");

    const rejectedHandler = handleHqInitiateRelocation(
      placed.state,
      { destinationEnvironId: "env_far", transportId: "tr_01", pilotId: "op_01" },
      ctx,
      { kind: "undetected" },
    );
    assert.equal(rejectedHandler.ok, false);
    assert.equal(rejectedHandler.code, "DESTINATION_UNREACHABLE");

    const directErr = validateHqRelocationInit(placed.state, {
      destination: unreachableDest,
      transportId: "tr_01",
      pilotId: "op_01",
      pilotNavigation: 2,
      pilotOwnsTransport: true,
      transportDamaged: false,
      currentTurn: 1,
      currentPlayerTurnOrdinal: 1,
      isStartOfInsurgentCharacterMovement: true,
      departureOutcome: { kind: "undetected" },
      destinationReachableByTransport: false,
    });
    assert.notEqual(directErr, null);
    assert.equal(directErr?.code, "DESTINATION_UNREACHABLE");
  });
});

it("keeps a revealed HQ at origin after departure destruction or a second damage hit", () => {
  const state = { ...createInitialHqState({ mode: "relocatable_extension", tier: "province", startingPrivateBalance: 3 }),
    locationEnvironId: "origin", locationPlanetId: "home", hqRevealed: true };
  const destination = makeSite({ environId: "dest", planetId: "other" });
  const input = { destination, transportId: "tr", pilotId: "pilot", pilotNavigation: 3, pilotOwnsTransport: true,
    transportDamaged: false, currentTurn: 1, currentPlayerTurnOrdinal: 1, isStartOfInsurgentCharacterMovement: true };
  const lost = initiateHqRelocation(state, { ...input, departureOutcome: { kind: "destroyed" } });
  assert.ok(lost.ok);
  assert.equal(lost.state.inTransit, null);
  assert.equal(lost.state.insurgentPrivateBalance, 1);
  assert.equal(lost.state.cooldownRemainingPlayerTurns, 2);
  const damaged = initiateHqRelocation(state, { ...input, departureOutcome: { kind: "detected_damaged" } });
  assert.ok(damaged.ok);
  assert.equal(damaged.state.inTransit?.courierDamagedOnDeparture, true);
  assert.equal(damaged.state.inTransit?.courierAlreadyDetected, true);
  const checkpoint = resolveEndOfHegemonyTurnCheckpoint(damaged.state, {
    currentTurn: 1, currentPlayerTurnOrdinal: 2, destinationSite: destination,
    rollArrivalOutcome: () => ({ kind: "detected_damaged" }),
  });
  assert.equal(checkpoint.transitStatus, "destroyed_at_arrival");
  assert.equal(checkpoint.state.locationEnvironId, "origin");
  assert.equal(checkpoint.state.hqRevealed, true);
  assert.deepEqual(checkpoint.emittedFacts.map(f => f.kind), ["detected_transport_arrival"]);
  assert.equal(checkpoint.emittedFacts[0]?.environId, undefined);
});

const pilotId = "op_ins_pilot", transportId = "tr_ins_sloop", origin = "env_01_wild", target = "env_02_urban";
const agent = "op_heg_cmd", item = "pos_scanner";
const frame = { kind: "province_hq_transit", frameId: "transit" } as const;
const enter = { kind: "enter" } as const;
const boardOf = (s: GameState) => s.board as ProvinceBoard;
const hqOf = (s: GameState) => boardOf(s).province.hq;
const counters = (s: GameState) => (s.rng as SeededRngV2State).hqSubCounters!;
const change = (s: GameState, patch: Partial<ProvinceBoard>): GameState =>
  ({ ...s, board: { ...boardOf(s), ...patch } });
function phase(s: GameState, phase: "opposing_search" | "control_checkpoint_recheck") {
  const province = boardOf(s).province;
  return change(s, { activeTurnPhase: phase, province: { ...province, clock: { ...province.clock,
    phase, ...(phase === "control_checkpoint_recheck" && { playerTurnOrdinal: 2, activeRole: "hegemony" }) } } });
}
function fixture(detection = "U", search: string | number = "Found", nonRepairable = false) {
  const h = createWs3aTestHarness();
  const b = h.state.board!;
  const operatives = { ...b.operatives };
  for (const id of [pilotId, agent, "op_heg_elite"]) operatives[id] = { ...operatives[id]!,
    lane: "mission_stack", environId: origin, detected: false, transportId: id === pilotId ? transportId : null };
  const hq = { ...createInitialHqState({ tier: "province", mode: "relocatable_extension" }),
    locationEnvironId: origin, locationPlanetId: "planet_01" };
  const board = { ...b, activeTurnPhase: "hq_transit_init", units: {}, operatives,
    possessions: { [item]: { id: item, zone: "owned", ownerOperativeId: agent,
      usedThisPhaseCount: {}, declaredInContext: null, confiscatedByRole: null } },
    transports: { [transportId]: { ...b.transports[transportId]!, zone: "on_map", ownerOperativeId: pilotId,
      environId: origin, nonRepairable, damaged: false } },
    province: { hq, hqMode: hq.mode, economy: { forcePointsByRole: { insurgent: 3, hegemony: 2 } },
      clock: { phase: "hq_transit_init", gameTurn: 1, playerTurnOrdinal: 1, activeRole: "insurgent", turnSlot: 1 } },
  } as unknown as ProvinceBoard;
  const state: GameState = { ...h.state, rng: createRngV2(73), board };
  const cells = (cols: readonly string[], value: string) => Object.fromEntries(cols.flatMap(c =>
    [1, 2, 3, 4, 5, 6].map(d => [c + ":" + d, value])));
  const services: HandlerServices = { ...h.services, context: {
    campaign: { ...h.campaign, units: h.campaign.units.map(u => u.id === "u_heg_patrol" ?
      { ...u, unitClass: "specialist_ambush" } : u),
      possessions: { ...h.campaign.possessions, transports: h.campaign.possessions.transports.map(t => ({ ...t, shields: 2 })),
        possessions: h.campaign.possessions.possessions.map(p => ({ ...p, modes: [{
          id: "track", label: "Track", trigger: "on_search_attempt", when: { kind: "environ_type_in", types: ["wild"] },
          durability: { kind: "single_use", returnToDeck: false },
          effects: [{ kind: "modify_stat", stat: "search", delta: 1, appliesTo: "owner", duration: "passive" }],
        }] })) } },
    ruleset: { ...h.ruleset, config: { ...h.ruleset.config, tier: "province", tableOverrides: {
      detection: cells(DETECTION_COLUMNS, detection), operativeBreakOff: { "active:0": 6 },
      operativeCrt: cells(["0"], "0/2"),
      search: Object.fromEntries(HIDING_ROWS.flatMap(row => SEARCH_COLUMNS.map(col => [row + ":" + col, search]))),
    } } },
  } };
  const unit: UnitState = { ...b.units["unit_hegemony_1"]!, id: "force", status: "on_map", role: "hegemony",
    templateId: "u_heg_line", environId: origin, creationOrdinal: 1 };
  return { state, services, unit };
}

function begin(s: GameState, services: HandlerServices, withdraw = false) {
  const prompt = run(s, frame, services, enter);
  assert.equal(prompt.step.kind, "await");
  const result = run(prompt.state, frame, services, { kind: "action", role: "insurgent",
    action: { kind: "hq.initiateRelocation", payload: { relocate: true, destinationPlanetId: "planet_02",
      destinationEnvironId: target, pilotId, transportId, attemptBreakOffOnDeparture: withdraw,
      attemptBreakOffOnArrival: withdraw } } });
  assert.equal(result.step.kind, "complete");
  return result.state;
}
function arrive(s: GameState, services: HandlerServices) {
  const result = run(phase(s, "control_checkpoint_recheck"), frame, services, enter);
  assert.equal(result.step.kind, "complete");
  return result.state;
}
function search(s: GameState, services: HandlerServices, payload: Record<string, unknown>) {
  return run(phase(s, "opposing_search"), frame, services, { kind: "action", role: "hegemony",
    action: { kind: "hq.sweep", payload } });
}
const character = { mode: "character", operativeIds: [agent], environId: origin };
const military = { mode: "military", environId: origin };
const returned = (s: GameState) => s.events?.filter(e => e.kind === "transport.non_repairable_returned_to_deck").length ?? 0;

describe("Province HQ frame", () => {
  for (const code of ["U", "D", "Dd", "E"]) {
    it("resolves departure " + code + " without disclosing a destination", () => {
      const { state, services } = fixture(code);
      const s = begin(state, services);
      const hq = hqOf(s);
      assert.equal(boardOf(s).province.economy.forcePointsByRole.insurgent, 1);
      assert.equal(hq.locationEnvironId, origin);
      assert.equal(hq.hqRevealed, false);
      assert.equal(hq.cooldownRemainingPlayerTurns, code === "E" ? 2 : 4);
      assert.equal(hq.inTransit === null, code === "E");
      assert.equal(hq.hegemonyImmutableFacts.length, Number(code !== "U"));
      assert.ok(!JSON.stringify(projectHqStateForRole(hq, "hegemony")).includes(target));
      assert.deepEqual(counters(s), { courier: 1, sweep: 0, exclusions: 0 });
      assert.equal(s.board!.operatives[pilotId]!.detected, code === "D" || code === "Dd");
      if (code === "U") {
        assert.deepEqual(s.board!.operatives, state.board!.operatives);
        assert.deepEqual(s.board!.transports, state.board!.transports);
      } else if (code === "E") {
        assert.equal(s.board!.operatives[pilotId]!.lane, "eliminated");
        assert.equal(s.board!.transports[transportId]!.zone, "removed");
        assert.equal(counters(arrive(s, services)).courier, 1);
      } else {
        assert.equal(hq.inTransit!.courierDamagedOnDeparture, code === "Dd");
        assert.equal(hq.inTransit!.courierAlreadyDetected, true);
        assert.equal(s.board!.transports[transportId]!.damaged, code === "Dd");
      }
    });
    it("resolves arrival " + code + " before committing the location", () => {
      const { state, services } = fixture();
      const s = arrive(begin(state, services), fixture(code).services);
      assert.equal(hqOf(s).locationEnvironId, code === "E" ? origin : target);
      assert.equal(hqOf(s).inTransit, null);
      assert.equal(hqOf(s).cooldownRemainingPlayerTurns, code === "E" ? 2 : 4);
      assert.equal(counters(s).courier, 2);
      assert.equal(s.board!.operatives[pilotId]!.detected, code === "D" || code === "Dd");
      assert.equal(s.board!.operatives[pilotId]!.environId, code === "E" ? null : origin);
      assert.equal(s.board!.transports[transportId]!.damaged, code === "E" || code === "Dd");
      assert.equal(hqOf(s).hegemonyImmutableFacts[0]?.planetId, code === "U" ? undefined : "planet_02");
    });
  }
  it("escalates live damage, honors repair, and returns only flagged ships once", () => {
    const { state, services } = fixture("Dd", "Found", true);
    const s = begin(state, services);
    const tr = s.board!.transports[transportId]!;
    assert.equal(tr.pendingNonRepairableReturnAtCheckpoint, true);
    const lost = arrive(s, services);
    assert.equal(returned(lost), 0);
    assert.equal(lost.board!.transports[transportId]!.zone, "removed");
    const other = { ...tr, id: "other", pendingNonRepairableReturnAtCheckpoint: false, zone: "in_drift" as const };
    const orbit = { ...other, id: "orbit", zone: "in_orbit" as const };
    const back = arrive(change(s, { transports: { [transportId]: tr, other, orbit } }), fixture().services);
    assert.equal(returned(arrive(back, services)), 1);
    assert.equal(back.board!.transports[transportId]!.zone, "deck");
    assert.equal(back.board!.transports[transportId]!.pendingNonRepairableReturnAtCheckpoint, false);
    assert.equal(back.board!.operatives[pilotId]!.transportId, null);
    assert.deepEqual(back.board!.transports["other"], other);
    assert.deepEqual(back.board!.transports["orbit"], orbit);
    assert.equal(hqOf(back).locationEnvironId, target);
    const repairable = begin(fixture("Dd").state, services);
    const repaired = change(repairable, { transports: { [transportId]: {
      ...repairable.board!.transports[transportId]!, damaged: false } } });
    const completed = arrive(repaired, services);
    assert.equal(hqOf(completed).locationEnvironId, target);
    assert.equal(completed.board!.transports[transportId]!.damaged, true);
  });
  it("latches transfer, drift and deck return even after recovery, ignoring damage and temporary occupation", () => {
    const { state, services, unit } = fixture();
    const s = begin(state, services);
    const tr = s.board!.transports[transportId]!;
    for (const patch of [{ ownerOperativeId: agent }, { zone: "in_drift" }, { zone: "deck" }] as const) {
      const latched = latchProvinceCourierInterruption(change(s, { transports: { [transportId]: { ...tr, ...patch } } }));
      const end = arrive(change(latched, { transports: s.board!.transports }), services);
      assert.equal(counters(end).courier, 1);
      assert.equal(hqOf(end).locationEnvironId, origin);
      assert.equal(hqOf(end).nextEligiblePlayerTurnOrdinal, 4);
      assert.equal(hqOf(end).cooldownRemainingPlayerTurns, 2);
    }
    const occupied = latchProvinceCourierInterruption(change(s, { units: { force: { ...unit, environId: target } },
      transports: { [transportId]: { ...tr, damaged: true } } }));
    assert.equal(counters(arrive(occupied, services)).courier, 1);
    assert.equal(hqOf(arrive(change(occupied, { units: {} }), services)).locationEnvironId, target);
  });
  it("resolves active break-off privately on both legs and destroys on a failed defense", () => {
    const { state, services, unit } = fixture("D*");
    const fleet = { ...unit, status: "in_orbit" as const, environId: null, planetId: "planet_01" };
    const s = change(state, { units: { force: fleet, second: { ...fleet, id: "second", planetId: "planet_02" } } });
    const end = arrive(begin(s, services, true), services);
    assert.equal(counters(end).courier, 4);
    assert.equal(hqOf(end).locationEnvironId, target);
    assert.equal(begin(s, services).board!.transports[transportId]!.zone, "removed");
  });

  it("keeps sweep and exclusion dice independent of a silent courier", () => {
    const { state, services } = fixture("U", 3);
    const results = [state, begin(state, services)].map(s => {
      const next = search(s, services, character).state;
      assert.equal(counters(next).sweep, 1);
      const sampled = sampleRoutedHqExclusions(hqOf(next), next.rng, ["a", "b", "c"],
        { currentTurn: 1, currentPlayerTurnOrdinal: 1 });
      assert.equal((sampled.rng as SeededRngV2State).hqSubCounters!.exclusions, 2);
      return sampled.state.hegemonyImmutableFacts;
    });
    assert.deepEqual(results[0], results[1]);
  });
  it("activates the declared search bonus once, spreads detection and interrupts on success", () => {
    const { state, services } = fixture();
    const s = begin(state, services);
    const end = search(s, services, { ...character, declaredItemIds: [item] }).state;
    assert.equal(hqOf(end).hegemonyImmutableFacts[0]?.publicSearchStrength, 3);
    assert.equal(hqOf(end).inTransit, null);
    assert.equal(hqOf(end).hqRevealed, true);
    assert.equal(hqOf(end).destroyed, false);
    assert.equal(end.board!.operatives["op_heg_elite"]!.detected, true);
    assert.equal(end.board!.possessions[item]!.zone, "removed");
    assert.equal(counters(arrive(end, services)).courier, 1);
    assert.equal(counters(end).sweep, 0);
    assert.equal(search(end, services, character).step.kind, "fault");
    assert.equal(search(s, services, { ...character, operativeIds: [agent, agent] }).step.kind, "fault");
    const pass = search(s, services, { pass: true }).state;
    assert.equal(pass.board!.possessions[item]!.zone, "owned");
    assert.equal(pass.board!.hqSearchGroupsUsedThisPhase, undefined);
    assert.equal(search(pass, services, character).step.kind, "fault");
  });
  it("applies military strength, grants and destruction only with a successful undefended sweep", () => {
    const { state, services, unit } = fixture();
    const spec = { ...unit, templateId: "u_heg_patrol", id: "special", creationOrdinal: 2 };
    for (const [units, value] of [[{ force: unit, special: spec }, 3],
      [{ special: spec, two: { ...spec, id: "two", creationOrdinal: 3 } }, 2]] as const) {
      const s = change(state, { units });
      assert.equal(search(s, services, { ...military, declaredItemIds: [item] }).step.kind, "fault");
      const end = search(s, services, military).state;
      assert.equal(hqOf(end).hegemonyImmutableFacts[0]?.publicSearchStrength, value);
      assert.ok(end.events?.some(e => e.kind === "military.hq_sweep_strength_revealed"));
      assert.equal(end.revealGrants?.length, 0);
      assert.equal(hqOf(end).destroyed, true);
      const miss = search(s, fixture("U", "-").services, military).state;
      assert.equal(hqOf(miss).hegemonyImmutableFacts[0]?.kind, "negative_hq_search");
      assert.equal(hqOf(miss).destroyed, false);
      assert.equal(counters(miss).sweep, 0);
    }
    const absent = change(state, { units: { force: { ...unit, environId: target } } });
    const end = search(absent, services, { ...military, environId: target }).state;
    assert.equal(hqOf(end).hegemonyImmutableFacts[0]?.kind, "negative_hq_search");
    assert.equal(counters(end).sweep, 0);
  });
  it("keeps passive entry silent until revelation and checks surviving defenders", () => {
    const { state, services, unit } = fixture();
    const s = change(begin(state, services), { units: { force: unit } });
    assert.equal(resolveProvinceHqOrigin(s, origin, false, true), s);
    const combat = resolveProvinceHqOrigin(s, origin, true, false);
    assert.equal(hqOf(combat).inTransit, null);
    assert.equal(hqOf(combat).destroyed, false);
    assert.equal(hqOf(resolveProvinceHqOrigin(combat, origin, false, true)).destroyed, true);
    const defended = change(combat, { units: { force: unit, ally: { ...unit, id: "ally", role: "insurgent" } } });
    assert.equal(hqOf(resolveProvinceHqOrigin(defended, origin, false, true)).destroyed, false);
  });
  it("eliminates local orbital dependants and lands survivors on deck return", () => {
    for (const code of ["E", "Dd"]) {
      const { state, services } = fixture(code, "Found", true);
      const b = boardOf(state);
      const op = { ...b.operatives[pilotId]!, environId: null, planetId: "planet_01", currentMilitaryUnitId: null };
      const passenger = { ...op, id: "op_ins_nav0", transportId: null };
      const remote = { ...passenger, id: "op_ins_reserve", planetId: "planet_02" };
      const s = begin(change(state, { operatives: { [pilotId]: op, [passenger.id]: passenger, [remote.id]: remote },
        transports: { [transportId]: { ...b.transports[transportId]!, zone: "in_orbit",
          planetId: "planet_01", environId: null } } }), services);
      const end = arrive(s, fixture().services);
      assert.deepEqual(end.board!.operatives[remote.id], remote);
      for (const id of [pilotId, passenger.id]) {
        const result = end.board!.operatives[id]!;
        assert.equal(result.lane, code === "E" ? "eliminated" : "mission_stack");
        assert.equal(result.environId, code === "E" ? null : "env_01_urban");
        assert.equal(result.planetId, null);
      }
    }
  });
});

it("packs indivisible bundles exactly and breaks ties by manifest order", () => {
  function pack(caps: number[], costs: number[], ids = costs.map((_, i) => String(i))) {
    const local = { ownerRole: "insurgent", actualPublicOrbitPlanetId: "here", creationOrdinal: 1 };
    return packOrbitalDependants({ courierRole: "insurgent", actualPublicOrbitPlanetId: "here", courierPilotId: "pilot",
      survivingTransports: caps.map((n, i) => ({ ...local, passengers: n + 1, manifestTransportIndex: i,
        pilotPassengerCountingCompanions: 0, ownerPilotId: "owner" + i })),
      candidateBundles: costs.map((seatCost, i) => ({ ...local, seatCost, manifestCharacterIndex: i, operativeId: ids[i]! })).reverse() });
  }
  assert.deepEqual(pack([3, 3], [1, 1, 2, 2]), ["pilot"]);
  assert.deepEqual(pack([2, 3], [1, 2, 2]), ["pilot"]);
  assert.deepEqual(pack([2, 1], [2, 2, 1]), ["pilot", "1"]);
  assert.deepEqual(pack([1, 2], [2, 2, 1]), ["pilot", "1"]);
  assert.deepEqual(pack([2], [1, 2]), ["pilot", "0"]);
  assert.deepEqual(pack([1], [1, 1], ["z", "a"]), ["pilot", "a"]);
  assert.deepEqual(pack([1], [1, 1], ["a", "z"]), ["pilot", "z"]);
  assert.deepEqual(pack(Array(16).fill(4), Array(64).fill(1)), ["pilot"]);
});

it("archives a lossless capped tail and uses tier-specific cooldown overrides", () => {
  assert.equal(getHqCooldownConfig("galactic").normalCooldown, 8);
  const hq = createInitialHqState({ tier: "province", mode: "relocatable_extension",
    config: { hqRelocationCooldownPlayerTurns: 7, hqRelocationInterruptionCooldownPlayerTurns: 3 } });
  assert.equal(hq.relocationCooldownPlayerTurns, 7);
  assert.equal(hq.interruptionCooldownPlayerTurns, 3);
  const facts = Array.from({ length: 258 }, (_, i) => createTransportSighting(i + 1, "arrival", 1, 1, "p"));
  const first = rolloverHqFacts(facts.slice(0, 257), [], ["p"], []);
  const next = rolloverHqFacts([...first.hegemonyImmutableFacts, facts[257]!], first.archivedHqFacts, ["p"], []);
  assert.deepEqual(next, rolloverHqFacts(facts, [], ["p"], []));
  assert.equal(next.hegemonyImmutableFacts.length, HQ_IMMUTABLE_FACT_CAP);
  assert.equal(next.hqFactDigest.archivedFactCount, 2);
  assert.deepEqual([...next.archivedHqFacts, ...next.hegemonyImmutableFacts], facts);
});

it("retains exclusions and the latest confirmation when the archive rolls over", () => {
  const facts = Array.from({ length: 259 }, (_, i) => createTransportSighting(i + 1, "departure", 1, 1, "p"));
  const list = facts.map((f, i) => i === 0 ? { ...f, kind: "planet_excluded" as const } :
    i === 1 || i === 2 ? { ...f, kind: "hq_confirmed" as const, environId: "e" } : f);
  const next = rolloverHqFacts(list, [], ["p"], ["e"]);
  assert.deepEqual(next.archivedHqFacts.map(f => f.id), ["hq_fact_2", "hq_fact_4", "hq_fact_5"]);
  assert.deepEqual(next.hegemonyImmutableFacts.slice(0, 2), [list[0], list[2]]);
});

it("returns a damaged courier after cancellation, failed recheck or first damage at arrival", () => {
  const { state, services, unit } = fixture("Dd", "Found", true);
  const pending = begin(state, services);
  for (const interrupted of [search(pending, services, character).state,
    change(pending, { units: { force: { ...unit, environId: target } } })]) {
    const end = arrive(interrupted, services);
    assert.equal(counters(end).courier, 1);
    assert.equal(hqOf(end).locationEnvironId, origin);
    assert.equal(returned(end), 1);
  }
  const first = arrive(begin(state, fixture().services), services);
  assert.equal(returned(first), 1);
  assert.equal(hqOf(first).locationEnvironId, target);
  assert.equal(first.board!.transports[transportId]!.damaged, false);
});

it("rejects ineligible items atomically and preserves an overlapping turn grant", () => {
  const { state, services, unit } = fixture();
  const urban = change(state, { operatives: { ...state.board!.operatives,
    [agent]: { ...state.board!.operatives[agent]!, environId: target } } });
  const invalid = search(urban, services, { ...character, environId: target, declaredItemIds: [item] });
  assert.equal(invalid.step.kind, "fault");
  assert.equal(invalid.state.board!.possessions[item]!.zone, "owned");
  assert.equal(counters(invalid.state).sweep, 0);
  const grant = { id: "existing", targetEntityId: unit.id, viewerRole: "insurgent",
    expiry: { kind: "end_of_turn", turn: 1 } } as const;
  const s = change(state, { units: { force: { ...unit, revealed: true } } });
  const end = search({ ...s, revealGrants: [grant] }, services, military).state;
  assert.deepEqual(end.revealGrants, [grant]);
  assert.equal(end.board!.units["force"]!.revealed, true);
  const event = end.events!.find(e => e.kind === "military.hq_sweep_strength_revealed")!;
  assert.equal(event.visibility, "insurgent");
  assert.deepEqual(event.payload["units"], [{ unitId: unit.id, templateId: unit.templateId, environCombat: 3 }]);
});
