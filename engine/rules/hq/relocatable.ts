import { createHqFact, resolveHqSweepResult, isCourierTransitIrreversiblyInterrupted, type CourierEvent } from "../queries/hq-facts.js";
export * from "../queries/hq-facts.js";
import type { RulesetConfig } from "../../core/config.js";
import type { PlanetId, Role } from "../../core/ids.js";
import { lookupSearchCell, resolveSearchCheck } from "../tables/search.js";
import {
  canPilotRelocateHq,
  computeHqEffectiveHiding,
  getHqCooldownConfig,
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
    const appended = appendFact(nextState, {
      kind: "detected_transport_departure",
      turn: input.currentTurn,
      playerTurnOrdinal: input.currentPlayerTurnOrdinal,
      planetId: state.locationPlanetId!,
    });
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
export function resolveEndOfHegemonyTurnCheckpoint(
  state: HqState,
  input: HqCheckpointInput,
): HqCheckpointResult {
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
        const arrivalAppended = appendFact(working, {
          kind: "detected_transport_arrival",
          turn: input.currentTurn,
          playerTurnOrdinal: input.currentPlayerTurnOrdinal,
          planetId: transit.destinationPlanetId,
        });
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

  // --- STEP 2: Victory evaluation (strictly after recheck, before decrement) ---
  const victoryResult = input.evaluateVictory ? input.evaluateVictory(working) : null;

  // --- STEP 3: Cooldown decrement by 1 (floored at 0) ---
  working = decrementHqCooldown(working);

  return Object.freeze({
    state: working,
    stepOrder: Object.freeze(["recheck", "victory", "decrement"] as const),
    transitStatus,
    arrivalRollExecuted,
    arrivalOutcome,
    detectionCase,
    silentClearOccurred,
    emittedFacts: Object.freeze(emittedFacts),
    victoryResult,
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
  const cell = lookupSearchCell(effectiveSearchValue, effectiveHiding);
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
