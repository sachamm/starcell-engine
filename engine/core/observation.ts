/**
 * Phase 3.0 V2 Observation Stream (`ObservationEvent`, `ObservationBatch`, `ObservedStateV2`),
 * Ephemeral Handle Rotation, Manifest-Index Canonical Ordering, and Pure `foldObservations`.
 *
 * Strictly browser-safe & AI-safe: never imports authoritative `GameState`, host RNG,
 * `LocalGameHost`, or Node built-ins.
 */

import { deepCloneJson } from "./canonical.js";
import type { PublicCatalog } from "./catalog.js";
import type { HqMode, RulesTier } from "./config.js";
import type { DecisionKind } from "./decisions.js";
import type {
  CombatMode,
  CombatObjective,
  CreatureId,
  EntityId,
  EnvironId,
  EnvironType,
  MissionId,
  OperativeId,
  PlanetId,
  PossessionId,
  Role,
  SystemId,
  TransportId,
  UnitId,
  UnitTemplateId,
} from "./ids.js";
import type {
  ObservedDeckSummary,
  ObservedMissionGroup,
  ObservedOperative,
  ObservedRevealedUnit,
  ObservedState,
  ObservedTerminalOutcome,
} from "./projection/types.js";

/**
 * Keys that MUST NEVER appear on V2 observations or wire payloads (OBSERVABILITY_MATRIX §5).
 */
export const FORBIDDEN_V2_OBSERVATION_KEYS = new Set<string>([
  "revision",
  "viewRevision",
  "actionCount",
  "knownSecretBaseLocationId",
  "secretBaseRevealed",
  "rng",
  "actionLog",
  "decisionToken",
]);

export type ObservedTransitParentContinuationKind =
  | "movement"
  | "hyperjump"
  | "off_map_entry"
  | "orbital_landing"
  | "reaction"
  | "drift_recovery";

export interface ObservedTransitEndpoint {
  readonly kind: "environ" | "orbit" | "drift" | "off_map";
  readonly planetId?: PlanetId | null;
  readonly environId?: EnvironId | null;
  readonly systemId?: SystemId | null;
}

export interface ObservedCargoGroupV2 {
  readonly carrierHandle: string;
  readonly cargoUnitIds: readonly UnitId[];
}

/** Military identities remain private to the mover. Detection exposes no item inventory. */
export interface ObservedTransit {
  readonly planetId: PlanetId;
  readonly destinationEnvironId: EnvironId;
  readonly cohortCount: number;
  readonly moverRole?: Role;
  readonly parentContinuationKind?: ObservedTransitParentContinuationKind;
  readonly origin?: ObservedTransitEndpoint;
  readonly destination?: ObservedTransitEndpoint;
  readonly detection?: {
    readonly leg: "departure" | "arrival" | "intra_planet";
    readonly pilotId: string;
    readonly transportId: string;
    readonly effectivePdbDelta?: number;
    readonly damaged: boolean;
  };
  readonly units?: readonly {
    readonly id: string;
    readonly templateId: string;
    readonly environAffinity?: EnvironType;
    readonly loadedGroundUnitIds?: readonly UnitId[];
  }[];
  readonly loadedCargoUnits?: readonly ObservedRevealedUnit[];
  readonly cargoGroups?: readonly ObservedCargoGroupV2[];
  readonly hasEscorts?: boolean;
  readonly passengers?: readonly ObservedOperative[];
}

export interface ObservationEvent {
  readonly seq: number;
  readonly turn: number;
  readonly phase: string;
  /** Present ONLY when the causal event was visible to this viewer role. */
  readonly causeSeq?: number;
  readonly kind: string;
  readonly body: Readonly<Record<string, unknown>>;
}

export interface ObservedConcealedStackV2 {
  readonly kind: "concealed_stack";
  /** Ephemeral viewer-local handle that strictly rotates whenever contact is lost or stack reconceals. */
  readonly handle: string;
  /** Viewer-local obsSeq when this handle was first observed (canonical sort key for hidden entities). */
  readonly firstObservedSeq: number;
  readonly environId: EnvironId;
  readonly role: Role;
  readonly count: number;
  readonly hasAttachedMilitaryUnits?: boolean;
  readonly cargoGroups?: readonly ObservedCargoGroupV2[];
}

export type ObservedMilitaryEntryV2 = ObservedRevealedUnit | ObservedConcealedStackV2;

export interface ObservedEnvironV2 {
  readonly id: EnvironId;
  readonly planetId: PlanetId;
  readonly military: readonly ObservedMilitaryEntryV2[];
  readonly operatives: readonly ObservedOperative[];
  readonly missionGroups: readonly ObservedMissionGroup[];
  readonly hasInsurgentCamp: boolean;
  readonly campUsableTurn?: number;
  readonly reactionStatus: "available" | "used" | "not_eligible";
}

export interface ObservedPlanetV2 {
  readonly id: PlanetId;
  readonly controlState: string;
  readonly actualController: string;
  readonly loyalty: number | null;
  readonly coupMarker: boolean;
  readonly pdbLevel: number;
  readonly pdbStatus: string;
  readonly popularSurgeEnvironId: EnvironId | null;
  readonly environs: readonly ObservedEnvironV2[];
}

export interface ObservedPendingOpponentV2 {
  readonly role: Role;
  readonly waiting: true;
}

export interface ObservedHqImmutableFactV2 {
  readonly id: string;
  readonly kind: string;
  readonly turn: number;
  readonly playerTurnOrdinal: number;
  readonly planetId?: PlanetId;
  readonly environId?: EnvironId;
  readonly publicSearchStrength?: number;
  readonly text: string;
}

export interface ObservedHqTransitViewV2 {
  readonly originEnvironId: EnvironId;
  readonly originPlanetId: PlanetId;
  readonly destinationEnvironId: EnvironId;
  readonly destinationPlanetId: PlanetId;
  readonly pilotId?: OperativeId;
  readonly transportId?: TransportId;
  readonly courierOperativeId?: OperativeId;
  readonly courierTransportId?: TransportId;
  readonly initiatedTurn?: number;
  readonly initiationTurn?: number;
  readonly initiationPlayerTurnOrdinal?: number;
  readonly departureDetected?: boolean;
  readonly previouslyRevealed?: boolean;
  readonly courierDamagedOnDeparture?: boolean;
  readonly alreadyDetected?: boolean;
  readonly courierAlreadyDetected?: boolean;
  readonly courierEvasion?: number;
  readonly courierNav?: number;
  readonly courierTransportOffense?: number;
  readonly courierTransportShields?: number;
  readonly attemptBreakOffOnDeparture?: boolean;
  readonly attemptBreakOffOnArrival?: boolean;
  readonly interruptedPendingCheckpoint?: boolean;
}

export type ObservedHqViewV2 =
  | { readonly mode: "disabled" }
  | {
      readonly mode: "fixed_baseline" | "relocatable_extension";
      readonly role: "insurgent";
      readonly locationEnvironId: EnvironId | null;
      readonly locationPlanetId: PlanetId | null;
      readonly hqRevealed: boolean;
      readonly destroyed: boolean;
      readonly inTransitDestinationPlanetId: PlanetId | null;
      readonly inTransit?: ObservedHqTransitViewV2 | null;
      readonly inTransitDetail?: ObservedHqTransitViewV2 | null;
      readonly cooldownRemainingPlayerTurns: number;
      readonly privateBalance: number | null;
      readonly immutableFacts?: readonly ObservedHqImmutableFactV2[];
      readonly excludedPlanetIds?: readonly PlanetId[];
      readonly nextFactSeq?: number;
    }
  | {
      readonly mode: "fixed_baseline";
      readonly role: "hegemony";
      readonly hqExists: boolean;
      readonly destroyed: boolean;
      readonly disclosedLocationEnvironId: EnvironId | null;
      readonly excludedPlanetIds: readonly PlanetId[];
      readonly immutableFacts?: readonly ObservedHqImmutableFactV2[];
      readonly nextFactSeq?: number;
    }
  | {
      /**
       * Under `relocatable_extension`, Hegemony NEVER receives a live `hqRevealed` lamp,
       * `knownSecretBaseLocationId`, or Insurgent private RP/FP balance.
       */
      readonly mode: "relocatable_extension";
      readonly role: "hegemony";
      readonly hqExists: boolean;
      readonly destroyed: boolean;
      readonly excludedPlanetIds: readonly PlanetId[];
      readonly immutableFacts: readonly ObservedHqImmutableFactV2[];
      readonly nextFactSeq?: number;
    };

export interface ObservedTransportV2 {
  readonly id: TransportId;
  readonly role: Role;
  readonly ownerOperativeId: OperativeId | null;
  readonly damaged: boolean;
  readonly currentMilitaryUnitId?: UnitId | null;
  readonly pendingNonRepairableReturnAtCheckpoint?: boolean;
}

export interface ObservedOrbitInterceptionStackV2 {
  readonly role: Role;
  readonly stackHandle?: string;
  readonly unitCount: number;
  readonly battleResolved?: boolean;
}

export interface ObservedOrbitBoxV2 {
  readonly planetId: PlanetId;
  readonly military: readonly ObservedMilitaryEntryV2[];
  readonly operatives: readonly ObservedOperative[];
  readonly transports: readonly ObservedTransportV2[];
  readonly missionGroups: readonly ObservedMissionGroup[];
  readonly interceptionStack?: ObservedOrbitInterceptionStackV2 | null;
}

export interface ObservedDriftStackV2 {
  readonly id: EntityId;
  readonly systemId: SystemId;
  readonly role: Role;
  readonly driftState: "minor_drift" | "deep_drift";
  readonly enteredPlayerTurnOrdinal?: number;
  readonly military: readonly ObservedMilitaryEntryV2[];
  readonly operatives: readonly ObservedOperative[];
  readonly transports?: readonly ObservedTransportV2[];
}

export interface ObservedWithheldUnit {
  readonly unitId: UnitId;
  readonly templateId: UnitTemplateId;
  readonly role: Role;
  readonly originEnvironId: EnvironId | null;
  readonly environAffinity?: EnvironType;
  readonly creationRank: number;
}

export interface ObservedSearchContinuationV2 {
  readonly searchScopeId: string;
  readonly searchingRole: Role;
  readonly targetEnvironId: EnvironId;
  readonly targetGroupId: EntityId | null;
  readonly remainingSearchTypes: readonly ("military" | "operative")[];
  readonly chosenOrder: readonly ("military" | "operative")[];
  readonly returnStage: "choose_order" | "run_search" | "post_combat" | "complete";
  readonly isHqSweep?: boolean;
}

export interface ObservedMissionSelectionContinuationV2 {
  readonly stage?: "choose_environ" | "assign_environ" | "resolve_existing" | "resolving";
  readonly selectedEnvironId?: EnvironId | null;
  readonly remainingEnvironIds?: readonly EnvironId[];
  readonly completedEnvironIds?: readonly EnvironId[];
  readonly assignRetryCount?: number;
  readonly eligibleEnvironIds?: readonly EnvironId[];
  readonly eligibleOperativeIds?: readonly OperativeId[];
  readonly usableCampEnvironIds?: readonly EnvironId[];
  readonly eligibleMissionCodes?: readonly string[];
  readonly eligibleCampMissionCodes?: readonly string[];
  readonly excludedMissionCodes?: readonly string[];
  readonly missionCodesByEnviron?: Readonly<
    Record<
      EnvironId,
      {
        readonly eligibleMissionCodes: readonly string[];
        readonly eligibleCampMissionCodes: readonly string[];
        readonly excludedMissionCodes: readonly string[];
      }
    >
  >;
  readonly activeOperativesLteStartingCount?: boolean;
  readonly reservePoolNonEmpty?: boolean;
  readonly planetId?: PlanetId;
  readonly environId?: EnvironId;
  readonly missionDefId?: MissionId;
  readonly groupId?: EntityId;
  readonly targetKind?: string;
  readonly eligibleTargetIds?: readonly EntityId[];
  readonly remainingDominoCount?: number;
}

export interface ObservedFrozenParticipantBonusV2 {
  readonly side: "attacker" | "defender";
  readonly participantId: EntityId;
  readonly attackStatDelta: number;
  readonly enduranceDelta: number;
  readonly groupStatDelta: number;
  readonly expiresAfterRound: number;
}

export interface ObservedConfiscatedOwnerMetadataV2 {
  readonly ownedPossessionIds: readonly PossessionId[];
  readonly possessionCount: number;
}

export interface ObservedOperativeCombatContinuationV2 {
  readonly combatScopeId: string;
  readonly source: "operatives" | "squad" | "creature" | "hostile_residents" | "security_drones";
  readonly environId: EnvironId;
  readonly attackerRole: Role | null;
  readonly defenderRole: Role;
  readonly attackerIds?: readonly EntityId[];
  readonly round: number;
  readonly weaponMode: CombatMode | null;
  readonly objective: CombatObjective | null;
  readonly creatureId?: CreatureId | null;
  readonly creatureWounds?: number;
  readonly resolvedSquadProfile?: Readonly<Record<string, unknown>>;
  readonly consecutiveNonProgressRounds?: number;
  readonly frozenParticipantBonuses?: readonly ObservedFrozenParticipantBonusV2[];
  readonly combatCaptiveIds?: readonly OperativeId[];
  readonly confiscatedByCaptive?: Readonly<Record<OperativeId, readonly PossessionId[]>>;
  readonly confiscatedOwnerMetadata?: Readonly<Record<OperativeId, ObservedConfiscatedOwnerMetadataV2>>;
  readonly activeDefenderIds: readonly EntityId[];
  readonly inactiveDefenderIds: readonly EntityId[];
  readonly returnStage:
    | "engage"
    | "posture"
    | "resolve_round"
    | "allocate_wounds"
    | "resolve_disabled"
    | "complete";
}

export interface ObservedProvinceEconomyV2 {
  readonly forcePointsByRole: Readonly<Partial<Record<Role, number>>>;
  readonly poolRemainingByTemplate: Readonly<Record<UnitTemplateId, number>>;
  readonly purchasedCaps?: Readonly<Partial<Record<Role, Readonly<Partial<Record<string, number>>>>>>;
  readonly pdbUpgradesThisTurn?: Readonly<Record<PlanetId, number>>;
  readonly pendingOffMapReinforcements?: readonly {
    readonly id: EntityId;
    readonly role: Role;
    readonly unitTemplateId: UnitTemplateId;
    readonly count: number;
    readonly elite: boolean;
    readonly entrySystemId: SystemId;
  }[];
}

export interface ObservedSovereignV2 {
  readonly sovereignId: EntityId;
  readonly provinceId: EntityId;
  readonly homePlanetId: PlanetId;
  readonly homeEnvironId?: EnvironId;
  readonly activeRole: Role | null;
  readonly activated: boolean;
  readonly capturedOrRemoved: boolean;
  readonly assassinated: boolean;
  readonly wounds?: number;
  readonly environId?: EnvironId | null;
  readonly planetId?: PlanetId | null;
  readonly attachedMilitaryUnitId?: UnitId | null;
}

export interface ObservedDisclosedPossessionV2 {
  readonly possessionId: PossessionId;
  readonly disposition: "held" | "removed" | "confiscated";
  readonly lastKnownOwnerOrCaptorId: OperativeId | null;
  readonly inoperative: boolean;
  readonly captorRole?: Role;
}

export type ObservedUnitCountsByRole = Readonly<Record<Role, Readonly<Record<UnitTemplateId, number>>>>;
export type ObservedAffinityCounts = Readonly<Partial<Record<EnvironType, number>>>;
export type ObservedUnitAffinityCountsByRole = Readonly<
  Record<Role, Readonly<Record<UnitTemplateId, ObservedAffinityCounts>>>
>;

export interface RebellionContinuation {
  readonly planetId: string;
  readonly placements: readonly { readonly environId: string; readonly availableFp: number }[];
  readonly battles: readonly string[];
  readonly inCombat?: boolean;
  readonly cleanupEnvironId?: string;
  readonly bonusPending?: boolean;
}

/**
 * Clean V2 role-projected observation snapshot.
 * Strictly omits global `revision`, global `actionCount`, and opponent live HQ flags.
 */
export interface ObservedStateV2 {
  readonly viewerRole: Role;
  readonly campaignId: string;
  readonly scenarioId: string;
  readonly tier: RulesTier;
  readonly obsSeq: number;
  readonly turn: number;
  readonly phase: string;
  readonly activeTurnRole: Role;
  readonly turnLimit: number;
  /** Public intra-turn player slot (`1..4` in Tier 3 Galactic; optional in Tiers 1–2). */
  readonly turnSlot?: 1 | 2 | 3 | 4;
  /** Match-wide monotonic player turn ordinal (`1, 2, 3, ...`; optional in Tiers 1–2). */
  readonly playerTurnOrdinal?: number;
  readonly intelObjective: Readonly<Record<Role, boolean>>;
  /** Public counts of eliminated operatives by role (for exact turn-limit VP parity). */
  readonly eliminatedOperativesByRole?: Readonly<Record<Role, number>>;
  /** Viewer's own unit IDs that have already moved in the current movement segment. */
  readonly movedUnitIds?: readonly string[];
  readonly movedOperativeIds?: readonly string[];
  readonly searchResponseContext?: Readonly<Record<string, unknown>> | null;
  readonly rebellion?: RebellionContinuation | null;
  readonly campSweepContext?: Readonly<Record<string, unknown>> | null;
  readonly prisonerContext?: Readonly<Record<string, unknown>> | null;
  readonly bonusOrderContext?: Readonly<Record<string, unknown>> | null;
  readonly transit?: ObservedTransit | null;
  readonly lossContext?: Readonly<Record<string, unknown>> | null;
  readonly optionContext?: Readonly<Record<string, unknown>> | null;
  readonly rewardContext?: Readonly<Record<string, unknown>> | null;
  readonly leaderContext?: Readonly<Record<string, unknown>> | null;
  readonly itemResponseContext?: Readonly<Record<string, unknown>> | null;
  readonly reorganizationContext?: Readonly<Record<string, unknown>> | null;
  readonly reactionContext?: Readonly<Record<string, unknown>> | null;
  readonly operativeCombatContext?: Readonly<Record<string, unknown>> | null;
  readonly eventOptOuts?: readonly string[];
  readonly missionEventHistory?: readonly string[];
  readonly missionDraw?: {
    readonly environId: string;
    readonly drawCount: number;
    readonly drawLimit: number;
    readonly drawnPlanetLoyalty?: number;
    readonly interruptedCardId?: string;
    readonly bonusPhaseActive?: boolean;
    readonly activeBonusGroupId?: EntityId | null;
    readonly remainingBonusGroupIds?: readonly EntityId[];
  } | null;
  /** Environs whose military combat has already been resolved in the current combat phase. */
  readonly resolvedCombatEnvironIds?: readonly string[];
  /** Environs where the phasing side declined combat and the non-phasing side may now attack. */
  readonly phasingDeclinedCombatEnvironIds?: readonly string[];
  /** Search keys (`${environId}::${searchType}` / `${environId}::hq_sweep::${mode}`) already resolved this phase. */
  readonly setupPool?: readonly { readonly id: string; readonly templateId: string; readonly environAffinity?: EnvironType }[];
  readonly consumedSearcherIds?: readonly string[];
  readonly resolvedSearchKeys?: readonly string[];
  /** Whether Tier 3 taxation has already been resolved during the current Game Turn. */
  readonly taxationResolvedThisTurn?: boolean;
  readonly planets: readonly ObservedPlanetV2[];
  readonly deckSummary: ObservedDeckSummary | null;
  readonly waitingOn: readonly ObservedPendingOpponentV2[];
  readonly hasActiveDecision: boolean;
  /** Viewer's OWN active decision kind (strictly `null` when viewer does not hold the active prompt). */
  readonly activeDecisionKind?: DecisionKind | null;
  /** Viewer's OWN monotonic prompt ordinal (strictly `null` when viewer does not hold the active prompt). */
  readonly activeDecisionOrdinal?: number | null;
  readonly hq: ObservedHqViewV2;
  readonly terminalOutcome: ObservedTerminalOutcome | null;
  // Province-only optional V2 observation fields (omitted on Tier 1/3)
  readonly orbits?: Readonly<Record<PlanetId, ObservedOrbitBoxV2>>;
  readonly driftStacks?: readonly ObservedDriftStackV2[];
  readonly sovereigns?: readonly ObservedSovereignV2[];
  readonly economy?: ObservedProvinceEconomyV2;
  readonly withheldUnits?: readonly ObservedWithheldUnit[];
  readonly searchContinuation?: ObservedSearchContinuationV2 | null;
  readonly missionSelectionContinuation?: ObservedMissionSelectionContinuationV2 | null;
  readonly operativeCombatContinuation?: ObservedOperativeCombatContinuationV2 | null;
  readonly retiredSubstituteCountByRole?: Readonly<Record<Role, number>>;
  readonly publicEliminatedUnitCountsByTemplate?: ObservedUnitCountsByRole;
  readonly publicScheduledReinforcementsDeliveredByTemplate?: ObservedUnitCountsByRole;
  readonly publicEliminatedUnitCountsByAffinity?: ObservedUnitAffinityCountsByRole;
  readonly publicScheduledReinforcementsDeliveredByAffinity?: ObservedUnitAffinityCountsByRole;
  readonly disclosedPossessionsByRole?: Readonly<Record<Role, readonly ObservedDisclosedPossessionV2[]>>;
  readonly inoperativePossessionIds?: readonly PossessionId[];
  readonly oncePerGameCreaturesUsed?: readonly CreatureId[];
  readonly archivedHqFacts?: readonly ObservedHqImmutableFactV2[];
  readonly replayFloorObsSeq?: number;
  readonly ownerUnplacedOrOffMapFixedCounts?: Readonly<Record<UnitTemplateId, number>>;
  readonly ownerUnplacedFixedAffinities?: Readonly<Record<UnitTemplateId, ObservedAffinityCounts>>;
  readonly pendingOffMapRoster?: Readonly<
    Partial<
      Record<
        Role,
        {
          readonly operativeIds: readonly OperativeId[];
          readonly transportIds: readonly TransportId[];
        }
      >
    >
  >;
  readonly pendingOffMapEntryByRole?: Readonly<Partial<Record<Role, unknown>>>;
  readonly itemRespondOptOutsByRole?: Readonly<Partial<Record<Role, readonly string[]>>>;
  readonly searchersConsumedThisPhase?: readonly OperativeId[];
  readonly hqSearchGroupsUsedThisPhase?: readonly string[];
  readonly closedHqSweepEnvironIds?: readonly EnvironId[];
}

/**
 * Structured delta patch applied by `applyObservationPatch` / `foldObservations`.
 * Supports keyed partial planet updates via `planetDeltas` (merged by `delta.id`
 * preserving canonical `state.planets` order) as well as legacy full-array `planets`
 * replacement and explicit `null` / `[]` / `{}` Province resets.
 */
export interface ObservationPatchV2
  extends Partial<Omit<ObservedStateV2, "hq" | "pendingOffMapRoster" | "pendingOffMapEntryByRole">> {
  readonly planetDeltas?: readonly ObservedPlanetV2[];
  readonly hq?: ObservedHqViewV2 | null;
  readonly pendingOffMapRoster?: ObservedStateV2["pendingOffMapRoster"] | null;
  readonly pendingOffMapEntryByRole?: ObservedStateV2["pendingOffMapEntryByRole"] | null;
  readonly omitMissionSelectionContinuation?: true;
}

export interface ObservationBatch {
  readonly role: Role;
  readonly fromSeq: number;
  readonly toSeq: number;
  readonly events: readonly ObservationEvent[];
  readonly snapshot: ObservedStateV2;
}

/**
 * Manifest-index lookup tables so public entities ALWAYS sort by manifest declaration
 * index rather than by entity ID strings (R4 ID-Renaming Invariance).
 */
export interface ManifestOrderMaps {
  readonly planetIndex: ReadonlyMap<string, number>;
  readonly environIndex: ReadonlyMap<string, number>;
  readonly unitTemplateIndex: ReadonlyMap<string, number>;
  readonly operativeIndex: ReadonlyMap<string, number>;
}

export function buildManifestOrderMaps(catalog?: PublicCatalog): ManifestOrderMaps {
  const planetIndex = new Map<string, number>();
  const environIndex = new Map<string, number>();
  const unitTemplateIndex = new Map<string, number>();
  const operativeIndex = new Map<string, number>();

  if (catalog !== undefined) {
    let pIdx = 0;
    let eIdx = 0;
    for (const system of catalog.systems) {
      for (const planet of system.planets) {
        if (!planetIndex.has(planet.id)) {
          planetIndex.set(planet.id, pIdx);
          pIdx += 1;
        }
        for (const env of planet.environs) {
          if (!environIndex.has(env.id)) {
            environIndex.set(env.id, eIdx);
            eIdx += 1;
          }
        }
      }
    }
    for (let i = 0; i < catalog.units.length; i += 1) {
      unitTemplateIndex.set(catalog.units[i]!.id, i);
    }
    for (let i = 0; i < catalog.characters.length; i += 1) {
      operativeIndex.set(catalog.characters[i]!.id, i);
    }
  }

  return { planetIndex, environIndex, unitTemplateIndex, operativeIndex };
}

/**
 * Sorts public entities strictly by their manifest declaration index.
 * Preserves original relative order when indices tie or are absent (never compares ID strings).
 */
export function sortByManifestIndex<T>(
  items: readonly T[],
  getKey: (item: T) => string,
  indexMap: ReadonlyMap<string, number>,
): T[] {
  return items
    .map((item, originalIndex) => ({
      item,
      originalIndex,
      manifestIdx: indexMap.get(getKey(item)) ?? Number.MAX_SAFE_INTEGER,
    }))
    .sort((a, b) => {
      if (a.manifestIdx !== b.manifestIdx) {
        return a.manifestIdx - b.manifestIdx;
      }
      return a.originalIndex - b.originalIndex;
    })
    .map((entry) => entry.item);
}

interface ActiveHandleEntry {
  readonly handle: string;
  readonly firstObservedSeq: number;
  readonly lastCount: number;
}

/**
 * Viewer-local ephemeral handle table for concealed stacks.
 * Strictly rotates the handle whenever contact is lost (count drops to 0) or the stack is
 * explicitly marked reconcealed/lost-contact.
 */
export class EphemeralHandleTable {
  readonly #role: Role;
  #nextHandleOrdinal = 1;
  readonly #activeByKey = new Map<string, ActiveHandleEntry>();

  constructor(role: Role) {
    this.#role = role;
  }

  #key(environId: EnvironId, stackRole: Role): string {
    return `${environId}::${stackRole}`;
  }

  /**
   * Synchronizes the set of currently visible concealed stacks for one observation step.
   * Any previously tracked stack missing from `presentKeys` loses contact and will receive
   * a fresh rotated handle if a concealed stack later appears in that environ.
   */
  syncFrame(
    presentStacks: readonly {
      readonly environId: EnvironId;
      readonly role: Role;
      readonly count: number;
      readonly forceRotate?: boolean;
    }[],
    obsSeq: number,
  ): ReadonlyMap<string, { readonly handle: string; readonly firstObservedSeq: number }> {
    const presentKeySet = new Set<string>();
    const result = new Map<string, { readonly handle: string; readonly firstObservedSeq: number }>();

    for (const st of presentStacks) {
      if (st.count <= 0) {
        continue;
      }
      const key = this.#key(st.environId, st.role);
      presentKeySet.add(key);

      const existing = this.#activeByKey.get(key);
      if (existing === undefined || st.forceRotate === true) {
        const prefix = this.#role === "insurgent" ? "ih" : "hh";
        const handle = `${prefix}_stack_${this.#nextHandleOrdinal}`;
        this.#nextHandleOrdinal += 1;
        const entry: ActiveHandleEntry = {
          handle,
          firstObservedSeq: obsSeq,
          lastCount: st.count,
        };
        this.#activeByKey.set(key, entry);
        result.set(key, { handle: entry.handle, firstObservedSeq: entry.firstObservedSeq });
      } else {
        const updated: ActiveHandleEntry = {
          handle: existing.handle,
          firstObservedSeq: existing.firstObservedSeq,
          lastCount: st.count,
        };
        this.#activeByKey.set(key, updated);
        result.set(key, { handle: updated.handle, firstObservedSeq: updated.firstObservedSeq });
      }
    }

    // Drop any key that lost contact (count === 0 or revealed) so future reappearance rotates handle.
    for (const trackedKey of [...this.#activeByKey.keys()]) {
      if (!presentKeySet.has(trackedKey)) {
        this.#activeByKey.delete(trackedKey);
      }
    }

    return result;
  }

  /**
   * Explicitly marks contact lost (e.g., stack revealed or reconcealed) for `(environId, stackRole)`.
   */
  markContactLost(environId: EnvironId, stackRole: Role): void {
    this.#activeByKey.delete(this.#key(environId, stackRole));
  }

  getActiveHandle(environId: EnvironId, stackRole: Role): string | null {
    return this.#activeByKey.get(this.#key(environId, stackRole))?.handle ?? null;
  }

  clone(): EphemeralHandleTable {
    const copy = new EphemeralHandleTable(this.#role);
    copy.#nextHandleOrdinal = this.#nextHandleOrdinal;
    for (const [k, v] of this.#activeByKey.entries()) {
      copy.#activeByKey.set(k, { ...v });
    }
    return copy;
  }

  serialize(): {
    readonly role: Role;
    readonly nextHandleOrdinal: number;
    readonly activeByKey: Readonly<Record<string, ActiveHandleEntry>>;
  } {
    const activeByKey: Record<string, ActiveHandleEntry> = {};
    for (const [k, v] of this.#activeByKey.entries()) {
      activeByKey[k] = { ...v };
    }
    return {
      role: this.#role,
      nextHandleOrdinal: this.#nextHandleOrdinal,
      activeByKey,
    };
  }

  static restore(raw: {
    readonly role: Role;
    readonly nextHandleOrdinal: number;
    readonly activeByKey: Readonly<Record<string, ActiveHandleEntry>>;
  }): EphemeralHandleTable {
    const table = new EphemeralHandleTable(raw.role);
    table.#nextHandleOrdinal = raw.nextHandleOrdinal;
    for (const [k, v] of Object.entries(raw.activeByKey)) {
      table.#activeByKey.set(k, { ...v });
    }
    return table;
  }
}

export interface ToObservedStateV2Options {
  readonly obsSeq: number;
  readonly tier?: RulesTier;
  readonly hqMode?: HqMode;
  readonly hqViewOverride?: ObservedHqViewV2;
  readonly orderMaps?: ManifestOrderMaps;
  readonly handleTable?: EphemeralHandleTable;
  readonly hasActiveDecision?: boolean;
  readonly activeDecisionKind?: DecisionKind | null;
  readonly activeDecisionOrdinal?: number | null;
  readonly turnSlot?: 1 | 2 | 3 | 4;
  readonly playerTurnOrdinal?: number;
  readonly eliminatedOperativesByRole?: Readonly<Record<Role, number>>;
  readonly movedUnitIds?: readonly string[];
  readonly movedOperativeIds?: readonly string[];
  readonly searchResponseContext?: Readonly<Record<string, unknown>> | null;
  readonly rebellion?: RebellionContinuation | null;
  readonly campSweepContext?: Readonly<Record<string, unknown>> | null;
  readonly prisonerContext?: Readonly<Record<string, unknown>> | null;
  readonly bonusOrderContext?: Readonly<Record<string, unknown>> | null;
  readonly transit?: ObservedTransit | null;
  readonly lossContext?: Readonly<Record<string, unknown>> | null;
  readonly optionContext?: Readonly<Record<string, unknown>> | null;
  readonly rewardContext?: Readonly<Record<string, unknown>> | null;
  readonly leaderContext?: Readonly<Record<string, unknown>> | null;
  readonly itemResponseContext?: Readonly<Record<string, unknown>> | null;
  readonly reorganizationContext?: Readonly<Record<string, unknown>> | null;
  readonly reactionContext?: Readonly<Record<string, unknown>> | null;
  readonly operativeCombatContext?: Readonly<Record<string, unknown>> | null;
  readonly eventOptOuts?: readonly string[];
  readonly missionEventHistory?: readonly string[];
  readonly missionDraw?: {
    readonly environId: string;
    readonly drawCount: number;
    readonly drawLimit: number;
    readonly drawnPlanetLoyalty?: number;
    readonly interruptedCardId?: string;
    readonly bonusPhaseActive?: boolean;
    readonly activeBonusGroupId?: EntityId | null;
    readonly remainingBonusGroupIds?: readonly EntityId[];
  } | null;
  readonly resolvedCombatEnvironIds?: readonly string[];
  readonly setupPool?: readonly { readonly id: string; readonly templateId: string; readonly environAffinity?: EnvironType }[];
  readonly consumedSearcherIds?: readonly string[];
  readonly resolvedSearchKeys?: readonly string[];
  readonly taxationResolvedThisTurn?: boolean;
}

/**
 * Projects a Phase 1 `ObservedState` into a strict V2 `ObservedStateV2`:
 * - Strips global `revision`, `viewRevision`, `actionCount`, and opponent live HQ flags.
 * - Orders public entities strictly by manifest declaration index.
 * - Assigns rotating viewer-local ephemeral handles to concealed stacks, sorted by `firstObservedSeq`.
 * - Projects pending opponent decisions solely as `{ role, waiting: true }`.
 */
export function toObservedStateV2(
  legacy: ObservedState,
  options: ToObservedStateV2Options,
): ObservedStateV2 {
  const tier: RulesTier = options.tier ?? "star_system";
  const hqMode: HqMode = options.hqMode ?? "disabled";
  const orderMaps = options.orderMaps ?? buildManifestOrderMaps();
  const handleTable = options.handleTable ?? new EphemeralHandleTable(legacy.viewerRole);

  // Collect all present concealed stacks in this snapshot so handle rotation is atomic per frame.
  const presentStacks: {
    readonly environId: EnvironId;
    readonly role: Role;
    readonly count: number;
  }[] = [];
  for (const planet of legacy.planets ?? []) {
    for (const env of planet.environs) {
      for (const mil of env.military) {
        if (mil.kind === "concealed_stack" && mil.count > 0) {
          presentStacks.push({ environId: mil.environId, role: mil.role, count: mil.count });
        }
      }
    }
  }
  const activeHandles = handleTable.syncFrame(presentStacks, options.obsSeq);

  const orderedPlanets: ObservedPlanetV2[] = sortByManifestIndex(
    legacy.planets ?? [],
    (p) => p.id,
    orderMaps.planetIndex,
  ).map((planet) => {
    const orderedEnvirons: ObservedEnvironV2[] = sortByManifestIndex(
      planet.environs,
      (e) => e.id,
      orderMaps.environIndex,
    ).map((env) => {
      const revealed: ObservedRevealedUnit[] = [];
      const concealed: ObservedConcealedStackV2[] = [];

      for (const mil of env.military) {
        if (mil.kind === "revealed_unit") {
          revealed.push({ ...mil });
        } else if (mil.count > 0) {
          const handleInfo = activeHandles.get(`${mil.environId}::${mil.role}`);
          concealed.push({
            kind: "concealed_stack",
            handle: handleInfo?.handle ?? `h_${mil.role}_${options.obsSeq}`,
            firstObservedSeq: handleInfo?.firstObservedSeq ?? options.obsSeq,
            environId: mil.environId,
            role: mil.role,
            count: mil.count,
          });
        }
      }

      const sortedRevealed = sortByManifestIndex(
        revealed,
        (u) => u.templateId,
        orderMaps.unitTemplateIndex,
      );
      const sortedConcealed = [...concealed].sort(
        (a, b) => a.firstObservedSeq - b.firstObservedSeq,
      );
      const sortedOperatives = sortByManifestIndex(
        env.operatives.map((o) => deepCloneJson(o)),
        (o) => o.id,
        orderMaps.operativeIndex,
      );

      return {
        id: env.id,
        planetId: env.planetId,
        military: [...sortedRevealed, ...sortedConcealed],
        operatives: sortedOperatives,
        missionGroups: env.missionGroups.map((g) => deepCloneJson(g)),
        hasInsurgentCamp: env.hasInsurgentCamp,
        ...(env.campUsableTurn !== undefined && { campUsableTurn: env.campUsableTurn }),
        reactionStatus: env.reactionStatus,
      };
    });

    return {
      id: planet.id,
      controlState: planet.controlState,
      actualController: planet.actualController,
      loyalty: planet.loyalty,
      coupMarker: planet.coupMarker,
      pdbLevel: planet.pdbLevel,
      pdbStatus: planet.pdbStatus,
      popularSurgeEnvironId: planet.popularSurgeEnvironId,
      environs: orderedEnvirons,
    };
  });

  // Pending opponent decisions: ONLY `{ role, waiting: true }` (no DecisionKind or nesting depth).
  const waitingRoles = new Set<Role>();
  for (const pd of legacy.pendingDecisions) {
    if (pd.role !== legacy.viewerRole) {
      waitingRoles.add(pd.role);
    }
  }
  const waitingOn: ObservedPendingOpponentV2[] = (["insurgent", "hegemony"] as const)
    .filter((r) => waitingRoles.has(r))
    .map((role) => ({ role, waiting: true as const }));

  const hasActiveDecision =
    options.hasActiveDecision ??
    ((legacy.visiblePrompts !== undefined && legacy.visiblePrompts.length > 0) ||
      legacy.pendingDecisions.some((pd) => pd.role === legacy.viewerRole));

  const hq: ObservedHqViewV2 =
    options.hqViewOverride !== undefined
      ? deepCloneJson(options.hqViewOverride)
      : buildDefaultHqView(legacy, hqMode);

  return {
    viewerRole: legacy.viewerRole,
    campaignId: legacy.campaignId,
    scenarioId: legacy.scenarioId,
    tier,
    obsSeq: options.obsSeq,
    turn: legacy.turn,
    phase: legacy.phase,
    activeTurnRole: legacy.turnContext?.activeTurnRole ?? "insurgent",
    turnLimit: legacy.turnContext?.turnLimit ?? 6,
    ...(options.turnSlot !== undefined ? { turnSlot: options.turnSlot } : {}),
    ...(options.playerTurnOrdinal !== undefined
      ? { playerTurnOrdinal: options.playerTurnOrdinal }
      : {}),
    intelObjective: legacy.turnContext
      ? {
          insurgent: legacy.turnContext.intelObjective.insurgent,
          hegemony: legacy.turnContext.intelObjective.hegemony,
        }
      : { insurgent: false, hegemony: false },
    ...(options.eliminatedOperativesByRole !== undefined
      ? {
          eliminatedOperativesByRole: {
            insurgent: options.eliminatedOperativesByRole.insurgent,
            hegemony: options.eliminatedOperativesByRole.hegemony,
          },
        }
      : {}),
    ...(options.movedUnitIds !== undefined ? { movedUnitIds: [...options.movedUnitIds] } : {}),
    ...(options.movedOperativeIds !== undefined ? { movedOperativeIds: [...options.movedOperativeIds] } : {}),
    ...(options.eventOptOuts && { eventOptOuts: [...options.eventOptOuts] }),
    ...(options.missionEventHistory && { missionEventHistory: [...options.missionEventHistory] }),
    ...(options.missionDraw !== undefined ? { missionDraw: options.missionDraw === null ? null : deepCloneJson(options.missionDraw) } : {}),
    ...(options.searchResponseContext !== undefined ? { searchResponseContext: deepCloneJson(options.searchResponseContext) } : {}),
    ...(options.rebellion !== undefined ? { rebellion: deepCloneJson(options.rebellion) } : {}),
    ...(options.campSweepContext !== undefined ? { campSweepContext: deepCloneJson(options.campSweepContext) } : {}),
    ...(options.prisonerContext !== undefined ? { prisonerContext: deepCloneJson(options.prisonerContext) } : {}),
    ...(options.bonusOrderContext !== undefined ? { bonusOrderContext: deepCloneJson(options.bonusOrderContext) } : {}),
    ...(options.transit !== undefined ? { transit: deepCloneJson(options.transit) } : {}),
    ...(options.lossContext !== undefined ? { lossContext: deepCloneJson(options.lossContext) } : {}),
    ...(options.optionContext !== undefined ? { optionContext: deepCloneJson(options.optionContext) } : {}),
    ...(options.rewardContext !== undefined ? { rewardContext: deepCloneJson(options.rewardContext) } : {}),
    ...(options.leaderContext !== undefined ? { leaderContext: deepCloneJson(options.leaderContext) } : {}),
    ...(options.itemResponseContext !== undefined ? { itemResponseContext: deepCloneJson(options.itemResponseContext) } : {}),
    ...(options.reorganizationContext !== undefined ? { reorganizationContext: deepCloneJson(options.reorganizationContext) } : {}),
    ...(options.reactionContext !== undefined ? { reactionContext: deepCloneJson(options.reactionContext) } : {}),
    ...(options.operativeCombatContext !== undefined ? { operativeCombatContext: deepCloneJson(options.operativeCombatContext) } : {}),
    ...(options.resolvedCombatEnvironIds !== undefined
      ? { resolvedCombatEnvironIds: [...options.resolvedCombatEnvironIds] }
      : {}),
    ...(options.setupPool !== undefined
      ? { setupPool: [...options.setupPool] }
      : {}),
    ...(options.consumedSearcherIds !== undefined
      ? { consumedSearcherIds: [...options.consumedSearcherIds] }
      : {}),
    ...(options.resolvedSearchKeys !== undefined
      ? { resolvedSearchKeys: [...options.resolvedSearchKeys] }
      : {}),
    ...(options.taxationResolvedThisTurn !== undefined
      ? { taxationResolvedThisTurn: options.taxationResolvedThisTurn }
      : {}),
    planets: orderedPlanets,
    deckSummary: legacy.deckSummary ? { ...legacy.deckSummary } : null,
    waitingOn,
    hasActiveDecision,
    ...(options.activeDecisionKind !== undefined
      ? { activeDecisionKind: options.activeDecisionKind }
      : {}),
    ...(options.activeDecisionOrdinal !== undefined
      ? { activeDecisionOrdinal: options.activeDecisionOrdinal }
      : {}),
    hq,
    terminalOutcome: legacy.terminalOutcome ? deepCloneJson(legacy.terminalOutcome) : null,
  };
}

function buildDefaultHqView(legacy: ObservedState, hqMode: HqMode): ObservedHqViewV2 {
  if (hqMode === "disabled") {
    return { mode: "disabled" };
  }
  if (legacy.viewerRole === "insurgent") {
    return {
      mode: hqMode,
      role: "insurgent",
      locationEnvironId: legacy.knownSecretBaseLocationId,
      locationPlanetId: null,
      hqRevealed: legacy.secretBaseRevealed,
      destroyed: false,
      inTransitDestinationPlanetId: null,
      cooldownRemainingPlayerTurns: 0,
      privateBalance: null,
    };
  }
  if (hqMode === "fixed_baseline") {
    return {
      mode: "fixed_baseline",
      role: "hegemony",
      hqExists: true,
      destroyed: false,
      disclosedLocationEnvironId: legacy.secretBaseRevealed
        ? legacy.knownSecretBaseLocationId
        : null,
      excludedPlanetIds: [],
    };
  }
  // relocatable_extension: Hegemony NEVER receives live hqRevealed or knownSecretBaseLocationId.
  return {
    mode: "relocatable_extension",
    role: "hegemony",
    hqExists: true,
    destroyed: false,
    excludedPlanetIds: [],
    immutableFacts: [],
  };
}

/**
 * Recursively strips any forbidden V2 keys (`revision`, `actionCount`, `decisionToken`, etc.)
 * from an arbitrary JSON payload.
 */
export function stripForbiddenV2Keys<T>(value: T): T {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => stripForbiddenV2Keys(item)) as unknown as T;
  }
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_V2_OBSERVATION_KEYS.has(key)) {
      continue;
    }
    if (val !== undefined) {
      out[key] = stripForbiddenV2Keys(val);
    }
  }
  return out as T;
}

function findForbiddenV2Key(value: unknown): string | null {
  if (value === null || typeof value !== "object") {
    return null;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findForbiddenV2Key(item);
      if (found !== null) {
        return found;
      }
    }
    return null;
  }
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_V2_OBSERVATION_KEYS.has(key)) {
      return key;
    }
    const found = findForbiddenV2Key(val);
    if (found !== null) {
      return found;
    }
  }
  return null;
}

function mergePlanetDeltas(
  currentPlanets: readonly ObservedPlanetV2[],
  planetDeltas: readonly ObservedPlanetV2[],
): readonly ObservedPlanetV2[] {
  const knownIds = new Set<PlanetId>(currentPlanets.map((p) => p.id));
  const deltaById = new Map<PlanetId, ObservedPlanetV2>();
  for (const delta of planetDeltas) {
    if (deltaById.has(delta.id)) {
      throw new RangeError(`Duplicate planetDelta id: "${delta.id}".`);
    }
    if (!knownIds.has(delta.id)) {
      throw new RangeError(`Unknown planetDelta id: "${delta.id}".`);
    }
    deltaById.set(delta.id, deepCloneJson(delta));
  }
  return currentPlanets.map((p) => deltaById.get(p.id) ?? p);
}

function applyObservationPatch(
  state: ObservedStateV2,
  evt: ObservationEvent,
  patch: ObservationPatchV2,
): ObservedStateV2 {
  let nextPlanets: readonly ObservedPlanetV2[] | undefined;
  if (patch.planets !== undefined) {
    nextPlanets = deepCloneJson(patch.planets);
  }
  if (patch.planetDeltas !== undefined) {
    nextPlanets = mergePlanetDeltas(nextPlanets ?? state.planets, patch.planetDeltas);
  }

  const baseState = { ...state } as Record<string, unknown>;
  if (patch.pendingOffMapRoster === null) {
    delete baseState["pendingOffMapRoster"];
  }
  if (patch.pendingOffMapEntryByRole === null) {
    delete baseState["pendingOffMapEntryByRole"];
  }
  if (patch.omitMissionSelectionContinuation === true) {
    delete baseState["missionSelectionContinuation"];
  }

  return {
    ...(baseState as unknown as ObservedStateV2),
    obsSeq: evt.seq,
    turn: evt.turn,
    phase: evt.phase,
    ...(patch.activeTurnRole !== undefined ? { activeTurnRole: patch.activeTurnRole } : {}),
    ...(patch.turnLimit !== undefined ? { turnLimit: patch.turnLimit } : {}),
    ...(patch.turnSlot !== undefined ? { turnSlot: patch.turnSlot } : {}),
    ...(patch.playerTurnOrdinal !== undefined
      ? { playerTurnOrdinal: patch.playerTurnOrdinal }
      : {}),
    ...(patch.intelObjective !== undefined
      ? { intelObjective: deepCloneJson(patch.intelObjective) }
      : {}),
    ...(patch.eliminatedOperativesByRole !== undefined
      ? { eliminatedOperativesByRole: deepCloneJson(patch.eliminatedOperativesByRole) }
      : {}),
    ...(patch.movedUnitIds !== undefined ? { movedUnitIds: [...patch.movedUnitIds] } : {}),
    ...(patch.movedOperativeIds !== undefined ? { movedOperativeIds: [...patch.movedOperativeIds] } : {}),
    ...(patch.eventOptOuts && { eventOptOuts: [...patch.eventOptOuts] }),
    ...(patch.missionEventHistory && { missionEventHistory: [...patch.missionEventHistory] }),
    ...(patch.missionDraw !== undefined
      ? { missionDraw: patch.missionDraw === null ? null : deepCloneJson(patch.missionDraw) }
      : {}),
    ...(patch.searchResponseContext !== undefined ? { searchResponseContext: deepCloneJson(patch.searchResponseContext) } : {}),
    ...(patch.rebellion !== undefined ? { rebellion: deepCloneJson(patch.rebellion) } : {}),
    ...(patch.campSweepContext !== undefined ? { campSweepContext: deepCloneJson(patch.campSweepContext) } : {}),
    ...(patch.prisonerContext !== undefined ? { prisonerContext: deepCloneJson(patch.prisonerContext) } : {}),
    ...(patch.bonusOrderContext !== undefined ? { bonusOrderContext: deepCloneJson(patch.bonusOrderContext) } : {}),
    ...(patch.transit !== undefined
      ? { transit: patch.transit === null ? null : deepCloneJson(patch.transit) }
      : {}),
    ...(patch.lossContext !== undefined ? { lossContext: deepCloneJson(patch.lossContext) } : {}),
    ...(patch.optionContext !== undefined ? { optionContext: deepCloneJson(patch.optionContext) } : {}),
    ...(patch.rewardContext !== undefined ? { rewardContext: deepCloneJson(patch.rewardContext) } : {}),
    ...(patch.leaderContext !== undefined ? { leaderContext: deepCloneJson(patch.leaderContext) } : {}),
    ...(patch.itemResponseContext !== undefined ? { itemResponseContext: deepCloneJson(patch.itemResponseContext) } : {}),
    ...(patch.reorganizationContext !== undefined ? { reorganizationContext: deepCloneJson(patch.reorganizationContext) } : {}),
    ...(patch.reactionContext !== undefined ? { reactionContext: deepCloneJson(patch.reactionContext) } : {}),
    ...(patch.operativeCombatContext !== undefined ? { operativeCombatContext: deepCloneJson(patch.operativeCombatContext) } : {}),
    ...(patch.resolvedCombatEnvironIds !== undefined
      ? { resolvedCombatEnvironIds: [...patch.resolvedCombatEnvironIds] }
      : {}),
    ...(patch.phasingDeclinedCombatEnvironIds !== undefined
      ? { phasingDeclinedCombatEnvironIds: [...patch.phasingDeclinedCombatEnvironIds] }
      : {}),
    ...(patch.setupPool !== undefined
      ? { setupPool: [...patch.setupPool] }
      : {}),
    ...(patch.consumedSearcherIds !== undefined
      ? { consumedSearcherIds: [...patch.consumedSearcherIds] }
      : {}),
    ...(patch.resolvedSearchKeys !== undefined
      ? { resolvedSearchKeys: [...patch.resolvedSearchKeys] }
      : {}),
    ...(patch.taxationResolvedThisTurn !== undefined
      ? { taxationResolvedThisTurn: patch.taxationResolvedThisTurn }
      : {}),
    ...(nextPlanets !== undefined ? { planets: nextPlanets } : {}),
    ...(patch.deckSummary !== undefined
      ? { deckSummary: patch.deckSummary === null ? null : deepCloneJson(patch.deckSummary) }
      : {}),
    ...(patch.waitingOn !== undefined ? { waitingOn: deepCloneJson(patch.waitingOn) } : {}),
    ...(patch.hasActiveDecision !== undefined
      ? { hasActiveDecision: patch.hasActiveDecision }
      : {}),
    ...(patch.activeDecisionKind !== undefined
      ? { activeDecisionKind: patch.activeDecisionKind }
      : {}),
    ...(patch.activeDecisionOrdinal !== undefined
      ? { activeDecisionOrdinal: patch.activeDecisionOrdinal }
      : {}),
    ...(patch.hq !== undefined
      ? { hq: patch.hq === null ? { mode: "disabled" } : deepCloneJson(patch.hq) }
      : {}),
    ...(patch.terminalOutcome !== undefined
      ? {
          terminalOutcome:
            patch.terminalOutcome === null ? null : deepCloneJson(patch.terminalOutcome),
        }
      : {}),
    ...(patch.orbits !== undefined ? { orbits: deepCloneJson(patch.orbits) } : {}),
    ...(patch.driftStacks !== undefined ? { driftStacks: deepCloneJson(patch.driftStacks) } : {}),
    ...(patch.sovereigns !== undefined ? { sovereigns: deepCloneJson(patch.sovereigns) } : {}),
    ...(patch.economy !== undefined ? { economy: deepCloneJson(patch.economy) } : {}),
    ...(patch.withheldUnits !== undefined
      ? { withheldUnits: deepCloneJson(patch.withheldUnits) }
      : {}),
    ...(patch.searchContinuation !== undefined
      ? {
          searchContinuation:
            patch.searchContinuation === null ? null : deepCloneJson(patch.searchContinuation),
        }
      : {}),
    ...(patch.missionSelectionContinuation !== undefined
      ? {
          missionSelectionContinuation:
            patch.missionSelectionContinuation === null
              ? null
              : deepCloneJson(patch.missionSelectionContinuation),
        }
      : {}),
    ...(patch.operativeCombatContinuation !== undefined
      ? {
          operativeCombatContinuation:
            patch.operativeCombatContinuation === null
              ? null
              : deepCloneJson(patch.operativeCombatContinuation),
        }
      : {}),
    ...(patch.retiredSubstituteCountByRole !== undefined
      ? { retiredSubstituteCountByRole: deepCloneJson(patch.retiredSubstituteCountByRole) }
      : {}),
    ...(patch.publicEliminatedUnitCountsByTemplate !== undefined
      ? {
          publicEliminatedUnitCountsByTemplate: deepCloneJson(
            patch.publicEliminatedUnitCountsByTemplate,
          ),
        }
      : {}),
    ...(patch.publicScheduledReinforcementsDeliveredByTemplate !== undefined
      ? {
          publicScheduledReinforcementsDeliveredByTemplate: deepCloneJson(
            patch.publicScheduledReinforcementsDeliveredByTemplate,
          ),
        }
      : {}),
    ...(patch.publicEliminatedUnitCountsByAffinity !== undefined
      ? {
          publicEliminatedUnitCountsByAffinity: deepCloneJson(
            patch.publicEliminatedUnitCountsByAffinity,
          ),
        }
      : {}),
    ...(patch.publicScheduledReinforcementsDeliveredByAffinity !== undefined
      ? {
          publicScheduledReinforcementsDeliveredByAffinity: deepCloneJson(
            patch.publicScheduledReinforcementsDeliveredByAffinity,
          ),
        }
      : {}),
    ...(patch.disclosedPossessionsByRole !== undefined
      ? { disclosedPossessionsByRole: deepCloneJson(patch.disclosedPossessionsByRole) }
      : {}),
    ...(patch.inoperativePossessionIds !== undefined
      ? { inoperativePossessionIds: [...patch.inoperativePossessionIds] }
      : {}),
    ...(patch.oncePerGameCreaturesUsed !== undefined
      ? { oncePerGameCreaturesUsed: [...patch.oncePerGameCreaturesUsed] }
      : {}),
    ...(patch.archivedHqFacts !== undefined
      ? { archivedHqFacts: deepCloneJson(patch.archivedHqFacts) }
      : {}),
    ...(patch.replayFloorObsSeq !== undefined
      ? { replayFloorObsSeq: patch.replayFloorObsSeq }
      : {}),
    ...(patch.ownerUnplacedOrOffMapFixedCounts !== undefined
      ? {
          ownerUnplacedOrOffMapFixedCounts: deepCloneJson(
            patch.ownerUnplacedOrOffMapFixedCounts,
          ),
        }
      : {}),
    ...(patch.ownerUnplacedFixedAffinities !== undefined
      ? { ownerUnplacedFixedAffinities: deepCloneJson(patch.ownerUnplacedFixedAffinities) }
      : {}),
    ...(patch.pendingOffMapRoster !== undefined && patch.pendingOffMapRoster !== null
      ? { pendingOffMapRoster: deepCloneJson(patch.pendingOffMapRoster) }
      : {}),
    ...(patch.pendingOffMapEntryByRole !== undefined && patch.pendingOffMapEntryByRole !== null
      ? { pendingOffMapEntryByRole: deepCloneJson(patch.pendingOffMapEntryByRole) }
      : {}),
    ...(patch.itemRespondOptOutsByRole !== undefined
      ? { itemRespondOptOutsByRole: deepCloneJson(patch.itemRespondOptOutsByRole) }
      : {}),
    ...(patch.searchersConsumedThisPhase !== undefined
      ? { searchersConsumedThisPhase: [...patch.searchersConsumedThisPhase] }
      : {}),
    ...(patch.hqSearchGroupsUsedThisPhase !== undefined
      ? { hqSearchGroupsUsedThisPhase: [...patch.hqSearchGroupsUsedThisPhase] }
      : {}),
    ...(patch.closedHqSweepEnvironIds !== undefined
      ? { closedHqSweepEnvironIds: [...patch.closedHqSweepEnvironIds] }
      : {}),
  };
}

/**
 * Pure observation fold: applies a sequence of `ObservationEvent`s onto `base`,
 * guaranteeing `foldObservations(base, events[0..n])` deep-equals `snapshot` on all
 * observable fields.
 */
export function foldObservations(
  base: ObservedStateV2,
  events: readonly ObservationEvent[],
): ObservedStateV2 {
  let state = deepCloneJson(base);

  for (const evt of events) {
    const body = evt.body;
    switch (evt.kind) {
      case "state.init": {
        const snapshot = body["snapshot"] as ObservedStateV2 | undefined;
        if (snapshot !== undefined) {
          state = deepCloneJson(snapshot);
        }
        break;
      }
      case "resync_snapshot": {
        const snapshot = body["snapshot"] as ObservedStateV2 | undefined;
        if (snapshot === undefined || snapshot === null || typeof snapshot !== "object") {
          throw new RangeError("resync_snapshot event requires a non-null snapshot object.");
        }
        const forbiddenKey = findForbiddenV2Key(body);
        if (forbiddenKey !== null) {
          throw new RangeError(
            `resync_snapshot contains forbidden V2 observation key: "${forbiddenKey}".`,
          );
        }
        state = deepCloneJson(snapshot);
        break;
      }
      case "turn.advanced": {
        state = {
          ...state,
          obsSeq: evt.seq,
          turn: typeof body["turn"] === "number" ? body["turn"] : evt.turn,
          phase: typeof body["phase"] === "string" ? body["phase"] : evt.phase,
          activeTurnRole:
            body["activeTurnRole"] === "insurgent" || body["activeTurnRole"] === "hegemony"
              ? body["activeTurnRole"]
              : state.activeTurnRole,
        };
        break;
      }
      case "phase.changed": {
        state = {
          ...state,
          obsSeq: evt.seq,
          turn: evt.turn,
          phase: typeof body["phase"] === "string" ? body["phase"] : evt.phase,
          activeTurnRole:
            body["activeTurnRole"] === "insurgent" || body["activeTurnRole"] === "hegemony"
              ? body["activeTurnRole"]
              : state.activeTurnRole,
        };
        break;
      }
      case "game.conceded":
      case "game.ended": {
        const patchObj = body["patch"] as ObservationPatchV2 | undefined;
        const patched = patchObj !== undefined ? applyObservationPatch(state, evt, patchObj) : state;
        const outcome =
          (body["terminalOutcome"] as ObservedTerminalOutcome | null | undefined) ??
          patchObj?.terminalOutcome;
        state = {
          ...patched,
          obsSeq: evt.seq,
          turn: evt.turn,
          phase: evt.phase,
          waitingOn: [],
          hasActiveDecision: false,
          ...(patched.activeDecisionKind !== undefined ? { activeDecisionKind: null } : {}),
          ...(patched.activeDecisionOrdinal !== undefined ? { activeDecisionOrdinal: null } : {}),
          terminalOutcome: outcome !== undefined ? deepCloneJson(outcome) : patched.terminalOutcome,
        };
        break;
      }
      case "observation.delta":
      default: {
        // Non-delta role-visible domain events (e.g. search.resolved, combat.resolved)
        // advance `obsSeq` while leaving the folded snapshot state unchanged.
        if (evt.kind !== "observation.delta" && body["patch"] === undefined) {
          state = {
            ...state,
            obsSeq: evt.seq,
            turn: evt.turn,
            phase: evt.phase,
          };
          break;
        }
        const patch = (body["patch"] ?? body) as ObservationPatchV2;
        state = applyObservationPatch(state, evt, patch);
        break;
      }
    }
  }

  return state;
}

/**
 * Computes a clean, gap-free `ObservationEvent` representing the observable transition
 * from `prev` to `next`, ensuring `foldObservations(prev, [event])` deep-equals `next`.
 */
export function createObservationDeltaEvent(
  prev: ObservedStateV2,
  next: ObservedStateV2,
  seq: number,
  kind = "observation.delta",
  causeSeq?: number,
): ObservationEvent {
  const patch: Record<string, unknown> = {};

  if (prev.activeTurnRole !== next.activeTurnRole) {
    patch["activeTurnRole"] = next.activeTurnRole;
  }
  if (prev.turnLimit !== next.turnLimit) {
    patch["turnLimit"] = next.turnLimit;
  }
  if (prev.turnSlot !== next.turnSlot && next.turnSlot !== undefined) {
    patch["turnSlot"] = next.turnSlot;
  }
  if (prev.playerTurnOrdinal !== next.playerTurnOrdinal && next.playerTurnOrdinal !== undefined) {
    patch["playerTurnOrdinal"] = next.playerTurnOrdinal;
  }
  if (JSON.stringify(prev.intelObjective) !== JSON.stringify(next.intelObjective)) {
    patch["intelObjective"] = deepCloneJson(next.intelObjective);
  }
  if (
    JSON.stringify(prev.eliminatedOperativesByRole) !==
      JSON.stringify(next.eliminatedOperativesByRole) &&
    next.eliminatedOperativesByRole !== undefined
  ) {
    patch["eliminatedOperativesByRole"] = deepCloneJson(next.eliminatedOperativesByRole);
  }
  if (next.movedOperativeIds !== undefined && JSON.stringify(prev.movedOperativeIds) !== JSON.stringify(next.movedOperativeIds)) {
    patch["movedOperativeIds"] = [...next.movedOperativeIds];
  }
  if (next.searchResponseContext !== undefined &&
      JSON.stringify(prev.searchResponseContext) !== JSON.stringify(next.searchResponseContext)) {
    patch["searchResponseContext"] = deepCloneJson(next.searchResponseContext);
  }
  if (next.rebellion !== undefined &&
      JSON.stringify(prev.rebellion) !== JSON.stringify(next.rebellion)) {
    patch["rebellion"] = deepCloneJson(next.rebellion);
  }
  if (next.campSweepContext !== undefined &&
      JSON.stringify(prev.campSweepContext) !== JSON.stringify(next.campSweepContext)) {
    patch["campSweepContext"] = deepCloneJson(next.campSweepContext);
  }
  if (next.prisonerContext !== undefined &&
      JSON.stringify(prev.prisonerContext) !== JSON.stringify(next.prisonerContext)) {
    patch["prisonerContext"] = deepCloneJson(next.prisonerContext);
  }
  if (next.bonusOrderContext !== undefined &&
      JSON.stringify(prev.bonusOrderContext) !== JSON.stringify(next.bonusOrderContext)) {
    patch["bonusOrderContext"] = deepCloneJson(next.bonusOrderContext);
  }
  if (next.transit !== undefined &&
      JSON.stringify(prev.transit) !== JSON.stringify(next.transit)) {
    patch["transit"] = deepCloneJson(next.transit);
  }
  if (next.lossContext !== undefined &&
      JSON.stringify(prev.lossContext) !== JSON.stringify(next.lossContext)) {
    patch["lossContext"] = deepCloneJson(next.lossContext);
  }
  if (next.optionContext !== undefined &&
      JSON.stringify(prev.optionContext) !== JSON.stringify(next.optionContext)) {
    patch["optionContext"] = deepCloneJson(next.optionContext);
  }
  if (next.rewardContext !== undefined &&
      JSON.stringify(prev.rewardContext) !== JSON.stringify(next.rewardContext)) {
    patch["rewardContext"] = deepCloneJson(next.rewardContext);
  }
  if (next.leaderContext !== undefined &&
      JSON.stringify(prev.leaderContext) !== JSON.stringify(next.leaderContext)) {
    patch["leaderContext"] = deepCloneJson(next.leaderContext);
  }
  if (next.itemResponseContext !== undefined &&
      JSON.stringify(prev.itemResponseContext) !== JSON.stringify(next.itemResponseContext)) {
    patch["itemResponseContext"] = deepCloneJson(next.itemResponseContext);
  }
  if (next.reorganizationContext !== undefined &&
      JSON.stringify(prev.reorganizationContext) !== JSON.stringify(next.reorganizationContext)) {
    patch["reorganizationContext"] = deepCloneJson(next.reorganizationContext);
  }
  if (next.reactionContext !== undefined &&
      JSON.stringify(prev.reactionContext) !== JSON.stringify(next.reactionContext)) {
    patch["reactionContext"] = deepCloneJson(next.reactionContext);
  }
  if (next.operativeCombatContext !== undefined &&
      JSON.stringify(prev.operativeCombatContext) !== JSON.stringify(next.operativeCombatContext)) {
    patch["operativeCombatContext"] = deepCloneJson(next.operativeCombatContext);
  }
  if (next.eventOptOuts && JSON.stringify(prev.eventOptOuts) !== JSON.stringify(next.eventOptOuts)) {
    patch["eventOptOuts"] = [...next.eventOptOuts];
  }
  if (next.missionEventHistory && JSON.stringify(prev.missionEventHistory) !== JSON.stringify(next.missionEventHistory)) {
    patch["missionEventHistory"] = [...next.missionEventHistory];
  }
  if (next.missionDraw !== undefined && JSON.stringify(prev.missionDraw) !== JSON.stringify(next.missionDraw)) {
    patch["missionDraw"] = next.missionDraw === null ? null : deepCloneJson(next.missionDraw);
  }
  if (
    JSON.stringify(prev.movedUnitIds) !== JSON.stringify(next.movedUnitIds) &&
    next.movedUnitIds !== undefined
  ) {
    patch["movedUnitIds"] = [...next.movedUnitIds];
  }
  if (
    JSON.stringify(prev.resolvedCombatEnvironIds) !== JSON.stringify(next.resolvedCombatEnvironIds) &&
    next.resolvedCombatEnvironIds !== undefined
  ) {
    patch["resolvedCombatEnvironIds"] = [...next.resolvedCombatEnvironIds];
  }
  if (
    JSON.stringify(prev.phasingDeclinedCombatEnvironIds) !==
      JSON.stringify(next.phasingDeclinedCombatEnvironIds) &&
    next.phasingDeclinedCombatEnvironIds !== undefined
  ) {
    patch["phasingDeclinedCombatEnvironIds"] = [...next.phasingDeclinedCombatEnvironIds];
  }
  if (next.setupPool !== undefined && JSON.stringify(prev.setupPool) !== JSON.stringify(next.setupPool)) {
    patch["setupPool"] = [...next.setupPool];
  }
  if (next.consumedSearcherIds !== undefined &&
      JSON.stringify(prev.consumedSearcherIds) !== JSON.stringify(next.consumedSearcherIds)) {
    patch["consumedSearcherIds"] = [...next.consumedSearcherIds];
  }
  if (
    JSON.stringify(prev.resolvedSearchKeys) !== JSON.stringify(next.resolvedSearchKeys) &&
    next.resolvedSearchKeys !== undefined
  ) {
    patch["resolvedSearchKeys"] = [...next.resolvedSearchKeys];
  }
  if (
    prev.taxationResolvedThisTurn !== next.taxationResolvedThisTurn &&
    next.taxationResolvedThisTurn !== undefined
  ) {
    patch["taxationResolvedThisTurn"] = next.taxationResolvedThisTurn;
  }
  if (JSON.stringify(prev.planets) !== JSON.stringify(next.planets)) {
    const samePlanetOrder =
      next.tier === "province" &&
      prev.planets.length > 0 &&
      prev.planets.length === next.planets.length &&
      prev.planets.every((p, idx) => p.id === next.planets[idx]!.id);
    if (samePlanetOrder) {
      const changed = next.planets.filter(
        (p, idx) => JSON.stringify(p) !== JSON.stringify(prev.planets[idx]),
      );
      if (changed.length > 0 && changed.length < next.planets.length) {
        patch["planetDeltas"] = deepCloneJson(changed);
      } else {
        patch["planets"] = deepCloneJson(next.planets);
      }
    } else {
      patch["planets"] = deepCloneJson(next.planets);
    }
  }
  if (JSON.stringify(prev.deckSummary) !== JSON.stringify(next.deckSummary)) {
    patch["deckSummary"] = next.deckSummary === null ? null : deepCloneJson(next.deckSummary);
  }
  if (JSON.stringify(prev.waitingOn) !== JSON.stringify(next.waitingOn)) {
    patch["waitingOn"] = deepCloneJson(next.waitingOn);
  }
  if (prev.hasActiveDecision !== next.hasActiveDecision) {
    patch["hasActiveDecision"] = next.hasActiveDecision;
  }
  if (prev.activeDecisionKind !== next.activeDecisionKind && next.activeDecisionKind !== undefined) {
    patch["activeDecisionKind"] = next.activeDecisionKind;
  }
  if (
    prev.activeDecisionOrdinal !== next.activeDecisionOrdinal &&
    next.activeDecisionOrdinal !== undefined
  ) {
    patch["activeDecisionOrdinal"] = next.activeDecisionOrdinal;
  }
  if (JSON.stringify(prev.hq) !== JSON.stringify(next.hq)) {
    patch["hq"] = deepCloneJson(next.hq);
  }
  if (JSON.stringify(prev.terminalOutcome) !== JSON.stringify(next.terminalOutcome)) {
    patch["terminalOutcome"] =
      next.terminalOutcome === null ? null : deepCloneJson(next.terminalOutcome);
  }
  if (next.orbits !== undefined && JSON.stringify(prev.orbits) !== JSON.stringify(next.orbits)) {
    patch["orbits"] = deepCloneJson(next.orbits);
  }
  if (
    next.driftStacks !== undefined &&
    JSON.stringify(prev.driftStacks) !== JSON.stringify(next.driftStacks)
  ) {
    patch["driftStacks"] = deepCloneJson(next.driftStacks);
  }
  if (
    next.sovereigns !== undefined &&
    JSON.stringify(prev.sovereigns) !== JSON.stringify(next.sovereigns)
  ) {
    patch["sovereigns"] = deepCloneJson(next.sovereigns);
  }
  if (
    next.economy !== undefined &&
    JSON.stringify(prev.economy) !== JSON.stringify(next.economy)
  ) {
    patch["economy"] = deepCloneJson(next.economy);
  }
  if (
    next.withheldUnits !== undefined &&
    JSON.stringify(prev.withheldUnits) !== JSON.stringify(next.withheldUnits)
  ) {
    patch["withheldUnits"] = deepCloneJson(next.withheldUnits);
  }
  if (
    next.searchContinuation !== undefined &&
    JSON.stringify(prev.searchContinuation) !== JSON.stringify(next.searchContinuation)
  ) {
    patch["searchContinuation"] =
      next.searchContinuation === null ? null : deepCloneJson(next.searchContinuation);
  }
  if (next.missionSelectionContinuation === undefined) {
    if (prev.missionSelectionContinuation !== undefined) {
      patch["omitMissionSelectionContinuation"] = true;
    }
  } else if (
    JSON.stringify(prev.missionSelectionContinuation) !==
      JSON.stringify(next.missionSelectionContinuation)
  ) {
    patch["missionSelectionContinuation"] =
      next.missionSelectionContinuation === null
        ? null
        : deepCloneJson(next.missionSelectionContinuation);
  }
  if (
    next.operativeCombatContinuation !== undefined &&
    JSON.stringify(prev.operativeCombatContinuation) !==
      JSON.stringify(next.operativeCombatContinuation)
  ) {
    patch["operativeCombatContinuation"] =
      next.operativeCombatContinuation === null
        ? null
        : deepCloneJson(next.operativeCombatContinuation);
  }
  if (
    next.retiredSubstituteCountByRole !== undefined &&
    JSON.stringify(prev.retiredSubstituteCountByRole) !==
      JSON.stringify(next.retiredSubstituteCountByRole)
  ) {
    patch["retiredSubstituteCountByRole"] = deepCloneJson(next.retiredSubstituteCountByRole);
  }
  if (
    next.publicEliminatedUnitCountsByTemplate !== undefined &&
    JSON.stringify(prev.publicEliminatedUnitCountsByTemplate) !==
      JSON.stringify(next.publicEliminatedUnitCountsByTemplate)
  ) {
    patch["publicEliminatedUnitCountsByTemplate"] = deepCloneJson(
      next.publicEliminatedUnitCountsByTemplate,
    );
  }
  if (
    next.publicScheduledReinforcementsDeliveredByTemplate !== undefined &&
    JSON.stringify(prev.publicScheduledReinforcementsDeliveredByTemplate) !==
      JSON.stringify(next.publicScheduledReinforcementsDeliveredByTemplate)
  ) {
    patch["publicScheduledReinforcementsDeliveredByTemplate"] = deepCloneJson(
      next.publicScheduledReinforcementsDeliveredByTemplate,
    );
  }
  if (
    next.publicEliminatedUnitCountsByAffinity !== undefined &&
    JSON.stringify(prev.publicEliminatedUnitCountsByAffinity) !==
      JSON.stringify(next.publicEliminatedUnitCountsByAffinity)
  ) {
    patch["publicEliminatedUnitCountsByAffinity"] = deepCloneJson(
      next.publicEliminatedUnitCountsByAffinity,
    );
  }
  if (
    next.publicScheduledReinforcementsDeliveredByAffinity !== undefined &&
    JSON.stringify(prev.publicScheduledReinforcementsDeliveredByAffinity) !==
      JSON.stringify(next.publicScheduledReinforcementsDeliveredByAffinity)
  ) {
    patch["publicScheduledReinforcementsDeliveredByAffinity"] = deepCloneJson(
      next.publicScheduledReinforcementsDeliveredByAffinity,
    );
  }
  if (
    next.disclosedPossessionsByRole !== undefined &&
    JSON.stringify(prev.disclosedPossessionsByRole) !==
      JSON.stringify(next.disclosedPossessionsByRole)
  ) {
    patch["disclosedPossessionsByRole"] = deepCloneJson(next.disclosedPossessionsByRole);
  }
  if (
    next.inoperativePossessionIds !== undefined &&
    JSON.stringify(prev.inoperativePossessionIds) !==
      JSON.stringify(next.inoperativePossessionIds)
  ) {
    patch["inoperativePossessionIds"] = [...next.inoperativePossessionIds];
  }
  if (
    next.oncePerGameCreaturesUsed !== undefined &&
    JSON.stringify(prev.oncePerGameCreaturesUsed) !==
      JSON.stringify(next.oncePerGameCreaturesUsed)
  ) {
    patch["oncePerGameCreaturesUsed"] = [...next.oncePerGameCreaturesUsed];
  }
  if (
    next.archivedHqFacts !== undefined &&
    JSON.stringify(prev.archivedHqFacts) !== JSON.stringify(next.archivedHqFacts)
  ) {
    patch["archivedHqFacts"] = deepCloneJson(next.archivedHqFacts);
  }
  if (
    next.replayFloorObsSeq !== undefined &&
    prev.replayFloorObsSeq !== next.replayFloorObsSeq
  ) {
    patch["replayFloorObsSeq"] = next.replayFloorObsSeq;
  }
  if (
    next.ownerUnplacedOrOffMapFixedCounts !== undefined &&
    JSON.stringify(prev.ownerUnplacedOrOffMapFixedCounts) !==
      JSON.stringify(next.ownerUnplacedOrOffMapFixedCounts)
  ) {
    patch["ownerUnplacedOrOffMapFixedCounts"] = deepCloneJson(
      next.ownerUnplacedOrOffMapFixedCounts,
    );
  }
  if (
    next.ownerUnplacedFixedAffinities !== undefined &&
    JSON.stringify(prev.ownerUnplacedFixedAffinities) !==
      JSON.stringify(next.ownerUnplacedFixedAffinities)
  ) {
    patch["ownerUnplacedFixedAffinities"] = deepCloneJson(next.ownerUnplacedFixedAffinities);
  }
  if (JSON.stringify(prev.pendingOffMapRoster) !== JSON.stringify(next.pendingOffMapRoster)) {
    patch["pendingOffMapRoster"] =
      next.pendingOffMapRoster === undefined ? null : deepCloneJson(next.pendingOffMapRoster);
  }
  if (
    JSON.stringify(prev.pendingOffMapEntryByRole) !== JSON.stringify(next.pendingOffMapEntryByRole)
  ) {
    patch["pendingOffMapEntryByRole"] =
      next.pendingOffMapEntryByRole === undefined
        ? null
        : deepCloneJson(next.pendingOffMapEntryByRole);
  }
  if (
    next.itemRespondOptOutsByRole !== undefined &&
    JSON.stringify(prev.itemRespondOptOutsByRole) !== JSON.stringify(next.itemRespondOptOutsByRole)
  ) {
    patch["itemRespondOptOutsByRole"] = deepCloneJson(next.itemRespondOptOutsByRole);
  }
  if (
    next.searchersConsumedThisPhase !== undefined &&
    JSON.stringify(prev.searchersConsumedThisPhase) !== JSON.stringify(next.searchersConsumedThisPhase)
  ) {
    patch["searchersConsumedThisPhase"] = [...next.searchersConsumedThisPhase];
  }
  if (
    next.hqSearchGroupsUsedThisPhase !== undefined &&
    JSON.stringify(prev.hqSearchGroupsUsedThisPhase) !== JSON.stringify(next.hqSearchGroupsUsedThisPhase)
  ) {
    patch["hqSearchGroupsUsedThisPhase"] = [...next.hqSearchGroupsUsedThisPhase];
  }
  if (
    next.closedHqSweepEnvironIds !== undefined &&
    JSON.stringify(prev.closedHqSweepEnvironIds) !== JSON.stringify(next.closedHqSweepEnvironIds)
  ) {
    patch["closedHqSweepEnvironIds"] = [...next.closedHqSweepEnvironIds];
  }

  return {
    seq,
    turn: next.turn,
    phase: next.phase,
    ...(causeSeq !== undefined ? { causeSeq } : {}),
    kind,
    body: { patch },
  };
}

export const MAX_DISCLOSED_POSSESSIONS_PER_ROLE = 64;

export interface DisclosedPossessionEventInput {
  readonly kind: string;
  readonly data: Readonly<Record<string, unknown>>;
}

export interface DisclosedPossessionCatalogHint {
  readonly nonRepairableById?: ReadonlyMap<PossessionId, boolean>;
  readonly catalogOrdinalById?: ReadonlyMap<PossessionId, number>;
}

function asStringId(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function asStringArray(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.length > 0);
}

function asRole(value: unknown): Role | undefined {
  return value === "insurgent" || value === "hegemony" ? value : undefined;
}

/**
 * Purely derives a viewer's `<= 64` disclosed possessions list strictly from
 * viewer-visible events (never synced from hidden `GameState`).
 * Handles acquisition, death, capture/confiscation, capture negation, single-use,
 * breakdown, repair, removal, and deck-return.
 */
export function reduceDisclosedPossessionsFromEvents(
  events: readonly DisclosedPossessionEventInput[],
  hints: DisclosedPossessionCatalogHint = {},
  initialEntries: readonly ObservedDisclosedPossessionV2[] = [],
): readonly ObservedDisclosedPossessionV2[] {
  const byId = new Map<PossessionId, ObservedDisclosedPossessionV2>();
  for (const entry of initialEntries) {
    byId.set(entry.possessionId, { ...entry });
  }
  const nonRepairableById = hints.nonRepairableById;

  const upsert = (entry: ObservedDisclosedPossessionV2): void => {
    // Re-insert so insertion order tracks recency if capping at 64.
    byId.delete(entry.possessionId);
    byId.set(entry.possessionId, entry);
    if (byId.size > MAX_DISCLOSED_POSSESSIONS_PER_ROLE) {
      const oldest = byId.keys().next().value;
      if (oldest !== undefined) {
        byId.delete(oldest);
      }
    }
  };

  for (const evt of events) {
    const data = evt.data;
    switch (evt.kind) {
      case "possession.acquired": {
        const possessionId = asStringId(data["possessionId"]);
        if (!possessionId) break;
        const ownerId = asStringId(data["operativeId"]) ?? asStringId(data["ownerOperativeId"]);
        upsert({
          possessionId,
          disposition: "held",
          lastKnownOwnerOrCaptorId: ownerId,
          inoperative: false,
        });
        break;
      }
      case "possession.breakdown_roll": {
        const possessionId = asStringId(data["possessionId"]);
        if (!possessionId) break;
        const prev = byId.get(possessionId);
        const ownerId =
          asStringId(data["operativeId"]) ??
          asStringId(data["ownerOperativeId"]) ??
          prev?.lastKnownOwnerOrCaptorId ??
          null;
        const brokeDown = data["brokeDown"] === true;
        if (brokeDown) {
          if (data["returnedToDeck"] === true) {
            byId.delete(possessionId);
          } else if (data["removed"] === true || nonRepairableById?.get(possessionId) === true) {
            upsert({
              possessionId,
              disposition: "removed",
              lastKnownOwnerOrCaptorId: ownerId,
              inoperative: false,
            });
          } else {
            upsert({
              possessionId,
              disposition: prev?.disposition ?? "held",
              lastKnownOwnerOrCaptorId: ownerId,
              inoperative: true,
              ...(prev?.captorRole !== undefined ? { captorRole: prev.captorRole } : {}),
            });
          }
        } else {
          upsert({
            possessionId,
            disposition: prev?.disposition ?? "held",
            lastKnownOwnerOrCaptorId: ownerId,
            inoperative: false,
            ...(prev?.captorRole !== undefined ? { captorRole: prev.captorRole } : {}),
          });
        }
        break;
      }
      case "possession.used":
      case "possession.activated":
      case "possession.expended": {
        const possessionId = asStringId(data["possessionId"]);
        if (!possessionId) break;
        const prev = byId.get(possessionId);
        const ownerId =
          asStringId(data["operativeId"]) ??
          asStringId(data["ownerOperativeId"]) ??
          prev?.lastKnownOwnerOrCaptorId ??
          null;
        const removed =
          evt.kind === "possession.expended" ||
          data["expended"] === true ||
          data["removed"] === true ||
          data["singleUse"] === true;
        if (data["returnedToDeck"] === true) {
          byId.delete(possessionId);
        } else {
          upsert({
            possessionId,
            disposition: removed ? "removed" : (prev?.disposition ?? "held"),
            lastKnownOwnerOrCaptorId: ownerId,
            inoperative: removed ? false : (prev?.inoperative ?? false),
            ...(!removed && prev?.captorRole !== undefined ? { captorRole: prev.captorRole } : {}),
          });
        }
        break;
      }
      case "possession.repaired": {
        const possessionId = asStringId(data["possessionId"]) ?? asStringId(data["itemId"]);
        if (!possessionId) break;
        const prev = byId.get(possessionId);
        upsert({
          possessionId,
          disposition: "held",
          lastKnownOwnerOrCaptorId:
            asStringId(data["ownerOperativeId"]) ??
            asStringId(data["operativeId"]) ??
            prev?.lastKnownOwnerOrCaptorId ??
            null,
          inoperative: false,
        });
        break;
      }
      case "possession.lost":
      case "possession.removed":
      case "possession.destroyed": {
        const possessionId = asStringId(data["possessionId"]);
        if (!possessionId) break;
        const prev = byId.get(possessionId);
        upsert({
          possessionId,
          disposition: "removed",
          lastKnownOwnerOrCaptorId:
            asStringId(data["operativeId"]) ??
            asStringId(data["ownerOperativeId"]) ??
            prev?.lastKnownOwnerOrCaptorId ??
            null,
          inoperative: false,
        });
        break;
      }
      case "possession.returned_to_deck": {
        const possessionId = asStringId(data["possessionId"]);
        if (possessionId) {
          byId.delete(possessionId);
        }
        break;
      }
      case "possession.confiscated": {
        const possessionId = asStringId(data["possessionId"]);
        if (!possessionId) break;
        const prev = byId.get(possessionId);
        const captorRole = asRole(data["captorRole"]);
        upsert({
          possessionId,
          disposition: "confiscated",
          lastKnownOwnerOrCaptorId:
            asStringId(data["captorId"]) ??
            asStringId(data["operativeId"]) ??
            prev?.lastKnownOwnerOrCaptorId ??
            null,
          inoperative: prev?.inoperative ?? false,
          ...(captorRole !== undefined ? { captorRole } : {}),
        });
        break;
      }
      case "possession.capture_negated":
      case "possession.returned_from_confiscation":
      case "opcombat.captures_negated":
      case "opcombat.round_resolved": {
        const returnedIds = [
          ...asStringArray(data["returnedPossessionIds"]),
          ...asStringArray(data["negatedPossessionIds"]),
        ];
        const ownerFallback = asStringId(data["operativeId"]) ?? asStringId(data["captiveId"]);
        for (const possessionId of returnedIds) {
          const prev = byId.get(possessionId);
          upsert({
            possessionId,
            disposition: "held",
            lastKnownOwnerOrCaptorId: ownerFallback ?? prev?.lastKnownOwnerOrCaptorId ?? null,
            inoperative: prev?.inoperative ?? false,
          });
        }
        if (
          data["capturesNegated"] === true &&
          data["confiscatedByCaptive"] !== null &&
          typeof data["confiscatedByCaptive"] === "object" &&
          !Array.isArray(data["confiscatedByCaptive"])
        ) {
          for (const [captiveId, ids] of Object.entries(
            data["confiscatedByCaptive"] as Record<string, unknown>,
          )) {
            for (const possessionId of asStringArray(ids)) {
              const prev = byId.get(possessionId);
              upsert({
                possessionId,
                disposition: "held",
                lastKnownOwnerOrCaptorId: captiveId,
                inoperative: prev?.inoperative ?? false,
              });
            }
          }
        }
        break;
      }
      case "operative.captured":
      case "operative.eliminated":
      case "operative.killed": {
        const opId = asStringId(data["operativeId"]);
        const captorId = asStringId(data["captorId"]) ?? opId;
        const captorRole = asRole(data["captorRole"]);
        for (const possessionId of asStringArray(data["confiscatedPossessionIds"])) {
          const prev = byId.get(possessionId);
          upsert({
            possessionId,
            disposition: "confiscated",
            lastKnownOwnerOrCaptorId: captorId,
            inoperative: prev?.inoperative ?? false,
            ...(captorRole !== undefined ? { captorRole } : {}),
          });
        }
        for (const possessionId of [
          ...asStringArray(data["lostPossessionIds"]),
          ...asStringArray(data["removedPossessionIds"]),
        ]) {
          const prev = byId.get(possessionId);
          upsert({
            possessionId,
            disposition: "removed",
            lastKnownOwnerOrCaptorId: opId ?? prev?.lastKnownOwnerOrCaptorId ?? null,
            inoperative: false,
          });
        }
        for (const possessionId of asStringArray(data["returnedToDeckPossessionIds"])) {
          byId.delete(possessionId);
        }
        break;
      }
      default:
        break;
    }
  }

  const entries = [...byId.values()];
  if (hints.catalogOrdinalById !== undefined) {
    const order = hints.catalogOrdinalById;
    entries.sort(
      (a, b) =>
        (order.get(a.possessionId) ?? Number.MAX_SAFE_INTEGER) -
        (order.get(b.possessionId) ?? Number.MAX_SAFE_INTEGER),
    );
  }
  return entries;
}
