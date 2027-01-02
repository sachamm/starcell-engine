import type { PrivateEntitySubKind } from "./allocators.js";
import type { RecordedAction } from "./actions.js";
import type { StatKey } from "./campaign.js";
import type { DecisionWindow, PendingDecision } from "./decisions.js";
import type { DomainEvent, LastKnownSnapshot, RevealGrant } from "./events.js";
import type { GameOutcome, MissionLocation, ResolutionFrame } from "./frames.js";
import type {
  CardId,
  CombatMode,
  CreatureId,
  EntityId,
  EnvironId,
  EnvironType,
  MissionId,
  SystemId,
  LoyaltyLevel,
  MissionCode,
  OperativeId,
  PdbLevel,
  PdbStatus,
  PlanetControlState,
  PlanetId,
  PossessionId,
  Role,
  StackLane,
  TransportId,
  UnitId,
  UnitTemplateId,
} from "./ids.js";
import type { GameRngState } from "./rng-adapter.js";

export interface SecretBaseState {
  readonly locationId: string | null;
  readonly revealed: boolean;
}

export interface DeckZonesState {
  readonly drawPile: readonly CardId[];
  readonly discardPile: readonly CardId[];
  readonly resolving: readonly CardId[];
  readonly reservedBonusBatches: Readonly<Record<string, readonly CardId[]>>;
}

import type { ProvincePhase, StarSystemPhase } from "./phases.js";
export type { StarSystemPhase, ProvincePhase, GalacticPhase } from "./phases.js";

export interface PlanetState {
  readonly id: PlanetId;
  readonly controlState: PlanetControlState;
  readonly loyalty: LoyaltyLevel;
  readonly coupMarker: boolean;
  readonly pdbLevel: PdbLevel;
  readonly pdbStatus: PdbStatus;
  readonly popularSurgeEnvironId: EnvironId | null;
  readonly environIds: readonly EnvironId[];
}

export interface EnvironMissionFlags {
  readonly blockEnemySearch: boolean;
  readonly blockCreatures: boolean;
  readonly blockBonusDraws: boolean;
  readonly extraBonusDraws: number;
  readonly usedFirstIgnoreEventTagsByGroup: Readonly<Record<EntityId, readonly string[]>>;
}

export interface EnvironState {
  readonly id: EnvironId;
  readonly planetId: PlanetId;
  readonly hasInsurgentCamp: boolean;
  readonly campUsableTurn: number | null;
  readonly reactionEligible: boolean;
  readonly reactionUsed: boolean;
  readonly searchedThisTurn?: boolean;
  readonly missionPhaseFlags: EnvironMissionFlags;
}

export interface UnitState {
  readonly creationOrdinal?: number;
  readonly planetId?: PlanetId | null;
  readonly driftSystemId?: SystemId | null;
  readonly orbitalStackKind?: "unintercepted" | "interception" | null;
  readonly environAffinity?: EnvironType;
  readonly carrierUnitId?: UnitId | null;
  readonly id: UnitId;
  readonly templateId: UnitTemplateId;
  readonly role: Role;
  readonly environId: EnvironId | null;
  readonly status:
    | "on_map" | "withheld" | "in_transit" | "eliminated" | "pool"
    | "in_orbit" | "in_drift" | "loaded_cargo" | "off_map_reserve";
  readonly originEnvironId: EnvironId | null;
  readonly movedThisSegment: boolean;
  readonly reactedThisSegment: boolean;
  readonly revealed: boolean;
}

export interface ActiveStatModifier {
  readonly id: EntityId;
  readonly sourceId: EntityId;
  readonly stat: StatKey;
  readonly delta: number;
  readonly duration: "passive" | "combat_round" | "combat" | "phase" | "until_next_same_segment";
  readonly expiresAtTurn?: number;
  readonly expiresAtPhase?: string;
  readonly combatSide?: "attacker" | "defender" | "any";
  readonly combatModeFilter?: CombatMode | "any";
  readonly searcherKinds?: readonly ("military" | "operative")[];
  readonly missionCodeFilter?: readonly MissionCode[];
  readonly appliesTo: "owner" | "owner_force";
  readonly stage?: "before_firefight_multiplier";
  readonly includeBoostableTraits?: boolean;
}

export interface OperativeState {
  readonly characterDefId?: EntityId;
  readonly isSubstitute?: boolean;
  readonly currentMilitaryUnitId?: UnitId | null;
  readonly creationOrdinal?: number;
  readonly planetId?: PlanetId | null;
  readonly driftSystemId?: SystemId | null;
  readonly orbitalStackKind?: "unintercepted" | "interception" | null;
  readonly id: OperativeId;
  readonly role: Role;
  readonly environId: EnvironId | null;
  readonly lane: StackLane | "prisoner" | "in_transit" | "eliminated" | "reserve";
  readonly wounds: number;
  readonly detected: boolean;
  readonly actedThisTurn: boolean;
  readonly disabledThisPhase: boolean;
  readonly movedThisSegment: boolean;
  readonly guardedById: EntityId | null;
  readonly transportId: TransportId | null;
  readonly activeModifiers: readonly ActiveStatModifier[];
}

export interface PossessionState {
  readonly id: PossessionId;
  readonly zone: "deck" | "owned" | "removed" | "confiscated";
  readonly ownerOperativeId: OperativeId | null;
  readonly confiscatedByRole: Role | null;
  readonly usedThisPhaseCount: Readonly<Record<string, number>>;
  readonly declaredInContext: string | null;
}

export interface TransportState {
  readonly currentMilitaryUnitId?: UnitId | null;
  readonly pendingNonRepairableReturnAtCheckpoint?: boolean;
  readonly nonRepairable?: boolean;
  readonly creationOrdinal?: number;
  readonly planetId?: PlanetId | null;
  readonly driftSystemId?: SystemId | null;
  readonly orbitalStackKind?: "unintercepted" | "interception" | null;
  readonly id: TransportId;
  readonly role: Role;
  readonly zone: "deck" | "on_map" | "in_transit" | "removed" | "in_orbit" | "in_drift";
  readonly environId: EnvironId | null;
  readonly ownerOperativeId: OperativeId | null;
  readonly damaged: boolean;
  readonly movedThisSegment: boolean;
}

export interface MissionGroupState {
  readonly creationOrdinal?: number;
  readonly missionDefId?: MissionId;
  readonly location?: MissionLocation;
  readonly id: EntityId;
  readonly role: Role;
  readonly environId: EnvironId;
  readonly missionCode: MissionCode;
  readonly memberIds: readonly OperativeId[];
  readonly isCamp: boolean;
  readonly targetOperativeId: OperativeId | null;
  readonly declaredPossessionIds: readonly PossessionId[];
  readonly accumulatedLetters: number;
  readonly bonusDrawDelta?: number;
  readonly banked: boolean;
  readonly aborted: boolean;
  readonly searchedThisPhase: boolean;
  readonly completed: boolean;
}

export interface QueuedReinforcement {
  readonly id: EntityId;
  readonly role: Role;
  readonly unitTemplateId: UnitTemplateId;
  readonly count: number;
  readonly alternateIfPdbRepairedUnitTemplateId?: UnitTemplateId;
  readonly source: "turn" | "rebellion";
}

export interface SequenceAllocators {
  readonly nextPrivateEntitySeqByRole?: Readonly<Record<Role, Readonly<Record<PrivateEntitySubKind, number>>>>;
  readonly nextPrivateFrameSeqByRole?: Readonly<Record<Role, number>>;
  readonly nextPromptSeq: number;
  readonly nextEventSeq: number;
  readonly nextFrameSeq: number;
  readonly nextGrantSeq: number;
  readonly nextEntitySeq: number;
}

/** Structural clock shared with the Province rules without importing a rules module. */
export interface ProvinceStateSlice {
  readonly hq?: import("./projection/province.js").ProvinceProjectionInput["hq"];
  readonly economy?: {
    readonly poolRemainingByTemplate?: Readonly<Record<string, number>>;
    readonly pendingPurchases?: readonly unknown[];
    readonly dueReinforcements?: readonly unknown[];
    readonly deferredReinforcements?: readonly unknown[];
    readonly forcePointsByRole?: Readonly<Record<Role, number>>;
  };
  readonly sovereigns?: Readonly<Record<string, { readonly currentMilitaryUnitId?: string | null; readonly orbitalStackKind?: string | null }>>;
  readonly orbits?: Readonly<Record<string, unknown>>;
  readonly driftStacks?: Readonly<Record<string, unknown>>;
  readonly cargoByCarrier?: Readonly<Record<string, unknown>>;
  readonly pendingDominoQueue?: readonly unknown[];
  readonly pendingOffMapEntryByRole?: Partial<Record<Role, unknown>>;
  readonly openFleetBattleFoughtPlanetIds?: readonly PlanetId[];
  readonly preMoveLedger?: Readonly<Record<string, unknown>>;
  readonly blockingLedgerByPlanet?: Readonly<Record<string, unknown>>;
  readonly driftRecoveryEligibleStackIds?: readonly string[];
  readonly resolvingMissionEnvironId?: string | null;
  readonly intelMissionVpByRole?: Partial<Record<Role, number>>;
  readonly clock: {
    readonly gameTurn: number;
    readonly strategicStage: "setup" | "reinforcements" | "player_turn" | "control_checkpoint" | "game_over";
    readonly playerTurnOrdinal: number;
    readonly turnSlot: 1 | 2;
    readonly activeRole: Role;
    readonly phase: ProvincePhase;
    readonly segment: string;
    readonly interruptStack: readonly string[];
  };
}

type UnitCountsByRole<T> = Readonly<Record<Role, Readonly<Record<UnitTemplateId, T>>>>;
type AffinityCounts = Readonly<Partial<Record<EnvironType, number>>>;

export interface StarSystemBoardState {
  readonly activeTurnPhase: StarSystemPhase | ProvincePhase;
  readonly province?: ProvinceStateSlice;
  readonly hqSearchGroupsUsedThisPhase?: readonly string[];
  readonly searchersConsumedThisPhase?: readonly OperativeId[];
  readonly closedOrdinarySearchEnvironIds?: readonly EnvironId[];
  readonly closedHqSweepEnvironIds?: readonly EnvironId[];
  readonly startOfTurnMilitaryUnitIdsByActor?: Readonly<Record<EntityId, readonly UnitId[]>>;
  readonly movedWithMilitaryThisOperationsPhaseIds?: readonly EntityId[];
  readonly pendingOffMapRoster?: Readonly<Record<Role, {
    readonly operativeIds: readonly OperativeId[];
    readonly transportIds: readonly TransportId[];
  }>>;
  readonly publicEliminatedUnitCountsByTemplate?: UnitCountsByRole<number>;
  readonly publicScheduledReinforcementsDeliveredByTemplate?: UnitCountsByRole<number>;
  readonly publicEliminatedUnitCountsByAffinity?: UnitCountsByRole<AffinityCounts>;
  readonly publicScheduledReinforcementsDeliveredByAffinity?: UnitCountsByRole<AffinityCounts>;
  readonly retiredSubstituteCountByRole?: Readonly<Record<Role, number>>;
  readonly disclosedPossessionsByRole?: Readonly<Record<Role, readonly {
    readonly possessionId: PossessionId;
    readonly disposition: "held" | "removed" | "confiscated";
    readonly lastKnownOwnerOrCaptorId: OperativeId | null;
    readonly inoperative: boolean;
    readonly captorRole?: Role;
  }[]>>;
  /** Retain the entry order through each flight's separate detection window. */
  readonly sharedLandingEnvironId?: EnvironId;
  readonly turnLimit: number;
  readonly planets: Readonly<Record<PlanetId, PlanetState>>;
  readonly environs: Readonly<Record<EnvironId, EnvironState>>;
  readonly units: Readonly<Record<UnitId, UnitState>>;
  readonly operatives: Readonly<Record<OperativeId, OperativeState>>;
  readonly possessions: Readonly<Record<PossessionId, PossessionState>>;
  readonly transports: Readonly<Record<TransportId, TransportState>>;
  readonly missionGroups: Readonly<Record<EntityId, MissionGroupState>>;
  readonly intelObjective: Readonly<Record<Role, boolean>>;
  readonly startingOperativeCountByRole: Readonly<Record<Role, number>>;
  readonly resourcesByRole?: Readonly<Record<Role, number>>;
  readonly forcePointsByRole?: Readonly<Record<Role, number>>;
  readonly activatedSovereignIds?: readonly EntityId[];
  readonly queuedReinforcements: readonly QueuedReinforcement[];
  readonly oncePerGameCreaturesUsed: readonly CreatureId[];
  readonly itemRespondOptOutsByRole: Readonly<Record<Role, readonly string[]>>;
  readonly attemptedCampSweepEnvironIds?: readonly EnvironId[];
  readonly outcome: GameOutcome | null;
  readonly allocators: SequenceAllocators;
}

/**
 * Authoritative host-only state.
 * Must NEVER be imported by or passed directly to UI or PlayerAgent implementations.
 */
export interface GameState {
  readonly campaignId: string;
  readonly scenarioId: string;
  readonly revision: number;
  readonly turn: number;
  readonly phase: string;
  readonly rng: GameRngState;
  readonly pendingDecisions: readonly PendingDecision[];
  readonly secretBase: SecretBaseState;
  readonly actionLog: readonly RecordedAction[];
  // Phase 1 authoritative extensions (populated by WS-2 scheduler & WS-3 setup)
  readonly board?: StarSystemBoardState;
  readonly viewRevisions?: Readonly<Record<Role, number>>;
  readonly activeTurnRole?: Role;
  readonly frameStack?: readonly ResolutionFrame[];
  readonly activeDecisionWindow?: DecisionWindow | null;
  readonly events?: readonly DomainEvent[];
  readonly eventVisibilityBySeq?: Readonly<Record<number, Readonly<Record<Role, readonly EntityId[]>>>>;
  readonly revealGrants?: readonly RevealGrant[];
  readonly lastKnownByRole?: Readonly<Record<Role, readonly LastKnownSnapshot[]>>;
  readonly actionDeck?: DeckZonesState;
  readonly rulesFingerprint?: string;
  readonly campaignFingerprint?: string;
}
