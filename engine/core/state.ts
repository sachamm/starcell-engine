import type { RecordedAction } from "./actions.js";
import type { StatKey } from "./campaign.js";
import type { DecisionWindow, PendingDecision } from "./decisions.js";
import type { DomainEvent, LastKnownSnapshot, RevealGrant } from "./events.js";
import type { GameOutcome, ResolutionFrame } from "./frames.js";
import type {
  CardId,
  CombatMode,
  CreatureId,
  EntityId,
  EnvironId,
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
import type { SeededRngState } from "./rng.js";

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

export type StarSystemPhase =
  | "setup"
  | "turn_start_heal"
  | "movement"
  | "reaction"
  | "military_combat"
  | "search"
  | "mission"
  | "turn_end_heal"
  | "interphase"
  | "game_over";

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
  readonly id: UnitId;
  readonly templateId: UnitTemplateId;
  readonly role: Role;
  readonly environId: EnvironId | null;
  readonly status: "on_map" | "withheld" | "in_transit" | "eliminated" | "pool";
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
  readonly id: TransportId;
  readonly role: Role;
  readonly zone: "deck" | "on_map" | "in_transit" | "removed";
  readonly environId: EnvironId | null;
  readonly ownerOperativeId: OperativeId | null;
  readonly damaged: boolean;
  readonly movedThisSegment: boolean;
}

export interface MissionGroupState {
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
  readonly nextPromptSeq: number;
  readonly nextEventSeq: number;
  readonly nextFrameSeq: number;
  readonly nextGrantSeq: number;
  readonly nextEntitySeq: number;
}

export interface StarSystemBoardState {
  readonly activeTurnPhase: StarSystemPhase;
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
  readonly rng: SeededRngState;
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
