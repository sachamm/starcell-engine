import type { HqMode } from "../../core/config.js";
import type { EntityId, EnvironId, OperativeId, PlanetId, Role, SystemId, TransportId } from "../../core/ids.js";

export type { HqMode };

import type { HqTier } from "../queries/hq-config.js";
export type { HqTier };

export type CourierEncounterOutcome =
  | { readonly kind: "undetected" }
  | { readonly kind: "detected_undamaged" }
  | { readonly kind: "detected_damaged" }
  | { readonly kind: "destroyed" };

export interface CourierProfile {
  readonly courierAlreadyDetected: boolean;
  readonly courierEvasion: number;
  readonly courierNav: number;
  readonly courierTransportOffense: number;
  readonly courierTransportShields: number;
  readonly attemptBreakOffOnDeparture?: boolean;
  readonly attemptBreakOffOnArrival?: boolean;
}

export type HqFactKind =
  | "hq_confirmed"
  | "planet_excluded"
  | "detected_transport_departure"
  | "detected_transport_arrival"
  | "negative_hq_search";

export interface HqImmutableFact {
  readonly id: EntityId;
  readonly kind: HqFactKind;
  readonly turn: number;
  readonly playerTurnOrdinal: number;
  readonly planetId?: PlanetId;
  readonly environId?: EnvironId;
  readonly publicSearchStrength?: number;
  readonly text: string;
}

export interface HqTransitState extends CourierProfile {
  readonly previouslyRevealed: boolean;
  readonly courierDamagedOnDeparture: boolean;
  readonly interruptedPendingCheckpoint?: boolean;
  readonly originEnvironId: EnvironId;
  readonly originPlanetId: PlanetId;
  readonly destinationEnvironId: EnvironId;
  readonly destinationPlanetId: PlanetId;
  readonly transportId: TransportId;
  readonly pilotId: OperativeId;
  readonly initiationTurn: number;
  readonly initiationPlayerTurnOrdinal: number;
  readonly departureDetected: boolean;
}

export interface HqSiteCandidate {
  readonly environId: EnvironId;
  readonly planetId: PlanetId;
  readonly systemId: SystemId;
  readonly hqForbiddenSystem: boolean;
  readonly isPopulationHomeworld: boolean;
  readonly hasActiveSecret: boolean;
  readonly isHqEligible: boolean;
  readonly occupiedByHegemonyMilitary: boolean;
  readonly previouslySwept: boolean;
  readonly hidingCapacity: number;
  readonly searchModifier: number;
}

/**
 * Authoritative Hidden HQ state. Compatible with both `fixed_baseline` and
 * `relocatable_extension` modes.
 *
 * SECURITY / NONINTERFERENCE:
 * - Never pass directly to Hegemony UI or AI. Always project via `projectHqStateForRole`.
 * - Under `relocatable_extension`, `hqRevealed`, `locationEnvironId`, `inTransit`, and
 *   `insurgentPrivateBalance` are strictly hidden from Hegemony.
 */
export interface HqState {
  readonly mode: HqMode;
  readonly tier: HqTier;
  readonly locationEnvironId: EnvironId | null;
  readonly locationPlanetId: PlanetId | null;
  readonly destroyed: boolean;
  readonly hqRevealed: boolean;
  readonly inTransit: HqTransitState | null;
  readonly cooldownRemainingPlayerTurns: number;
  readonly nextEligiblePlayerTurnOrdinal: number;
  readonly concealmentModifier: number;
  readonly relocationCooldownPlayerTurns: number;
  readonly interruptionCooldownPlayerTurns: number;
  readonly excludedPlanetIds: readonly PlanetId[];
  readonly intelGainCount: number;
  readonly archivedHqFacts?: readonly HqImmutableFact[];
  readonly hqFactDigest?: ReturnType<typeof import("../queries/hq-facts.js").hqFactDigest>;
  readonly hegemonyImmutableFacts: readonly HqImmutableFact[];
  readonly insurgentPrivateBalance: number;
  readonly hqOriginDeploymentsProhibited: boolean;
  readonly nextFactSeq: number;
}

export interface HqInsurgentObservedView {
  readonly role: "insurgent";
  readonly immutableFacts: readonly HqImmutableFact[];
  readonly nextFactSeq: number;
  readonly mode: HqMode;
  readonly tier: HqTier;
  readonly locationEnvironId: EnvironId | null;
  readonly locationPlanetId: PlanetId | null;
  readonly destroyed: boolean;
  readonly hqRevealed: boolean;
  readonly inTransit: HqTransitState | null;
  readonly cooldownRemainingPlayerTurns: number;
  readonly nextEligiblePlayerTurnOrdinal: number;
  readonly privateBalance: number;
  readonly hqOriginDeploymentsProhibited: boolean;
  readonly excludedPlanetIds: readonly PlanetId[];
}

export interface HqHegemonyObservedView {
  readonly role: "hegemony";
  readonly nextFactSeq: number;
  readonly mode: HqMode;
  readonly tier: HqTier;
  readonly hqExists: boolean;
  readonly destroyed: boolean;
  /**
   * Under `fixed_baseline`, disclosure is permanent and public.
   * Under `relocatable_extension`, this is ALWAYS `null` (no live lamp).
   */
  readonly fixedBaselineDisclosed: boolean | null;
  readonly excludedPlanetIds: readonly PlanetId[];
  readonly immutableFacts: readonly HqImmutableFact[];
}

export type HqObservedView = HqInsurgentObservedView | HqHegemonyObservedView;

export type HqRelocationDetectionCase =
  | "neither"
  | "departure_only"
  | "arrival_only"
  | "both";

export interface HqRelocationInitInput extends Partial<CourierProfile> {
  readonly interSystem?: boolean;
  readonly destination: HqSiteCandidate;
  readonly transportId: TransportId;
  readonly pilotId: OperativeId;
  readonly pilotNavigation: number;
  readonly pilotOwnsTransport: boolean;
  readonly transportDamaged: boolean;
  readonly currentTurn: number;
  readonly currentPlayerTurnOrdinal: number;
  readonly isStartOfInsurgentCharacterMovement: boolean;
  readonly departureOutcome: CourierEncounterOutcome;
  readonly destinationReachableByTransport?: boolean;
}

export interface HqRelocationInitResult {
  readonly ok: true;
  readonly state: HqState;
  readonly costDebited: number;
  readonly departureDetected: boolean;
  readonly emittedFact: HqImmutableFact | null;
}

export interface HqValidationError {
  readonly ok: false;
  readonly code: string;
  readonly message: string;
}

export interface HqCheckpointInput {
  readonly currentTurn: number;
  readonly currentPlayerTurnOrdinal: number;
  readonly destinationSite: HqSiteCandidate | null;
  /**
   * Lazy arrival detection roller — invoked STRICTLY AFTER destination recheck passes.
   * Never called if destination recheck fails or no transit is active.
   */
  readonly rollArrivalOutcome: (transit: HqTransitState) => CourierEncounterOutcome;
  readonly courierDamaged?: boolean;
  /**
   * Victory evaluation hook — invoked STRICTLY AFTER destination recheck & completion,
   * and STRICTLY BEFORE cooldown decrement.
   */
  readonly evaluateVictory?: (stateAfterRecheck: HqState) => unknown;
}

export interface HqCheckpointResult {
  readonly state: HqState;
  readonly stepOrder: readonly ["recheck", "victory", "decrement"];
  readonly transitStatus:
    | "none"
    | "completed"
    | "failed_recheck"
    | "destroyed_at_arrival";
  readonly arrivalOutcome: CourierEncounterOutcome | null;
  readonly arrivalRollExecuted: boolean;
  readonly detectionCase: HqRelocationDetectionCase | null;
  readonly silentClearOccurred: boolean;
  readonly emittedFacts: readonly HqImmutableFact[];
  readonly victoryResult: unknown;
}

export type HqSweepMode = "character" | "military";

export interface HqSweepInput {
  readonly tableOverrides?: Partial<import("../../core/config.js").RuleTableMap>;
  readonly declaredItemIds?: readonly EntityId[];
  readonly defendingInsurgentMilitary?: number;
  readonly site: HqSiteCandidate;
  readonly mode: HqSweepMode;
  readonly searcherIds: readonly EntityId[];
  readonly rawSearchStrength: number;
  readonly isHegemonyOpposingSearchPhase: boolean;
  readonly alreadySearchedByGroupInEnviron: boolean;
  readonly currentTurn: number;
  readonly currentPlayerTurnOrdinal: number;
  readonly die?: number;
}

export interface HqSweepResult {
  readonly ok: true;
  readonly state: HqState;
  readonly effectiveHiding: number;
  readonly effectiveSearchValue: number;
  readonly found: boolean;
  readonly revealedHq: boolean;
  readonly consumesRng: boolean;
  readonly autoDetectedSearcherIds: readonly EntityId[];
  readonly revealedMilitaryIds: readonly EntityId[];
  readonly emittedFact: HqImmutableFact;
}

export type HqDecisionKind =
  | "hq.setupSelect"
  | "hq.initiateRelocation"
  | "hq.sweep";

export interface HqDecisionPayloadMap {
  readonly "hq.setupSelect": {
    readonly environId: EnvironId;
  };
  readonly "hq.initiateRelocation": {
    readonly relocate?: true;
    readonly destinationPlanetId?: PlanetId;
    readonly attemptBreakOffOnDeparture?: boolean;
    readonly attemptBreakOffOnArrival?: boolean;
    readonly destinationEnvironId: EnvironId;
    readonly transportId: TransportId;
    readonly pilotId: OperativeId;
  };
  readonly "hq.sweep": {
    readonly environId: EnvironId;
    readonly mode: HqSweepMode;
    readonly operativeIds?: readonly OperativeId[];
    readonly declaredItemIds?: readonly EntityId[];
  };
}

export interface HqDecisionHandlerResult<P = unknown> {
  readonly ok: boolean;
  readonly code?: string;
  readonly message?: string;
  readonly state?: HqState;
  readonly detail?: P;
}

export type HqRole = Role;
