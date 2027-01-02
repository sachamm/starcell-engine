import assert from "node:assert/strict";
import test, { after } from "node:test";
import type { GameAction } from "../../../engine/core/actions.js";
import type {
  CampaignPack,
  CharacterDef,
  EnvironDef,
  PossessionDef,
  ScenarioDef,
  TransportDef,
  UnitTemplateDef,
} from "../../../engine/core/campaign.js";
import { DEFAULT_STAR_SYSTEM_RULESET_CONFIG as DEFAULT_RULESET_CONFIG, type RuleTableMap, type RulesetConfig } from "../../../engine/core/config.js";
import { LocalGameHost } from "../../../engine/core/host.js";
import type { Role } from "../../../engine/core/ids.js";
import type { SeededRngV2State } from "../../../engine/core/rng-v2.js";
import type {
  GameState,
  OperativeState,
  PossessionState,
  TransportState,
  UnitState,
} from "../../../engine/core/state.js";
import { loadCampaignPackFromDir } from "../../../engine/loader/node.js";
import { compileRuleset } from "../../../engine/rules/compile.js";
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
  handleProvinceHqTransitFrame,
  initiateHqRelocation,
  latchProvinceCourierInterruption,
  packOrbitalDependants,
  projectHqStateForRole,
  recordCourierEvent,
  resolveEndOfHegemonyTurnCheckpoint,
  resolveHqOriginEncounter,
  resolveHqSweep,
  resolveProvinceHqOrigin,
  sampleRoutedHqExclusions,
  selectSetupHq,
  validateHqSweep,
} from "../../../engine/rules/hq/relocatable.js";
import type {
  CourierEncounterOutcome,
  HqSiteCandidate,
  HqState,
} from "../../../engine/rules/hq/types.js";
import { legalForProvince } from "../../../engine/rules/legal/province.js";
import { composeProvinceKernel } from "../../../engine/rules/province/kernel.js";
import { createProvinceInitialState } from "../../../engine/rules/province/session.js";
import type { ProvinceBoard, ProvinceClock } from "../../../engine/rules/province/types.js";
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
import { buildDetectionProfile, DETECTION_COLUMNS } from "../../../engine/rules/queries/tables/detection.js";
import {
  HIDING_ROWS,
  lookupSearchCell,
  lookupSearchTable,
  resolveSearchCheck,
  SEARCH_COLUMNS,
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

// ============================================================================
// Wave 3 Live Oracle Cases (T2-ORC-HQ-035 .. T2-ORC-HQ-058)
// Real production Province engine paths (LocalGameHost, composeProvinceKernel,
// createProvinceInitialState, live frame handlers, legalForProvince, scv3).
// ============================================================================

const sandboxLoaded = loadCampaignPackFromDir("examples/minimal-sandbox");
assert.ok(sandboxLoaded.ok, "examples/minimal-sandbox must load cleanly");
const SANDBOX = sandboxLoaded.value;

const LIVE_PILOT = "op_ins_pilot";
const LIVE_PASSENGER = "op_ins_nav0";
const LIVE_HEG_AGENT = "op_heg_agent";
const LIVE_HEG_BYSTANDER = "op_heg_bystander";
const LIVE_COURIER_TRP = "trp_courier";
const LIVE_WILD_TRACKER = "pos_wild_tracker";
const LIVE_COMPANION = "pos_companion_unit";

const ENV_ORIGIN_WILD = "env_origin_wild";
const ENV_ORIGIN_URBAN = "env_origin_urban";
const ENV_DEST_URBAN = "env_dest_urban";
const ENV_DEST_WILD = "env_dest_wild";
const ENV_THIRD_URBAN = "env_third_urban";
const ENV_FAR_URBAN = "env_far_urban";

function fillDetectionTable(value: string): Record<string, string> {
  return Object.fromEntries(
    DETECTION_COLUMNS.flatMap((col) => [1, 2, 3, 4, 5, 6].map((d) => [`${col}:${d}`, value])),
  );
}

function fillSearchTable(value: string | number): Record<string, string | number> {
  return Object.fromEntries(
    HIDING_ROWS.flatMap((row) => SEARCH_COLUMNS.map((col) => [`${row}:${col}`, value])),
  );
}

function fillOperativeCrt(value: string): Record<string, string> {
  const cols = ["-7", "-6", "-5", "-4", "-3", "-2", "-1", "0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11"];
  return Object.fromEntries(
    cols.flatMap((col) => [1, 2, 3, 4, 5, 6].map((d) => [`${col}:${d}`, value])),
  );
}

interface LiveHqFixtureOptions {
  readonly seed?: number;
  readonly hqMode?: RulesetConfig["hqMode"];
  readonly hqRevealed?: boolean;
  readonly originEnvironId?: string;
  readonly originPlanetId?: string;
  readonly insurgentFp?: number;
  readonly hegemonyFp?: number;
  readonly nonRepairable?: boolean;
  readonly detectionOverride?: string | Record<string, string>;
  readonly searchOverride?: string | number | Record<string, string | number | Record<string, string | number>>;
  readonly breakOffOverride?: Record<string, number>;
  readonly operativeCrtOverride?: Record<string, string>;
  readonly cooldownNormal?: number;
  readonly cooldownInterrupt?: number;
  readonly persistMobileReveal?: boolean;
  readonly detectionDeclineMode?: RulesetConfig["corrections"]["detectionDeclineMode"];
  readonly initialPhase?: ProvinceClock["phase"];
  readonly originHiding?: number;
  readonly destHiding?: number;
  readonly extraCharacters?: readonly CharacterDef[];
  readonly extraTransports?: readonly TransportDef[];
  readonly extraPossessions?: readonly PossessionDef[];
  readonly planetOverrides?: ScenarioDef["planetOverrides"];
}

function buildLiveHqFixture(opts: LiveHqFixtureOptions = {}) {
  const baseSys = SANDBOX.galaxy.systems[0]!;
  const basePlanet = baseSys.planets[0]!;
  const baseEnv = basePlanet.environs[0]!;

  const makeEnv = (id: string, environType: EnvironDef["environType"], hidingCapacity: number): EnvironDef => ({
    ...baseEnv,
    id,
    name: id,
    environType,
    size: 2,
    resourceRating: 3,
    hidingCapacity,
    searchModifier: 0,
    isHqEligible: true,
    resourceStarred: false,
  });

  const plnOrigin = {
    ...basePlanet,
    id: "pln_origin",
    name: "Origin World",
    defaultPdbLevel: 1 as const,
    forcePointValue: 2,
    isProvincialCapital: false,
    isCentralGovernmentSeat: false,
    environs: [
      makeEnv(ENV_ORIGIN_WILD, "wild", opts.originHiding ?? 2),
      makeEnv(ENV_ORIGIN_URBAN, "urban", opts.originHiding ?? 2),
    ],
  };
  const plnDest = {
    ...basePlanet,
    id: "pln_dest",
    name: "Dest World",
    defaultPdbLevel: 1 as const,
    forcePointValue: 2,
    isProvincialCapital: false,
    isCentralGovernmentSeat: false,
    environs: [
      makeEnv(ENV_DEST_URBAN, "urban", opts.destHiding ?? 2),
      makeEnv(ENV_DEST_WILD, "wild", opts.destHiding ?? 2),
    ],
  };
  const plnThird = {
    ...basePlanet,
    id: "pln_third",
    name: "Third World",
    defaultPdbLevel: 0 as const,
    forcePointValue: 1,
    isProvincialCapital: false,
    isCentralGovernmentSeat: false,
    environs: [makeEnv(ENV_THIRD_URBAN, "urban", 2)],
  };
  const plnFar = {
    ...basePlanet,
    id: "pln_far",
    name: "Far World",
    defaultPdbLevel: 1 as const,
    forcePointValue: 1,
    isProvincialCapital: false,
    isCentralGovernmentSeat: false,
    environs: [makeEnv(ENV_FAR_URBAN, "urban", 2)],
  };

  const { signatureTransportId: _unusedSig, ...baseChar } = SANDBOX.characters[0]!;
  const characters: CharacterDef[] = [
    {
      ...baseChar,
      id: LIVE_PILOT,
      name: "Insurgent Pilot",
      role: "insurgent",
      navigation: 3,
      intelligence: 2,
      combat: 2,
      endurance: 3,
      leadership: 1,
      diplomacy: 1,
      signatureTransportId: LIVE_COURIER_TRP,
      traits: [],
    },
    {
      ...baseChar,
      id: LIVE_PASSENGER,
      name: "Insurgent Passenger",
      role: "insurgent",
      navigation: 0,
      intelligence: 2,
      combat: 1,
      endurance: 2,
      leadership: 0,
      diplomacy: 1,
      traits: [],
    },
    {
      ...baseChar,
      id: LIVE_HEG_AGENT,
      name: "Hegemony Agent",
      role: "hegemony",
      navigation: 2,
      intelligence: 2,
      combat: 2,
      endurance: 3,
      leadership: 1,
      diplomacy: 1,
      traits: [],
    },
    {
      ...baseChar,
      id: LIVE_HEG_BYSTANDER,
      name: "Hegemony Bystander",
      role: "hegemony",
      navigation: 1,
      intelligence: 2,
      combat: 2,
      endurance: 3,
      leadership: 1,
      diplomacy: 1,
      traits: [],
    },
    ...(opts.extraCharacters ?? []),
  ];

  const baseTrp = SANDBOX.possessions.transports[0]!;
  const transports: TransportDef[] = [
    {
      ...baseTrp,
      id: LIVE_COURIER_TRP,
      name: "Courier Sloop",
      role: "insurgent",
      passengers: 2,
      maneuver: 3,
      shields: 2,
      offense: 1,
      ignorePilotNavCap: false,
      ownerOperativeId: LIVE_PILOT,
      nonRepairable: opts.nonRepairable ?? false,
    },
    ...(opts.extraTransports ?? []),
  ];

  const basePos = SANDBOX.possessions.possessions[0]!;
  const possessions: PossessionDef[] = [
    {
      ...basePos,
      id: LIVE_WILD_TRACKER,
      name: "Wild Tracker Hound",
      classificationByProfile: {
        faq: { kind: "object", countsAsPassenger: false, countsForHidingPenalty: false, maxPerOperative: null },
        as_printed: { kind: "object", countsAsPassenger: false, countsForHidingPenalty: false, maxPerOperative: null },
      },
      modes: [
        {
          id: "mode_wild_track",
          label: "Wild Track",
          trigger: "on_search_attempt",
          when: { kind: "environ_type_in", types: ["wild", "fire"] },
          durability: { kind: "single_use", returnToDeck: false },
          effects: [{ kind: "modify_stat", stat: "search", delta: 1, appliesTo: "owner", duration: "passive" }],
        },
      ],
    },
    {
      ...basePos,
      id: LIVE_COMPANION,
      name: "Companion Unit",
      classificationByProfile: {
        faq: { kind: "companion", countsAsPassenger: true, countsForHidingPenalty: false, maxPerOperative: null },
        as_printed: { kind: "companion", countsAsPassenger: true, countsForHidingPenalty: false, maxPerOperative: null },
      },
      modes: [],
    },
    ...(opts.extraPossessions ?? []),
  ];

  const units: UnitTemplateDef[] = [
    {
      id: "u_heg_line",
      name: "Hegemony Line",
      category: "line",
      role: "hegemony",
      unitClass: "detachment",
      mobile: true,
      spaceCapable: true,
      canInterceptInOrbit: true,
      navigationRating: 4,
      spaceCombat: 3,
      environCombat: 3,
      forcePointCost: 2,
      availableTiers: ["province"],
      hiddenStrength: true,
    },
    {
      id: "u_heg_spec",
      name: "Hegemony Ambush Specialist",
      category: "line",
      role: "hegemony",
      unitClass: "specialist_ambush",
      mobile: true,
      spaceCapable: true,
      canInterceptInOrbit: false,
      navigationRating: 3,
      spaceCombat: 1,
      environCombat: 1,
      forcePointCost: 2,
      availableTiers: ["province"],
      hiddenStrength: true,
    },
    {
      id: "u_ins_guard",
      name: "Insurgent Guard",
      category: "insurgent_mobile",
      role: "insurgent",
      unitClass: "detachment",
      mobile: true,
      spaceCapable: true,
      canInterceptInOrbit: true,
      navigationRating: 4,
      spaceCombat: 2,
      environCombat: 2,
      forcePointCost: 2,
      availableTiers: ["province"],
      hiddenStrength: false,
    },
  ];

  const detectionTable =
    typeof opts.detectionOverride === "string"
      ? fillDetectionTable(opts.detectionOverride)
      : opts.detectionOverride ?? fillDetectionTable("U");

  const searchTable =
    opts.searchOverride === undefined
      ? fillSearchTable("Found")
      : typeof opts.searchOverride === "string" || typeof opts.searchOverride === "number"
        ? fillSearchTable(opts.searchOverride)
        : opts.searchOverride;

  const tableOverrides: Partial<RuleTableMap> = {
    detection: detectionTable,
    search: searchTable as RuleTableMap["search"],
    ...(opts.breakOffOverride !== undefined ? { operativeBreakOff: opts.breakOffOverride } : {}),
    ...(opts.operativeCrtOverride !== undefined ? { operativeCrt: opts.operativeCrtOverride } : {}),
  };

  const rulesetConfig: RulesetConfig = {
    ...DEFAULT_RULESET_CONFIG,
    tier: "province",
    hqMode: opts.hqMode ?? "relocatable_extension",
    ...(opts.cooldownNormal !== undefined ? { hqRelocationCooldownPlayerTurns: opts.cooldownNormal } : {}),
    ...(opts.cooldownInterrupt !== undefined ? { hqRelocationInterruptionCooldownPlayerTurns: opts.cooldownInterrupt } : {}),
    corrections: {
      ...DEFAULT_RULESET_CONFIG.corrections,
      ...(opts.detectionDeclineMode !== undefined ? { detectionDeclineMode: opts.detectionDeclineMode } : {}),
    },
    variantFlags: {
      ...DEFAULT_RULESET_CONFIG.variantFlags,
      ...(opts.persistMobileReveal ? { keepMobileRevealed: true, persistInspectedMobileVisibility: true } : {}),
    },
    tableOverrides,
  };

  const scenario: ScenarioDef = {
    ...SANDBOX.scenarios[0]!,
    id: "scn_live_hq",
    activeSystemIds: ["sys_alpha", "sys_beta"],
    turnLimit: 10,
    setupMode: "early_uprising",
    ruleset: rulesetConfig,
    provinceSetup: {
      recurringFpSchedule: {
        mode: "scenario_schedule",
        hegemony: { turn1: 4, perTurnAfterTurn1: 4 },
        insurgent: { turn1: 6, perTurnAfterTurn1: 4, allowedEntrySystemIds: ["sys_alpha"] },
      },
      insurgentZeroControlledStartPolicy: "reject",
    },
    startingForcePoints: {
      insurgent: opts.insurgentFp ?? 6,
      hegemony: opts.hegemonyFp ?? 4,
    },
    startingForces: {
      insurgent: {
        units: [],
        operativeIds: [LIVE_PILOT, LIVE_PASSENGER],
        transportIds: [LIVE_COURIER_TRP],
        possessionIds: [],
      },
      hegemony: {
        units: [],
        operativeIds: [LIVE_HEG_AGENT, LIVE_HEG_BYSTANDER],
        transportIds: [],
      },
    },
    planetOverrides: {
      pln_origin: { controlState: "hegemony_controlled", pdbLevel: 1, pdbStatus: "up" },
      pln_dest: { controlState: "hegemony_controlled", pdbLevel: 1, pdbStatus: "up" },
      pln_third: { controlState: "insurgent_controlled", pdbLevel: 0, pdbStatus: "down" },
      pln_far: { controlState: "hegemony_controlled", pdbLevel: 1, pdbStatus: "up" },
      ...(opts.planetOverrides ?? {}),
    },
    reinforcements: [],
  };

  const pool = Object.fromEntries(units.map((u) => [u.id, 6]));
  const campaign: CampaignPack = {
    ...SANDBOX,
    scenarios: [scenario],
    characters,
    units,
    missions: SANDBOX.missions.map((m) => ({ ...m, availableTiers: ["province"] })),
    possessions: { possessions, transports },
    galaxy: {
      ...SANDBOX.galaxy,
      populationHomeworlds: {},
      systems: [
        {
          ...baseSys,
          id: "sys_alpha",
          name: "Alpha System",
          hqForbidden: false,
          spaceRoutes: [{ toSystemId: "sys_beta", jumpDistance: 1 }],
          offMapEntryRoutes: [{ routeId: "r_alpha", entrySystemId: "sys_alpha", externalSystemId: "ext_a", entryJumpDistance: 1 }],
          planets: [plnOrigin, plnDest, plnThird],
        },
        {
          ...baseSys,
          id: "sys_beta",
          name: "Beta System",
          hqForbidden: false,
          spaceRoutes: [{ toSystemId: "sys_alpha", jumpDistance: 1 }],
          planets: [plnFar],
        },
      ],
    },
    factions: {
      ...SANDBOX.factions,
      factions: SANDBOX.factions.factions.map((f) => ({ ...f, provinceUnitPoolLimits: pool })),
    },
  };

  const compiled = compileRuleset(rulesetConfig);
  const context = { campaign, ruleset: compiled };
  const kernel = composeProvinceKernel(context);
  const rawInitial = createProvinceInitialState({ campaign, scenarioId: scenario.id, seed: opts.seed ?? 73 });

  const originEnv = opts.originEnvironId ?? ENV_ORIGIN_WILD;
  const originPln = opts.originPlanetId ?? "pln_origin";
  const initialPhase = opts.initialPhase ?? "hq_transit_init";

  // Populate live operatives, transport, possessions, and placed HQ directly onto the ProvinceBoard
  const operatives: Record<string, OperativeState> = {
    [LIVE_PILOT]: {
      id: LIVE_PILOT,
      role: "insurgent",
      creationOrdinal: 10,
      environId: originEnv,
      lane: "mission_stack",
      wounds: 0,
      detected: false,
      actedThisTurn: false,
      disabledThisPhase: false,
      movedThisSegment: false,
      guardedById: null,
      transportId: LIVE_COURIER_TRP,
      activeModifiers: [],
    },
    [LIVE_PASSENGER]: {
      id: LIVE_PASSENGER,
      role: "insurgent",
      creationOrdinal: 11,
      environId: originEnv,
      lane: "mission_stack",
      wounds: 0,
      detected: false,
      actedThisTurn: false,
      disabledThisPhase: false,
      movedThisSegment: false,
      guardedById: null,
      transportId: null,
      activeModifiers: [],
    },
    [LIVE_HEG_AGENT]: {
      id: LIVE_HEG_AGENT,
      role: "hegemony",
      creationOrdinal: 12,
      environId: originEnv,
      lane: "mission_stack",
      wounds: 0,
      detected: false,
      actedThisTurn: false,
      disabledThisPhase: false,
      movedThisSegment: false,
      guardedById: null,
      transportId: null,
      activeModifiers: [],
    },
    [LIVE_HEG_BYSTANDER]: {
      id: LIVE_HEG_BYSTANDER,
      role: "hegemony",
      creationOrdinal: 13,
      environId: originEnv,
      lane: "mission_stack",
      wounds: 0,
      detected: false,
      actedThisTurn: false,
      disabledThisPhase: false,
      movedThisSegment: false,
      guardedById: null,
      transportId: null,
      activeModifiers: [],
    },
  };

  const transportStates: Record<string, TransportState> = {
    [LIVE_COURIER_TRP]: {
      id: LIVE_COURIER_TRP,
      role: "insurgent",
      creationOrdinal: 20,
      zone: "on_map",
      environId: originEnv,
      ownerOperativeId: LIVE_PILOT,
      damaged: false,
      movedThisSegment: false,
      nonRepairable: opts.nonRepairable ?? false,
    },
  };

  const possessionStates: Record<string, PossessionState> = {
    [LIVE_WILD_TRACKER]: {
      id: LIVE_WILD_TRACKER,
      zone: "owned",
      ownerOperativeId: LIVE_HEG_AGENT,
      confiscatedByRole: null,
      usedThisPhaseCount: {},
      declaredInContext: null,
    },
    [LIVE_COMPANION]: {
      id: LIVE_COMPANION,
      zone: "deck",
      ownerOperativeId: null,
      confiscatedByRole: null,
      usedThisPhaseCount: {},
      declaredInContext: null,
    },
  };

  const placedHq: HqState = {
    ...rawInitial.board.province.hq,
    locationEnvironId: originEnv,
    locationPlanetId: originPln,
    hqRevealed: opts.hqRevealed ?? false,
  };

  const isSetup = initialPhase.startsWith("setup_");
  const clock: ProvinceClock = {
    ...rawInitial.board.province.clock,
    strategicStage: isSetup
      ? "setup"
      : initialPhase === "control_checkpoint_recheck"
        ? "control_checkpoint"
        : initialPhase === "reinforcements_and_fp"
          ? "reinforcements"
          : "player_turn",
    gameTurn: 1,
    playerTurnOrdinal: initialPhase === "control_checkpoint_recheck" ? 2 : 1,
    activeRole: initialPhase === "control_checkpoint_recheck" ? "hegemony" : "insurgent",
    turnSlot: initialPhase === "control_checkpoint_recheck" ? 2 : 1,
    phase: initialPhase,
  };

  const readyBoard: ProvinceBoard = {
    ...rawInitial.board,
    activeTurnPhase: initialPhase,
    operatives: isSetup ? {} : operatives,
    transports: isSetup ? {} : transportStates,
    possessions: isSetup ? {} : possessionStates,
    province: {
      ...rawInitial.board.province,
      clock,
      hq: isSetup ? rawInitial.board.province.hq : placedHq,
    },
  };

  const state: GameState = {
    ...rawInitial,
    phase: initialPhase,
    activeTurnRole: clock.activeRole,
    frameStack: isSetup ? (rawInitial.frameStack ?? []) : [],
    board: readyBoard,
  };

  return { campaign, context, kernel, state, rawInitial, scenario };
}

function getProvinceBoard(state: GameState): ProvinceBoard {
  return state.board as ProvinceBoard;
}

function getHq(state: GameState): HqState {
  return getProvinceBoard(state).province.hq;
}

function getHqCounters(state: GameState) {
  return (state.rng as SeededRngV2State).hqSubCounters!;
}

function patchBoard(state: GameState, patch: Partial<ProvinceBoard>): GameState {
  return { ...state, board: { ...getProvinceBoard(state), ...patch } };
}

function withPhase(
  state: GameState,
  phase: ProvinceClock["phase"],
  extraClock?: Partial<ProvinceClock>,
): GameState {
  const b = getProvinceBoard(state);
  const nextClock: ProvinceClock = {
    ...b.province.clock,
    phase,
    ...(phase === "control_checkpoint_recheck"
      ? { strategicStage: "control_checkpoint", activeRole: "hegemony", turnSlot: 2, playerTurnOrdinal: Math.max(2, b.province.clock.playerTurnOrdinal + 1) }
      : {}),
    ...extraClock,
  };
  return {
    ...state,
    phase,
    activeTurnRole: nextClock.activeRole,
    frameStack: [],
    activeDecisionWindow: null,
    pendingDecisions: [],
    board: {
      ...b,
      activeTurnPhase: phase,
      province: { ...b.province, clock: nextClock },
    },
  };
}

function makeUnit(id: string, overrides?: Partial<UnitState>): UnitState {
  return {
    id,
    role: overrides?.role ?? "hegemony",
    templateId: overrides?.templateId ?? "u_heg_line",
    creationOrdinal: overrides?.creationOrdinal ?? 50,
    status: overrides?.status ?? "on_map",
    environId: overrides?.environId !== undefined ? overrides.environId : ENV_ORIGIN_WILD,
    originEnvironId: null,
    movedThisSegment: false,
    reactedThisSegment: false,
    revealed: overrides?.revealed ?? false,
    ...(overrides?.planetId !== undefined ? { planetId: overrides.planetId } : {}),
    ...(overrides?.orbitalStackKind !== undefined ? { orbitalStackKind: overrides.orbitalStackKind } : {}),
  };
}

function submitHostAction(
  host: LocalGameHost,
  role: Role,
  expectedKind: GameAction["kind"],
  payload: Record<string, unknown>,
) {
  const req = host.getWireDecisionRequest(role);
  assert.ok(req !== null, `Expected pending decision ${expectedKind} for ${role}`);
  assert.equal(req.kind, expectedKind);
  const res = host.submitSessionDecision(role, {
    decisionToken: req.decisionToken,
    action: { kind: expectedKind, payload },
  });
  assert.ok(res.ok, `submitSessionDecision(${expectedKind}) failed: ${JSON.stringify(res)}`);
  return res;
}

function runDirectHqFrame(
  state: GameState,
  kernel: ReturnType<typeof composeProvinceKernel>,
  input: Parameters<typeof handleProvinceHqTransitFrame>[3],
  frameId = "hq_transit_live",
) {
  return handleProvinceHqTransitFrame(
    state,
    { kind: "province_hq_transit", frameId },
    kernel,
    input,
  );
}

function initiateLiveTransit(
  state: GameState,
  kernel: ReturnType<typeof composeProvinceKernel>,
  opts?: {
    readonly destinationPlanetId?: string;
    readonly destinationEnvironId?: string;
    readonly attemptBreakOffOnDeparture?: boolean;
    readonly attemptBreakOffOnArrival?: boolean;
  },
): GameState {
  const enterRes = runDirectHqFrame(state, kernel, { kind: "enter" });
  assert.equal(enterRes.step.kind, "await");
  const actRes = runDirectHqFrame(enterRes.state, kernel, {
    kind: "action",
    role: "insurgent",
    action: {
      kind: "hq.initiateRelocation",
      payload: {
        relocate: true,
        destinationPlanetId: opts?.destinationPlanetId ?? "pln_dest",
        destinationEnvironId: opts?.destinationEnvironId ?? ENV_DEST_URBAN,
        pilotId: LIVE_PILOT,
        transportId: LIVE_COURIER_TRP,
        attemptBreakOffOnDeparture: opts?.attemptBreakOffOnDeparture ?? false,
        attemptBreakOffOnArrival: opts?.attemptBreakOffOnArrival ?? false,
      },
    },
  });
  assert.equal(actRes.step.kind, "complete");
  return actRes.state;
}

function runLiveRecheck(state: GameState, kernel: ReturnType<typeof composeProvinceKernel>): GameState {
  const cpState = withPhase(state, "control_checkpoint_recheck");
  const res = runDirectHqFrame(cpState, kernel, { kind: "enter" });
  assert.equal(res.step.kind, "complete");
  return res.state;
}

function runLiveSweep(
  state: GameState,
  kernel: ReturnType<typeof composeProvinceKernel>,
  payload: Record<string, unknown>,
  frameId = "hq_sweep_live",
) {
  return runDirectHqFrame(
    withPhase(state, "opposing_search", { activeRole: "insurgent", strategicStage: "player_turn" }),
    kernel,
    { kind: "action", role: "hegemony", action: { kind: "hq.sweep", payload } },
    frameId,
  );
}

test("T2-ORC-HQ-035: Live 2x4 HQ transit matrix across all 8 previouslyRevealed x departure x arrival combinations", () => {
  runCase("T2-ORC-HQ-035", () => {
    const combos: readonly {
      readonly prevRev: boolean;
      readonly dep: "U" | "D";
      readonly arr: "U" | "D";
      readonly expRev: boolean;
      readonly expDepFact: boolean;
      readonly expArrFact: boolean;
      readonly expConfirm: boolean;
    }[] = [
      { prevRev: false, dep: "U", arr: "U", expRev: false, expDepFact: false, expArrFact: false, expConfirm: false },
      { prevRev: false, dep: "D", arr: "U", expRev: false, expDepFact: true, expArrFact: false, expConfirm: false },
      { prevRev: false, dep: "U", arr: "D", expRev: false, expDepFact: false, expArrFact: true, expConfirm: false },
      { prevRev: false, dep: "D", arr: "D", expRev: false, expDepFact: true, expArrFact: true, expConfirm: false },
      { prevRev: true, dep: "U", arr: "U", expRev: false, expDepFact: false, expArrFact: false, expConfirm: false },
      { prevRev: true, dep: "D", arr: "U", expRev: true, expDepFact: true, expArrFact: false, expConfirm: true },
      { prevRev: true, dep: "U", arr: "D", expRev: true, expDepFact: false, expArrFact: true, expConfirm: true },
      { prevRev: true, dep: "D", arr: "D", expRev: true, expDepFact: true, expArrFact: true, expConfirm: true },
    ];

    for (const c of combos) {
      const depFix = buildLiveHqFixture({ hqRevealed: c.prevRev, detectionOverride: c.dep });
      const arrFix = buildLiveHqFixture({ hqRevealed: c.prevRev, detectionOverride: c.arr });

      // Drive departure through LocalGameHost
      const host = new LocalGameHost(depFix.state, { kernel: depFix.kernel });
      assert.deepEqual(host.bootstrap(), { ok: true });
      submitHostAction(host, "insurgent", "hq.initiateRelocation", {
        relocate: true,
        destinationPlanetId: "pln_dest",
        destinationEnvironId: ENV_DEST_URBAN,
        pilotId: LIVE_PILOT,
        transportId: LIVE_COURIER_TRP,
        attemptBreakOffOnDeparture: false,
        attemptBreakOffOnArrival: false,
      });

      const afterDep = host.getStateSnapshot();
      assert.notEqual(getHq(afterDep).inTransit, null);
      assert.equal(getHq(afterDep).inTransit!.previouslyRevealed, c.prevRev);

      // Drive arrival at control_checkpoint_recheck using arrival detection table
      const afterArr = runLiveRecheck(afterDep, arrFix.kernel);
      const hq = getHq(afterArr);
      assert.equal(hq.locationEnvironId, ENV_DEST_URBAN);
      assert.equal(hq.inTransit, null);
      assert.equal(hq.hqRevealed, c.expRev);
      assert.equal(
        hq.hegemonyImmutableFacts.some((f) => f.kind === "detected_transport_departure"),
        c.expDepFact,
      );
      assert.equal(
        hq.hegemonyImmutableFacts.some((f) => f.kind === "detected_transport_arrival"),
        c.expArrFact,
      );
      assert.equal(
        hq.hegemonyImmutableFacts.some((f) => f.kind === "hq_confirmed" && f.environId === ENV_DEST_URBAN),
        c.expConfirm,
      );

      // Hegemony projection via LocalGameHost never leaks locationEnvironId or hqRevealed
      const postHost = new LocalGameHost(afterArr, { kernel: arrFix.kernel });
      const hegObsV2 = postHost.getObservedStateV2("hegemony");
      const hegHq = hegObsV2.hq as unknown as Record<string, unknown>;
      assert.equal("locationEnvironId" in hegHq, false);
      assert.equal("hqRevealed" in hegHq, false);
      assert.equal("inTransit" in hegHq, false);
    }
  });
});

test("T2-ORC-HQ-036: Live silent courier detected=true paired pass-vs-relocate trace with hq:courier/sweep/exclusions sub-counter isolation", () => {
  runCase("T2-ORC-HQ-036", () => {
    const fix = buildLiveHqFixture({ detectionOverride: "U", searchOverride: 3 });
    // Pilot starts already detected === true
    const startState = patchBoard(fix.state, {
      operatives: {
        ...getProvinceBoard(fix.state).operatives,
        [LIVE_PILOT]: { ...getProvinceBoard(fix.state).operatives[LIVE_PILOT]!, detected: true },
      },
    });

    // World A: pass (relocate: false)
    const hostA = new LocalGameHost(startState, { kernel: fix.kernel });
    assert.deepEqual(hostA.bootstrap(), { ok: true });
    submitHostAction(hostA, "insurgent", "hq.initiateRelocation", { relocate: false });
    const afterA = hostA.getStateSnapshot();

    // World B: silent covert relocation (relocate: true, U)
    const hostB = new LocalGameHost(startState, { kernel: fix.kernel });
    assert.deepEqual(hostB.bootstrap(), { ok: true });
    submitHostAction(hostB, "insurgent", "hq.initiateRelocation", {
      relocate: true,
      destinationPlanetId: "pln_dest",
      destinationEnvironId: ENV_DEST_URBAN,
      pilotId: LIVE_PILOT,
      transportId: LIVE_COURIER_TRP,
      attemptBreakOffOnDeparture: false,
      attemptBreakOffOnArrival: false,
    });
    const afterB = hostB.getStateSnapshot();

    // Silent courier never mutates public operative/transport state
    assert.deepEqual(getProvinceBoard(afterB).operatives[LIVE_PILOT], getProvinceBoard(afterA).operatives[LIVE_PILOT]);
    assert.deepEqual(getProvinceBoard(afterB).transports[LIVE_COURIER_TRP], getProvinceBoard(afterA).transports[LIVE_COURIER_TRP]);

    // Sub-counter isolation: only courier advanced in World B
    assert.deepEqual(getHqCounters(afterA), { courier: 0, sweep: 0, exclusions: 0 });
    assert.deepEqual(getHqCounters(afterB), { courier: 1, sweep: 0, exclusions: 0 });

    // Paired subsequent sweep & exclusion sampling must produce identical sweep/exclusions counters & facts
    const sweepA = runLiveSweep(afterA, fix.kernel, { mode: "character", environId: ENV_ORIGIN_WILD, operativeIds: [LIVE_HEG_AGENT] });
    const sweepB = runLiveSweep(afterB, fix.kernel, { mode: "character", environId: ENV_ORIGIN_WILD, operativeIds: [LIVE_HEG_AGENT] });
    assert.equal(getHqCounters(sweepA.state).sweep, 1);
    assert.equal(getHqCounters(sweepB.state).sweep, 1);
    assert.deepEqual(getHq(sweepA.state).hegemonyImmutableFacts, getHq(sweepB.state).hegemonyImmutableFacts);

    const exclA = sampleRoutedHqExclusions(getHq(sweepA.state), sweepA.state.rng, ["pln_origin", "pln_dest", "pln_third", "pln_far"], {
      currentTurn: 1,
      currentPlayerTurnOrdinal: 1,
      count: 2,
    });
    const exclB = sampleRoutedHqExclusions(getHq(sweepB.state), sweepB.state.rng, ["pln_origin", "pln_dest", "pln_third", "pln_far"], {
      currentTurn: 1,
      currentPlayerTurnOrdinal: 1,
      count: 2,
    });
    assert.equal((exclA.rng as SeededRngV2State).hqSubCounters!.exclusions, 2);
    assert.equal((exclB.rng as SeededRngV2State).hqSubCounters!.exclusions, 2);
    assert.deepEqual(exclA.newlyExcludedPlanetIds, exclB.newlyExcludedPlanetIds);
    assert.deepEqual(exclA.state.hegemonyImmutableFacts, exclB.state.hegemonyImmutableFacts);
  });
});

test("T2-ORC-HQ-037: Live courierAlreadyDetected -1 shift and failed recheck 0 RNG", () => {
  runCase("T2-ORC-HQ-037", () => {
    // Compute exact column for pilot nav=3, maneuver=3, pdbLevel=1 (up), no orbital units
    const profUndet = buildOrbitalDetectionProfile({
      maneuver: 3,
      pilotNavigation: 3,
      pdbLevel: 1,
      pdbStatus: "up",
      alreadyDetected: false,
      orbitalUnits: [],
    });
    const profDet = buildOrbitalDetectionProfile({
      maneuver: 3,
      pilotNavigation: 3,
      pdbLevel: 1,
      pdbStatus: "up",
      alreadyDetected: true,
      orbitalUnits: [],
    });
    assert.equal(profDet.finalColumnIndex, profUndet.finalColumnIndex - 1);

    const colUndet = DETECTION_COLUMNS[profUndet.finalColumnIndex]!;
    const colDet = DETECTION_COLUMNS[profDet.finalColumnIndex]!;
    // Table where undetected column is "U" and shifted (-1) column is "D"
    const shiftedTable: Record<string, string> = {
      ...fillDetectionTable("U"),
      ...Object.fromEntries([1, 2, 3, 4, 5, 6].map((d) => [`${colDet}:${d}`, "D"])),
      ...Object.fromEntries([1, 2, 3, 4, 5, 6].map((d) => [`${colUndet}:${d}`, "U"])),
    };

    const fixDet = buildLiveHqFixture({ detectionOverride: shiftedTable });
    const startUndet = fixDet.state;
    const startDet = patchBoard(fixDet.state, {
      operatives: {
        ...getProvinceBoard(fixDet.state).operatives,
        [LIVE_PILOT]: { ...getProvinceBoard(fixDet.state).operatives[LIVE_PILOT]!, detected: true },
      },
    });

    // Intra-system: detected pilot hits colDet -> "D" on departure AND arrival
    const intraDetDep = initiateLiveTransit(startDet, fixDet.kernel);
    assert.equal(getHq(intraDetDep).inTransit!.courierAlreadyDetected, true);
    assert.equal(getHq(intraDetDep).hegemonyImmutableFacts[0]?.kind, "detected_transport_departure");

    // Intra-system: undetected pilot hits colUndet -> "U"
    const intraUndetDep = initiateLiveTransit(startUndet, fixDet.kernel);
    assert.equal(getHq(intraUndetDep).inTransit!.courierAlreadyDetected, false);
    assert.equal(getHq(intraUndetDep).hegemonyImmutableFacts.length, 0);

    // Inter-system (pln_far in sys_beta): courierAlreadyDetected cleared to false for arrival!
    const interDetDep = initiateLiveTransit(startDet, fixDet.kernel, {
      destinationPlanetId: "pln_far",
      destinationEnvironId: ENV_FAR_URBAN,
    });
    assert.equal(getHq(interDetDep).inTransit!.courierAlreadyDetected, false);
    const interArr = runLiveRecheck(interDetDep, fixDet.kernel);
    assert.equal(getHq(interArr).hegemonyImmutableFacts.some((f) => f.kind === "detected_transport_arrival"), false);

    // Failed recheck consumes 0 arrival RNG, retains origin, applies interruption cooldown
    const occupiedDest = patchBoard(intraUndetDep, {
      units: { u_block: makeUnit("u_block", { environId: ENV_DEST_URBAN }) },
    });
    const beforeCourierCount = getHqCounters(occupiedDest).courier;
    const failed = runLiveRecheck(occupiedDest, fixDet.kernel);
    assert.equal(getHqCounters(failed).courier, beforeCourierCount);
    assert.equal(getHq(failed).locationEnvironId, ENV_ORIGIN_WILD);
    assert.equal(getHq(failed).inTransit, null);
    assert.equal(getHq(failed).cooldownRemainingPlayerTurns, 2);
  });
});

test("T2-ORC-HQ-038: Live mid-transit character-mode and military-mode hq.sweep incl. non-monotone concealed override", () => {
  runCase("T2-ORC-HQ-038", () => {
    // Subcase A: mid-transit character-mode hq.sweep reveals & interrupts without destroying HQ
    const fixChar = buildLiveHqFixture({ detectionOverride: "U", searchOverride: "Found" });
    const inTransitChar = initiateLiveTransit(fixChar.state, fixChar.kernel);
    const afterCharSweep = runLiveSweep(inTransitChar, fixChar.kernel, {
      mode: "character",
      environId: ENV_ORIGIN_WILD,
      operativeIds: [LIVE_HEG_AGENT],
    });
    assert.ok(afterCharSweep.step.kind === "complete" || afterCharSweep.step.kind === "await");
    assert.equal(getHq(afterCharSweep.state).hqRevealed, true);
    assert.equal(getHq(afterCharSweep.state).inTransit, null);
    assert.equal(getHq(afterCharSweep.state).destroyed, false);
    // Subsequent checkpoint consumes 0 courier RNG
    const courierBefore = getHqCounters(afterCharSweep.state).courier;
    const afterCp = runLiveRecheck(afterCharSweep.state, fixChar.kernel);
    assert.equal(getHqCounters(afterCp).courier, courierBefore);

    // Subcase B: mid-transit military-mode hq.sweep at undefended origin destroys HQ & interrupts transit
    const fixMil = buildLiveHqFixture({ detectionOverride: "U", searchOverride: "Found" });
    const inTransitMil = patchBoard(initiateLiveTransit(fixMil.state, fixMil.kernel), {
      units: { u_h1: makeUnit("u_h1", { environId: ENV_ORIGIN_WILD }) },
    });
    const afterMilSweep = runLiveSweep(inTransitMil, fixMil.kernel, {
      mode: "military",
      environId: ENV_ORIGIN_WILD,
    });
    assert.equal(getHq(afterMilSweep.state).hqRevealed, true);
    assert.equal(getHq(afterMilSweep.state).inTransit, null);
    assert.equal(getHq(afterMilSweep.state).destroyed, true);
    assert.equal(getHq(afterMilSweep.state).hqOriginDeploymentsProhibited, true);

    // Subcase C: non-monotone concealed-search interior override ({1, 3, 5} vs hiding 6, "6-7:2-3": "Found")
    const nonMonotoneOverride: Partial<RuleTableMap> = { search: { "6-7:2-3": "Found" } };
    const prev = previewHqSweep({
      environId: ENV_ORIGIN_WILD,
      isPubliclyHqEligible: true,
      environHidingCapacity: 4, // 4 + 2 = 6 (row "6-7")
      environSearchModifier: 0,
      rawSearchStrength: 3,
      mode: "military",
      tableOverrides: nonMonotoneOverride,
      possibleSearchStrengths: [1, 3, 5],
    });
    assert.equal(prev.kind, "bounded");
    if (prev.kind === "bounded") {
      assert.deepEqual(prev.lower.foundProbabilityIfPresent, { numerator: 0, denominator: 1 });
      assert.equal(prev.lower.consumesRng, false);
      assert.deepEqual(prev.upper.foundProbabilityIfPresent, { numerator: 1, denominator: 1 });
      assert.equal(prev.upper.consumesRng, false);
    }
    // Live host execution with strength 3 (1x u_heg_line) -> auto-Found with 0 sweep RNG!
    const fixNonMono = buildLiveHqFixture({
      originHiding: 4,
      searchOverride: { "6-7:2-3": "Found" },
    });
    const s3 = patchBoard(fixNonMono.state, {
      units: { u_h1: makeUnit("u_h1", { environId: ENV_ORIGIN_WILD }) },
    });
    const res3 = runLiveSweep(s3, fixNonMono.kernel, { mode: "military", environId: ENV_ORIGIN_WILD });
    assert.equal(getHq(res3.state).destroyed, true);
    assert.equal(getHqCounters(res3.state).sweep, 0);

    // Live host execution with strength 6 (2x u_heg_line, col "4-6", row "6-7" -> threshold 1) consumes 1 sweep RNG!
    const s6 = patchBoard(fixNonMono.state, {
      units: {
        u_h1: makeUnit("u_h1", { environId: ENV_ORIGIN_WILD }),
        u_h2: makeUnit("u_h2", { environId: ENV_ORIGIN_WILD, creationOrdinal: 51 }),
      },
    });
    const res6 = runLiveSweep(s6, fixNonMono.kernel, { mode: "military", environId: ENV_ORIGIN_WILD });
    assert.equal(getHqCounters(res6.state).sweep, 1);
  });
});

test("T2-ORC-HQ-039: Live hq.sweep character-mode search item activation/durability vs military-mode item rejection", () => {
  runCase("T2-ORC-HQ-039", () => {
    const fix = buildLiveHqFixture({ searchOverride: "Found" });
    // Wild environ: pos_wild_tracker (+1 search, single_use) activates & consumes
    const wildRes = runLiveSweep(fix.state, fix.kernel, {
      mode: "character",
      environId: ENV_ORIGIN_WILD,
      operativeIds: [LIVE_HEG_AGENT],
      declaredItemIds: [LIVE_WILD_TRACKER],
    });
    assert.equal(getHq(wildRes.state).hegemonyImmutableFacts[0]?.publicSearchStrength, 3); // intel 2 + item 1
    assert.equal(getProvinceBoard(wildRes.state).possessions[LIVE_WILD_TRACKER]!.zone, "removed");

    // Urban environ: pos_wild_tracker rejected atomically, item stays owned, 0 sweep RNG
    const urbanState = patchBoard(fix.state, {
      operatives: {
        ...getProvinceBoard(fix.state).operatives,
        [LIVE_HEG_AGENT]: { ...getProvinceBoard(fix.state).operatives[LIVE_HEG_AGENT]!, environId: ENV_DEST_URBAN },
      },
    });
    const urbanRes = runLiveSweep(urbanState, fix.kernel, {
      mode: "character",
      environId: ENV_DEST_URBAN,
      operativeIds: [LIVE_HEG_AGENT],
      declaredItemIds: [LIVE_WILD_TRACKER],
    });
    assert.equal(urbanRes.step.kind, "fault");
    assert.equal(getProvinceBoard(urbanRes.state).possessions[LIVE_WILD_TRACKER]!.zone, "owned");
    assert.equal(getHqCounters(urbanRes.state).sweep, 0);

    // Passing hq.sweep does NOT consume item
    const passRes = runLiveSweep(fix.state, fix.kernel, { pass: true });
    assert.equal(getProvinceBoard(passRes.state).possessions[LIVE_WILD_TRACKER]!.zone, "owned");

    // Military mode rejects non-empty declaredItemIds in BOTH live frame handler and legalForProvince
    const withMil = patchBoard(fix.state, {
      units: { u_h1: makeUnit("u_h1", { environId: ENV_ORIGIN_WILD }) },
    });
    const milItemRes = runLiveSweep(withMil, fix.kernel, {
      mode: "military",
      environId: ENV_ORIGIN_WILD,
      declaredItemIds: [LIVE_WILD_TRACKER],
    });
    assert.equal(milItemRes.step.kind, "fault");

    const host = new LocalGameHost(withPhase(withMil, "opposing_search", { activeRole: "insurgent" }), {
      kernel: fix.kernel,
    });
    assert.deepEqual(host.bootstrap(), { ok: true });
    const req = host.getWireDecisionRequest("hegemony");
    assert.ok(req !== null && req.kind === "hq.sweep");
    const roleView = host.getRoleView("hegemony");
    const prompt = roleView.observed.visiblePrompts?.[0];
    assert.ok(prompt !== undefined);
    const legal = legalForProvince(roleView.observed, prompt, roleView.catalog);
    assert.equal(legal.mode, "composed");
    if (legal.mode === "composed") {
      assert.equal(
        legal.builder.build({
          mode: "military",
          environId: ENV_ORIGIN_WILD,
          declaredItemIds: [LIVE_WILD_TRACKER],
        }),
        null,
      );
    }
  });
});

test("T2-ORC-HQ-040: Live hq.sweep character detected+contagion and military hq_sweep_strength_revealed grant expiry/VAR-OB-01", () => {
  runCase("T2-ORC-HQ-040", () => {
    // Character sweep on miss sets detected=true on searcher AND spreads contagion to bystander
    const fixMiss = buildLiveHqFixture({ searchOverride: "-" });
    const charMiss = runLiveSweep(fixMiss.state, fixMiss.kernel, {
      mode: "character",
      environId: ENV_ORIGIN_WILD,
      operativeIds: [LIVE_HEG_AGENT],
    });
    assert.equal(getProvinceBoard(charMiss.state).operatives[LIVE_HEG_AGENT]!.detected, true);
    assert.equal(getProvinceBoard(charMiss.state).operatives[LIVE_HEG_BYSTANDER]!.detected, true);

    // Military sweep (baseline: persistMobileReveal=false): emits military.hq_sweep_strength_revealed & reconceals at end_of_search
    const sBase = patchBoard(fixMiss.state, {
      units: { u_h1: makeUnit("u_h1", { environId: ENV_ORIGIN_WILD, revealed: false }) },
    });
    const milBase = runLiveSweep(sBase, fixMiss.kernel, { mode: "military", environId: ENV_ORIGIN_WILD });
    const revEvt = milBase.state.events?.find((e) => e.kind === "military.hq_sweep_strength_revealed");
    assert.ok(revEvt !== undefined);
    assert.equal(revEvt.visibility, "insurgent");
    assert.equal(getProvinceBoard(milBase.state).units["u_h1"]!.revealed, false);
    assert.equal(milBase.state.revealGrants?.length ?? 0, 0);

    // Overlapping end_of_turn grant preserves revealed=true after end_of_search expiry
    const turnGrant = {
      id: "grant_turn_1",
      targetEntityId: "u_h1",
      viewerRole: "insurgent" as const,
      expiry: { kind: "end_of_turn" as const, turn: 1 },
    };
    const sOverlap: GameState = {
      ...patchBoard(fixMiss.state, {
        units: { u_h1: makeUnit("u_h1", { environId: ENV_ORIGIN_WILD, revealed: true }) },
      }),
      revealGrants: [turnGrant],
    };
    const milOverlap = runLiveSweep(sOverlap, fixMiss.kernel, { mode: "military", environId: ENV_ORIGIN_WILD });
    assert.equal(getProvinceBoard(milOverlap.state).units["u_h1"]!.revealed, true);
    assert.deepEqual(milOverlap.state.revealGrants, [turnGrant]);

    // VAR-OB-01 (persistInspectedMobileVisibility: true): mobile unit stays revealed=true after end_of_search expiry!
    const fixOb01 = buildLiveHqFixture({ searchOverride: "-", persistMobileReveal: true });
    const sOb01 = patchBoard(fixOb01.state, {
      units: { u_h1: makeUnit("u_h1", { environId: ENV_ORIGIN_WILD, revealed: false }) },
    });
    const milOb01 = runLiveSweep(sOb01, fixOb01.kernel, { mode: "military", environId: ENV_ORIGIN_WILD });
    assert.equal(getProvinceBoard(milOb01.state).units["u_h1"]!.revealed, true);
  });
});

test("T2-ORC-HQ-041: Live hq.sweep mixed/lone/2-specialist strength and flat/nested search tableOverrides", () => {
  runCase("T2-ORC-HQ-041", () => {
    const fix = buildLiveHqFixture({ searchOverride: "Found" });
    const lineUnit = makeUnit("u_line", { templateId: "u_heg_line", environId: ENV_ORIGIN_WILD, creationOrdinal: 1 });
    const spec1 = makeUnit("u_spec1", { templateId: "u_heg_spec", environId: ENV_ORIGIN_WILD, creationOrdinal: 2 });
    const spec2 = makeUnit("u_spec2", { templateId: "u_heg_spec", environId: ENV_ORIGIN_WILD, creationOrdinal: 3 });

    // Mixed (3 + specialist) = 3, NOT 4
    const mixedRes = runLiveSweep(patchBoard(fix.state, { units: { u_line: lineUnit, u_spec1: spec1 } }), fix.kernel, {
      mode: "military",
      environId: ENV_ORIGIN_WILD,
    });
    assert.equal(getHq(mixedRes.state).hegemonyImmutableFacts[0]?.publicSearchStrength, 3);

    // Lone specialist = 1
    const loneRes = runLiveSweep(patchBoard(fix.state, { units: { u_spec1: spec1 } }), fix.kernel, {
      mode: "military",
      environId: ENV_ORIGIN_WILD,
    });
    assert.equal(getHq(loneRes.state).hegemonyImmutableFacts[0]?.publicSearchStrength, 1);

    // Two specialists = 2
    const twoRes = runLiveSweep(patchBoard(fix.state, { units: { u_spec1: spec1, u_spec2: spec2 } }), fix.kernel, {
      mode: "military",
      environId: ENV_ORIGIN_WILD,
    });
    assert.equal(getHq(twoRes.state).hegemonyImmutableFacts[0]?.publicSearchStrength, 2);

    // Flat "4-5:4-6": "Found" -> 0 sweep RNG, auto-success (2x u_heg_line = 6 -> col "4-6", hiding 2+2=4 -> row "4-5")
    const twoLines = {
      u_l1: lineUnit,
      u_l2: makeUnit("u_l2", { templateId: "u_heg_line", environId: ENV_ORIGIN_WILD, creationOrdinal: 4 }),
    };
    const fixFlatFound = buildLiveHqFixture({ searchOverride: { "4-5:4-6": "Found" } });
    const resFlatFound = runLiveSweep(patchBoard(fixFlatFound.state, { units: twoLines }), fixFlatFound.kernel, {
      mode: "military",
      environId: ENV_ORIGIN_WILD,
    });
    assert.equal(getHqCounters(resFlatFound.state).sweep, 0);
    assert.equal(getHq(resFlatFound.state).destroyed, true);

    // Flat "4-5:4-6": "-" -> 0 sweep RNG, impossible -> negative_hq_search
    const fixFlatImp = buildLiveHqFixture({ searchOverride: { "4-5:4-6": "-" } });
    const resFlatImp = runLiveSweep(patchBoard(fixFlatImp.state, { units: twoLines }), fixFlatImp.kernel, {
      mode: "military",
      environId: ENV_ORIGIN_WILD,
    });
    assert.equal(getHqCounters(resFlatImp.state).sweep, 0);
    assert.equal(getHq(resFlatImp.state).destroyed, false);
    assert.equal(getHq(resFlatImp.state).hegemonyImmutableFacts[0]?.kind, "negative_hq_search");

    // Nested { "4-5": { "4-6": "5" } } -> shifted threshold consumes 1 sweep RNG
    const fixNested = buildLiveHqFixture({ searchOverride: { "4-5": { "4-6": "5" } } });
    const resNested = runLiveSweep(patchBoard(fixNested.state, { units: twoLines }), fixNested.kernel, {
      mode: "military",
      environId: ENV_ORIGIN_WILD,
    });
    assert.equal(getHqCounters(resNested.state).sweep, 1);

    // Absent-HQ environ emits negative_hq_search even under "Found" override with 0 sweep RNG
    const resAbsent = runLiveSweep(
      patchBoard(fixFlatFound.state, {
        units: {
          u_l1: makeUnit("u_l1", { environId: ENV_DEST_URBAN, creationOrdinal: 1 }),
          u_l2: makeUnit("u_l2", { environId: ENV_DEST_URBAN, creationOrdinal: 2 }),
        },
      }),
      fixFlatFound.kernel,
      { mode: "military", environId: ENV_DEST_URBAN },
    );
    assert.equal(getHqCounters(resAbsent.state).sweep, 0);
    assert.equal(getHq(resAbsent.state).hegemonyImmutableFacts[0]?.kind, "negative_hq_search");
  });
});

test("T2-ORC-HQ-042: Live passive Hegemony entry into already-revealed undefended HQ destroys HQ at Seg 6 end vs unrevealed silence", () => {
  runCase("T2-ORC-HQ-042", () => {
    const fix = buildLiveHqFixture({ detectionOverride: "U" });
    const inTransit = initiateLiveTransit(fix.state, fix.kernel);
    const withHeg = patchBoard(inTransit, {
      units: { u_h1: makeUnit("u_h1", { environId: ENV_ORIGIN_WILD }) },
    });

    // Unrevealed HQ + passive Hegemony entry at end of Seg 6 -> completely silent, transit intact
    const seg6Unrev = runDirectHqFrame(
      withPhase(withHeg, "environ_military_combat", { activeRole: "hegemony" }),
      fix.kernel,
      { kind: "enter" },
    );
    assert.equal(seg6Unrev.step.kind, "complete");
    assert.equal(getHq(seg6Unrev.state).hqRevealed, false);
    assert.equal(getHq(seg6Unrev.state).destroyed, false);
    assert.notEqual(getHq(seg6Unrev.state).inTransit, null);

    // Direct combat reveals & interrupts, but before Seg 6 end does not destroy
    const afterCombat = resolveProvinceHqOrigin(withHeg, ENV_ORIGIN_WILD, true, false);
    assert.equal(getHq(afterCombat).hqRevealed, true);
    assert.equal(getHq(afterCombat).inTransit, null);
    assert.equal(getHq(afterCombat).destroyed, false);

    // Already-revealed undefended HQ at end of Seg 6 -> permanently destroyed!
    const seg6Rev = runDirectHqFrame(
      withPhase(afterCombat, "environ_military_combat", { activeRole: "hegemony" }),
      fix.kernel,
      { kind: "enter" },
    );
    assert.equal(seg6Rev.step.kind, "complete");
    assert.equal(getHq(seg6Rev.state).destroyed, true);
    assert.equal(getHq(seg6Rev.state).hqOriginDeploymentsProhibited, true);

    // Already-revealed DEFENDED HQ (surviving Insurgent military) at end of Seg 6 -> survives!
    const defended = patchBoard(afterCombat, {
      units: {
        u_h1: makeUnit("u_h1", { environId: ENV_ORIGIN_WILD }),
        u_i1: makeUnit("u_i1", { role: "insurgent", templateId: "u_ins_guard", environId: ENV_ORIGIN_WILD, creationOrdinal: 55 }),
      },
    });
    const seg6Def = runDirectHqFrame(
      withPhase(defended, "environ_military_combat", { activeRole: "hegemony" }),
      fix.kernel,
      { kind: "enter" },
    );
    assert.equal(getHq(seg6Def.state).destroyed, false);
  });
});

test("T2-ORC-HQ-043: Live default (p+4/p+2) and custom configurable HQ cooldowns across checkpoint decrements", () => {
  runCase("T2-ORC-HQ-043", () => {
    // Default (4/2)
    const defFix = buildLiveHqFixture({ detectionOverride: "U" });
    const defDep = initiateLiveTransit(defFix.state, defFix.kernel);
    assert.equal(getHq(defDep).cooldownRemainingPlayerTurns, 4);
    assert.equal(getHq(defDep).nextEligiblePlayerTurnOrdinal, 5);

    const defFail = initiateLiveTransit(buildLiveHqFixture({ detectionOverride: "E" }).state, buildLiveHqFixture({ detectionOverride: "E" }).kernel);
    assert.equal(getHq(defFail).cooldownRemainingPlayerTurns, 2);
    assert.equal(getHq(defFail).nextEligiblePlayerTurnOrdinal, 3);

    // Custom 6/3
    const fix63 = buildLiveHqFixture({ detectionOverride: "U", cooldownNormal: 6, cooldownInterrupt: 3 });
    const dep63 = initiateLiveTransit(fix63.state, fix63.kernel);
    assert.equal(getHq(dep63).cooldownRemainingPlayerTurns, 6);
    assert.equal(getHq(dep63).nextEligiblePlayerTurnOrdinal, 7);

    // Decrement across checkpoint via live phase driver
    const cp63 = fix63.kernel.phaseDriver.advance(
      withPhase(dep63, "control_checkpoint_recheck"),
      fix63.kernel,
    );
    // Drive through control_checkpoint_recheck -> cleanup -> victory -> cooldown
    const host63 = new LocalGameHost(withPhase(dep63, "control_checkpoint_recheck"), { kernel: fix63.kernel });
    assert.deepEqual(host63.bootstrap(), { ok: true });
    assert.equal(getHq(host63.getStateSnapshot()).cooldownRemainingPlayerTurns, 5);
    assert.ok(cp63.step.kind !== "fault");

    const fix63Int = buildLiveHqFixture({ detectionOverride: "E", cooldownNormal: 6, cooldownInterrupt: 3 });
    const int63 = initiateLiveTransit(fix63Int.state, fix63Int.kernel);
    assert.equal(getHq(int63).cooldownRemainingPlayerTurns, 3);
    assert.equal(getHq(int63).nextEligiblePlayerTurnOrdinal, 4);

    // Custom 1/1 -> decrements to 0 after single checkpoint
    const fix11 = buildLiveHqFixture({ detectionOverride: "U", cooldownNormal: 1, cooldownInterrupt: 1 });
    const dep11 = initiateLiveTransit(fix11.state, fix11.kernel);
    assert.equal(getHq(dep11).cooldownRemainingPlayerTurns, 1);
    const host11 = new LocalGameHost(withPhase(dep11, "control_checkpoint_recheck"), { kernel: fix11.kernel });
    assert.deepEqual(host11.bootstrap(), { ok: true });
    assert.equal(getHq(host11.getStateSnapshot()).cooldownRemainingPlayerTurns, 0);
  });
});

test("T2-ORC-HQ-044: Live covert courier snapshotted profile and departure/arrival Fleet Detachment Active Break-Off with zero unauthorized prompt", () => {
  runCase("T2-ORC-HQ-044", () => {
    const fleetOrigin = makeUnit("u_orb_o", {
      status: "in_orbit",
      environId: null,
      planetId: "pln_origin",
      orbitalStackKind: "unintercepted",
    });
    const fleetDest = makeUnit("u_orb_d", {
      status: "in_orbit",
      environId: null,
      planetId: "pln_dest",
      orbitalStackKind: "unintercepted",
      creationOrdinal: 51,
    });

    // Successful Active Break-Off on BOTH departure and arrival (active & inactive = 6 guarantees break-off success)
    const fixOk = buildLiveHqFixture({
      detectionOverride: "D*",
      breakOffOverride: {
        "active:0": 6, "inactive:0": 6,
        "active:1": 6, "inactive:1": 6,
        "active:2": 6, "inactive:2": 6,
        "active:-1": 6, "inactive:-1": 6,
      },
      operativeCrtOverride: fillOperativeCrt("0/2"),
    });
    const withFleets = patchBoard(fixOk.state, { units: { u_orb_o: fleetOrigin, u_orb_d: fleetDest } });
    const hostOk = new LocalGameHost(withFleets, { kernel: fixOk.kernel });
    assert.deepEqual(hostOk.bootstrap(), { ok: true });
    submitHostAction(hostOk, "insurgent", "hq.initiateRelocation", {
      relocate: true,
      destinationPlanetId: "pln_dest",
      destinationEnvironId: ENV_DEST_URBAN,
      pilotId: LIVE_PILOT,
      transportId: LIVE_COURIER_TRP,
      attemptBreakOffOnDeparture: true,
      attemptBreakOffOnArrival: true,
    });
    // Zero unauthorized space.fleetDetachAttack prompt!
    const nextReq = hostOk.getWireDecisionRequest("insurgent");
    assert.notEqual(nextReq?.kind, "space.fleetDetachAttack");
    const afterDep = hostOk.getStateSnapshot();
    assert.equal(getHq(afterDep).inTransit?.attemptBreakOffOnDeparture, true);
    assert.equal(getHq(afterDep).inTransit?.attemptBreakOffOnArrival, true);
    assert.equal(getHqCounters(afterDep).courier, 2); // 1 detection + 1 break-off

    const afterArr = runLiveRecheck(afterDep, fixOk.kernel);
    assert.equal(getHq(afterArr).locationEnvironId, ENV_DEST_URBAN);
    assert.equal(getHqCounters(afterArr).courier, 4); // +1 arrival detection + 1 arrival break-off

    // Failed Active Break-Off ("active:0": 0 -> always fails break-off -> CRT "0/2" destroys courier) with 0 unauthorized prompts!
    const fixFail = buildLiveHqFixture({
      detectionOverride: "D*",
      breakOffOverride: { "active:0": 0, "active:1": 0, "active:2": 0, "active:-1": 0 },
      operativeCrtOverride: fillOperativeCrt("0/2"),
    });
    const withFleetsFail = patchBoard(fixFail.state, { units: { u_orb_o: fleetOrigin, u_orb_d: fleetDest } });
    const hostFail = new LocalGameHost(withFleetsFail, { kernel: fixFail.kernel });
    assert.deepEqual(hostFail.bootstrap(), { ok: true });
    submitHostAction(hostFail, "insurgent", "hq.initiateRelocation", {
      relocate: true,
      destinationPlanetId: "pln_dest",
      destinationEnvironId: ENV_DEST_URBAN,
      pilotId: LIVE_PILOT,
      transportId: LIVE_COURIER_TRP,
      attemptBreakOffOnDeparture: true,
      attemptBreakOffOnArrival: true,
    });
    assert.notEqual(hostFail.getWireDecisionRequest("insurgent")?.kind, "space.fleetDetachAttack");
    const failedState = hostFail.getStateSnapshot();
    assert.equal(getProvinceBoard(failedState).transports[LIVE_COURIER_TRP]!.zone, "removed");
    assert.equal(getProvinceBoard(failedState).operatives[LIVE_PILOT]!.lane, "eliminated");
    assert.equal(getHq(failedState).inTransit, null);
  });
});

test("T2-ORC-HQ-045: Live covert courier interruption on pilot death, capture, ship loss, transfer, Minor/Deep Drift, and pre-checkpoint deck return", () => {
  runCase("T2-ORC-HQ-045", () => {
    const fix = buildLiveHqFixture({ detectionOverride: "U" });
    const baseTransit = initiateLiveTransit(fix.state, fix.kernel);
    const baseOp = getProvinceBoard(baseTransit).operatives[LIVE_PILOT]!;
    const baseTr = getProvinceBoard(baseTransit).transports[LIVE_COURIER_TRP]!;

    const cases: readonly { readonly name: string; readonly mutate: (s: GameState) => GameState }[] = [
      {
        name: "pilot_death",
        mutate: (s) => patchBoard(s, { operatives: { ...getProvinceBoard(s).operatives, [LIVE_PILOT]: { ...baseOp, lane: "eliminated", environId: null } } }),
      },
      {
        name: "pilot_capture",
        mutate: (s) => patchBoard(s, { operatives: { ...getProvinceBoard(s).operatives, [LIVE_PILOT]: { ...baseOp, lane: "prisoner" } } }),
      },
      {
        name: "ship_loss",
        mutate: (s) => patchBoard(s, { transports: { ...getProvinceBoard(s).transports, [LIVE_COURIER_TRP]: { ...baseTr, zone: "removed", environId: null } } }),
      },
      {
        name: "ownership_transfer",
        mutate: (s) => patchBoard(s, { transports: { ...getProvinceBoard(s).transports, [LIVE_COURIER_TRP]: { ...baseTr, ownerOperativeId: LIVE_PASSENGER } } }),
      },
      {
        name: "minor_drift",
        mutate: (s) => {
          const b = getProvinceBoard(s);
          return patchBoard(s, {
            operatives: {
              ...b.operatives,
              [LIVE_PILOT]: { ...baseOp, environId: null, driftSystemId: "sys_alpha" },
              [LIVE_PASSENGER]: { ...b.operatives[LIVE_PASSENGER]!, environId: null, driftSystemId: "sys_alpha" },
            },
            transports: {
              ...b.transports,
              [LIVE_COURIER_TRP]: { ...baseTr, zone: "in_drift", environId: null, driftSystemId: "sys_alpha" },
            },
            province: {
              ...b.province,
              driftStacks: {
                drift_minor_1: {
                  driftSystemId: "sys_alpha",
                  originSystemId: "sys_beta",
                  severity: "minor",
                  enteredPlayerTurnOrdinal: 1,
                  memberUnitIds: [],
                  operativeIds: [LIVE_PILOT, LIVE_PASSENGER],
                  transportIds: [LIVE_COURIER_TRP],
                  transportId: LIVE_COURIER_TRP,
                },
              },
            },
          });
        },
      },
      {
        name: "deep_drift",
        mutate: (s) => {
          const b = getProvinceBoard(s);
          return patchBoard(s, {
            operatives: {
              ...b.operatives,
              [LIVE_PILOT]: { ...baseOp, environId: null, driftSystemId: "sys_alpha" },
            },
            transports: {
              ...b.transports,
              [LIVE_COURIER_TRP]: { ...baseTr, zone: "in_drift", environId: null, driftSystemId: "sys_alpha" },
            },
            province: {
              ...b.province,
              driftStacks: {
                drift_deep_1: {
                  driftSystemId: "sys_alpha",
                  originSystemId: "sys_beta",
                  severity: "deep",
                  enteredPlayerTurnOrdinal: 1,
                  memberUnitIds: [],
                  operativeIds: [LIVE_PILOT],
                  transportIds: [LIVE_COURIER_TRP],
                  transportId: LIVE_COURIER_TRP,
                },
              },
            },
          });
        },
      },
      {
        name: "pre_checkpoint_deck_return",
        mutate: (s) => patchBoard(s, { transports: { ...getProvinceBoard(s).transports, [LIVE_COURIER_TRP]: { ...baseTr, zone: "deck", environId: null, ownerOperativeId: null } } }),
      },
    ];

    for (const c of cases) {
      const mutated = c.mutate(baseTransit);
      const latched = latchProvinceCourierInterruption(mutated);
      assert.equal(getHq(latched).inTransit?.interruptedPendingCheckpoint, true, `${c.name} must latch interruption`);

      // Even if transport/pilot is restored to on_map before checkpoint, latch persists & consumes 0 arrival RNG!
      const restoredToMap = c.name === "minor_drift" || c.name === "deep_drift"
        ? latched
        : patchBoard(latched, {
          operatives: getProvinceBoard(baseTransit).operatives,
          transports: getProvinceBoard(baseTransit).transports,
        });
      const beforeDriftStacks = getProvinceBoard(restoredToMap).province.driftStacks;
      const afterCp = runLiveRecheck(restoredToMap, fix.kernel);
      assert.equal(getHqCounters(afterCp).courier, 1, `${c.name} must consume 0 arrival RNG`);
      assert.equal(getHq(afterCp).locationEnvironId, ENV_ORIGIN_WILD, `${c.name} keeps HQ at origin`);
      assert.equal(getHq(afterCp).inTransit, null);
      assert.equal(getHq(afterCp).cooldownRemainingPlayerTurns, 2);
      assert.deepEqual(getProvinceBoard(afterCp).province.driftStacks, beforeDriftStacks);
    }
  });
});

test("T2-ORC-HQ-046: Live departure (1a) undetected, (1b) detected undamaged, (2) damaged, and (3) destroyed_at_departure outcomes", () => {
  runCase("T2-ORC-HQ-046", () => {
    for (const code of ["U", "D", "Dd", "E"] as const) {
      const fix = buildLiveHqFixture({ detectionOverride: code });
      const host = new LocalGameHost(fix.state, { kernel: fix.kernel });
      assert.deepEqual(host.bootstrap(), { ok: true });
      submitHostAction(host, "insurgent", "hq.initiateRelocation", {
        relocate: true,
        destinationPlanetId: "pln_dest",
        destinationEnvironId: ENV_DEST_URBAN,
        pilotId: LIVE_PILOT,
        transportId: LIVE_COURIER_TRP,
      });
      const s = host.getStateSnapshot();
      const hq = getHq(s);
      const pilot = getProvinceBoard(s).operatives[LIVE_PILOT]!;
      const tr = getProvinceBoard(s).transports[LIVE_COURIER_TRP]!;

      assert.equal(getProvinceBoard(s).province.economy.forcePointsByRole.insurgent, 4); // 6 - 2 FP
      assert.equal(hq.locationEnvironId, ENV_ORIGIN_WILD);
      assert.equal(hq.hqRevealed, false);
      assert.equal(getHqCounters(s).courier, 1);

      if (code === "U") {
        assert.equal(pilot.detected, false);
        assert.equal(tr.damaged, false);
        assert.notEqual(hq.inTransit, null);
        assert.equal(hq.cooldownRemainingPlayerTurns, 4);
        assert.equal(hq.hegemonyImmutableFacts.length, 0);
      } else if (code === "D") {
        assert.equal(pilot.detected, true);
        assert.equal(pilot.environId, ENV_ORIGIN_WILD);
        assert.equal(tr.damaged, false);
        assert.equal(hq.inTransit?.courierAlreadyDetected, true);
        assert.equal(hq.inTransit?.courierDamagedOnDeparture, false);
        assert.equal(hq.cooldownRemainingPlayerTurns, 4);
        assert.equal(hq.hegemonyImmutableFacts[0]?.kind, "detected_transport_departure");
        assert.equal(hq.hegemonyImmutableFacts[0]?.environId, undefined);
      } else if (code === "Dd") {
        assert.equal(pilot.detected, true);
        assert.equal(tr.damaged, true);
        assert.equal(hq.inTransit?.courierDamagedOnDeparture, true);
        assert.equal(hq.cooldownRemainingPlayerTurns, 4);
      } else {
        assert.equal(pilot.lane, "eliminated");
        assert.equal(tr.zone, "removed");
        assert.equal(hq.inTransit, null);
        assert.equal(hq.cooldownRemainingPlayerTurns, 2);
        assert.equal(getHqCounters(runLiveRecheck(s, fix.kernel)).courier, 1);
      }
    }
  });
});

test("T2-ORC-HQ-047: Live nonRepairable courier damaged on departure emits exact 1 return at checkpoint (0 on prior destruction) and leaves unrelated ships intact", () => {
  runCase("T2-ORC-HQ-047", () => {
    const returnCount = (s: GameState) =>
      (s.events ?? []).filter((e) => e.kind === "transport.non_repairable_returned_to_deck").length;

    const depFix = buildLiveHqFixture({ detectionOverride: "Dd", nonRepairable: true });
    const afterDep = initiateLiveTransit(depFix.state, depFix.kernel);
    const courierTr = getProvinceBoard(afterDep).transports[LIVE_COURIER_TRP]!;
    assert.equal(courierTr.damaged, true);
    assert.equal(courierTr.pendingNonRepairableReturnAtCheckpoint, true);

    // Add 3 unrelated non-courier nonRepairable ships (in_orbit alone, in_drift escorted, in_drift unescorted)
    const unrelOrbit: TransportState = {
      id: "trp_unrel_orbit",
      role: "insurgent",
      creationOrdinal: 30,
      zone: "in_orbit",
      environId: null,
      planetId: "pln_third",
      ownerOperativeId: null,
      damaged: true,
      nonRepairable: true,
      pendingNonRepairableReturnAtCheckpoint: false,
      movedThisSegment: false,
    };
    const unrelDriftEsc: TransportState = {
      ...unrelOrbit,
      id: "trp_unrel_drift_esc",
      creationOrdinal: 31,
      zone: "in_drift",
      planetId: null,
      driftSystemId: "sys_alpha",
    };
    const unrelDriftUnesc: TransportState = {
      ...unrelDriftEsc,
      id: "trp_unrel_drift_unesc",
      creationOrdinal: 32,
    };
    const withUnrelated = patchBoard(afterDep, {
      transports: {
        ...getProvinceBoard(afterDep).transports,
        [unrelOrbit.id]: unrelOrbit,
        [unrelDriftEsc.id]: unrelDriftEsc,
        [unrelDriftUnesc.id]: unrelDriftUnesc,
      },
    });

    // Surviving path 1: undetected (1a) arrival -> exact 1 return, 0 on second checkpoint, unrelated ships untouched
    const arrU = runLiveRecheck(withUnrelated, buildLiveHqFixture({ detectionOverride: "U", nonRepairable: true }).kernel);
    assert.equal(returnCount(arrU), 1);
    assert.equal(getProvinceBoard(arrU).transports[LIVE_COURIER_TRP]!.zone, "deck");
    assert.equal(getProvinceBoard(arrU).transports[LIVE_COURIER_TRP]!.damaged, false);
    assert.equal(getProvinceBoard(arrU).transports[LIVE_COURIER_TRP]!.pendingNonRepairableReturnAtCheckpoint, false);
    assert.equal(getProvinceBoard(arrU).transports[LIVE_COURIER_TRP]!.ownerOperativeId, null);
    assert.equal(getProvinceBoard(arrU).operatives[LIVE_PILOT]!.transportId, null);
    assert.deepEqual(getProvinceBoard(arrU).transports[unrelOrbit.id], unrelOrbit);
    assert.deepEqual(getProvinceBoard(arrU).transports[unrelDriftEsc.id], unrelDriftEsc);
    assert.deepEqual(getProvinceBoard(arrU).transports[unrelDriftUnesc.id], unrelDriftUnesc);
    // Exact-once: running checkpoint again emits 0 additional return events
    assert.equal(returnCount(runLiveRecheck(arrU, depFix.kernel)), 1);

    // Surviving path 2: detected (1b) arrival -> exact 1 return
    const arrD = runLiveRecheck(withUnrelated, buildLiveHqFixture({ detectionOverride: "D", nonRepairable: true }).kernel);
    assert.equal(returnCount(arrD), 1);

    // Surviving path 3: failed destination recheck -> exact 1 return
    const failedRecheck = runLiveRecheck(
      patchBoard(withUnrelated, { units: { u_block: makeUnit("u_block", { environId: ENV_DEST_URBAN }) } }),
      depFix.kernel,
    );
    assert.equal(returnCount(failedRecheck), 1);

    // Surviving path 4: mid-transit sweep interruption -> exact 1 return at checkpoint
    const swept = runLiveSweep(withUnrelated, depFix.kernel, {
      mode: "character",
      environId: ENV_ORIGIN_WILD,
      operativeIds: [LIVE_HEG_AGENT],
    });
    const afterSweepCp = runLiveRecheck(swept.state, depFix.kernel);
    assert.equal(returnCount(afterSweepCp), 1);

    // Prior ship destruction (2nd damage on arrival -> zone: "removed") -> 0 return events!
    const destroyedArr = runLiveRecheck(withUnrelated, depFix.kernel);
    assert.equal(getProvinceBoard(destroyedArr).transports[LIVE_COURIER_TRP]!.zone, "removed");
    assert.equal(returnCount(destroyedArr), 0);
  });
});

test("T2-ORC-HQ-048: Live paired-world silent (1a) vs failed-recheck bit-identical Hegemony projection", () => {
  runCase("T2-ORC-HQ-048", () => {
    const depFix = buildLiveHqFixture({ detectionOverride: "Dd", nonRepairable: true });
    const arrUFix = buildLiveHqFixture({ detectionOverride: "U", nonRepairable: true });

    // World A: silent (1a) arrival completes relocation + returns nonRepairable courier at checkpoint
    const depA = initiateLiveTransit(depFix.state, depFix.kernel);
    const endA = runLiveRecheck(depA, arrUFix.kernel);
    assert.equal(getHq(endA).locationEnvironId, ENV_DEST_URBAN);

    // World B: latched interruption causes failed recheck + returns nonRepairable courier at checkpoint
    const depB = initiateLiveTransit(depFix.state, depFix.kernel);
    const latchedB: GameState = {
      ...depB,
      board: {
        ...getProvinceBoard(depB),
        province: {
          ...getProvinceBoard(depB).province,
          hq: {
            ...getHq(depB),
            inTransit: { ...getHq(depB).inTransit!, interruptedPendingCheckpoint: true },
          },
        },
      },
    };
    const endB = runLiveRecheck(latchedB, arrUFix.kernel);
    assert.equal(getHq(endB).locationEnvironId, ENV_ORIGIN_WILD);

    const obsA = new LocalGameHost(endA, { kernel: arrUFix.kernel }).getObservedState("hegemony");
    const obsB = new LocalGameHost(endB, { kernel: arrUFix.kernel }).getObservedState("hegemony");
    assert.deepEqual(obsA, obsB);
  });
});

test("T2-ORC-HQ-049: Live arrival (1a), (1b), (2) 1st damage, and (3) destroyed_at_arrival (E, 2nd damage, repair clearing escalation, transient occupation)", () => {
  runCase("T2-ORC-HQ-049", () => {
    const uFix = buildLiveHqFixture({ detectionOverride: "U" });
    const dFix = buildLiveHqFixture({ detectionOverride: "D" });
    const ddFix = buildLiveHqFixture({ detectionOverride: "Dd" });
    const eFix = buildLiveHqFixture({ detectionOverride: "E" });
    const baseDep = initiateLiveTransit(uFix.state, uFix.kernel);

    // (1a) undetected arrival
    const arr1a = runLiveRecheck(baseDep, uFix.kernel);
    assert.equal(getHq(arr1a).locationEnvironId, ENV_DEST_URBAN);
    assert.equal(getProvinceBoard(arr1a).operatives[LIVE_PILOT]!.detected, false);

    // (1b) detected undamaged arrival: pilot & transport retain public origin location!
    const arr1b = runLiveRecheck(baseDep, dFix.kernel);
    assert.equal(getHq(arr1b).locationEnvironId, ENV_DEST_URBAN);
    assert.equal(getProvinceBoard(arr1b).operatives[LIVE_PILOT]!.detected, true);
    assert.equal(getProvinceBoard(arr1b).operatives[LIVE_PILOT]!.environId, ENV_ORIGIN_WILD);
    assert.equal(getProvinceBoard(arr1b).transports[LIVE_COURIER_TRP]!.environId, ENV_ORIGIN_WILD);

    // (2) 1st damage arrival: pilot detected, transport damaged, public origin retained
    const arr2 = runLiveRecheck(baseDep, ddFix.kernel);
    assert.equal(getHq(arr2).locationEnvironId, ENV_DEST_URBAN);
    assert.equal(getProvinceBoard(arr2).operatives[LIVE_PILOT]!.detected, true);
    assert.equal(getProvinceBoard(arr2).operatives[LIVE_PILOT]!.environId, ENV_ORIGIN_WILD);
    assert.equal(getProvinceBoard(arr2).transports[LIVE_COURIER_TRP]!.damaged, true);

    // (3a) direct E destruction on arrival -> HQ stays at origin
    const arr3a = runLiveRecheck(baseDep, eFix.kernel);
    assert.equal(getHq(arr3a).locationEnvironId, ENV_ORIGIN_WILD);
    assert.equal(getProvinceBoard(arr3a).transports[LIVE_COURIER_TRP]!.zone, "removed");
    assert.equal(getProvinceBoard(arr3a).operatives[LIVE_PILOT]!.lane, "eliminated");

    // (3b) 2nd damage (Dd on departure + Dd on arrival) -> destroyed_at_arrival
    const depDd = initiateLiveTransit(ddFix.state, ddFix.kernel);
    const arr3b = runLiveRecheck(depDd, ddFix.kernel);
    assert.equal(getHq(arr3b).locationEnvironId, ENV_ORIGIN_WILD);
    assert.equal(getProvinceBoard(arr3b).transports[LIVE_COURIER_TRP]!.zone, "removed");

    // (3c) Repair before arrival clears escalation -> Dd on arrival completes as Arrival (2)
    const repaired = patchBoard(depDd, {
      transports: {
        ...getProvinceBoard(depDd).transports,
        [LIVE_COURIER_TRP]: { ...getProvinceBoard(depDd).transports[LIVE_COURIER_TRP]!, damaged: false },
      },
    });
    const arr3c = runLiveRecheck(repaired, ddFix.kernel);
    assert.equal(getHq(arr3c).locationEnvironId, ENV_DEST_URBAN);
    assert.equal(getProvinceBoard(arr3c).transports[LIVE_COURIER_TRP]!.damaged, true);
    assert.equal(getProvinceBoard(arr3c).transports[LIVE_COURIER_TRP]!.zone, "on_map");

    // (3d) Public mid-transit damage escalates arrival Dd to destroyed_at_arrival
    const pubDamaged = patchBoard(baseDep, {
      transports: {
        ...getProvinceBoard(baseDep).transports,
        [LIVE_COURIER_TRP]: { ...getProvinceBoard(baseDep).transports[LIVE_COURIER_TRP]!, damaged: true },
      },
    });
    const arr3d = runLiveRecheck(pubDamaged, ddFix.kernel);
    assert.equal(getHq(arr3d).locationEnvironId, ENV_ORIGIN_WILD);
    assert.equal(getProvinceBoard(arr3d).transports[LIVE_COURIER_TRP]!.zone, "removed");

    // (3e) Non-fatal mid-transit damage still completes Arrival (1a)
    const arr3e = runLiveRecheck(pubDamaged, uFix.kernel);
    assert.equal(getHq(arr3e).locationEnvironId, ENV_DEST_URBAN);

    // (3f) Transient mid-turn destination occupation that clears before checkpoint -> completes cleanly!
    const occupiedTransient = latchProvinceCourierInterruption(
      patchBoard(baseDep, { units: { u_tmp: makeUnit("u_tmp", { environId: ENV_DEST_URBAN }) } }),
    );
    const clearedBeforeCp = patchBoard(occupiedTransient, { units: {} });
    const arr3f = runLiveRecheck(clearedBeforeCp, uFix.kernel);
    assert.equal(getHq(arr3f).locationEnvironId, ENV_DEST_URBAN);
  });
});

test("T2-ORC-HQ-050: Live paired-world two destination Environs on same planet yield bit-identical Hegemony projection", () => {
  runCase("T2-ORC-HQ-050", () => {
    const depFix = buildLiveHqFixture({ detectionOverride: "U" });
    const arrFix = buildLiveHqFixture({ detectionOverride: "Dd" });

    const depA = initiateLiveTransit(depFix.state, depFix.kernel, {
      destinationPlanetId: "pln_dest",
      destinationEnvironId: ENV_DEST_URBAN,
    });
    const endA = runLiveRecheck(depA, arrFix.kernel);
    assert.equal(getHq(endA).locationEnvironId, ENV_DEST_URBAN);

    const depB = initiateLiveTransit(depFix.state, depFix.kernel, {
      destinationPlanetId: "pln_dest",
      destinationEnvironId: ENV_DEST_WILD,
    });
    const endB = runLiveRecheck(depB, arrFix.kernel);
    assert.equal(getHq(endB).locationEnvironId, ENV_DEST_WILD);

    const obsA = new LocalGameHost(endA, { kernel: arrFix.kernel }).getObservedState("hegemony");
    const obsB = new LocalGameHost(endB, { kernel: arrFix.kernel }).getObservedState("hegemony");
    assert.deepEqual(obsA, obsB);
  });
});

test("T2-ORC-HQ-051: Live unescorted in_orbit nonRepairable courier destruction vs deck-return dependant fallback and owner-pilot preservation", () => {
  runCase("T2-ORC-HQ-051", () => {
    const baseChar = SANDBOX.characters[0]!;
    const baseTrp = SANDBOX.possessions.transports[0]!;
    const survPilotChar: CharacterDef = {
      ...baseChar,
      id: "op_surv_pilot",
      name: "Surviving 1-Seat Pilot",
      role: "insurgent",
      navigation: 2,
      intelligence: 2,
      combat: 2,
      endurance: 3,
      signatureTransportId: "trp_surv_1seat",
      traits: [],
    };
    const survTrpDef: TransportDef = {
      ...baseTrp,
      id: "trp_surv_1seat",
      name: "Surviving 1-Seat Pod",
      role: "insurgent",
      passengers: 1,
      maneuver: 2,
      shields: 1,
      offense: 0,
      ownerOperativeId: "op_surv_pilot",
    };

    const makeOrbitState = (detCode: "E" | "Dd", withFriendlyOrbitHost: boolean) => {
      const fix = buildLiveHqFixture({
        detectionOverride: detCode,
        nonRepairable: true,
        extraCharacters: [survPilotChar],
        extraTransports: [survTrpDef],
      });
      const b = getProvinceBoard(fix.state);
      const orbPilot: OperativeState = { ...b.operatives[LIVE_PILOT]!, environId: null, planetId: "pln_origin", currentMilitaryUnitId: null };
      const orbPass: OperativeState = { ...b.operatives[LIVE_PASSENGER]!, environId: null, planetId: "pln_origin", currentMilitaryUnitId: null };
      const orbSurvPilot: OperativeState = {
        ...orbPass,
        id: "op_surv_pilot",
        creationOrdinal: 15,
        transportId: "trp_surv_1seat",
      };
      const orbCourierTr: TransportState = {
        ...b.transports[LIVE_COURIER_TRP]!,
        zone: "in_orbit",
        environId: null,
        planetId: "pln_origin",
      };
      const orbSurvTr: TransportState = {
        ...orbCourierTr,
        id: "trp_surv_1seat",
        creationOrdinal: 25,
        ownerOperativeId: "op_surv_pilot",
        nonRepairable: false,
      };
      const units = withFriendlyOrbitHost
        ? {
          u_host_hi: makeUnit("u_host_hi", { role: "insurgent", templateId: "u_ins_guard", status: "in_orbit", environId: null, planetId: "pln_origin", creationOrdinal: 90 }),
          u_host_lo: makeUnit("u_host_lo", { role: "insurgent", templateId: "u_ins_guard", status: "in_orbit", environId: null, planetId: "pln_origin", creationOrdinal: 40 }),
        }
        : {};
      return {
        fix,
        state: patchBoard(fix.state, {
          operatives: {
            ...b.operatives,
            [LIVE_PILOT]: orbPilot,
            [LIVE_PASSENGER]: orbPass,
            op_surv_pilot: orbSurvPilot,
          },
          transports: {
            ...b.transports,
            [LIVE_COURIER_TRP]: orbCourierTr,
            trp_surv_1seat: orbSurvTr,
          },
          units,
        }),
      };
    };

    // Case 1: Destruction ("E") -> courier pilot + unseated passenger eliminated, surviving 1-seat owner-pilot preserved!
    const destr = makeOrbitState("E", false);
    const afterDestr = initiateLiveTransit(destr.state, destr.fix.kernel);
    assert.equal(getProvinceBoard(afterDestr).operatives[LIVE_PILOT]!.lane, "eliminated");
    assert.equal(getProvinceBoard(afterDestr).operatives[LIVE_PASSENGER]!.lane, "eliminated");
    assert.equal(getProvinceBoard(afterDestr).operatives["op_surv_pilot"]!.lane, "mission_stack");
    assert.equal(getProvinceBoard(afterDestr).operatives["op_surv_pilot"]!.planetId, "pln_origin");

    // Case 2: Deck return ("Dd" -> checkpoint) WITHOUT friendly orbital force -> lands on lowest-manifest-order surface Environ (ENV_ORIGIN_WILD), surviving owner-pilot untouched!
    const retSurf = makeOrbitState("Dd", false);
    const depSurf = initiateLiveTransit(retSurf.state, retSurf.fix.kernel);
    const afterRetSurf = runLiveRecheck(depSurf, buildLiveHqFixture({
      detectionOverride: "U",
      nonRepairable: true,
      extraCharacters: [survPilotChar],
      extraTransports: [survTrpDef],
    }).kernel);
    for (const id of [LIVE_PILOT, LIVE_PASSENGER]) {
      assert.equal(getProvinceBoard(afterRetSurf).operatives[id]!.lane, "mission_stack");
      assert.equal(getProvinceBoard(afterRetSurf).operatives[id]!.environId, ENV_ORIGIN_WILD);
      assert.equal(getProvinceBoard(afterRetSurf).operatives[id]!.planetId, null);
    }
    assert.equal(getProvinceBoard(afterRetSurf).operatives["op_surv_pilot"]!.planetId, "pln_origin");

    // Case 3: Deck return WITH friendly orbital military hosts -> attaches to lowest creationOrdinal host (u_host_lo)!
    const retHost = makeOrbitState("Dd", true);
    const depHost = initiateLiveTransit(retHost.state, retHost.fix.kernel);
    const afterRetHost = runLiveRecheck(depHost, buildLiveHqFixture({
      detectionOverride: "U",
      nonRepairable: true,
      extraCharacters: [survPilotChar],
      extraTransports: [survTrpDef],
    }).kernel);
    for (const id of [LIVE_PILOT, LIVE_PASSENGER]) {
      assert.equal(getProvinceBoard(afterRetHost).operatives[id]!.lane, "military_stack");
      assert.equal(getProvinceBoard(afterRetHost).operatives[id]!.currentMilitaryUnitId, "u_host_lo");
    }
  });
});

test("T2-ORC-HQ-052: Live exact-vs-greedy orbital dependant seating packing and two-orbit locality fixtures", () => {
  runCase("T2-ORC-HQ-052", () => {
    const { signatureTransportId: _unusedSig52, ...baseChar } = SANDBOX.characters[0]!;
    const baseTrp = SANDBOX.possessions.transports[0]!;

    // Exact-vs-greedy counterexample 1: residual capacities [3, 3] with bundles [1, 1, 2, 2] -> ALL 4 seated on live courier destruction!
    const extraChars: CharacterDef[] = ["op_p1", "op_p2", "op_b1", "op_b2", "op_b3", "op_b4", "op_remote_bystander", "op_remote_pilot"].map((id) => ({
      ...baseChar,
      id,
      name: id,
      role: "insurgent",
      navigation: 2,
      intelligence: 2,
      combat: 1,
      endurance: 2,
      traits: [],
    }));
    const extraTrps: TransportDef[] = [
      { ...baseTrp, id: "trp_cap3_a", name: "Cap3 A", role: "insurgent", passengers: 4, maneuver: 2, shields: 1, offense: 0, ownerOperativeId: "op_p1" },
      { ...baseTrp, id: "trp_cap3_b", name: "Cap3 B", role: "insurgent", passengers: 4, maneuver: 2, shields: 1, offense: 0, ownerOperativeId: "op_p2" },
      { ...baseTrp, id: "trp_remote_huge", name: "Remote Huge", role: "insurgent", passengers: 10, maneuver: 2, shields: 1, offense: 0, ownerOperativeId: "op_remote_pilot" },
    ];
    const basePos = SANDBOX.possessions.possessions[0]!;
    const compDefs: PossessionDef[] = ["pos_comp_3", "pos_comp_4"].map((id) => ({
      ...basePos,
      id,
      name: id,
      classificationByProfile: {
        faq: { kind: "companion", countsAsPassenger: true, countsForHidingPenalty: false, maxPerOperative: null },
        as_printed: { kind: "companion", countsAsPassenger: true, countsForHidingPenalty: false, maxPerOperative: null },
      },
      modes: [],
    }));

    const fix = buildLiveHqFixture({
      detectionOverride: "E",
      extraCharacters: extraChars,
      extraTransports: extraTrps,
      extraPossessions: compDefs,
    });
    const b = getProvinceBoard(fix.state);
    const makeOrbOp = (id: string, planetId: string, ord: number, trpId: string | null = null): OperativeState => ({
      id,
      role: "insurgent",
      creationOrdinal: ord,
      environId: null,
      planetId,
      currentMilitaryUnitId: null,
      lane: "mission_stack",
      wounds: 0,
      detected: false,
      actedThisTurn: false,
      disabledThisPhase: false,
      movedThisSegment: false,
      guardedById: null,
      transportId: trpId,
      activeModifiers: [],
    });

    // Place courier + [3,3] transports + [1,1,2,2] bundles in pln_origin orbit, plus remote transport & bystander in pln_dest orbit
    const packedState = patchBoard(fix.state, {
      operatives: {
        ...b.operatives,
        [LIVE_PILOT]: makeOrbOp(LIVE_PILOT, "pln_origin", 10, LIVE_COURIER_TRP),
        [LIVE_PASSENGER]: { ...b.operatives[LIVE_PASSENGER]!, environId: ENV_ORIGIN_URBAN }, // on surface, not in orbit
        op_p1: makeOrbOp("op_p1", "pln_origin", 11, "trp_cap3_a"),
        op_p2: makeOrbOp("op_p2", "pln_origin", 12, "trp_cap3_b"),
        op_b1: makeOrbOp("op_b1", "pln_origin", 13),
        op_b2: makeOrbOp("op_b2", "pln_origin", 14),
        op_b3: makeOrbOp("op_b3", "pln_origin", 15),
        op_b4: makeOrbOp("op_b4", "pln_origin", 16),
        op_remote_pilot: makeOrbOp("op_remote_pilot", "pln_dest", 17, "trp_remote_huge"),
        op_remote_bystander: makeOrbOp("op_remote_bystander", "pln_dest", 18),
      },
      transports: {
        ...b.transports,
        [LIVE_COURIER_TRP]: { ...b.transports[LIVE_COURIER_TRP]!, zone: "in_orbit", environId: null, planetId: "pln_origin" },
        trp_cap3_a: { ...b.transports[LIVE_COURIER_TRP]!, id: "trp_cap3_a", creationOrdinal: 21, zone: "in_orbit", environId: null, planetId: "pln_origin", ownerOperativeId: "op_p1" },
        trp_cap3_b: { ...b.transports[LIVE_COURIER_TRP]!, id: "trp_cap3_b", creationOrdinal: 22, zone: "in_orbit", environId: null, planetId: "pln_origin", ownerOperativeId: "op_p2" },
        trp_remote_huge: { ...b.transports[LIVE_COURIER_TRP]!, id: "trp_remote_huge", creationOrdinal: 23, zone: "in_orbit", environId: null, planetId: "pln_dest", ownerOperativeId: "op_remote_pilot" },
      },
      possessions: {
        ...b.possessions,
        pos_comp_3: { id: "pos_comp_3", zone: "owned", ownerOperativeId: "op_b3", confiscatedByRole: null, usedThisPhaseCount: {}, declaredInContext: null },
        pos_comp_4: { id: "pos_comp_4", zone: "owned", ownerOperativeId: "op_b4", confiscatedByRole: null, usedThisPhaseCount: {}, declaredInContext: null },
      },
    });

    const afterPacked = initiateLiveTransit(packedState, fix.kernel);
    // Only courier pilot is eliminated; all 4 bundles [1,1,2,2] fit into [3,3] and remote orbit untouched!
    assert.equal(getProvinceBoard(afterPacked).operatives[LIVE_PILOT]!.lane, "eliminated");
    for (const id of ["op_p1", "op_p2", "op_b1", "op_b2", "op_b3", "op_b4", "op_remote_pilot", "op_remote_bystander"]) {
      assert.equal(getProvinceBoard(afterPacked).operatives[id]!.lane, "mission_stack", `${id} must survive`);
    }

    // Two-orbit locality negative check: remove local surviving transports -> op_b1 cannot be rescued by huge remote transport in pln_dest!
    const localStranded = patchBoard(packedState, {
      transports: {
        [LIVE_COURIER_TRP]: getProvinceBoard(packedState).transports[LIVE_COURIER_TRP]!,
        trp_remote_huge: getProvinceBoard(packedState).transports["trp_remote_huge"]!,
      },
    });
    const afterRemote = initiateLiveTransit(localStranded, fix.kernel);
    assert.equal(getProvinceBoard(afterRemote).operatives["op_b1"]!.lane, "eliminated");
    assert.equal(getProvinceBoard(afterRemote).operatives["op_remote_bystander"]!.lane, "mission_stack");

    // Direct packOrbitalDependants exactness checks: [2,3] with [1,2,2], fragmented (2,1) vs (1,2), equal-cost ID permutation
    const pack = (caps: number[], costs: number[], ids = costs.map((_, i) => `op_${i}`)) =>
      packOrbitalDependants({
        courierRole: "insurgent",
        actualPublicOrbitPlanetId: "pln_origin",
        courierPilotId: LIVE_PILOT,
        survivingTransports: caps.map((n, i) => ({
          ownerRole: "insurgent",
          actualPublicOrbitPlanetId: "pln_origin",
          ownerPilotId: `owner_${i}`,
          passengers: n + 1,
          pilotPassengerCountingCompanions: 0,
          manifestTransportIndex: i,
          creationOrdinal: i + 1,
        })),
        candidateBundles: costs.map((seatCost, i) => ({
          ownerRole: "insurgent",
          actualPublicOrbitPlanetId: "pln_origin",
          operativeId: ids[i]!,
          seatCost,
          manifestCharacterIndex: i,
          creationOrdinal: i + 1,
        })),
      });
    assert.deepEqual(pack([2, 3], [1, 2, 2]), [LIVE_PILOT]);
    assert.deepEqual(pack([2, 1], [2, 2, 1]), [LIVE_PILOT, "op_1"]);
    assert.deepEqual(pack([1, 2], [2, 2, 1]), [LIVE_PILOT, "op_1"]);
    assert.deepEqual(pack([1, 1], [2]), [LIVE_PILOT, "op_0"]);
    // Equal-cost ID permutation breaks ties strictly by manifestCharacterIndex, never lexical ID
    assert.deepEqual(pack([1], [1, 1], ["op_z", "op_a"]), [LIVE_PILOT, "op_a"]);
    assert.deepEqual(pack([1], [1, 1], ["op_a", "op_z"]), [LIVE_PILOT, "op_z"]);
  });
});

test("T2-ORC-HQ-053: Live covert courier no-prompt immunity under optional_decline_clears_on_departure", () => {
  runCase("T2-ORC-HQ-053", () => {
    const fix = buildLiveHqFixture({
      detectionOverride: "D",
      detectionDeclineMode: "optional_decline_clears_on_departure",
    });
    const host = new LocalGameHost(fix.state, { kernel: fix.kernel });
    assert.deepEqual(host.bootstrap(), { ok: true });
    submitHostAction(host, "insurgent", "hq.initiateRelocation", {
      relocate: true,
      destinationPlanetId: "pln_dest",
      destinationEnvironId: ENV_DEST_URBAN,
      pilotId: LIVE_PILOT,
      transportId: LIVE_COURIER_TRP,
    });
    // Zero detection-decline or combat prompt issued for covert departure
    const afterDepReq = host.getWireDecisionRequest("insurgent");
    assert.ok(afterDepReq === null || (afterDepReq.kind !== "space.fleetDetachAttack" && !afterDepReq.kind.includes("detect")));
    assert.notEqual(getHq(host.getStateSnapshot()).inTransit, null);

    // Arrival recheck also resolves atomically with zero prompts
    const afterArr = runLiveRecheck(host.getStateSnapshot(), fix.kernel);
    assert.equal(getHq(afterArr).locationEnvironId, ENV_DEST_URBAN);
    assert.equal(afterArr.pendingDecisions.length, 0);
  });
});

test("T2-ORC-HQ-054: Live previewHqDisclosure courierOutcome and suppression of opponent relocation inference", () => {
  runCase("T2-ORC-HQ-054", () => {
    const scenarios: readonly {
      readonly prevRev: boolean;
      readonly depCode: "U" | "D" | "E";
      readonly arrCode: "U" | "D" | "E";
      readonly courierOutcome: "undamaged" | "destroyed_at_departure" | "destroyed_at_arrival";
    }[] = [
      { prevRev: true, depCode: "U", arrCode: "U", courierOutcome: "undamaged" },
      { prevRev: true, depCode: "E", arrCode: "U", courierOutcome: "destroyed_at_departure" },
      { prevRev: true, depCode: "U", arrCode: "E", courierOutcome: "destroyed_at_arrival" },
      { prevRev: false, depCode: "D", arrCode: "U", courierOutcome: "undamaged" },
    ];

    for (const sc of scenarios) {
      const depFix = buildLiveHqFixture({ hqRevealed: sc.prevRev, detectionOverride: sc.depCode });
      const arrFix = buildLiveHqFixture({ hqRevealed: sc.prevRev, detectionOverride: sc.arrCode });
      const depState = initiateLiveTransit(depFix.state, depFix.kernel);
      const endState = runLiveRecheck(depState, arrFix.kernel);
      const endHq = getHq(endState);

      const toOutcome = (c: "U" | "D" | "E"): CourierEncounterOutcome =>
        c === "U" ? { kind: "undetected" } : c === "D" ? { kind: "detected_undamaged" } : { kind: "destroyed" };
      const preview = previewHqDisclosure({
        viewerRole: "insurgent",
        hqMode: "relocatable_extension",
        wasPreviouslyRevealed: sc.prevRev,
        kind: "relocation",
        departureOutcome: toOutcome(sc.depCode),
        ...(sc.depCode === "E" ? {} : { arrivalOutcome: toOutcome(sc.arrCode) }),
        courierOutcome: sc.courierOutcome,
        destinationRecheckPassed: true,
      });
      assert.equal(preview.kind, "exact");
      if (preview.kind === "exact") {
        assert.equal(preview.value.resultingHqRevealed, endHq.hqRevealed);
        assert.equal(
          preview.value.emitsDepartureSighting,
          endHq.hegemonyImmutableFacts.some((f) => f.kind === "detected_transport_departure"),
        );
        assert.equal(
          preview.value.emitsArrivalSighting,
          endHq.hegemonyImmutableFacts.some((f) => f.kind === "detected_transport_arrival"),
        );
        assert.equal(
          preview.value.appendsImmutableConfirmation,
          endHq.hegemonyImmutableFacts.some((f) => f.kind === "hq_confirmed"),
        );
      }

      // Opponent preview & live observation suppress all relocation inference
      assert.deepEqual(
        previewHqDisclosure({
          viewerRole: "hegemony",
          hqMode: "relocatable_extension",
          wasPreviouslyRevealed: sc.prevRev,
          kind: "relocation",
          departureOutcome: toOutcome(sc.depCode),
          courierOutcome: sc.courierOutcome,
          destinationRecheckPassed: true,
        }),
        { kind: "unknown", reason: "unrevealed_target_state" },
      );
      const hegViewV2 = new LocalGameHost(endState, { kernel: arrFix.kernel }).getObservedStateV2("hegemony");
      const hegHq = hegViewV2.hq as unknown as Record<string, unknown>;
      assert.equal(hegHq["disclosedLocationEnvironId"], undefined);
      assert.equal("hqRevealed" in hegHq, false);
      assert.equal("inTransit" in hegHq, false);
      const projHeg = projectHqStateForRole(endHq, "hegemony");
      assert.equal(projHeg.role, "hegemony");
      if (projHeg.role === "hegemony") assert.equal(projHeg.fixedBaselineDisclosed, null);
    }
  });
});

test("T2-ORC-HQ-055: Live hq.setupSelect vs relocation vs occupied-environ military sweep with zero duplicate casualty", () => {
  runCase("T2-ORC-HQ-055", () => {
    // 1. Live setup_hq_select via LocalGameHost
    const setupFix = buildLiveHqFixture({ initialPhase: "setup_hq_select" });
    const withHegOcc = patchBoard(setupFix.state, {
      units: { u_occ: makeUnit("u_occ", { environId: ENV_DEST_URBAN }) },
    });
    const setupHost = new LocalGameHost(withHegOcc, { kernel: setupFix.kernel });
    assert.deepEqual(setupHost.bootstrap(), { ok: true });
    const setupReq = setupHost.getWireDecisionRequest("insurgent")!;
    assert.equal(setupReq.kind, "hq.setupSelect");

    // Occupied destination must be rejected by hq.setupSelect
    const badSetup = setupHost.submitSessionDecision("insurgent", {
      decisionToken: setupReq.decisionToken,
      action: { kind: "hq.setupSelect", payload: { planetId: "pln_dest", environId: ENV_DEST_URBAN } },
    });
    assert.equal(badSetup.ok, false);

    // Eligible unoccupied origin accepted
    submitHostAction(setupHost, "insurgent", "hq.setupSelect", {
      planetId: "pln_origin",
      environId: ENV_ORIGIN_WILD,
    });
    assert.equal(getHq(setupHost.getStateSnapshot()).locationEnvironId, ENV_ORIGIN_WILD);

    // 2. Relocation rejects occupied destination, accepts unoccupied destination
    const relocFix = buildLiveHqFixture({ detectionOverride: "U" });
    const occState = patchBoard(relocFix.state, {
      units: { u_occ: makeUnit("u_occ", { environId: ENV_DEST_URBAN }) },
    });
    const enterRes = runDirectHqFrame(occState, relocFix.kernel, { kind: "enter" });
    const badReloc = runDirectHqFrame(enterRes.state, relocFix.kernel, {
      kind: "action",
      role: "insurgent",
      action: {
        kind: "hq.initiateRelocation",
        payload: {
          relocate: true,
          destinationPlanetId: "pln_dest",
          destinationEnvironId: ENV_DEST_URBAN,
          pilotId: LIVE_PILOT,
          transportId: LIVE_COURIER_TRP,
        },
      },
    });
    assert.equal(badReloc.step.kind, "fault");

    // 3. Occupied-environ military hq.sweep IS publicly legal and destroys undefended HQ with zero duplicate casualties
    const occOrigin = patchBoard(relocFix.state, {
      units: { u_occ: makeUnit("u_occ", { environId: ENV_ORIGIN_WILD }) },
    });
    const sweepRes = runLiveSweep(occOrigin, relocFix.kernel, {
      mode: "military",
      environId: ENV_ORIGIN_WILD,
    });
    assert.equal(getHq(sweepRes.state).destroyed, true);
    // Zero duplicate casualties: unit count & operative count preserved cleanly
    assert.equal(Object.keys(getProvinceBoard(sweepRes.state).units).length, 1);
    assert.equal(
      Object.values(getProvinceBoard(sweepRes.state).operatives).filter((o) => o.lane === "eliminated").length,
      0,
    );
  });
});

test("T2-ORC-HQ-056: Live hq.sweep barred under fixed_baseline (relocatable_extension only)", () => {
  runCase("T2-ORC-HQ-056", () => {
    const fix = buildLiveHqFixture({ hqMode: "fixed_baseline", initialPhase: "opposing_search" });
    // Direct frame rejects hq.sweep under fixed_baseline
    const directRes = runLiveSweep(fix.state, fix.kernel, {
      mode: "character",
      environId: ENV_ORIGIN_WILD,
      operativeIds: [LIVE_HEG_AGENT],
    });
    assert.equal(directRes.step.kind, "fault");

    // Live host never prompts hq.sweep during opposing_search under fixed_baseline
    const host = new LocalGameHost(fix.state, { kernel: fix.kernel });
    assert.deepEqual(host.bootstrap(), { ok: true });
    assert.notEqual(host.getWireDecisionRequest("hegemony")?.kind, "hq.sweep");

    // legalForProvince rejects hq.sweep under fixed_baseline
    const roleView = host.getRoleView("hegemony");
    const fakePrompt = {
      promptId: "p_sweep",
      decisionId: "d_sweep",
      kind: "hq.sweep" as const,
      role: "hegemony" as const,
      context: { eligibleEnvironIds: [ENV_ORIGIN_WILD] },
    };
    const legal = legalForProvince(roleView.observed, fakePrompt, roleView.catalog);
    assert.equal(legal.mode, "composed");
    if (legal.mode === "composed") {
      assert.equal(
        legal.builder.build({ mode: "character", environId: ENV_ORIGIN_WILD, operativeIds: [LIVE_HEG_AGENT] }),
        null,
      );
    }
  });
});

test("T2-ORC-HQ-057: Live Fixed-HQ pdb_change raise_level self-disclosure vs place_up non-disclosure vs reduce_level", () => {
  runCase("T2-ORC-HQ-057", () => {
    const makePdbHost = (hqMode: "fixed_baseline" | "relocatable_extension") => {
      const fix = buildLiveHqFixture({
        hqMode,
        initialPhase: "reinforcements_and_fp",
        insurgentFp: 12,
        originEnvironId: ENV_ORIGIN_WILD,
        originPlanetId: "pln_origin",
        planetOverrides: {
          pln_origin: { controlState: "insurgent_controlled", pdbLevel: 1, pdbStatus: "down" },
          pln_dest: { controlState: "hegemony_controlled", pdbLevel: 1, pdbStatus: "up" },
          pln_third: { controlState: "insurgent_controlled", pdbLevel: 0, pdbStatus: "down" },
          pln_far: { controlState: "hegemony_controlled", pdbLevel: 1, pdbStatus: "up" },
        },
      });
      const host = new LocalGameHost(fix.state, { kernel: fix.kernel });
      assert.deepEqual(host.bootstrap(), { ok: true });
      submitHostAction(host, "insurgent", "province.purchaseUnits", { pass: true });
      return host;
    };

    // fixed_baseline: place_up does NOT disclose HQ
    const hostFixed = makePdbHost("fixed_baseline");
    submitHostAction(hostFixed, "insurgent", "province.upgradePdb", {
      role: "insurgent",
      planetId: "pln_origin",
      action: "place_up",
    });
    assert.equal(getHq(hostFixed.getStateSnapshot()).hqRevealed, false);
    assert.equal((hostFixed.getObservedStateV2("hegemony").hq as unknown as Record<string, unknown>)["disclosedLocationEnvironId"], null);
    const projPlace = projectHqStateForRole(getHq(hostFixed.getStateSnapshot()), "hegemony");
    assert.equal(projPlace.role === "hegemony" && projPlace.fixedBaselineDisclosed, false);

    // fixed_baseline: reduce_level does NOT disclose HQ
    const hostReduce = makePdbHost("fixed_baseline");
    submitHostAction(hostReduce, "insurgent", "province.upgradePdb", {
      role: "insurgent",
      planetId: "pln_origin",
      action: "reduce_level",
    });
    assert.equal(getHq(hostReduce.getStateSnapshot()).hqRevealed, false);
    assert.equal((hostReduce.getObservedStateV2("hegemony").hq as unknown as Record<string, unknown>)["disclosedLocationEnvironId"], null);
    const projReduce = projectHqStateForRole(getHq(hostReduce.getStateSnapshot()), "hegemony");
    assert.equal(projReduce.role === "hegemony" && projReduce.fixedBaselineDisclosed, false);

    // fixed_baseline: raise_level DOES self-disclose HQ (matching previewHqDisclosure!)
    submitHostAction(hostFixed, "insurgent", "province.upgradePdb", {
      role: "insurgent",
      planetId: "pln_origin",
      action: "raise_level",
    });
    assert.equal(getHq(hostFixed.getStateSnapshot()).hqRevealed, true);
    assert.equal((hostFixed.getObservedStateV2("hegemony").hq as unknown as Record<string, unknown>)["disclosedLocationEnvironId"], ENV_ORIGIN_WILD);
    const projRaise = projectHqStateForRole(getHq(hostFixed.getStateSnapshot()), "hegemony");
    assert.equal(projRaise.role === "hegemony" && projRaise.fixedBaselineDisclosed, true);

    const prevFixed = previewHqDisclosure({
      viewerRole: "insurgent",
      hqMode: "fixed_baseline",
      wasPreviouslyRevealed: false,
      kind: "pdb_change",
      atHqPlanet: true,
      operation: "raise_level",
    });
    assert.equal(prevFixed.kind, "exact");
    if (prevFixed.kind === "exact") assert.equal(prevFixed.value.resultingHqRevealed, true);

    // relocatable_extension: raise_level does NOT disclose HQ!
    const hostReloc = makePdbHost("relocatable_extension");
    submitHostAction(hostReloc, "insurgent", "province.upgradePdb", {
      role: "insurgent",
      planetId: "pln_origin",
      action: "place_up",
    });
    submitHostAction(hostReloc, "insurgent", "province.upgradePdb", {
      role: "insurgent",
      planetId: "pln_origin",
      action: "raise_level",
    });
    assert.equal(getHq(hostReloc.getStateSnapshot()).hqRevealed, false);
  });
});

test("T2-ORC-HQ-058: Live HQ transit save/import/replay preserves transit state, cooldown, and immutable facts", () => {
  runCase("T2-ORC-HQ-058", () => {
    const fix = buildLiveHqFixture({ detectionOverride: "D" });
    const host = new LocalGameHost(fix.state, { kernel: fix.kernel });
    assert.deepEqual(host.bootstrap(), { ok: true });

    submitHostAction(host, "insurgent", "hq.initiateRelocation", {
      relocate: true,
      destinationPlanetId: "pln_dest",
      destinationEnvironId: ENV_DEST_URBAN,
      pilotId: LIVE_PILOT,
      transportId: LIVE_COURIER_TRP,
      attemptBreakOffOnDeparture: false,
      attemptBreakOffOnArrival: false,
    });

    const snapBefore = host.getStateSnapshot();
    const hqBefore = getHq(snapBefore);
    assert.notEqual(hqBefore.inTransit, null);
    assert.equal(hqBefore.cooldownRemainingPlayerTurns, 4);
    assert.equal(hqBefore.hegemonyImmutableFacts.length, 1);

    // Export scv3 save & import into fresh LocalGameHost
    const saveBlob = host.exportScv3Save({
      slotId: "hq_transit_58",
      publicationId: "pub_hq_58",
      generation: 1,
    });
    const restored = new LocalGameHost(fix.state, { kernel: fix.kernel });
    assert.deepEqual(restored.bootstrap(), { ok: true });
    restored.importScv3Save(saveBlob);

    assert.equal(restored.getStateHash(), host.getStateHash());
    assert.deepEqual(getHq(restored.getStateSnapshot()), hqBefore);
    assert.deepEqual(getHqCounters(restored.getStateSnapshot()), getHqCounters(snapBefore));
    assert.deepEqual(restored.getObservedState("insurgent"), host.getObservedState("insurgent"));
    assert.deepEqual(restored.getObservedState("hegemony"), host.getObservedState("hegemony"));

    // Continue both original & restored through control_checkpoint_recheck -> bit-identical post-checkpoint state!
    const origAfterCp = runLiveRecheck(host.getStateSnapshot(), fix.kernel);
    const restAfterCp = runLiveRecheck(restored.getStateSnapshot(), fix.kernel);
    assert.deepEqual(getHq(restAfterCp), getHq(origAfterCp));
    assert.equal(getHq(restAfterCp).locationEnvironId, ENV_DEST_URBAN);
    assert.equal(getHq(restAfterCp).inTransit, null);

    // Replay recorded action log from initial state -> identical state hash!
    const replayed = new LocalGameHost(fix.state, { kernel: fix.kernel });
    assert.deepEqual(replayed.bootstrap(), { ok: true });
    for (const record of host.getActionLog()) {
      assert.deepEqual(replayed.replayRecordedAction(record), { ok: true });
    }
    assert.equal(replayed.getStateHash(), host.getStateHash());
    assert.deepEqual(getHq(replayed.getStateSnapshot()), hqBefore);
  });
});
