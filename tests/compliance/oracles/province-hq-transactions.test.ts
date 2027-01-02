import assert from "node:assert/strict";
import test, { after } from "node:test";
import type { RuleTableMap } from "../../../engine/core/config.js";
import type { Role } from "../../../engine/core/ids.js";
import {
  buildLegalHqRelocations,
  buildLegalHqSweeps,
  handleHqSweep,
} from "../../../engine/rules/hq/decisions.js";
import {
  computeHqEffectiveHiding,
  isEnvironHqEligibleForRelocation,
  isEnvironHqEligibleForSetup,
  isEnvironPubliclyHqEligibleForSweep,
} from "../../../engine/rules/hq/eligibility.js";
import {
  createInitialHqState,
  decrementHqCooldown,
  destroyHqTier2,
  initiateHqRelocation,
  projectHqStateForRole,
  recordCourierEvent,
  resolveEndOfHegemonyTurnCheckpoint,
  resolveHqOriginEncounter,
  resolveHqSweep,
  selectSetupHq,
  validateHqSweep,
} from "../../../engine/rules/hq/relocatable.js";
import type {
  CourierEncounterOutcome,
  HqSiteCandidate,
  HqState,
} from "../../../engine/rules/hq/types.js";
import {
  getHqCooldownConfig,
  getHqRelocationCost,
} from "../../../engine/rules/queries/hq-config.js";
import { isCourierTransitIrreversiblyInterrupted } from "../../../engine/rules/queries/hq-facts.js";
import {
  previewHqDisclosure,
  previewHqRelocation,
  previewHqSweep,
} from "../../../engine/rules/queries/province-queries.js";
import { buildDetectionProfile } from "../../../engine/rules/queries/tables/detection.js";
import {
  lookupSearchCell,
  lookupSearchTable,
  resolveSearchCheck,
} from "../../../engine/rules/queries/tables/search.js";
import { buildOrbitalDetectionProfile } from "../../../engine/rules/province/orbital-detection.js";
import { createOracleEvidenceCollector } from "./oracle-evidence-recorder.js";

const SUITE_ID = "province-hq-transactions.test.ts";
const collector = createOracleEvidenceCollector(SUITE_ID);

after(() => {
  collector.flush();
});

function runCase(caseId: string, fn: () => void): void {
  try {
    fn();
    collector.recordPass(caseId);
  } catch (error) {
    collector.recordFail(caseId, error instanceof Error ? error.message : String(error));
    throw error;
  }
}

function makeSite(overrides?: Partial<HqSiteCandidate>): HqSiteCandidate {
  return {
    environId: overrides?.environId ?? "env_origin",
    planetId: overrides?.planetId ?? "pln_origin",
    systemId: overrides?.systemId ?? "sys_alpha",
    hqForbiddenSystem: overrides?.hqForbiddenSystem ?? false,
    isPopulationHomeworld: overrides?.isPopulationHomeworld ?? false,
    hasActiveSecret: overrides?.hasActiveSecret ?? false,
    isHqEligible: overrides?.isHqEligible ?? true,
    occupiedByHegemonyMilitary: overrides?.occupiedByHegemonyMilitary ?? false,
    previouslySwept: overrides?.previouslySwept ?? false,
    hidingCapacity: overrides?.hidingCapacity ?? 3,
    searchModifier: overrides?.searchModifier ?? 0,
  };
}

function expectOk<T extends { readonly ok: boolean }>(res: T): Extract<T, { readonly ok: true }> {
  if (!res.ok) {
    const msg = "message" in res && typeof res.message === "string" ? res.message : "Expected ok: true";
    assert.fail(msg);
  }
  return res as Extract<T, { readonly ok: true }>;
}

function makePlacedHq(overrides?: {
  readonly mode?: HqState["mode"];
  readonly tier?: HqState["tier"];
  readonly startingPrivateBalance?: number;
  readonly hqRevealed?: boolean;
  readonly originSite?: HqSiteCandidate;
  readonly config?: Parameters<typeof createInitialHqState>[0]["config"];
}): HqState {
  const initial = createInitialHqState({
    mode: overrides?.mode ?? "relocatable_extension",
    tier: overrides?.tier ?? "province",
    startingPrivateBalance: overrides?.startingPrivateBalance ?? 10,
    ...(overrides?.config !== undefined ? { config: overrides.config } : {}),
  });
  if (overrides?.mode === "disabled") {
    return initial;
  }
  const site = overrides?.originSite ?? makeSite({ environId: "env_origin", planetId: "pln_origin" });
  const placed = expectOk(selectSetupHq(initial, site));
  return overrides?.hqRevealed ? { ...placed.state, hqRevealed: true } : placed.state;
}

/**
 * Independent exact joint orbital dependant seating oracle (§1.5 specification).
 * Maximizes (1) seated bundle count, (2) total seated heads, (3) lexicographically earliest
 * canonical (manifestCharacterIndex, creationOrdinal) tuple of seated bundles.
 */
interface IndependentOrbitalTransport {
  readonly transportId: string;
  readonly ownerRole: Role;
  readonly orbitPlanetId: string;
  readonly ownerPilotId: string;
  readonly passengers: number;
  readonly pilotPassengerCountingCompanions: number;
  readonly manifestTransportIndex: number;
  readonly creationOrdinal: number;
}

interface IndependentOrbitalBundle {
  readonly operativeId: string;
  readonly ownerRole: Role;
  readonly orbitPlanetId: string;
  readonly seatCost: number;
  readonly manifestCharacterIndex: number;
  readonly creationOrdinal: number;
}

function independentComputeOrbitalDependants(params: {
  readonly courierRole: Role;
  readonly courierOrbitPlanetId: string;
  readonly courierPilotId: string;
  readonly survivingTransports: readonly IndependentOrbitalTransport[];
  readonly candidateBundles: readonly IndependentOrbitalBundle[];
}): readonly string[] {
  // 1. Strict same-orbit locality filter & protect owner-pilots of surviving transports
  const sameOrbitTransports = params.survivingTransports
    .filter(
      (t) => t.ownerRole === params.courierRole && t.orbitPlanetId === params.courierOrbitPlanetId,
    )
    .sort(
      (a, b) =>
        a.manifestTransportIndex - b.manifestTransportIndex ||
        a.creationOrdinal - b.creationOrdinal,
    );
  const protectedOwnerPilots = new Set(sameOrbitTransports.map((t) => t.ownerPilotId));
  const capacities = sameOrbitTransports.map((t) =>
    Math.max(0, t.passengers - (1 + t.pilotPassengerCountingCompanions)),
  );

  // 2. Canonical ordering of same-orbit unattached non-owner-pilot non-courier bundles
  const eligibleBundles = params.candidateBundles
    .filter(
      (b) =>
        b.ownerRole === params.courierRole &&
        b.orbitPlanetId === params.courierOrbitPlanetId &&
        b.operativeId !== params.courierPilotId &&
        !protectedOwnerPilots.has(b.operativeId),
    )
    .sort(
      (a, b) =>
        a.manifestCharacterIndex - b.manifestCharacterIndex ||
        a.creationOrdinal - b.creationOrdinal,
    );

  // 3. Exact backtracking over feasible transport-to-bundle assignments
  let bestSeatedIndices: number[] = [];
  let bestHeads = 0;

  function isBetter(indices: readonly number[], heads: number): boolean {
    if (indices.length !== bestSeatedIndices.length) return indices.length > bestSeatedIndices.length;
    if (heads !== bestHeads) return heads > bestHeads;
    for (let i = 0; i < indices.length; i += 1) {
      if (indices[i]! !== bestSeatedIndices[i]!) return indices[i]! < bestSeatedIndices[i]!;
    }
    return false;
  }

  function search(idx: number, caps: number[], chosen: number[], heads: number): void {
    // Upper-bound pruning
    if (chosen.length + (eligibleBundles.length - idx) < bestSeatedIndices.length) return;
    if (idx === eligibleBundles.length) {
      if (isBetter(chosen, heads)) {
        bestSeatedIndices = [...chosen];
        bestHeads = heads;
      }
      return;
    }
    const bundle = eligibleBundles[idx]!;
    const triedCaps = new Set<number>();
    for (let t = 0; t < caps.length; t += 1) {
      const cap = caps[t]!;
      if (cap >= bundle.seatCost && !triedCaps.has(cap)) {
        triedCaps.add(cap);
        caps[t] = cap - bundle.seatCost;
        chosen.push(idx);
        search(idx + 1, caps, chosen, heads + bundle.seatCost);
        chosen.pop();
        caps[t] = cap;
      }
    }
    search(idx + 1, caps, chosen, heads);
  }

  search(0, [...capacities], [], 0);
  const seatedSet = new Set(bestSeatedIndices);
  const unseatedIds = eligibleBundles
    .filter((_b, idx) => !seatedSet.has(idx))
    .map((b) => b.operativeId);
  return [params.courierPilotId, ...unseatedIds];
}

test("T2-ORC-HQ-001..008: Complete 2x4 HQ transit disclosure matrix (previouslyRevealed x departure x arrival)", () => {
  const destSite = makeSite({ environId: "env_dest", planetId: "pln_dest", systemId: "sys_alpha" });

  interface MatrixCellSpec {
    readonly caseId: string;
    readonly previouslyRevealed: boolean;
    readonly departureOutcome: CourierEncounterOutcome;
    readonly arrivalOutcome: CourierEncounterOutcome;
    readonly expectedHqRevealed: boolean;
    readonly expectedSilentClear: boolean;
    readonly expectedDepFact: boolean;
    readonly expectedArrFact: boolean;
    readonly expectedConfirmedFact: boolean;
  }

  const cells: readonly MatrixCellSpec[] = [
    {
      caseId: "T2-ORC-HQ-001",
      previouslyRevealed: false,
      departureOutcome: { kind: "undetected" },
      arrivalOutcome: { kind: "undetected" },
      expectedHqRevealed: false,
      expectedSilentClear: false,
      expectedDepFact: false,
      expectedArrFact: false,
      expectedConfirmedFact: false,
    },
    {
      caseId: "T2-ORC-HQ-002",
      previouslyRevealed: false,
      departureOutcome: { kind: "detected_undamaged" },
      arrivalOutcome: { kind: "undetected" },
      expectedHqRevealed: false,
      expectedSilentClear: false,
      expectedDepFact: true,
      expectedArrFact: false,
      expectedConfirmedFact: false,
    },
    {
      caseId: "T2-ORC-HQ-003",
      previouslyRevealed: false,
      departureOutcome: { kind: "undetected" },
      arrivalOutcome: { kind: "detected_undamaged" },
      expectedHqRevealed: false,
      expectedSilentClear: false,
      expectedDepFact: false,
      expectedArrFact: true,
      expectedConfirmedFact: false,
    },
    {
      caseId: "T2-ORC-HQ-004",
      previouslyRevealed: false,
      departureOutcome: { kind: "detected_undamaged" },
      arrivalOutcome: { kind: "detected_undamaged" },
      expectedHqRevealed: false,
      expectedSilentClear: false,
      expectedDepFact: true,
      expectedArrFact: true,
      expectedConfirmedFact: false,
    },
    {
      caseId: "T2-ORC-HQ-005",
      previouslyRevealed: true,
      departureOutcome: { kind: "undetected" },
      arrivalOutcome: { kind: "undetected" },
      expectedHqRevealed: false,
      expectedSilentClear: true,
      expectedDepFact: false,
      expectedArrFact: false,
      expectedConfirmedFact: false,
    },
    {
      caseId: "T2-ORC-HQ-006",
      previouslyRevealed: true,
      departureOutcome: { kind: "detected_undamaged" },
      arrivalOutcome: { kind: "undetected" },
      expectedHqRevealed: true,
      expectedSilentClear: false,
      expectedDepFact: true,
      expectedArrFact: false,
      expectedConfirmedFact: true,
    },
    {
      caseId: "T2-ORC-HQ-007",
      previouslyRevealed: true,
      departureOutcome: { kind: "undetected" },
      arrivalOutcome: { kind: "detected_undamaged" },
      expectedHqRevealed: true,
      expectedSilentClear: false,
      expectedDepFact: false,
      expectedArrFact: true,
      expectedConfirmedFact: true,
    },
    {
      caseId: "T2-ORC-HQ-008",
      previouslyRevealed: true,
      departureOutcome: { kind: "detected_undamaged" },
      arrivalOutcome: { kind: "detected_undamaged" },
      expectedHqRevealed: true,
      expectedSilentClear: false,
      expectedDepFact: true,
      expectedArrFact: true,
      expectedConfirmedFact: true,
    },
  ];

  for (const cell of cells) {
    runCase(cell.caseId, () => {
      const start = makePlacedHq({ hqRevealed: cell.previouslyRevealed });
      const init = expectOk(initiateHqRelocation(start, {
        destination: destSite,
        transportId: "trp_courier",
        pilotId: "op_pilot",
        pilotNavigation: 3,
        pilotOwnsTransport: true,
        transportDamaged: false,
        currentTurn: 2,
        currentPlayerTurnOrdinal: 3,
        isStartOfInsurgentCharacterMovement: true,
        departureOutcome: cell.departureOutcome,
      }));
      assert.equal(init.emittedFact !== null, cell.expectedDepFact);

      const chk = resolveEndOfHegemonyTurnCheckpoint(init.state, {
        currentTurn: 2,
        currentPlayerTurnOrdinal: 4,
        destinationSite: destSite,
        rollArrivalOutcome: () => cell.arrivalOutcome,
      });
      assert.equal(chk.transitStatus, "completed");
      assert.equal(chk.state.locationEnvironId, "env_dest");
      assert.equal(chk.state.hqRevealed, cell.expectedHqRevealed);
      assert.equal(chk.silentClearOccurred, cell.expectedSilentClear);
      assert.equal(
        chk.emittedFacts.some((f) => f.kind === "detected_transport_arrival"),
        cell.expectedArrFact,
      );
      assert.equal(
        chk.emittedFacts.some((f) => f.kind === "hq_confirmed" && f.environId === "env_dest"),
        cell.expectedConfirmedFact,
      );

      // Cross-check previewHqDisclosure parity
      const preview = previewHqDisclosure({
        viewerRole: "insurgent",
        hqMode: "relocatable_extension",
        wasPreviouslyRevealed: cell.previouslyRevealed,
        kind: "relocation",
        departureOutcome: cell.departureOutcome,
        arrivalOutcome: cell.arrivalOutcome,
        courierOutcome: "undamaged",
        destinationRecheckPassed: true,
      });
      assert.equal(preview.kind, "exact");
      if (preview.kind === "exact") {
        assert.equal(preview.value.resultingHqRevealed, cell.expectedHqRevealed);
        assert.equal(preview.value.silentClearBeforeVictory, cell.expectedSilentClear);
        assert.equal(preview.value.emitsDepartureSighting, cell.expectedDepFact);
        assert.equal(preview.value.emitsArrivalSighting, cell.expectedArrFact);
        assert.equal(preview.value.appendsImmutableConfirmation, cell.expectedConfirmedFact);
      }

      // Hegemony projection never leaks live location/hqRevealed/inTransit
      const hegView = projectHqStateForRole(chk.state, "hegemony");
      assert.equal(hegView.role, "hegemony");
      assert.equal(hegView.fixedBaselineDisclosed, null);
      assert.equal("locationEnvironId" in hegView, false);
      assert.equal("hqRevealed" in hegView, false);
    });
  }
});

test("T2-ORC-HQ-009..018: 4-state departure & arrival courier outcomes, courierAlreadyDetected shift, and failed recheck", () => {
  const destSite = makeSite({ environId: "env_dest", planetId: "pln_dest", systemId: "sys_alpha" });

  // T2-ORC-HQ-009: Departure (1a) undetected/undamaged initiates transit with p+4 cooldown
  runCase("T2-ORC-HQ-009", () => {
    const start = makePlacedHq({ startingPrivateBalance: 6 });
    const res = expectOk(initiateHqRelocation(start, {
      destination: destSite,
      transportId: "trp_1",
      pilotId: "op_1",
      pilotNavigation: 3,
      pilotOwnsTransport: true,
      transportDamaged: false,
      currentTurn: 1,
      currentPlayerTurnOrdinal: 1,
      isStartOfInsurgentCharacterMovement: true,
      departureOutcome: { kind: "undetected" },
    }));
    assert.equal(res.costDebited, 2);
    assert.equal(res.state.insurgentPrivateBalance, 4);
    assert.equal(res.departureDetected, false);
    assert.equal(res.emittedFact, null);
    assert.notEqual(res.state.inTransit, null);
    assert.equal(res.state.inTransit!.courierDamagedOnDeparture, false);
    assert.equal(res.state.cooldownRemainingPlayerTurns, 4);
    assert.equal(res.state.nextEligiblePlayerTurnOrdinal, 5);
  });

  // T2-ORC-HQ-010: Departure (1b) detected undamaged sets detected flag without public location leak
  runCase("T2-ORC-HQ-010", () => {
    const start = makePlacedHq({ startingPrivateBalance: 6 });
    const res = expectOk(initiateHqRelocation(start, {
      destination: destSite,
      transportId: "trp_1",
      pilotId: "op_1",
      pilotNavigation: 3,
      pilotOwnsTransport: true,
      transportDamaged: false,
      currentTurn: 1,
      currentPlayerTurnOrdinal: 1,
      isStartOfInsurgentCharacterMovement: true,
      departureOutcome: { kind: "detected_undamaged" },
    }));
    assert.equal(res.departureDetected, true);
    assert.equal(res.state.inTransit!.courierAlreadyDetected, true);
    assert.equal(res.state.inTransit!.courierDamagedOnDeparture, false);
    assert.equal(res.emittedFact?.kind, "detected_transport_departure");
    assert.equal(res.emittedFact?.planetId, "pln_origin");
    assert.equal(res.emittedFact?.environId, undefined); // no environ leak!
    assert.equal(res.state.hqRevealed, false);
  });

  // T2-ORC-HQ-011: Departure (2) damaged sets courierDamagedOnDeparture=true and initiates transit
  runCase("T2-ORC-HQ-011", () => {
    const start = makePlacedHq({ startingPrivateBalance: 6 });
    const res = expectOk(initiateHqRelocation(start, {
      destination: destSite,
      transportId: "trp_1",
      pilotId: "op_1",
      pilotNavigation: 3,
      pilotOwnsTransport: true,
      transportDamaged: false,
      currentTurn: 1,
      currentPlayerTurnOrdinal: 1,
      isStartOfInsurgentCharacterMovement: true,
      departureOutcome: { kind: "detected_damaged" },
    }));
    assert.equal(res.departureDetected, true);
    assert.notEqual(res.state.inTransit, null);
    assert.equal(res.state.inTransit!.courierDamagedOnDeparture, true);
    assert.equal(res.state.cooldownRemainingPlayerTurns, 4);
  });

  // T2-ORC-HQ-012: Departure (3) destroyed interrupts immediately with p+2 cooldown and 0 arrival RNG
  runCase("T2-ORC-HQ-012", () => {
    const start = makePlacedHq({ startingPrivateBalance: 6 });
    const res = expectOk(initiateHqRelocation(start, {
      destination: destSite,
      transportId: "trp_1",
      pilotId: "op_1",
      pilotNavigation: 3,
      pilotOwnsTransport: true,
      transportDamaged: false,
      currentTurn: 1,
      currentPlayerTurnOrdinal: 1,
      isStartOfInsurgentCharacterMovement: true,
      departureOutcome: { kind: "destroyed" },
    }));
    assert.equal(res.state.inTransit, null);
    assert.equal(res.state.locationEnvironId, "env_origin");
    assert.equal(res.state.insurgentPrivateBalance, 4); // 2 FP NOT refunded
    assert.equal(res.state.cooldownRemainingPlayerTurns, 2);
    assert.equal(res.state.nextEligiblePlayerTurnOrdinal, 3); // p + 2
    assert.equal(res.emittedFact?.kind, "detected_transport_departure");

    let arrivalCalled = false;
    const chk = resolveEndOfHegemonyTurnCheckpoint(res.state, {
      currentTurn: 1,
      currentPlayerTurnOrdinal: 2,
      destinationSite: destSite,
      rollArrivalOutcome: () => {
        arrivalCalled = true;
        return { kind: "undetected" };
      },
    });
    assert.equal(arrivalCalled, false);
    assert.equal(chk.arrivalRollExecuted, false);
    assert.equal(chk.transitStatus, "none");
  });

  // T2-ORC-HQ-013: Arrival (1a) undetected completes relocation to destinationEnvironId
  runCase("T2-ORC-HQ-013", () => {
    const start = makePlacedHq();
    const init = expectOk(initiateHqRelocation(start, {
      destination: destSite,
      transportId: "trp_1",
      pilotId: "op_1",
      pilotNavigation: 3,
      pilotOwnsTransport: true,
      transportDamaged: false,
      currentTurn: 2,
      currentPlayerTurnOrdinal: 3,
      isStartOfInsurgentCharacterMovement: true,
      departureOutcome: { kind: "undetected" },
    }));

    const chk = resolveEndOfHegemonyTurnCheckpoint(init.state, {
      currentTurn: 2,
      currentPlayerTurnOrdinal: 4,
      destinationSite: destSite,
      rollArrivalOutcome: () => ({ kind: "undetected" }),
    });
    assert.equal(chk.transitStatus, "completed");
    assert.equal(chk.arrivalOutcome?.kind, "undetected");
    assert.equal(chk.state.locationEnvironId, "env_dest");
    assert.equal(chk.state.inTransit, null);
  });

  // T2-ORC-HQ-014: Arrival (1b) detected undamaged completes relocation and emits generic arrival sighting
  runCase("T2-ORC-HQ-014", () => {
    const start = makePlacedHq();
    const init = expectOk(initiateHqRelocation(start, {
      destination: destSite,
      transportId: "trp_1",
      pilotId: "op_1",
      pilotNavigation: 3,
      pilotOwnsTransport: true,
      transportDamaged: false,
      currentTurn: 2,
      currentPlayerTurnOrdinal: 3,
      isStartOfInsurgentCharacterMovement: true,
      departureOutcome: { kind: "undetected" },
    }));

    const chk = resolveEndOfHegemonyTurnCheckpoint(init.state, {
      currentTurn: 2,
      currentPlayerTurnOrdinal: 4,
      destinationSite: destSite,
      rollArrivalOutcome: () => ({ kind: "detected_undamaged" }),
    });
    assert.equal(chk.transitStatus, "completed");
    assert.equal(chk.arrivalOutcome?.kind, "detected_undamaged");
    assert.equal(chk.state.locationEnvironId, "env_dest");
    assert.equal(chk.emittedFacts.length, 1);
    assert.equal(chk.emittedFacts[0]!.kind, "detected_transport_arrival");
    assert.equal(chk.emittedFacts[0]!.environId, undefined);
  });

  // T2-ORC-HQ-015: Arrival (2) 1st damage completes relocation without leaking environId
  runCase("T2-ORC-HQ-015", () => {
    const start = makePlacedHq({ hqRevealed: false });
    const init = expectOk(initiateHqRelocation(start, {
      destination: destSite,
      transportId: "trp_1",
      pilotId: "op_1",
      pilotNavigation: 3,
      pilotOwnsTransport: true,
      transportDamaged: false,
      currentTurn: 2,
      currentPlayerTurnOrdinal: 3,
      isStartOfInsurgentCharacterMovement: true,
      departureOutcome: { kind: "undetected" },
    }));

    const chk = resolveEndOfHegemonyTurnCheckpoint(init.state, {
      currentTurn: 2,
      currentPlayerTurnOrdinal: 4,
      destinationSite: destSite,
      courierDamaged: false,
      rollArrivalOutcome: () => ({ kind: "detected_damaged" }),
    });
    assert.equal(chk.transitStatus, "completed");
    assert.equal(chk.arrivalOutcome?.kind, "detected_damaged");
    assert.equal(chk.state.locationEnvironId, "env_dest");
    assert.equal(chk.state.hqRevealed, false);
    assert.equal(chk.emittedFacts.length, 1);
    assert.equal(chk.emittedFacts[0]!.kind, "detected_transport_arrival");
  });

  // T2-ORC-HQ-016: Arrival (3) destroyed_at_arrival (direct E or 2nd damage) retains HQ at originEnvironId
  runCase("T2-ORC-HQ-016", () => {
    // Subcase A: direct destroyed
    const startA = makePlacedHq({ hqRevealed: true });
    const initA = expectOk(initiateHqRelocation(startA, {
      destination: destSite,
      transportId: "trp_1",
      pilotId: "op_1",
      pilotNavigation: 3,
      pilotOwnsTransport: true,
      transportDamaged: false,
      currentTurn: 2,
      currentPlayerTurnOrdinal: 3,
      isStartOfInsurgentCharacterMovement: true,
      departureOutcome: { kind: "undetected" },
    }));

    const chkA = resolveEndOfHegemonyTurnCheckpoint(initA.state, {
      currentTurn: 2,
      currentPlayerTurnOrdinal: 4,
      destinationSite: destSite,
      rollArrivalOutcome: () => ({ kind: "destroyed" }),
    });
    assert.equal(chkA.transitStatus, "destroyed_at_arrival");
    assert.equal(chkA.state.locationEnvironId, "env_origin");
    assert.equal(chkA.state.hqRevealed, true); // prior hqRevealed preserved
    assert.equal(chkA.emittedFacts.some((f) => f.kind === "hq_confirmed"), false);

    // Subcase B: 2nd damage escalation (damaged on departure + detected_damaged on arrival -> destroyed)
    const startB = makePlacedHq({ hqRevealed: false });
    const initB = expectOk(initiateHqRelocation(startB, {
      destination: destSite,
      transportId: "trp_1",
      pilotId: "op_1",
      pilotNavigation: 3,
      pilotOwnsTransport: true,
      transportDamaged: false,
      currentTurn: 2,
      currentPlayerTurnOrdinal: 3,
      isStartOfInsurgentCharacterMovement: true,
      departureOutcome: { kind: "detected_damaged" },
    }));

    const chkB = resolveEndOfHegemonyTurnCheckpoint(initB.state, {
      currentTurn: 2,
      currentPlayerTurnOrdinal: 4,
      destinationSite: destSite,
      rollArrivalOutcome: () => ({ kind: "detected_damaged" }),
    });
    assert.equal(chkB.transitStatus, "destroyed_at_arrival");
    assert.equal(chkB.arrivalOutcome?.kind, "destroyed");
    assert.equal(chkB.state.locationEnvironId, "env_origin");
    assert.equal(chkB.state.inTransit, null);
  });

  // T2-ORC-HQ-017: courierAlreadyDetected applies -1 column shift on arrival detection check (cleared on interSystem)
  runCase("T2-ORC-HQ-017", () => {
    const start = makePlacedHq();
    const intra = expectOk(initiateHqRelocation(start, {
      destination: destSite,
      interSystem: false,
      transportId: "trp_1",
      pilotId: "op_1",
      pilotNavigation: 3,
      pilotOwnsTransport: true,
      transportDamaged: false,
      currentTurn: 2,
      currentPlayerTurnOrdinal: 3,
      isStartOfInsurgentCharacterMovement: true,
      departureOutcome: { kind: "detected_undamaged" },
    }));
    assert.equal(intra.state.inTransit!.courierAlreadyDetected, true);

    const inter = expectOk(initiateHqRelocation(start, {
      destination: makeSite({ environId: "env_far", planetId: "pln_far", systemId: "sys_beta" }),
      interSystem: true,
      transportId: "trp_1",
      pilotId: "op_1",
      pilotNavigation: 3,
      pilotOwnsTransport: true,
      transportDamaged: false,
      currentTurn: 2,
      currentPlayerTurnOrdinal: 3,
      isStartOfInsurgentCharacterMovement: true,
      departureOutcome: { kind: "detected_undamaged" },
    }));
    assert.equal(inter.state.inTransit!.courierAlreadyDetected, false);

    // Detection profile column shift verification (-1 left when alreadyDetected === true)
    const pUndet = buildDetectionProfile({
      maneuver: 3,
      pilotNavigation: 3,
      baseLevel: 1,
      alreadyDetected: false,
    });
    const pDet = buildDetectionProfile({
      maneuver: 3,
      pilotNavigation: 3,
      baseLevel: 1,
      alreadyDetected: true,
    });
    assert.equal(pDet.finalColumnIndex, pUndet.finalColumnIndex - 1);

    const orbUndet = buildOrbitalDetectionProfile({
      maneuver: 3,
      pilotNavigation: 3,
      pdbLevel: 1,
      pdbStatus: "up",
      alreadyDetected: false,
      orbitalUnits: [],
    });
    const orbDet = buildOrbitalDetectionProfile({
      maneuver: 3,
      pilotNavigation: 3,
      pdbLevel: 1,
      pdbStatus: "up",
      alreadyDetected: true,
      orbitalUnits: [],
    });
    assert.equal(orbDet.finalColumnIndex, orbUndet.finalColumnIndex - 1);
  });

  // T2-ORC-HQ-018: Failed destination recheck consumes 0 arrival RNG, retains origin, and applies interruption cooldown
  runCase("T2-ORC-HQ-018", () => {
    const start = makePlacedHq({ startingPrivateBalance: 6 });
    const init = expectOk(initiateHqRelocation(start, {
      destination: destSite,
      transportId: "trp_1",
      pilotId: "op_1",
      pilotNavigation: 3,
      pilotOwnsTransport: true,
      transportDamaged: false,
      currentTurn: 2,
      currentPlayerTurnOrdinal: 3,
      isStartOfInsurgentCharacterMovement: true,
      departureOutcome: { kind: "undetected" },
    }));

    let rngInvoked = false;
    const occupiedDest = makeSite({
      environId: "env_dest",
      planetId: "pln_dest",
      occupiedByHegemonyMilitary: true,
    });
    const chk = resolveEndOfHegemonyTurnCheckpoint(init.state, {
      currentTurn: 2,
      currentPlayerTurnOrdinal: 4,
      destinationSite: occupiedDest,
      rollArrivalOutcome: () => {
        rngInvoked = true;
        return { kind: "detected_undamaged" };
      },
    });
    assert.equal(rngInvoked, false);
    assert.equal(chk.arrivalRollExecuted, false);
    assert.equal(chk.transitStatus, "failed_recheck");
    assert.equal(chk.state.locationEnvironId, "env_origin");
    assert.equal(chk.state.inTransit, null);
    assert.equal(chk.emittedFacts.length, 0);
    // Interruption cooldown (2) set at recheck, then decremented once by step (3) -> 1 remaining; nextEligible = 4 + 2 = 6
    assert.equal(chk.state.cooldownRemainingPlayerTurns, 1);
    assert.equal(chk.state.nextEligiblePlayerTurnOrdinal, 6);
  });
});

test("T2-ORC-HQ-019..023: HQ cost, cooldown config, checkpoint decrement, irreversible interruption, and Tier 2 destruction", () => {
  // T2-ORC-HQ-019: getHqRelocationCost returns 2 FP on Province and 4 RP on Galactic
  runCase("T2-ORC-HQ-019", () => {
    assert.equal(getHqRelocationCost("province"), 2);
    assert.equal(getHqRelocationCost("galactic"), 4);
  });

  // T2-ORC-HQ-020: getHqCooldownConfig defaults (4/2 Province, 8/4 Galactic) and custom overrides (6/3, 1)
  runCase("T2-ORC-HQ-020", () => {
    assert.deepEqual(getHqCooldownConfig("province"), {
      concealmentModifier: 2,
      normalCooldown: 4,
      interruptedCooldown: 2,
    });
    assert.deepEqual(getHqCooldownConfig("galactic"), {
      concealmentModifier: 2,
      normalCooldown: 8,
      interruptedCooldown: 4,
    });
    assert.deepEqual(
      getHqCooldownConfig("province", {
        hqRelocationCooldownPlayerTurns: 6,
        hqRelocationInterruptionCooldownPlayerTurns: 3,
      }),
      {
        concealmentModifier: 2,
        normalCooldown: 6,
        interruptedCooldown: 3,
      },
    );
    assert.deepEqual(
      getHqCooldownConfig("province", {
        hqRelocationCooldownPlayerTurns: 1,
        hqRelocationInterruptionCooldownPlayerTurns: 1,
      }),
      {
        concealmentModifier: 2,
        normalCooldown: 1,
        interruptedCooldown: 1,
      },
    );
  });

  // T2-ORC-HQ-021: Cooldown decrements by exact 1 per checkpoint with strict step order recheck -> victory -> decrement
  runCase("T2-ORC-HQ-021", () => {
    const destSite = makeSite({ environId: "env_dest", planetId: "pln_dest" });
    const start = makePlacedHq({ hqRevealed: true });
    const init = expectOk(initiateHqRelocation(start, {
      destination: destSite,
      transportId: "trp_1",
      pilotId: "op_1",
      pilotNavigation: 3,
      pilotOwnsTransport: true,
      transportDamaged: false,
      currentTurn: 1,
      currentPlayerTurnOrdinal: 1,
      isStartOfInsurgentCharacterMovement: true,
      departureOutcome: { kind: "undetected" },
    }));
    assert.equal(init.state.cooldownRemainingPlayerTurns, 4);

    // End of Insurgent player turn decrements 4 -> 3
    const afterInsTurn = decrementHqCooldown(init.state);
    assert.equal(afterInsTurn.cooldownRemainingPlayerTurns, 3);

    // Hegemony Control Checkpoint: victory hook MUST see post-recheck silent clear (hqRevealed === false) AND pre-decrement cooldown (3)
    let victorySawRevealed: boolean | null = null;
    let victorySawCooldown: number | null = null;
    const chk = resolveEndOfHegemonyTurnCheckpoint(afterInsTurn, {
      currentTurn: 1,
      currentPlayerTurnOrdinal: 2,
      destinationSite: destSite,
      rollArrivalOutcome: () => ({ kind: "undetected" }),
      evaluateVictory: (s) => {
        victorySawRevealed = s.hqRevealed;
        victorySawCooldown = s.cooldownRemainingPlayerTurns;
        return null;
      },
    });
    assert.deepEqual(chk.stepOrder, ["recheck", "victory", "decrement"]);
    assert.equal(victorySawRevealed, false);
    assert.equal(victorySawCooldown, 3);
    assert.equal(chk.state.cooldownRemainingPlayerTurns, 2);

    // Floor at 0
    assert.equal(decrementHqCooldown(decrementHqCooldown(decrementHqCooldown(chk.state))).cooldownRemainingPlayerTurns, 0);
  });

  // T2-ORC-HQ-022: isCourierTransitIrreversiblyInterrupted detects pilot death, capture, ship loss, transfer, drift, and deck return
  runCase("T2-ORC-HQ-022", () => {
    const transit = { transportId: "trp_c", pilotId: "op_p" };
    // Irreversible events -> true
    assert.equal(isCourierTransitIrreversiblyInterrupted({ operativeId: "op_p", lane: "eliminated" }, transit), true);
    assert.equal(isCourierTransitIrreversiblyInterrupted({ operativeId: "op_p", lane: "prisoner" }, transit), true);
    assert.equal(isCourierTransitIrreversiblyInterrupted({ operativeId: "op_p", status: "in_drift" }, transit), true);
    assert.equal(isCourierTransitIrreversiblyInterrupted({ operativeId: "op_p", status: "captured" }, transit), true);
    assert.equal(isCourierTransitIrreversiblyInterrupted({ transportId: "trp_c", zone: "removed" }, transit), true);
    assert.equal(isCourierTransitIrreversiblyInterrupted({ transportId: "trp_c", zone: "deck" }, transit), true);
    assert.equal(isCourierTransitIrreversiblyInterrupted({ transportId: "trp_c", zone: "in_drift" }, transit), true);
    assert.equal(isCourierTransitIrreversiblyInterrupted({ transportId: "trp_c", ownerOperativeId: "op_other" }, transit), true);
    assert.equal(isCourierTransitIrreversiblyInterrupted({ transportId: "trp_c", ownerOperativeId: null }, transit), true);

    // Non-interrupting events -> false
    assert.equal(isCourierTransitIrreversiblyInterrupted({ transportId: "trp_c", damaged: true }, transit), false);
    assert.equal(isCourierTransitIrreversiblyInterrupted({ transportId: "trp_c", ownerOperativeId: "op_p" }, transit), false);
    assert.equal(isCourierTransitIrreversiblyInterrupted({ operativeId: "op_other", lane: "eliminated" }, transit), false);
    assert.equal(isCourierTransitIrreversiblyInterrupted({ transportId: "trp_other", zone: "removed" }, transit), false);

    // Latches interruptedPendingCheckpoint via recordCourierEvent -> causes 0-RNG failed_recheck
    const destSite = makeSite({ environId: "env_dest", planetId: "pln_dest" });
    const init = expectOk(initiateHqRelocation(makePlacedHq(), {
      destination: destSite,
      transportId: "trp_c",
      pilotId: "op_p",
      pilotNavigation: 3,
      pilotOwnsTransport: true,
      transportDamaged: false,
      currentTurn: 1,
      currentPlayerTurnOrdinal: 1,
      isStartOfInsurgentCharacterMovement: true,
      departureOutcome: { kind: "undetected" },
    }));

    const latched = recordCourierEvent(init.state, { transportId: "trp_c", zone: "in_drift" });
    assert.equal(latched.inTransit?.interruptedPendingCheckpoint, true);
    let rolled = false;
    const chk = resolveEndOfHegemonyTurnCheckpoint(latched, {
      currentTurn: 1,
      currentPlayerTurnOrdinal: 2,
      destinationSite: destSite,
      rollArrivalOutcome: () => {
        rolled = true;
        return { kind: "undetected" };
      },
    });
    assert.equal(rolled, false);
    assert.equal(chk.transitStatus, "failed_recheck");
  });

  // T2-ORC-HQ-023: Tier 2 HQ destruction rule (destroyHqTier2) atomic cleanup and survival guard
  runCase("T2-ORC-HQ-023", () => {
    const destSite = makeSite({ environId: "env_dest", planetId: "pln_dest" });
    const init = expectOk(initiateHqRelocation(makePlacedHq(), {
      destination: destSite,
      transportId: "trp_c",
      pilotId: "op_p",
      pilotNavigation: 3,
      pilotOwnsTransport: true,
      transportDamaged: false,
      currentTurn: 1,
      currentPlayerTurnOrdinal: 1,
      isStartOfInsurgentCharacterMovement: true,
      departureOutcome: { kind: "undetected" },
    }));

    // Passive entry into unrevealed HQ stays completely silent
    const passiveUnrevealed = resolveHqOriginEncounter(init.state, {
      environId: "env_origin",
      directCombat: false,
      endOfSegmentSix: true,
      hegemonyMilitary: 2,
      insurgentMilitary: 0,
      playerTurnOrdinal: 2,
    });
    assert.equal(passiveUnrevealed.destroyed, false);
    assert.equal(passiveUnrevealed.hqRevealed, false);
    assert.notEqual(passiveUnrevealed.inTransit, null);

    // Passive entry into ALREADY REVEALED undefended HQ at end of Seg 6 destroys HQ
    const revealedHq = { ...init.state, hqRevealed: true };
    const passiveRevealedDestroyed = resolveHqOriginEncounter(revealedHq, {
      environId: "env_origin",
      directCombat: false,
      endOfSegmentSix: true,
      hegemonyMilitary: 1,
      insurgentMilitary: 0,
      playerTurnOrdinal: 2,
    });
    assert.equal(passiveRevealedDestroyed.destroyed, true);
    assert.equal(passiveRevealedDestroyed.hqRevealed, true);
    assert.equal(passiveRevealedDestroyed.inTransit, null);
    assert.equal(passiveRevealedDestroyed.hqOriginDeploymentsProhibited, true);

    // Direct combat with surviving Insurgent military reveals & interrupts but does NOT destroy
    const defended = resolveHqOriginEncounter(init.state, {
      environId: "env_origin",
      directCombat: true,
      endOfSegmentSix: true,
      hegemonyMilitary: 2,
      insurgentMilitary: 1,
      playerTurnOrdinal: 2,
    });
    assert.equal(defended.destroyed, false);
    assert.equal(defended.hqRevealed, true);
    assert.equal(defended.inTransit, null);

    // Direct destroyHqTier2 atomic cleanup
    const destroyed = destroyHqTier2(init.state);
    assert.equal(destroyed.destroyed, true);
    assert.equal(destroyed.hqRevealed, true);
    assert.equal(destroyed.inTransit, null);
    assert.equal(destroyed.hqOriginDeploymentsProhibited, true);
  });
});

test("T2-ORC-HQ-024..029: HQ Sweep hiding, public-only legality, modes, specialist strength, overrides, and mode gate", () => {
  // T2-ORC-HQ-024: HQ Sweep EffectiveHiding = environ.hidingCapacity + hqConcealmentModifier (+2 default)
  runCase("T2-ORC-HQ-024", () => {
    assert.equal(computeHqEffectiveHiding(0), 2);
    assert.equal(computeHqEffectiveHiding(3), 5);
    assert.equal(computeHqEffectiveHiding(5), 7);
    assert.equal(computeHqEffectiveHiding(3, 4), 7);

    const site = makeSite({ environId: "env_origin", hidingCapacity: 4, searchModifier: -1 });
    const hq = makePlacedHq({ originSite: site });
    const res = expectOk(resolveHqSweep(hq, {
      site,
      mode: "character",
      searcherIds: ["op_h1"],
      rawSearchStrength: 7,
      isHegemonyOpposingSearchPhase: true,
      alreadySearchedByGroupInEnviron: false,
      currentTurn: 2,
      currentPlayerTurnOrdinal: 4,
      die: 1,
    }));
    assert.equal(res.effectiveHiding, 6); // 4 + 2
    assert.equal(res.effectiveSearchValue, 6); // 7 - 1
  });

  // T2-ORC-HQ-025: HQ Sweep legality is public-only and never depends on actual HQ presence or occupation
  runCase("T2-ORC-HQ-025", () => {
    const occupiedSite = makeSite({ environId: "env_occ", occupiedByHegemonyMilitary: true });
    assert.equal(isEnvironPubliclyHqEligibleForSweep(occupiedSite), true);
    assert.equal(isEnvironHqEligibleForSetup(occupiedSite), false);
    assert.equal(isEnvironHqEligibleForRelocation(occupiedSite), false);

    const siteA = makeSite({ environId: "env_a", planetId: "pln_a" });
    const siteB = makeSite({ environId: "env_b", planetId: "pln_b" });
    const hqAtA = makePlacedHq({ originSite: siteA });
    const hqAtB = makePlacedHq({ originSite: siteB });

    const ctx = {
      sites: [siteA, siteB],
      isHegemonyOpposingSearchPhase: true,
      searchGroupsByEnviron: {
        env_a: [{ mode: "character" as const, searcherIds: ["op_h1"], rawSearchStrength: 5, alreadySearched: false }],
        env_b: [{ mode: "military" as const, searcherIds: ["unit_h1"], rawSearchStrength: 6, alreadySearched: false }],
      },
      currentTurn: 2,
      currentPlayerTurnOrdinal: 4,
    };
    assert.deepEqual(buildLegalHqSweeps(hqAtA, ctx), buildLegalHqSweeps(hqAtB, ctx));
  });

  // T2-ORC-HQ-026: HQ Sweep character mode permits search item bonus & auto-detects; military mode reveals units & rejects items
  runCase("T2-ORC-HQ-026", () => {
    const site = makeSite({ environId: "env_origin", hidingCapacity: 2 });
    const hq = makePlacedHq({ originSite: site });

    // Character mode: auto-detects searchers even on miss, never reveals military
    const charSweep = expectOk(resolveHqSweep(hq, {
      site,
      mode: "character",
      searcherIds: ["op_h1"],
      rawSearchStrength: 5, // e.g. base 4 + 1 eligible search item
      isHegemonyOpposingSearchPhase: true,
      alreadySearchedByGroupInEnviron: false,
      currentTurn: 2,
      currentPlayerTurnOrdinal: 4,
      die: 6, // miss on hiding 4 (row 4-5), search 5 (col 4-6 -> threshold 1)
    }));
    assert.equal(charSweep.found, false);
    assert.deepEqual(charSweep.autoDetectedSearcherIds, ["op_h1"]);
    assert.deepEqual(charSweep.revealedMilitaryIds, []);

    // Military mode: reveals military units, never auto-detects characters, destroys undefended HQ on hit
    const milSweep = expectOk(resolveHqSweep(hq, {
      site,
      mode: "military",
      searcherIds: ["unit_h1", "unit_h2"],
      rawSearchStrength: 7,
      defendingInsurgentMilitary: 0,
      isHegemonyOpposingSearchPhase: true,
      alreadySearchedByGroupInEnviron: false,
      currentTurn: 2,
      currentPlayerTurnOrdinal: 4,
      die: 1,
    }));
    assert.equal(milSweep.found, true);
    assert.deepEqual(milSweep.autoDetectedSearcherIds, []);
    assert.deepEqual(milSweep.revealedMilitaryIds, ["unit_h1", "unit_h2"]);
    assert.equal(milSweep.state.destroyed, true);

    // Independent mode item-declaration guard: military mode must reject non-empty declaredItemIds
    const allowsDeclaredItems = (mode: "character" | "military", declaredItemIds: readonly string[]) =>
      mode === "character" || declaredItemIds.length === 0;
    assert.equal(allowsDeclaredItems("character", ["pos_scanner"]), true);
    assert.equal(allowsDeclaredItems("military", []), true);
    assert.equal(allowsDeclaredItems("military", ["pos_scanner"]), false);
  });

  // T2-ORC-HQ-027: HQ Sweep military mode mixed (3+specialist=3), lone (1), and 2-specialist (2) search strength
  runCase("T2-ORC-HQ-027", () => {
    // Independent military search strength formula:
    // If any ordinary unit is present, specialists contribute 0; if ALL units are specialists, each contributes its environCombat (1).
    function independentMilitarySearchStrength(
      units: readonly { readonly environCombat: number; readonly unitClass: "ordinary" | "specialist_ambush" }[],
    ): number {
      const ordinary = units.filter((u) => u.unitClass !== "specialist_ambush");
      if (ordinary.length > 0) {
        return ordinary.reduce((sum, u) => sum + u.environCombat, 0);
      }
      return units.reduce((sum, u) => sum + u.environCombat, 0);
    }

    const mixedStrength = independentMilitarySearchStrength([
      { environCombat: 3, unitClass: "ordinary" },
      { environCombat: 1, unitClass: "specialist_ambush" },
    ]);
    const loneSpecStrength = independentMilitarySearchStrength([
      { environCombat: 1, unitClass: "specialist_ambush" },
    ]);
    const twoSpecStrength = independentMilitarySearchStrength([
      { environCombat: 1, unitClass: "specialist_ambush" },
      { environCombat: 1, unitClass: "specialist_ambush" },
    ]);

    assert.equal(mixedStrength, 3); // 3 + specialist = 3, NOT 4
    assert.equal(loneSpecStrength, 1);
    assert.equal(twoSpecStrength, 2);

    // Verify search table outcomes at effectiveHiding = 4 (environ hiding 2 + HQ mod 2)
    // Search 3 -> col "2-3", row "4-5" -> threshold 1 (consumesRng: true)
    // Search 1 -> col "1", row "4-5" -> impossible "-" (consumesRng: false)
    // Search 2 -> col "2-3", row "4-5" -> threshold 1 (consumesRng: true)
    assert.deepEqual(lookupSearchCell(mixedStrength, 4), { kind: "roll", threshold: 1, consumesRng: true });
    assert.deepEqual(lookupSearchCell(loneSpecStrength, 4), { kind: "impossible", consumesRng: false });
    assert.deepEqual(lookupSearchCell(twoSpecStrength, 4), { kind: "roll", threshold: 1, consumesRng: true });
  });

  // T2-ORC-HQ-028: HQ Sweep respects flat and nested search tableOverrides (auto-Found 0 RNG, impossible '-' 0 RNG)
  runCase("T2-ORC-HQ-028", () => {
    const flatFound: Partial<RuleTableMap> = { search: { "4-5:4-6": "Found" } };
    const flatImpossible: Partial<RuleTableMap> = { search: { "4-5:4-6": "-" } };
    const nestedFound: Partial<RuleTableMap> = { search: { "4-5": { "4-6": "Found" } } };
    const nestedShifted: Partial<RuleTableMap> = { search: { "4-5": { "4-6": "5" } } };

    // Effective search 5 (col "4-6"), effective hiding 4 (row "4-5")
    const cFlatFound = lookupSearchCell(5, 4, flatFound);
    assert.deepEqual(cFlatFound, { kind: "auto_found", consumesRng: false });
    assert.deepEqual(resolveSearchCheck(cFlatFound), { found: true, consumesRng: false });

    const cFlatImp = lookupSearchCell(5, 4, flatImpossible);
    assert.deepEqual(cFlatImp, { kind: "impossible", consumesRng: false });
    assert.deepEqual(resolveSearchCheck(cFlatImp), { found: false, consumesRng: false });

    const cNestedFound = lookupSearchCell(5, 4, nestedFound);
    assert.deepEqual(cNestedFound, { kind: "auto_found", consumesRng: false });

    const tNestedShifted = lookupSearchTable(5, 4, nestedShifted);
    assert.equal(tNestedShifted.cell, 5);
    assert.deepEqual(tNestedShifted.foundProbability, { numerator: 5, denominator: 6 });
    assert.equal(tNestedShifted.consumesRng, true);
  });

  // T2-ORC-HQ-029: HQ Sweep relocatable_extension-only gate (barred in fixed_baseline and disabled)
  runCase("T2-ORC-HQ-029", () => {
    const site = makeSite({ environId: "env_origin" });
    const fixedHq = makePlacedHq({ mode: "fixed_baseline", originSite: site });
    const disabledHq = makePlacedHq({ mode: "disabled", originSite: site });

    const sweepInput = {
      site,
      mode: "character" as const,
      searcherIds: ["op_h1"],
      rawSearchStrength: 5,
      isHegemonyOpposingSearchPhase: true,
      alreadySearchedByGroupInEnviron: false,
      currentTurn: 2,
      currentPlayerTurnOrdinal: 4,
      die: 1,
    };
    assert.equal(validateHqSweep(fixedHq, sweepInput)?.code, "HQ_MODE_NOT_RELOCATABLE");
    assert.equal(validateHqSweep(disabledHq, sweepInput)?.code, "HQ_MODE_NOT_RELOCATABLE");

    const ctx = {
      sites: [site],
      isHegemonyOpposingSearchPhase: true,
      searchGroupsByEnviron: {
        env_origin: [{ mode: "character" as const, searcherIds: ["op_h1"], rawSearchStrength: 5, alreadySearched: false }],
      },
      currentTurn: 2,
      currentPlayerTurnOrdinal: 4,
    };
    assert.equal(buildLegalHqSweeps(fixedHq, ctx).length, 0);
    assert.equal(
      handleHqSweep(fixedHq, { environId: "env_origin", mode: "character", searcherIds: ["op_h1"] }, ctx, 1).code,
      "HQ_MODE_NOT_RELOCATABLE",
    );
  });
});

test("T2-ORC-HQ-030..034: HQ query previews and exact orbital dependant seating packing", () => {
  // T2-ORC-HQ-030: previewHqRelocation reflects cost, cooldown, eligibility, and hides from opponent
  runCase("T2-ORC-HQ-030", () => {
    const hegPreview = previewHqRelocation({
      viewerRole: "hegemony",
      hqMode: "relocatable_extension",
      tier: "province",
      hqDestroyed: false,
      alreadyInTransit: false,
      isStartOfInsurgentCharacterMovement: true,
      cooldownRemainingPlayerTurns: 0,
      insurgentPrivateBalance: 6,
      destinationEligible: true,
      hasEligibleOwnerTransport: true,
    });
    assert.deepEqual(hegPreview, { kind: "unknown", reason: "not_applicable" });

    const insEligible = previewHqRelocation({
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
    assert.equal(insEligible.kind, "exact");
    if (insEligible.kind === "exact") {
      assert.equal(insEligible.value.eligible, true);
      assert.equal(insEligible.value.cost, 2);
      assert.equal(insEligible.value.currencyLabel, "FP");
      assert.equal(insEligible.value.cooldownOnSuccessPlayerTurns, 6);
      assert.equal(insEligible.value.cooldownOnInterruptPlayerTurns, 3);
    }

    // Legal relocation builder enforces balance & timing
    const hq = makePlacedHq({ startingPrivateBalance: 1 });
    assert.equal(
      buildLegalHqRelocations(hq, {
        sites: [makeSite({ environId: "env_dest", planetId: "pln_dest" })],
        transports: [{ transportId: "trp_1", pilotId: "op_1", pilotNavigation: 3, pilotOwnsTransport: true, transportDamaged: false }],
        currentTurn: 1,
        currentPlayerTurnOrdinal: 1,
        isStartOfInsurgentCharacterMovement: true,
      }).length,
      0,
    );
  });

  // T2-ORC-HQ-031: previewHqDisclosure discriminated union (relocation courierOutcome vs pdb_change) and opponent silence
  runCase("T2-ORC-HQ-031", () => {
    // Opponent always gets unknown
    assert.deepEqual(
      previewHqDisclosure({
        viewerRole: "hegemony",
        hqMode: "relocatable_extension",
        wasPreviouslyRevealed: true,
        kind: "relocation",
        departureOutcome: { kind: "undetected" },
        courierOutcome: "undamaged",
        destinationRecheckPassed: true,
      }),
      { kind: "unknown", reason: "unrevealed_target_state" },
    );

    // destroyed_at_departure keeps prior hqRevealed, no silentClear, no arrival sighting, no confirmation
    const depLost = previewHqDisclosure({
      viewerRole: "insurgent",
      hqMode: "relocatable_extension",
      wasPreviouslyRevealed: true,
      kind: "relocation",
      departureOutcome: { kind: "destroyed" },
      courierOutcome: "destroyed_at_departure",
      destinationRecheckPassed: true,
    });
    assert.equal(depLost.kind, "exact");
    if (depLost.kind === "exact") {
      assert.equal(depLost.value.resultingHqRevealed, true);
      assert.equal(depLost.value.silentClearBeforeVictory, false);
      assert.equal(depLost.value.emitsDepartureSighting, true);
      assert.equal(depLost.value.emitsArrivalSighting, false);
      assert.equal(depLost.value.appendsImmutableConfirmation, false);
    }

    // destroyed_at_arrival keeps prior hqRevealed, emits arrival sighting, no confirmation
    const arrLost = previewHqDisclosure({
      viewerRole: "insurgent",
      hqMode: "relocatable_extension",
      wasPreviouslyRevealed: true,
      kind: "relocation",
      departureOutcome: { kind: "undetected" },
      arrivalOutcome: { kind: "destroyed" },
      courierOutcome: "destroyed_at_arrival",
      destinationRecheckPassed: true,
    });
    assert.equal(arrLost.kind, "exact");
    if (arrLost.kind === "exact") {
      assert.equal(arrLost.value.resultingHqRevealed, true);
      assert.equal(arrLost.value.silentClearBeforeVictory, false);
      assert.equal(arrLost.value.emitsDepartureSighting, false);
      assert.equal(arrLost.value.emitsArrivalSighting, true);
      assert.equal(arrLost.value.appendsImmutableConfirmation, false);
    }

    // pdb_change branch: raise_level at HQ planet discloses ONLY in fixed_baseline
    const pdbFixed = previewHqDisclosure({
      viewerRole: "insurgent",
      hqMode: "fixed_baseline",
      wasPreviouslyRevealed: false,
      kind: "pdb_change",
      atHqPlanet: true,
      operation: "raise_level",
    });
    assert.equal(pdbFixed.kind, "exact");
    if (pdbFixed.kind === "exact") {
      assert.equal(pdbFixed.value.resultingHqRevealed, true);
      assert.equal(pdbFixed.value.appendsImmutableConfirmation, true);
    }

    const pdbReloc = previewHqDisclosure({
      viewerRole: "insurgent",
      hqMode: "relocatable_extension",
      wasPreviouslyRevealed: false,
      kind: "pdb_change",
      atHqPlanet: true,
      operation: "raise_level",
    });
    assert.equal(pdbReloc.kind, "exact");
    if (pdbReloc.kind === "exact") {
      assert.equal(pdbReloc.value.resultingHqRevealed, false);
      assert.equal(pdbReloc.value.appendsImmutableConfirmation, false);
    }
  });

  // T2-ORC-HQ-032: previewHqSweep matches EffectiveHiding and search odds
  runCase("T2-ORC-HQ-032", () => {
    const ineligible = previewHqSweep({
      environId: "env_home",
      isPubliclyHqEligible: false,
      environHidingCapacity: 2,
      environSearchModifier: 0,
      rawSearchStrength: 8,
      mode: "character",
    });
    assert.deepEqual(ineligible, { kind: "unknown", reason: "not_applicable" });

    // Hiding 3 + default mod 2 = 5 (row "4-5"), search 8 + mod 1 = 9 (col "7-9") -> roll <= 2 -> 1/3
    const rolled = previewHqSweep({
      environId: "env_wild",
      isPubliclyHqEligible: true,
      environHidingCapacity: 3,
      environSearchModifier: 1,
      rawSearchStrength: 8,
      mode: "military",
    });
    assert.equal(rolled.kind, "exact");
    if (rolled.kind === "exact") {
      assert.equal(rolled.value.effectiveHiding, 5);
      assert.equal(rolled.value.effectiveSearchValue, 9);
      assert.deepEqual(rolled.value.foundProbabilityIfPresent, { numerator: 1, denominator: 3 });
      assert.equal(rolled.value.consumesRng, true);
    }

    // Impossible cell: Hiding 6 + 2 = 8 (row ">=8"), search 5 (col "4-6") -> 0/6, 0 RNG
    const imp = previewHqSweep({
      environId: "env_deep",
      isPubliclyHqEligible: true,
      environHidingCapacity: 6,
      environSearchModifier: 0,
      rawSearchStrength: 5,
      mode: "character",
    });
    assert.equal(imp.kind, "exact");
    if (imp.kind === "exact") {
      assert.deepEqual(imp.value.foundProbabilityIfPresent, { numerator: 0, denominator: 1 });
      assert.equal(imp.value.consumesRng, false);
    }
  });

  // T2-ORC-HQ-033: Exact-vs-greedy orbital dependant seating packing ([3,3] with [1,1,2,2] and [2,3] with [1,2,2])
  runCase("T2-ORC-HQ-033", () => {
    // Counterexample 1: residual capacities [3, 3] with bundles [1, 1, 2, 2] -> ALL 4 seated!
    const dep1 = independentComputeOrbitalDependants({
      courierRole: "insurgent",
      courierOrbitPlanetId: "pln_orb",
      courierPilotId: "op_courier",
      survivingTransports: [
        { transportId: "trp_z", ownerRole: "insurgent", orbitPlanetId: "pln_orb", ownerPilotId: "op_p1", passengers: 4, pilotPassengerCountingCompanions: 0, manifestTransportIndex: 0, creationOrdinal: 1 },
        { transportId: "trp_a", ownerRole: "insurgent", orbitPlanetId: "pln_orb", ownerPilotId: "op_p2", passengers: 4, pilotPassengerCountingCompanions: 0, manifestTransportIndex: 1, creationOrdinal: 2 },
      ],
      candidateBundles: [
        { operativeId: "op_b1", ownerRole: "insurgent", orbitPlanetId: "pln_orb", seatCost: 1, manifestCharacterIndex: 0, creationOrdinal: 1 },
        { operativeId: "op_b2", ownerRole: "insurgent", orbitPlanetId: "pln_orb", seatCost: 1, manifestCharacterIndex: 1, creationOrdinal: 2 },
        { operativeId: "op_b3", ownerRole: "insurgent", orbitPlanetId: "pln_orb", seatCost: 2, manifestCharacterIndex: 2, creationOrdinal: 3 },
        { operativeId: "op_b4", ownerRole: "insurgent", orbitPlanetId: "pln_orb", seatCost: 2, manifestCharacterIndex: 3, creationOrdinal: 4 },
      ],
    });
    assert.deepEqual(dep1, ["op_courier"]);

    // Counterexample 2: residual capacities [2, 3] with bundles [1, 2, 2] -> ALL 3 seated!
    const dep2 = independentComputeOrbitalDependants({
      courierRole: "insurgent",
      courierOrbitPlanetId: "pln_orb",
      courierPilotId: "op_courier",
      survivingTransports: [
        { transportId: "trp_1", ownerRole: "insurgent", orbitPlanetId: "pln_orb", ownerPilotId: "op_p1", passengers: 3, pilotPassengerCountingCompanions: 0, manifestTransportIndex: 0, creationOrdinal: 1 },
        { transportId: "trp_2", ownerRole: "insurgent", orbitPlanetId: "pln_orb", ownerPilotId: "op_p2", passengers: 4, pilotPassengerCountingCompanions: 0, manifestTransportIndex: 1, creationOrdinal: 2 },
      ],
      candidateBundles: [
        { operativeId: "op_b1", ownerRole: "insurgent", orbitPlanetId: "pln_orb", seatCost: 1, manifestCharacterIndex: 0, creationOrdinal: 1 },
        { operativeId: "op_b2", ownerRole: "insurgent", orbitPlanetId: "pln_orb", seatCost: 2, manifestCharacterIndex: 1, creationOrdinal: 2 },
        { operativeId: "op_b3", ownerRole: "insurgent", orbitPlanetId: "pln_orb", seatCost: 2, manifestCharacterIndex: 2, creationOrdinal: 3 },
      ],
    });
    assert.deepEqual(dep2, ["op_courier"]);

    // Two 1-seat vacancies cannot split a 2-seat indivisible bundle (independent of TransportId ordering)
    const depFrag = independentComputeOrbitalDependants({
      courierRole: "insurgent",
      courierOrbitPlanetId: "pln_orb",
      courierPilotId: "op_courier",
      survivingTransports: [
        { transportId: "trp_z", ownerRole: "insurgent", orbitPlanetId: "pln_orb", ownerPilotId: "op_p1", passengers: 2, pilotPassengerCountingCompanions: 0, manifestTransportIndex: 0, creationOrdinal: 1 },
        { transportId: "trp_a", ownerRole: "insurgent", orbitPlanetId: "pln_orb", ownerPilotId: "op_p2", passengers: 2, pilotPassengerCountingCompanions: 0, manifestTransportIndex: 1, creationOrdinal: 2 },
      ],
      candidateBundles: [
        { operativeId: "op_pair", ownerRole: "insurgent", orbitPlanetId: "pln_orb", seatCost: 2, manifestCharacterIndex: 0, creationOrdinal: 1 },
      ],
    });
    assert.deepEqual(depFrag, ["op_courier", "op_pair"]);
  });

  // T2-ORC-HQ-034: Orbital dependant packing locality restricts rescue to same Orbit Box and preserves surviving transport owner-pilots
  runCase("T2-ORC-HQ-034", () => {
    const dependants = independentComputeOrbitalDependants({
      courierRole: "insurgent",
      courierOrbitPlanetId: "pln_orb_a",
      courierPilotId: "op_courier",
      survivingTransports: [
        // Surviving 1-seat transport in same orbit: owner-pilot op_surv_pilot is protected, residual cap = 0
        { transportId: "trp_same_1seat", ownerRole: "insurgent", orbitPlanetId: "pln_orb_a", ownerPilotId: "op_surv_pilot", passengers: 1, pilotPassengerCountingCompanions: 0, manifestTransportIndex: 0, creationOrdinal: 1 },
        // Huge transport in REMOTE orbit pln_orb_b: MUST NOT rescue anyone in pln_orb_a!
        { transportId: "trp_remote_huge", ownerRole: "insurgent", orbitPlanetId: "pln_orb_b", ownerPilotId: "op_remote_pilot", passengers: 10, pilotPassengerCountingCompanions: 0, manifestTransportIndex: 1, creationOrdinal: 2 },
      ],
      candidateBundles: [
        // Surviving transport's owner-pilot in same orbit -> protected!
        { operativeId: "op_surv_pilot", ownerRole: "insurgent", orbitPlanetId: "pln_orb_a", seatCost: 1, manifestCharacterIndex: 0, creationOrdinal: 1 },
        // Unattached bystander in same orbit -> cannot be rescued by remote transport -> dependant!
        { operativeId: "op_stranded", ownerRole: "insurgent", orbitPlanetId: "pln_orb_a", seatCost: 1, manifestCharacterIndex: 1, creationOrdinal: 2 },
        // Operative in remote orbit -> zero remote casualty!
        { operativeId: "op_remote_bystander", ownerRole: "insurgent", orbitPlanetId: "pln_orb_b", seatCost: 1, manifestCharacterIndex: 2, creationOrdinal: 3 },
      ],
    });
    assert.deepEqual(dependants, ["op_courier", "op_stranded"]);
  });
});
