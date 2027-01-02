import { createTransportSighting, rolloverHqFacts, HQ_IMMUTABLE_FACT_CAP, packOrbitalDependants, createHqFact, resolveHqSweepResult, isCourierTransitIrreversiblyInterrupted, type CourierEvent } from "../queries/hq-facts.js";
export * from "../queries/hq-facts.js";
import { getHqCooldownConfig } from "../queries/hq-config.js";
import type { RulesetConfig } from "../../core/config.js";
import type { PlanetId, Role } from "../../core/ids.js";
import { lookupSearchCell, resolveSearchCheck } from "../tables/search.js";
import {
  canPilotRelocateHq,
  computeHqEffectiveHiding,
  getHqRelocationCost,
  isEnvironHqEligibleForRelocation,
  isEnvironHqEligibleForSetup,
  isEnvironPubliclyHqEligibleForSweep,
} from "./eligibility.js";
import type {
  HqCheckpointInput,
  HqCheckpointResult,
  HqImmutableFact,
  HqMode,
  HqObservedView,
  HqRelocationDetectionCase,
  HqRelocationInitInput,
  HqRelocationInitResult,
  HqSiteCandidate,
  HqState,
  HqSweepInput,
  HqSweepResult,
  HqTier,
  HqValidationError,
} from "./types.js";
import { activationPhaseOf } from "../queries/province-phases.js";
import { resolveCharacterDef } from "../../core/character-resolve.js";
import type { GameState, TransportState, OperativeState } from "../../core/state.js";
import { nextIntRouted } from "../../core/rng-adapter.js";
import { resolveEffectiveUnitTemplate } from "../../core/unit-resolve.js";
import { evaluateOperativeTraits } from "../../core/trait-resolve.js";
import type { FrameHandler, RuleContext } from "../contracts.js";
import type { ProvinceBoard } from "../province/types.js";
import type { CourierProfile, CourierEncounterOutcome } from "./types.js";
import { computeTransportEvasion } from "../queries/tables/detection.js";
import { buildOrbitalDetectionProfile, resolveOrbitalDetectionRoll } from "../queries/orbital-detection.js";
import { findShortestSpaceRoute } from "../queries/province-queries.js";
import { differentialToOperativeColumnIndex, OPERATIVE_CRT_COLUMNS, lookupBreakOffThresholds,
  lookupOperativeCrtCell } from "../tables/operative-crt.js";
import { addRevealGrant, appendDomainEvent, expireRevealGrants, getActualController,
  makePrompt } from "../politics/state-helpers.js";
import { applyEnvironDetectionContagion, clearDanglingPrisonerGuards, getEffectiveOperativeStat,
  pruneMissionGroupsToActiveMembers } from "../effects/helpers.js";
import { unitCanHostMilitaryAttachments, pickLowestCreationOrdinalHost } from "../legal/boarding.js";
import { activatePossessionMode, canActivatePossessionMode } from "../possessions/activation.js";
import { isOperableOwnedPossession } from "../queries/possessions.js";

function appendFact(
  state: HqState,
  factWithoutId: import("../queries/hq-facts.js").HqFactInput,
): { readonly state: HqState; readonly fact: HqImmutableFact } {
  return appendPublicFact(state, createHqFact(state.nextFactSeq, factWithoutId));
}

function appendPublicFact(state: HqState, fact: HqImmutableFact) {
  return {
    fact,
    state: Object.freeze({
      ...state,
      hegemonyImmutableFacts: Object.freeze([...state.hegemonyImmutableFacts, fact]),
      nextFactSeq: state.nextFactSeq + 1,
    }),
  };
}

export function createInitialHqState(params: {
  readonly mode: HqMode;
  readonly tier: HqTier;
  readonly startingPrivateBalance?: number;
  readonly config?: Partial<
    Pick<
      RulesetConfig,
      | "hqConcealmentModifier"
      | "hqRelocationCooldownPlayerTurns"
      | "hqRelocationInterruptionCooldownPlayerTurns"
    >
  >;
}): HqState {
  const cfg = getHqCooldownConfig(params.tier, params.config);
  return Object.freeze({
    mode: params.mode,
    tier: params.tier,
    locationEnvironId: null,
    locationPlanetId: null,
    destroyed: false,
    hqRevealed: false,
    inTransit: null,
    cooldownRemainingPlayerTurns: 0,
    nextEligiblePlayerTurnOrdinal: 0,
    concealmentModifier: cfg.concealmentModifier,
    relocationCooldownPlayerTurns: cfg.normalCooldown,
    interruptionCooldownPlayerTurns: cfg.interruptedCooldown,
    excludedPlanetIds: Object.freeze([]),
    intelGainCount: 0,
    hegemonyImmutableFacts: Object.freeze([]),
    insurgentPrivateBalance: params.startingPrivateBalance ?? 0,
    hqOriginDeploymentsProhibited: false,
    nextFactSeq: 1,
  });
}

/**
 * Private Insurgent FP/RP balance helpers (never exposed to Hegemony under `relocatable_extension`).
 */
export function creditInsurgentPrivateBalance(state: HqState, amount: number): HqState {
  if (!Number.isSafeInteger(amount) || amount < 0) {
    throw new RangeError(`Credit amount must be a non-negative safe integer, got ${amount}.`);
  }
  return Object.freeze({
    ...state,
    insurgentPrivateBalance: state.insurgentPrivateBalance + amount,
  });
}

export function debitInsurgentPrivateBalance(
  state: HqState,
  amount: number,
): { readonly ok: true; readonly state: HqState } | HqValidationError {
  if (!Number.isSafeInteger(amount) || amount < 0) {
    return { ok: false, code: "INVALID_AMOUNT", message: "Debit amount must be a non-negative safe integer." };
  }
  if (state.insurgentPrivateBalance < amount) {
    return {
      ok: false,
      code: "INSUFFICIENT_BALANCE",
      message: `Insufficient private balance: need ${amount}, have ${state.insurgentPrivateBalance}.`,
    };
  }
  return {
    ok: true,
    state: Object.freeze({
      ...state,
      insurgentPrivateBalance: state.insurgentPrivateBalance - amount,
    }),
  };
}

/**
 * `hq.setupSelect`: Insurgent privately selects an HQ-eligible environ at setup.
 */
export function selectSetupHq(
  state: HqState,
  site: HqSiteCandidate,
): { readonly ok: true; readonly state: HqState } | HqValidationError {
  if (state.mode === "disabled") {
    return { ok: false, code: "HQ_DISABLED", message: "Hidden HQ is disabled in this ruleset." };
  }
  if (state.locationEnvironId !== null) {
    return { ok: false, code: "HQ_ALREADY_SELECTED", message: "Hidden HQ has already been placed." };
  }
  if (!isEnvironHqEligibleForSetup(site)) {
    return {
      ok: false,
      code: "INELIGIBLE_HQ_SITE",
      message: `Environ ${site.environId} is not eligible for Hidden HQ placement.`,
    };
  }
  return {
    ok: true,
    state: Object.freeze({
      ...state,
      locationEnvironId: site.environId,
      locationPlanetId: site.planetId,
      hqRevealed: false,
      inTransit: null,
    }),
  };
}

/**
 * Validates whether `hq.initiateRelocation` is legal.
 */
export function validateHqRelocationInit(
  state: HqState,
  input: HqRelocationInitInput,
): HqValidationError | null {
  if (state.mode !== "relocatable_extension") {
    return {
      ok: false,
      code: "HQ_MODE_NOT_RELOCATABLE",
      message: "HQ relocation requires hqMode === 'relocatable_extension'.",
    };
  }
  if (state.destroyed) {
    return { ok: false, code: "HQ_DESTROYED", message: "Destroyed HQ cannot be relocated." };
  }
  if (state.locationEnvironId === null || state.locationPlanetId === null) {
    return { ok: false, code: "HQ_NOT_PLACED", message: "Hidden HQ has not been placed." };
  }
  if (!input.isStartOfInsurgentCharacterMovement) {
    return {
      ok: false,
      code: "WRONG_TIMING_WINDOW",
      message: "HQ relocation may only be initiated strictly at the start of Insurgent Character Movement.",
    };
  }
  if (state.inTransit !== null) {
    return { ok: false, code: "HQ_ALREADY_IN_TRANSIT", message: "HQ relocation is already in transit." };
  }
  if (
    state.cooldownRemainingPlayerTurns > 0 ||
    input.currentPlayerTurnOrdinal < state.nextEligiblePlayerTurnOrdinal
  ) {
    return {
      ok: false,
      code: "HQ_ON_COOLDOWN",
      message: `HQ relocation is on cooldown (${state.cooldownRemainingPlayerTurns} Player Turns remaining; next eligible ordinal ${state.nextEligiblePlayerTurnOrdinal}).`,
    };
  }
  if (input.destination.environId === state.locationEnvironId) {
    return {
      ok: false,
      code: "SAME_DESTINATION",
      message: "HQ relocation destination must differ from current HQ environ.",
    };
  }
  if (!isEnvironHqEligibleForRelocation(input.destination)) {
    return {
      ok: false,
      code: "INELIGIBLE_DESTINATION",
      message: `Destination environ ${input.destination.environId} is not eligible for HQ relocation.`,
    };
  }
  if (
    !canPilotRelocateHq({
      pilotNavigation: input.pilotNavigation,
      pilotOwnsTransport: input.pilotOwnsTransport,
      transportDamaged: input.transportDamaged,
    })
  ) {
    return {
      ok: false,
      code: "INELIGIBLE_TRANSPORT_OR_PILOT",
      message: "HQ relocation requires an undamaged friendly personal transport piloted by its owner with navigation >= 1.",
    };
  }
  if (input.destinationReachableByTransport === false) {
    return {
      ok: false,
      code: "DESTINATION_UNREACHABLE",
      message: `Destination environ ${input.destination.environId} is unreachable by transport ${input.transportId}.`,
    };
  }
  const cost = getHqRelocationCost(state.tier);
  if (state.insurgentPrivateBalance < cost) {
    return {
      ok: false,
      code: "INSUFFICIENT_BALANCE",
      message: `HQ relocation requires ${cost} ${state.tier === "province" ? "FP" : "RP"}, but only ${state.insurgentPrivateBalance} available.`,
    };
  }
  return null;
}

/**
 * `hq.initiateRelocation`:
 * - Private non-refundable debit (2 FP T2 / 4 RP T3)
 * - Enters `in_transit(destination)` while physically remaining at origin
 * - Sets cooldown to 4 (T2) / 8 (T3) Player Turns on match-wide `playerTurnOrdinal`
 * - Applies departure detection at initiation (generic planet-level sighting only)
 */
export function initiateHqRelocation(
  state: HqState,
  input: HqRelocationInitInput,
): HqRelocationInitResult | HqValidationError {
  const err = validateHqRelocationInit(state, input);
  if (err !== null) return err;

  const cost = getHqRelocationCost(state.tier);
  const debited = debitInsurgentPrivateBalance(state, cost);
  if (!debited.ok) return debited;

  const departureDetected = input.departureOutcome.kind !== "undetected";
  let nextState: HqState = Object.freeze({
    ...debited.state,
    inTransit: Object.freeze({
      originEnvironId: state.locationEnvironId!,
      originPlanetId: state.locationPlanetId!,
      destinationEnvironId: input.destination.environId,
      destinationPlanetId: input.destination.planetId,
      transportId: input.transportId,
      pilotId: input.pilotId,
      initiationTurn: input.currentTurn,
      initiationPlayerTurnOrdinal: input.currentPlayerTurnOrdinal,
      departureDetected,
      previouslyRevealed: state.hqRevealed,
      courierAlreadyDetected: !input.interSystem && (departureDetected || !!input.courierAlreadyDetected),
      courierDamagedOnDeparture: input.departureOutcome.kind === "detected_damaged",
      courierNav: input.courierNav ?? input.pilotNavigation,
      courierEvasion: input.courierEvasion ?? 0,
      courierTransportOffense: input.courierTransportOffense ?? 0,
      courierTransportShields: input.courierTransportShields ?? 0,
      attemptBreakOffOnDeparture: input.attemptBreakOffOnDeparture ?? false,
      attemptBreakOffOnArrival: input.attemptBreakOffOnArrival ?? false,
    }),
    cooldownRemainingPlayerTurns: state.relocationCooldownPlayerTurns,
    nextEligiblePlayerTurnOrdinal:
      input.currentPlayerTurnOrdinal + state.relocationCooldownPlayerTurns,
  });

  let emittedFact: HqImmutableFact | null = null;
  if (departureDetected) {
    const appended = appendPublicFact(nextState, createTransportSighting(nextState.nextFactSeq,
      "departure", input.currentTurn, input.currentPlayerTurnOrdinal, state.locationPlanetId!));
    nextState = appended.state;
    emittedFact = appended.fact;
  }

  return Object.freeze({
    ok: true,
    state: input.departureOutcome.kind === "destroyed"
      ? interruptHqRelocation(nextState, input.currentPlayerTurnOrdinal) : nextState,
    costDebited: cost,
    departureDetected,
    emittedFact,
  });
}

/**
 * Interrupts an in-transit HQ relocation (e.g., Hegemony entry/combat at origin prior to completion).
 * - HQ remains at origin
 * - Cost is NOT refunded
 * - Remaining cooldown is replaced with interruption cooldown (2 T2 / 4 T3)
 * - No arrival roll, no destination confirmation
 */
export function interruptHqRelocation(
  state: HqState,
  currentPlayerTurnOrdinal: number,
): HqState {
  if (state.inTransit === null) {
    return state;
  }
  return Object.freeze({
    ...state,
    inTransit: null,
    cooldownRemainingPlayerTurns: state.interruptionCooldownPlayerTurns,
    nextEligiblePlayerTurnOrdinal:
      currentPlayerTurnOrdinal + state.interruptionCooldownPlayerTurns,
  });
}

/**
 * Decrements `cooldownRemainingPlayerTurns` by 1 at the end of EVERY Player Turn (floored at 0).
 */
export function decrementHqCooldown(state: HqState): HqState {
  if (state.mode !== "relocatable_extension") {
    return state;
  }
  const nextCooldown = Math.max(0, state.cooldownRemainingPlayerTurns - 1);
  if (nextCooldown === state.cooldownRemainingPlayerTurns) {
    return state;
  }
  return Object.freeze({
    ...state,
    cooldownRemainingPlayerTurns: nextCooldown,
  });
}

export function classifyRelocationDetection(
  departureDetected: boolean,
  arrivalDetected: boolean,
): HqRelocationDetectionCase {
  if (!departureDetected && !arrivalDetected) return "neither";
  if (departureDetected && !arrivalDetected) return "departure_only";
  if (!departureDetected && arrivalDetected) return "arrival_only";
  return "both";
}

/**
 * Strict End-of-Hegemony-Player-Turn Control Checkpoint for `relocatable_extension`:
 * EXACT SUB-STEP ORDER:
 *   (1) Destination recheck & completion (incl. 2×4 detected relocation matrix)
 *   (2) Victory evaluation (sees post-recheck `hqRevealed` state)
 *   (3) Cooldown decrement by 1 (floored at 0)
 */
export function resolveEndOfHegemonyTurnCheckpoint(state: HqState, input: HqCheckpointInput): HqCheckpointResult {
  const result = resolveHqRecheck(state, input);
  const victoryResult = input.evaluateVictory ? input.evaluateVictory(result.state) : null;
  return { ...result, victoryResult, stepOrder: ["recheck", "victory", "decrement"],
    state: decrementHqCooldown(result.state) };
}

function resolveHqRecheck(state: HqState, input: HqCheckpointInput) {
  const emittedFacts: HqImmutableFact[] = [];
  let working = state;
  let arrivalOutcome: HqCheckpointResult["arrivalOutcome"] = null;
  let transitStatus: HqCheckpointResult["transitStatus"] = "none";
  let arrivalRollExecuted = false;
  let detectionCase: HqRelocationDetectionCase | null = null;
  let silentClearOccurred = false;

  // --- STEP 1: Destination recheck & completion ---
  if (working.mode === "relocatable_extension" && !working.destroyed && working.inTransit !== null) {
    const transit = working.inTransit;
    const destEligible =
      input.destinationSite !== null &&
      input.destinationSite.environId === transit.destinationEnvironId &&
      input.destinationSite.planetId === transit.destinationPlanetId &&
      isEnvironHqEligibleForRelocation(input.destinationSite);

    if (!destEligible || transit.interruptedPendingCheckpoint) {
      // Failed destination recheck:
      // - HQ stays at origin
      // - Interruption cooldown applies
      // - Cost not refunded
      // - NO arrival detection roll, NO destination confirmation, NO additional Hegemony notice
      transitStatus = "failed_recheck";
      working = interruptHqRelocation(working, input.currentPlayerTurnOrdinal);
    } else {
      transitStatus = "completed";
      arrivalRollExecuted = true;
      arrivalOutcome = input.rollArrivalOutcome(transit);
      if (arrivalOutcome.kind === "detected_damaged" && (input.courierDamaged ?? transit.courierDamagedOnDeparture)) {
        arrivalOutcome = { kind: "destroyed" };
      }
      const arrivalDetected = arrivalOutcome.kind !== "undetected";
      detectionCase = classifyRelocationDetection(transit.departureDetected, arrivalDetected);
      const wasRevealed = transit.previouslyRevealed;

      // Record generic planet-level arrival sighting whenever arrival is detected
      if (arrivalDetected) {
        const arrivalAppended = appendPublicFact(working, createTransportSighting(working.nextFactSeq,
          "arrival", input.currentTurn, input.currentPlayerTurnOrdinal, transit.destinationPlanetId));
        working = arrivalAppended.state;
        emittedFacts.push(arrivalAppended.fact);
      }

      // Apply exact 2×4 detected relocation matrix
      if (arrivalOutcome.kind === "destroyed") {
        transitStatus = "destroyed_at_arrival";
        working = interruptHqRelocation(working, input.currentPlayerTurnOrdinal);
      } else if (!wasRevealed) {
        // Row 1: Previously Unrevealed -> hqRevealed remains false in all 4 cells
        working = Object.freeze({
          ...working,
          locationEnvironId: transit.destinationEnvironId,
          locationPlanetId: transit.destinationPlanetId,
          inTransit: null,
          hqRevealed: false,
        });
      } else if (detectionCase === "neither") {
        // Row 2, Col 1: Previously Revealed + Neither Detected
        // Silent clear BEFORE victory evaluation; zero Hegemony update; prior facts preserved
        silentClearOccurred = true;
        working = Object.freeze({
          ...working,
          locationEnvironId: transit.destinationEnvironId,
          locationPlanetId: transit.destinationPlanetId,
          inTransit: null,
          hqRevealed: false,
        });
      } else {
        // Row 2, Cols 2/3/4: Previously Revealed + Any Detection
        // hqRevealed stays true & appends immutable "HQ confirmed at <environ>, T<n>"
        working = Object.freeze({
          ...working,
          locationEnvironId: transit.destinationEnvironId,
          locationPlanetId: transit.destinationPlanetId,
          inTransit: null,
          hqRevealed: true,
        });
        const confirmedAppended = appendFact(working, {
          kind: "hq_confirmed",
          turn: input.currentTurn,
          playerTurnOrdinal: input.currentPlayerTurnOrdinal,
          planetId: transit.destinationPlanetId,
          environId: transit.destinationEnvironId,
        });
        working = confirmedAppended.state;
        emittedFacts.push(confirmedAppended.fact);
      }
    }
  }

  return Object.freeze({
    state: working,
    transitStatus,
    arrivalRollExecuted,
    arrivalOutcome,
    detectionCase,
    silentClearOccurred,
    emittedFacts: Object.freeze(emittedFacts),
  });
}

/**
 * Public legality check for `hq.sweep` — ZERO legality oracle!
 * Never inspects `state.locationEnvironId`, `state.hqRevealed`, or detected characters.
 */
export function validateHqSweep(
  state: HqState,
  input: HqSweepInput,
): HqValidationError | null {
  if (state.mode !== "relocatable_extension") {
    return {
      ok: false,
      code: "HQ_MODE_NOT_RELOCATABLE",
      message: "HQ Sweep requires hqMode === 'relocatable_extension'.",
    };
  }
  if (!input.isHegemonyOpposingSearchPhase) {
    return {
      ok: false,
      code: "WRONG_PHASE",
      message: "HQ Sweep is only legal during Hegemony's Opposing Search phase.",
    };
  }
  if (!isEnvironPubliclyHqEligibleForSweep(input.site)) {
    return {
      ok: false,
      code: "INELIGIBLE_SWEEP_SITE",
      message: `Environ ${input.site.environId} is not publicly HQ-eligible.`,
    };
  }
  if (input.mode === "military" && input.declaredItemIds?.length) {
    return { ok: false, code: "INVALID_SEARCH_ITEMS", message: "Only character searchers can declare items." };
  }
  if (input.searcherIds.length === 0) {
    return {
      ok: false,
      code: "NO_SEARCHERS",
      message: "HQ Sweep requires at least one eligible Hegemony searcher in the environ.",
    };
  }
  if (input.alreadySearchedByGroupInEnviron) {
    return {
      ok: false,
      code: "ALREADY_SEARCHED",
      message: "This search group has already searched this environ during the current phase.",
    };
  }
  return null;
}

/**
 * `hq.sweep`:
 * - Public legality in ANY publicly HQ-eligible environ (zero oracle)
 * - Character search auto-detects searchers even on failure
 * - Military search reveals and commits all friendly military units in environ
 * - Exact formula: EffectiveHiding = environ.hidingCapacity + hqConcealmentModifier (+2 default)
 * - Success when HQ is present reveals HQ (`hqRevealed = true`) + appends confirmation fact
 * - Failure (or HQ absence) emits uniform `negative_hq_search(environ, publicSearchStrength)`
 */
export function resolveHqSweep(
  state: HqState,
  input: HqSweepInput,
): HqSweepResult | HqValidationError {
  const err = validateHqSweep(state, input);
  if (err !== null) return err;

  const effectiveHiding = computeHqEffectiveHiding(
    input.site.hidingCapacity,
    state.concealmentModifier,
  );
  const effectiveSearchValue = input.rawSearchStrength + input.site.searchModifier;
  const cell = lookupSearchCell(effectiveSearchValue, effectiveHiding, input.tableOverrides);
  const check = resolveSearchCheck(cell, input.die);

  const autoDetectedSearcherIds =
    input.mode === "character" ? Object.freeze([...input.searcherIds]) : Object.freeze([]);
  const revealedMilitaryIds =
    input.mode === "military" ? Object.freeze([...input.searcherIds]) : Object.freeze([]);

  const hqPresentAtEnviron =
    !state.destroyed && state.locationEnvironId === input.site.environId;

  const result = resolveHqSweepResult(state.nextFactSeq, {
    found: check.found, hqPresent: hqPresentAtEnviron,
    turn: input.currentTurn, playerTurnOrdinal: input.currentPlayerTurnOrdinal,
    planetId: input.site.planetId, environId: input.site.environId,
    publicSearchStrength: effectiveSearchValue,
  });
  let next = state;
  if (result.found) {
    next = interruptHqRelocation({ ...state, hqRevealed: true }, input.currentPlayerTurnOrdinal);
    if (state.tier === "province" && input.mode === "military" && input.defendingInsurgentMilitary === 0) {
      next = destroyHqTier2(next);
    }
  }
  const appended = appendPublicFact(next, result.emittedFact);
  return Object.freeze({
    ok: true,
    state: appended.state,
    effectiveHiding,
    effectiveSearchValue,
    found: result.found,
    revealedHq: result.revealedHq,
    consumesRng: check.consumesRng,
    autoDetectedSearcherIds,
    revealedMilitaryIds,
    emittedFact: appended.fact,
  });
}

/**
 * Tier 2 Province permanent HQ destruction rule (RULES_SPEC_T2 §4.5):
 * - Permanently destroys HQ
 * - Cancels any active relocation transit
 * - Permanently prohibits HQ-origin Force Point deployments
 * - Leaves non-HQ Force Point purchases and local uprising militia unaffected
 */
export function destroyHqTier2(state: HqState): HqState {
  return Object.freeze({
    ...state,
    destroyed: true,
    hqRevealed: true,
    inTransit: null,
    hqOriginDeploymentsProhibited: true,
  });
}

/**
 * Automatic host-sampled planet exclusions (reusable across `fixed_baseline` and
 * `relocatable_extension` intel gains):
 * Samples up to `count` (default 2) non-HQ, not-yet-excluded candidate planets deterministically
 * using `nextIndex(length)` without any interactive picker.
 */
export function sampleAutomaticHostExclusions(
  state: HqState,
  candidatePlanetIds: readonly PlanetId[],
  nextIndex: (length: number) => number,
  params: {
    readonly currentTurn: number;
    readonly currentPlayerTurnOrdinal: number;
    readonly count?: number;
  },
): { readonly state: HqState; readonly newlyExcludedPlanetIds: readonly PlanetId[] } {
  const count = params.count ?? 2;
  const alreadyExcluded = new Set<PlanetId>(state.excludedPlanetIds);
  const pool = candidatePlanetIds.filter(
    (pid) => pid !== state.locationPlanetId && !alreadyExcluded.has(pid),
  );

  const chosen: PlanetId[] = [];
  const mutablePool = [...pool];
  while (chosen.length < count && mutablePool.length > 0) {
    const rawIdx = nextIndex(mutablePool.length);
    const idx = Math.max(0, Math.min(mutablePool.length - 1, Math.trunc(rawIdx)));
    const picked = mutablePool.splice(idx, 1)[0]!;
    chosen.push(picked);
  }

  let working: HqState = Object.freeze({
    ...state,
    intelGainCount: state.intelGainCount + 1,
    excludedPlanetIds: Object.freeze([...state.excludedPlanetIds, ...chosen]),
  });

  for (const pid of chosen) {
    const appended = appendFact(working, {
      kind: "planet_excluded",
      turn: params.currentTurn,
      playerTurnOrdinal: params.currentPlayerTurnOrdinal,
      planetId: pid,
    });
    working = appended.state;
  }

  return Object.freeze({
    state: working,
    newlyExcludedPlanetIds: Object.freeze(chosen),
  });
}

/**
 * Role-projected view of Hidden HQ state adhering strictly to OBSERVABILITY_MATRIX.md §2.
 * - Insurgent sees full live HQ state + private FP/RP balance.
 * - Hegemony under `relocatable_extension` NEVER sees live `hqRevealed`, `locationEnvironId`,
 *   `inTransit`, or `insurgentPrivateBalance` — strictly immutable timestamped facts only.
 */
export function projectHqStateForRole(state: HqState, role: Role): HqObservedView {
  if (role === "insurgent") {
    return Object.freeze({
      role: "insurgent",
      immutableFacts: state.hegemonyImmutableFacts,
      nextFactSeq: state.nextFactSeq,
      mode: state.mode,
      tier: state.tier,
      locationEnvironId: state.locationEnvironId,
      locationPlanetId: state.locationPlanetId,
      destroyed: state.destroyed,
      hqRevealed: state.hqRevealed,
      inTransit: state.inTransit,
      cooldownRemainingPlayerTurns: state.cooldownRemainingPlayerTurns,
      nextEligiblePlayerTurnOrdinal: state.nextEligiblePlayerTurnOrdinal,
      privateBalance: state.insurgentPrivateBalance,
      hqOriginDeploymentsProhibited: state.hqOriginDeploymentsProhibited,
      excludedPlanetIds: state.excludedPlanetIds,
    });
  }

  return Object.freeze({
    role: "hegemony",
    nextFactSeq: state.nextFactSeq,
    mode: state.mode,
    tier: state.tier,
    hqExists: state.mode !== "disabled" && state.locationEnvironId !== null,
    destroyed: state.destroyed,
    fixedBaselineDisclosed: state.mode === "fixed_baseline" ? state.hqRevealed : null,
    excludedPlanetIds: state.excludedPlanetIds,
    immutableFacts: state.hegemonyImmutableFacts,
  });
}

export function recordCourierEvent(state: HqState, event: CourierEvent): HqState {
  const transit = state.inTransit;
  if (!transit || transit.interruptedPendingCheckpoint || !isCourierTransitIrreversiblyInterrupted(event, transit)) return state;
  return { ...state, inTransit: { ...transit, interruptedPendingCheckpoint: true } };
}

export function resolveHqOriginEncounter(state: HqState, input: {
  readonly environId: string;
  readonly directCombat: boolean;
  readonly endOfSegmentSix: boolean;
  readonly hegemonyMilitary: number;
  readonly insurgentMilitary: number;
  readonly playerTurnOrdinal: number;
}): HqState {
  if (state.destroyed || state.mode === "disabled" || state.locationEnvironId !== input.environId ||
      (!input.directCombat && (!state.hqRevealed || input.hegemonyMilitary === 0))) return state;
  const revealed = interruptHqRelocation({ ...state, hqRevealed: true }, input.playerTurnOrdinal);
  return state.tier === "province" && input.endOfSegmentSix && input.hegemonyMilitary > 0 && input.insurgentMilitary === 0
    ? destroyHqTier2(revealed) : revealed;
}

type LiveHandler = FrameHandler<"province_hq_transit">;
type Payload = Readonly<Record<string, unknown>>;
const liveBoard = (state: GameState) => state.board as ProvinceBoard;
const byCreation = (a: { creationOrdinal?: number }, b: { creationOrdinal?: number }) =>
  (a.creationOrdinal ?? 0) - (b.creationOrdinal ?? 0);

function sitesForBoard(state: GameState, { campaign }: RuleContext): HqSiteCandidate[] {
  const board = liveBoard(state);
  const scenario = campaign.scenarios.find(s => s.id === state.scenarioId);
  const homes = new Set(Object.values(campaign.galaxy.populationHomeworlds ?? {}).flat());
  const occupied = new Set(Object.values(board.units).filter(u => u.status === "on_map" &&
    u.role === "hegemony").map(u => u.environId));
  return campaign.galaxy.systems.flatMap(s => s.planets.filter(p => board.planets[p.id]).flatMap(p =>
    p.environs.map(e => ({
      systemId: s.id, planetId: p.id, environId: e.id, isHqEligible: e.isHqEligible !== false,
      isPopulationHomeworld: homes.has(p.id), hqForbiddenSystem: !!s.hqForbidden,
      hasActiveSecret: !!p.secretEligible && !!scenario?.activeSecretIds?.length,
      occupiedByHegemonyMilitary: occupied.has(e.id), previouslySwept: false,
      hidingCapacity: e.hidingCapacity ?? 0, searchModifier: e.searchModifier ?? 0,
    }))));
}

function writeHq(state: GameState, hq: HqState, context: RuleContext): GameState {
  const board = liveBoard(state);
  if (hq.hegemonyImmutableFacts.length > HQ_IMMUTABLE_FACT_CAP) {
    const planets = context.campaign.galaxy.systems.flatMap(s => s.planets).filter(p => board.planets[p.id]);
    hq = { ...hq, ...rolloverHqFacts(hq.hegemonyImmutableFacts, hq.archivedHqFacts ?? [],
      planets.map(p => p.id), planets.flatMap(p => p.environs.map(e => e.id))) };
  }
  return { ...state, board: { ...board, province: { ...board.province, hq } } };
}

export function sampleRoutedHqExclusions(state: HqState, rng: GameState["rng"], planets: readonly string[],
  params: Parameters<typeof sampleAutomaticHostExclusions>[3]) {
  const result = sampleAutomaticHostExclusions(state, planets, length => {
    const draw = nextIntRouted(rng, 0, length - 1,
      { legacyStream: "dice", v3Domain: "hq", hqSubStream: "exclusions" });
    rng = draw.next;
    return draw.value;
  }, params);
  return { ...result, rng };
}

function encounter(state: GameState, context: RuleContext, planetId: string, profile: CourierProfile,
  leg: "departure" | "arrival", damaged: boolean): { state: GameState; outcome: CourierEncounterOutcome } {
  const board = liveBoard(state);
  const { config } = context.ruleset;
  const planet = board.planets[planetId]!;
  const hostile = getActualController(board, planetId, config) === "hegemony";
  const orbitalUnits = Object.values(board.units).filter(u => u.status === "in_orbit" &&
    u.planetId === planetId && u.role === "hegemony").map(u => {
    const def = resolveEffectiveUnitTemplate(context.campaign.units.find(t => t.id === u.templateId)!, "province");
    return { unitId: u.id, spaceCombat: def.unitClass === "specialist_ambush" ? 0 : def.spaceCombat,
      isIntercepting: u.orbitalStackKind === "interception" };
  });
  // Reuse the detection table with the already capped, snapshotted evasion.
  const detection = buildOrbitalDetectionProfile({
    pilotNavigation: profile.courierNav, maneuver: profile.courierEvasion - profile.courierNav,
    ignorePilotNavCap: true, alreadyDetected: profile.courierAlreadyDetected, orbitalUnits,
    pdbLevel: hostile ? planet.pdbLevel : null, pdbStatus: hostile ? planet.pdbStatus : "absent",
  });
  function die() {
    const draw = nextIntRouted(state.rng, 1, 6, { legacyStream: "dice", v3Domain: "hq", hqSubStream: "courier" });
    state = { ...state, rng: draw.next };
    return draw.value;
  }
  if (detection.skipped) return { state, outcome: { kind: "undetected" } };
  const result = resolveOrbitalDetectionRoll(detection, die(), config.tableOverrides);
  let hits = result.outcome === "E" ? 2 : Number(result.outcome === "Dd");
  if (result.specialAttack && hits + Number(damaged) < 2) {
    const strength = Math.max(...orbitalUnits.filter(u => !u.isIntercepting).map(u => u.spaceCombat));
    const defense = profile.courierTransportShields + (!damaged && !hits &&
      config.variantFlags.shipOffenseInDefensiveEncounters ? profile.courierTransportOffense : 0);
    let column = differentialToOperativeColumnIndex(strength - defense);
    const withdraw = leg === "departure" ? profile.attemptBreakOffOnDeparture : profile.attemptBreakOffOnArrival;
    if (!withdraw || die() > lookupBreakOffThresholds(column, config.tableOverrides).active) {
      if (withdraw) column = Math.min(column + 1, OPERATIVE_CRT_COLUMNS.length - 1);
      hits += lookupOperativeCrtCell(column, die(), config.tableOverrides).defenderWounds;
    }
  }
  return { state, outcome: { kind: hits + Number(damaged) >= 2 ? "destroyed" :
    hits ? "detected_damaged" : result.outcome === "U" ? "undetected" : "detected_undamaged" } };
}

function orbitalDependants(board: ProvinceBoard, context: RuleContext, tr: TransportState, pilot: OperativeState) {
  if (tr.zone !== "in_orbit" || !tr.planetId || pilot.currentMilitaryUnitId != null) return [pilot.id];
  const { campaign, ruleset: { config } } = context;
  const counts = new Set(campaign.possessions.possessions.filter(p =>
    p.classificationByProfile[config.corrections.possessionClassification].countsAsPassenger).map(p => p.id));
  const companions = (id: string) => Object.values(board.possessions).filter(p =>
    p.ownerOperativeId === id && p.zone === "owned" && counts.has(p.id)).length;
  const local = (op?: OperativeState): op is OperativeState => !!op && op.role === tr.role &&
    op.planetId === tr.planetId && !op.environId && !op.driftSystemId &&
    (op.lane === "mission_stack" || op.lane === "military_stack");
  const ships = campaign.possessions.transports;
  const roster = [...campaign.characters, ...(campaign.substituteTemplates ?? [])];
  return packOrbitalDependants({
    courierRole: tr.role, courierPilotId: pilot.id, actualPublicOrbitPlanetId: tr.planetId,
    survivingTransports: Object.values(board.transports).flatMap(t => {
      const owner = t.ownerOperativeId && board.operatives[t.ownerOperativeId];
      if (t.id === tr.id || t.zone !== "in_orbit" || !owner || !local(owner)) return [];
      const index = ships.findIndex(d => d.id === t.id);
      return [{ ownerPilotId: owner.id, actualPublicOrbitPlanetId: t.planetId ?? null, ownerRole: t.role,
        creationOrdinal: t.creationOrdinal ?? 0, manifestTransportIndex: index,
        passengers: ships[index]?.passengers ?? 0, pilotPassengerCountingCompanions: companions(owner.id) }];
    }),
    candidateBundles: Object.values(board.operatives).filter(op => local(op) && op.currentMilitaryUnitId == null)
      .map(op => ({ ownerRole: op.role, operativeId: op.id, actualPublicOrbitPlanetId: op.planetId ?? null,
        creationOrdinal: op.creationOrdinal ?? 0, seatCost: 1 + companions(op.id),
        manifestCharacterIndex: roster.findIndex(c => c.id === resolveCharacterDef(campaign, op)?.id) })),
  });
}

const noSpace = { currentMilitaryUnitId: null, planetId: null, driftSystemId: null, orbitalStackKind: null };

function removeCourier(state: GameState, context: RuleContext, tr: TransportState, destroyed: boolean): GameState {
  const board = liveBoard(state);
  const pilot = tr.ownerOperativeId ? board.operatives[tr.ownerOperativeId] : undefined;
  const dependants = pilot ? orbitalDependants(board, context, tr, pilot) : [];
  const operatives = { ...board.operatives };
  const possessions = { ...board.possessions };
  const transports = { ...board.transports, [tr.id]: { ...tr, ...noSpace, zone: destroyed ? "removed" as const : "deck" as const,
    damaged: destroyed, pendingNonRepairableReturnAtCheckpoint: false, ownerOperativeId: null,
    movedThisSegment: false, environId: null } };
  if (destroyed) {
    for (const id of dependants) operatives[id] = { ...operatives[id]!, ...noSpace, lane: "eliminated",
      environId: null, transportId: null, guardedById: null, detected: false };
    for (const p of Object.values(possessions)) if (p.zone === "owned" && p.ownerOperativeId &&
        dependants.includes(p.ownerOperativeId)) possessions[p.id] = { ...p, zone: "removed",
          ownerOperativeId: null, declaredInContext: null };
  } else if (pilot) {
    operatives[pilot.id] = { ...pilot, transportId: null };
    if (tr.zone === "in_orbit" && tr.planetId && pilot.currentMilitaryUnitId == null) {
      const hosts = Object.values(board.units).filter(u => u.status === "in_orbit" && u.role === tr.role &&
        u.planetId === tr.planetId).map(u => {
        const def = resolveEffectiveUnitTemplate(context.campaign.units.find(t => t.id === u.templateId)!, "province");
        return { ...def, ...u };
      }).filter(unitCanHostMilitaryAttachments);
      const host = pickLowestCreationOrdinalHost(hosts);
      const surface = context.campaign.galaxy.systems.flatMap(s => s.planets).find(p => p.id === tr.planetId)!.environs[0]!;
      for (const id of dependants) operatives[id] = host ? { ...operatives[id]!, lane: "military_stack",
        currentMilitaryUnitId: host.id, orbitalStackKind: host.orbitalStackKind ?? "unintercepted" } :
        { ...operatives[id]!, ...noSpace, lane: "mission_stack", environId: surface.id };
    }
  }
  state = { ...state, board: { ...board, transports, operatives, possessions } };
  if (destroyed) state = clearDanglingPrisonerGuards(pruneMissionGroupsToActiveMembers(state));
  return appendDomainEvent(state, { actorRole: tr.role, visibility: "public",
    kind: destroyed ? "transport.destroyed_in_detection" : "transport.non_repairable_returned_to_deck",
    payload: { transportId: tr.id, ...(destroyed && { eliminatedOperativeIds: dependants }) } });
}

function applyEncounter(state: GameState, context: RuleContext, id: string, outcome: CourierEncounterOutcome) {
  if (outcome.kind === "undetected") return state;
  const board = liveBoard(state);
  const tr = board.transports[id]!;
  if (outcome.kind === "destroyed") return removeCourier(state, context, tr, true);
  const pilot = board.operatives[tr.ownerOperativeId!]!;
  const damage = outcome.kind === "detected_damaged";
  const pending = tr.nonRepairable || context.campaign.possessions.transports.find(t => t.id === id)?.nonRepairable;
  return { ...state, board: { ...board,
    operatives: { ...board.operatives, [pilot.id]: { ...pilot, detected: true } },
    transports: damage ? { ...board.transports, [id]: { ...tr, damaged: true,
      ...(pending && { pendingNonRepairableReturnAtCheckpoint: true }) } } : board.transports,
  } };
}

/** Observe each public transition, before a later transfer or drift recovery can hide it. */
export function latchProvinceCourierInterruption(state: GameState): GameState {
  if (!state.board?.province) return state;
  const board = liveBoard(state);
  const { hq } = board.province;
  const transit = hq?.inTransit;
  if (!transit || transit.interruptedPendingCheckpoint) return state;
  const pilot = board.operatives[transit.pilotId];
  const tr = board.transports[transit.transportId];
  let next = recordCourierEvent(hq, {
    operativeId: transit.pilotId, lane: pilot?.lane ?? "eliminated",
    transportId: transit.transportId, zone: tr?.zone ?? "removed", ownerOperativeId: tr?.ownerOperativeId ?? null,
    ...(pilot?.driftSystemId && { status: "in_drift" }),
  });
  if (next.inTransit?.courierDamagedOnDeparture && tr && !tr.damaged && !next.inTransit.interruptedPendingCheckpoint) {
    next = { ...next, inTransit: { ...next.inTransit, courierDamagedOnDeparture: false } };
  }
  return next === hq ? state : { ...state, board: { ...board, province: { ...board.province, hq: next } } };
}

export function resolveProvinceHqRecheck(state: GameState, context: RuleContext): GameState {
  state = latchProvinceCourierInterruption(state);
  const board = liveBoard(state);
  const { hq, clock } = board.province;
  const transit = hq.inTransit;
  if (transit) {
    const tr = board.transports[transit.transportId];
    const result = resolveHqRecheck(hq, {
      currentTurn: clock.gameTurn, currentPlayerTurnOrdinal: clock.playerTurnOrdinal,
      destinationSite: sitesForBoard(state, context).find(s => s.environId === transit.destinationEnvironId) ?? null,
      courierDamaged: tr?.damaged ?? false,
      rollArrivalOutcome: profile => {
        const roll = encounter(state, context, profile.destinationPlanetId, profile, "arrival", tr!.damaged);
        state = roll.state;
        return roll.outcome;
      },
    });
    state = writeHq(state, result.state, context);
    if (result.arrivalOutcome) state = applyEncounter(state, context, transit.transportId, result.arrivalOutcome);
  }
  // Public departure damage still expires when an earlier sweep cancelled the private transit.
  for (const tr of Object.values(liveBoard(state).transports).filter(t =>
    t.pendingNonRepairableReturnAtCheckpoint && t.zone !== "removed" && t.zone !== "deck").sort(byCreation)) {
    state = removeCourier(state, context, tr, false);
  }
  return state;
}

export function resolveProvinceHqOrigin(state: GameState, environId: string,
  directCombat: boolean, endOfSegmentSix: boolean): GameState {
  if (!state.board?.province) return state;
  const board = liveBoard(state);
  const { hq, clock } = board.province;
  const units = Object.values(board.units).filter(u => u.status === "on_map" && u.environId === environId);
  const next = resolveHqOriginEncounter(hq, { environId, directCombat, endOfSegmentSix,
    playerTurnOrdinal: clock.playerTurnOrdinal, hegemonyMilitary: units.filter(u => u.role === "hegemony").length,
    insurgentMilitary: units.filter(u => u.role === "insurgent").length });
  return next === hq ? state : { ...state, board: { ...board, province: { ...board.province, hq: next } } };
}

function depart(state: GameState, context: RuleContext, sites: readonly HqSiteCandidate[], p: Payload) {
  const board = liveBoard(state);
  const { clock, hq, economy } = board.province;
  const { campaign } = context;
  const destination = sites.find(s => s.environId === p["destinationEnvironId"]);
  const origin = sites.find(s => s.environId === hq.locationEnvironId);
  if (typeof p["transportId"] !== "string" || typeof p["pilotId"] !== "string" ||
      Object.keys(p).some(k => !["relocate", "destinationPlanetId", "destinationEnvironId", "transportId",
        "pilotId", "attemptBreakOffOnDeparture", "attemptBreakOffOnArrival"].includes(k))) return null;
  const tr = board.transports[p["transportId"]];
  const pilot = board.operatives[p["pilotId"]];
  const def = campaign.possessions.transports.find(t => t.id === tr?.id);
  const character = pilot && resolveCharacterDef(campaign, pilot);
  if (!origin || !destination || destination.planetId !== p["destinationPlanetId"] ||
      !tr || !pilot || tr.id !== p["transportId"] || pilot.id !== p["pilotId"] || !def || !character ||
      tr.role !== "insurgent" || pilot.role !== tr.role || pilot.transportId !== tr.id ||
      tr.ownerOperativeId !== pilot.id || (tr.zone !== "on_map" && tr.zone !== "in_orbit") ||
      pilot.driftSystemId || pilot.disabledThisPhase || !["mission_stack", "military_stack"].includes(pilot.lane) ||
      board.movedWithMilitaryThisOperationsPhaseIds?.some(id => id === pilot.id || id === tr.id) ||
      ["attemptBreakOffOnDeparture", "attemptBreakOffOnArrival"].some(k => k in p && typeof p[k] !== "boolean"))
    return null;
  const nav = getEffectiveOperativeStat(pilot, character, "navigation");
  if (nav < 1) return null;
  const active = campaign.scenarios.find(s => s.id === state.scenarioId)?.activeSystemIds;
  const systems = campaign.galaxy.systems.filter(s => !active || active.includes(s.id));
  const evasionTraits = evaluateOperativeTraits({ tier: "province", trigger: "on_detection_check",
    role: pilot.role, stat: "evasion", participants: [{ id: pilot.id, traits: character.traits ?? [],
      activeModifiers: pilot.activeModifiers }] });
  const profile: CourierProfile = {
    courierAlreadyDetected: pilot.detected, courierNav: nav,
    courierEvasion: getEffectiveOperativeStat(pilot, computeTransportEvasion(def.maneuver, nav,
      def.ignorePilotNavCap) + evasionTraits.delta, "evasion"),
    courierTransportOffense: def.offense ?? 0, courierTransportShields: def.shields ?? 0,
    attemptBreakOffOnDeparture: p["attemptBreakOffOnDeparture"] === true,
    attemptBreakOffOnArrival: p["attemptBreakOffOnArrival"] === true,
  };
  const funded = { ...hq, insurgentPrivateBalance: economy.forcePointsByRole.insurgent };
  const input: HqRelocationInitInput = { ...profile, destination, pilotId: pilot.id, transportId: tr.id,
    pilotNavigation: nav, pilotOwnsTransport: true, transportDamaged: tr.damaged,
    currentTurn: clock.gameTurn, currentPlayerTurnOrdinal: clock.playerTurnOrdinal,
    isStartOfInsurgentCharacterMovement: true, interSystem: origin.systemId !== destination.systemId,
    destinationReachableByTransport: findShortestSpaceRoute(systems, origin.systemId, destination.systemId).reachable,
    departureOutcome: { kind: "undetected" } };
  if (validateHqRelocationInit(funded, input)) return null;
  const roll = encounter(state, context, origin.planetId, profile, "departure", false);
  const result = initiateHqRelocation(funded, { ...input, departureOutcome: roll.outcome });
  if (!result.ok) return null;
  const forcePointsByRole = { ...economy.forcePointsByRole, insurgent: result.state.insurgentPrivateBalance };
  const paid = { ...roll.state, board: { ...board, province: { ...board.province,
    economy: { ...economy, forcePointsByRole } } } };
  return applyEncounter(writeHq(paid, result.state, context), context, tr.id, roll.outcome);
}

function searchers(board: ProvinceBoard, id: string) {
  const characters = Object.values(board.operatives).filter(o => o.role === "hegemony" && o.environId === id &&
    (o.lane === "mission_stack" || o.lane === "military_stack") && !o.disabledThisPhase &&
    !board.searchersConsumedThisPhase?.includes(o.id)).sort(byCreation);
  const units = Object.values(board.units).filter(u => u.status === "on_map" && u.environId === id).sort(byCreation);
  return { characters, military: units.filter(u => u.role === "hegemony"),
    defenders: units.filter(u => u.role === "insurgent").length };
}

function openSweepSites(board: ProvinceBoard, sites: readonly HqSiteCandidate[]) {
  return sites.filter(s => {
    if (!isEnvironPubliclyHqEligibleForSweep(s) || board.closedHqSweepEnvironIds?.includes(s.environId)) return false;
    const { characters, military } = searchers(board, s.environId);
    return (characters.length && !board.hqSearchGroupsUsedThisPhase?.includes(s.environId + "::character")) ||
      (military.length && !board.hqSearchGroupsUsedThisPhase?.includes(s.environId + "::military"));
  });
}

function uniqueIds(ids: unknown): ids is string[] {
  return Array.isArray(ids) && ids.every(id => typeof id === "string") && new Set(ids).size === ids.length;
}

function characterSearch(state: GameState, context: RuleContext, site: HqSiteCandidate,
  participants: readonly OperativeState[], items: string[]) {
  const board = liveBoard(state);
  const { campaign } = context;
  const currentPhase = activationPhaseOf(board.province.clock.phase);
  if (currentPhase !== "search") return null;
  const check = { trigger: "on_search_attempt", activeTurnRole: board.province.clock.activeRole,
    currentPhase, evalContext: { ruleContext: context, actorRole: "hegemony",
      environId: site.environId, searcherKind: "operative" } } as const;
  const declarations = campaign.possessions.possessions.filter(d => items.includes(d.id));
  if (declarations.length !== items.length) return null;
  const effects = new Map<string, import("../../core/trait-resolve.js").TraitFilter[]>();
  for (const def of declarations) {
    const pos = board.possessions[def.id];
    if (!pos || !pos.ownerOperativeId || !isOperableOwnedPossession(pos) ||
        !participants.some(op => op.id === pos.ownerOperativeId)) return null;
    const mode = def.modes.find(m => canActivatePossessionMode(state, def.id, m.id, check).ok);
    if (!mode) return null;
    const mods = effects.get(pos.ownerOperativeId) ?? [];
    for (const e of mode.effects) if (e.kind === "modify_stat" &&
      (!e.searcherKinds || e.searcherKinds.includes("operative"))) mods.push(e);
    effects.set(pos.ownerOperativeId, mods);
    state = activatePossessionMode(state, def.id, mode.id, check, { skipPersistingStatModifiers: true }).state;
  }
  const env = campaign.galaxy.systems.flatMap(s => s.planets).find(p => p.id === site.planetId)!
    .environs.find(e => e.id === site.environId)!;
  let strength = 0;
  for (const op of participants) {
    const def = resolveCharacterDef(campaign, op);
    if (!def) return null;
    const mods = [...op.activeModifiers, ...(effects.get(op.id) ?? [])].filter(m =>
      !m.searcherKinds || m.searcherKinds.includes("operative"));
    for (const stat of ["intelligence", "search"] as const) {
      const base = stat === "intelligence" ? def.intelligence : 0;
      let delta = mods.reduce((sum, m) => sum + (m.stat === stat ? m.delta ?? 0 : 0), 0);
      for (const trigger of ["passive", "on_search_attempt"] as const)
        delta += evaluateOperativeTraits({ role: op.role, tier: "province", stat, trigger,
          environType: env.environType, searcherKind: "operative", multipleSearchers: participants.length > 1,
          participants: [{ id: op.id, baseStat: base, traits: def.traits ?? [], activeModifiers: mods }] }).delta;
      strength += stat === "intelligence" ? Math.max(0, base + delta) : delta;
    }
  }
  const operatives = { ...liveBoard(state).operatives };
  for (const op of participants) operatives[op.id] = { ...operatives[op.id]!, detected: true };
  state = applyEnvironDetectionContagion({ ...state, board: { ...liveBoard(state), operatives } },
    site.environId, "hegemony");
  return { strength, state };
}

function sweep(state: GameState, context: RuleContext, sites: HqSiteCandidate[], p: Payload, searchId: string) {
  const board = liveBoard(state);
  const { clock, hq } = board.province;
  const { campaign, ruleset: { config } } = context;
  const open = openSweepSites(board, sites);
  const site = open.find(s => s.environId === p["environId"]);
  if (p["pass"] === true) {
    if (Object.keys(p).some(k => k !== "pass" && k !== "environId") || ("environId" in p && !site)) return null;
    const closed = new Set([...(board.closedHqSweepEnvironIds ?? []), ...(site ? [site] : open).map(s => s.environId)]);
    return { ...state, board: { ...board, closedHqSweepEnvironIds: sites.map(s => s.environId).filter(id => closed.has(id)) } };
  }
  const mode = p["mode"];
  const items = "declaredItemIds" in p ? p["declaredItemIds"] : [];
  if (!site || !uniqueIds(items) || (mode !== "military" && mode !== "character") ||
      Object.keys(p).some(k => !["mode", "environId", "operativeIds", "declaredItemIds"].includes(k))) return null;
  const { environId } = site;
  const key = environId + "::" + mode;
  if (board.hqSearchGroupsUsedThisPhase?.includes(key)) return null;
  const { characters, military, defenders } = searchers(board, environId);
  let strength = 0;
  let ids: string[];
  if (mode === "military") {
    if ("operativeIds" in p || items.length || !military.length) return null;
    ids = military.map(u => u.id);
    const defs = military.map(u => resolveEffectiveUnitTemplate(campaign.units.find(t => t.id === u.templateId)!, "province"));
    const ordinary = defs.filter(d => d.unitClass !== "specialist_ambush");
    strength = ordinary.length ? ordinary.reduce((sum, t) => sum + t.environCombat, 0) : defs.length;
    for (const id of ids) state = addRevealGrant(state, id, "insurgent", { kind: "end_of_search", searchId }).state;
    state = appendDomainEvent(state, { kind: "military.hq_sweep_strength_revealed", actorRole: "hegemony",
      visibility: "insurgent", payload: { environId, strength,
        units: defs.map((d, i) => ({ unitId: ids[i], templateId: d.id, environCombat: d.environCombat })) } });
    state = expireRevealGrants(state, campaign, config, { kind: "end_of_search", searchId });
  } else {
    const requested = p["operativeIds"];
    if (!uniqueIds(requested) || !requested.length) return null;
    const participants = characters.filter(o => requested.includes(o.id));
    if (participants.length !== requested.length) return null;
    ids = participants.map(o => o.id);
    const result = characterSearch(state, context, site, participants, items);
    if (!result) return null;
    state = result.state;
    strength = result.strength;
  }
  const cell = lookupSearchCell(strength + site.searchModifier,
    computeHqEffectiveHiding(site.hidingCapacity, hq.concealmentModifier), config.tableOverrides);
  const roll = cell.consumesRng ? nextIntRouted(state.rng, 1, 6,
    { legacyStream: "dice", v3Domain: "hq", hqSubStream: "sweep" }) : null;
  const result = resolveHqSweep(hq, { site, mode, rawSearchStrength: strength, searcherIds: ids,
    isHegemonyOpposingSearchPhase: true, alreadySearchedByGroupInEnviron: false, defendingInsurgentMilitary: defenders,
    currentTurn: clock.gameTurn, currentPlayerTurnOrdinal: clock.playerTurnOrdinal,
    ...(config.tableOverrides && { tableOverrides: config.tableOverrides }), ...(roll && { die: roll.value }) });
  if (!result.ok) return null;
  const used = new Set([...(board.hqSearchGroupsUsedThisPhase ?? []), key]);
  const consumed = new Set([...(board.searchersConsumedThisPhase ?? []), ...(mode === "character" ? ids : [])]);
  const hqSearchGroupsUsedThisPhase = sites.flatMap(s => [s.environId + "::character", s.environId + "::military"])
    .filter(k => used.has(k));
  const searchersConsumedThisPhase = Object.values(board.operatives).filter(o => consumed.has(o.id)).sort(byCreation).map(o => o.id);
  return writeHq({ ...state, rng: roll?.next ?? state.rng, board: { ...liveBoard(state),
    hqSearchGroupsUsedThisPhase, searchersConsumedThisPhase } }, result.state, context);
}

export const handleProvinceHqTransitFrame: LiveHandler = (state, frame, { context }, input) => {
  const fault = { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } } as const;
  const complete = (next: GameState) => ({ state: next, step: { kind: "complete", result: {
    kind: frame.kind, frameId: frame.frameId, status: "completed", payload: {} } } } as const);
  if (!state.board?.province?.hq) return fault;
  const board = liveBoard(state);
  const { clock, hq } = board.province;
  if (clock.phase === "control_checkpoint_recheck")
    return input.kind === "enter" ? complete(resolveProvinceHqRecheck(state, context)) : fault;
  if (clock.phase === "environ_military_combat" && input.kind === "enter") {
    return complete(hq.locationEnvironId ? resolveProvinceHqOrigin(state, hq.locationEnvironId, false, true) : state);
  }
  if (hq.mode !== "relocatable_extension" || clock.activeRole !== "insurgent" ||
      (clock.phase !== "hq_transit_init" && clock.phase !== "opposing_search")) return fault;
  const init = clock.phase === "hq_transit_init";
  const role = init ? "insurgent" : "hegemony";
  const kind = init ? "hq.initiateRelocation" : "hq.sweep";
  const sites = sitesForBoard(state, context);
  if (input.kind === "action") {
    if (input.role !== role || input.action.kind !== kind) return fault;
    const p = input.action.payload;
    if (init) {
      if (p["relocate"] === false && Object.keys(p).length === 1) return complete(state);
      const next = p["relocate"] === true && depart(state, context, sites, p);
      return next ? complete(next) : fault;
    }
    const next = sweep(state, context, sites, p, frame.frameId);
    if (!next) return fault;
    state = next;
  } else if (input.kind !== "enter") return fault;
  const eligibleEnvironIds = (init ? sites.filter(s => isEnvironHqEligibleForRelocation(s) &&
    s.environId !== hq.locationEnvironId) : openSweepSites(liveBoard(state), sites)).map(s => s.environId);
  if (!init && !eligibleEnvironIds.length) return complete(state);
  const next = makePrompt(state, role, kind, { eligibleEnvironIds, ...(init && { turn: clock.gameTurn }) });
  return { state: next.state, step: { kind: "await", frame, decision: { mode: "single", prompt: next.prompt } } };
};
