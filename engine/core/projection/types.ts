import type { CombatStatModifier } from "../operative-stats.js";
import type { PendingDecision, VisiblePrompt } from "../decisions.js";
import type { LastKnownSnapshot } from "../events.js";
import type {
  ActualController,
  EntityId,
  EnvironType,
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
} from "../ids.js";
import type { UndoStatus } from "../undo.js";

export interface ObservedRevealedUnit {
  readonly kind: "revealed_unit";
  readonly revealedThroughHyperjumpTransitId?: EntityId;
  readonly revealedThroughSearchScopeId?: EntityId;
  readonly revealedThroughCombatScopeId?: EntityId;
  readonly environAffinity?: EnvironType;
  readonly spaceCombat?: number;
  readonly status?: "on_map" | "in_orbit" | "in_drift" | "loaded_cargo";
  readonly loadedGroundUnitIds?: readonly UnitId[];
  readonly creationRank?: number;
  readonly revealedThroughTurn?: number;
  readonly unitId: UnitId;
  readonly templateId: UnitTemplateId;
  readonly role: Role;
  readonly environCombat: number;
  readonly mobile: boolean;
}

export interface ObservedConcealedStack {
  readonly kind: "concealed_stack";
  readonly environId: EnvironId;
  readonly role: Role;
  readonly count: number;
  readonly cargoGroups?: readonly {
    readonly carrierHandle: string;
    readonly cargoUnitIds: readonly UnitId[];
  }[];
}

export type ObservedMilitaryEntry = ObservedRevealedUnit | ObservedConcealedStack;

export interface ObservedOperative {
  readonly characterDefId?: EntityId;
  readonly isSubstitute?: boolean;
  readonly transportPendingNonRepairableReturnAtCheckpoint?: boolean;
  readonly possessionModeUsesThisPhase?: Readonly<Record<PossessionId, Readonly<Record<string, number>>>>;
  readonly id: OperativeId;
  readonly role: Role;
  readonly environId: EnvironId | null;
  readonly lane: StackLane | "prisoner" | "in_transit" | "eliminated" | "reserve";
  readonly wounds: number;
  readonly detected: boolean;
  readonly actedThisTurn: boolean;
  readonly disabledThisPhase: boolean;
  /** Owner only. Omitted when the viewer cannot determine effective stats. */
  readonly statModifiers?: readonly (CombatStatModifier & {
    /** Null excludes an owned source. Older projections may omit this information. */
    readonly ownedPossessionId?: PossessionId | null;
    /** Lifetime of a temporary modifier. Omitted or `passive` modifiers never expire. */
    readonly duration?: "passive" | "combat_round" | "combat" | "phase" | "until_next_same_segment";
    readonly expiresAtTurn?: number;
    readonly missionCodeFilter?: readonly MissionCode[];
    readonly searcherKinds?: readonly ("military" | "operative")[];
    readonly includeBoostableTraits?: boolean;
    readonly appliesTo?: "owner" | "owner_force";
    readonly expiresAtPhase?: string;
  })[];
  readonly ownedPossessionIds: readonly PossessionId[] | null;
  readonly possessionCount: number | null;
  readonly transportId: TransportId | null;
  readonly transportDamaged?: boolean;
  readonly guardedById: EntityId | null;
}

export interface ObservedMissionGroup {
  readonly missionDefId?: EntityId;
  readonly sovereignIds?: readonly EntityId[];
  readonly creationRank?: number;
  readonly searchedThisPhase?: boolean;
  readonly targetOperativeId?: OperativeId;
  readonly id: EntityId;
  readonly role: Role;
  readonly environId: EnvironId;
  readonly missionCode: MissionCode;
  readonly memberIds: readonly OperativeId[];
  readonly declaredPossessionIds?: readonly string[];
  readonly isCamp: boolean;
  readonly accumulatedLetters: number;
  readonly bonusDrawDelta?: number;
  readonly aborted: boolean;
}

export interface ObservedEnviron {
  readonly id: EnvironId;
  readonly planetId: PlanetId;
  readonly military: readonly ObservedMilitaryEntry[];
  readonly operatives: readonly ObservedOperative[];
  readonly missionGroups: readonly ObservedMissionGroup[];
  readonly hasInsurgentCamp: boolean;
  readonly campUsableTurn?: number;
  readonly reactionStatus: "available" | "used" | "not_eligible";
}

export interface ObservedPlanet {
  readonly id: PlanetId;
  readonly controlState: PlanetControlState;
  readonly actualController: ActualController;
  readonly loyalty: LoyaltyLevel | null;
  readonly coupMarker: boolean;
  readonly pdbLevel: PdbLevel;
  readonly pdbStatus: PdbStatus;
  readonly popularSurgeEnvironId: EnvironId | null;
  readonly environs: readonly ObservedEnviron[];
  readonly orbitMilitary?: readonly ObservedMilitaryEntry[];
}

export interface ObservedDeckSummary {
  readonly drawPileCount: number;
  readonly discardPileCount: number;
  readonly resolvingCount: number;
  readonly reservedBonusCount: number;
}

export interface ObservedTurnContext {
  readonly turn: number;
  readonly turnLimit: number;
  readonly activeTurnRole: Role;
  readonly phase: string;
  readonly intelObjective: Readonly<Record<Role, boolean>>;
}

export interface ObservedTerminalOutcome {
  readonly winningPredicateId?: EntityId;
  readonly endedAtPhase?: import("../phases.js").ProvincePhase;
  readonly endedAtTurn?: number;
  readonly endedAtTurnSlot?: 1 | 2;
  readonly endedAtActiveTurnRole?: Role;
  readonly terminalCapturedCountsByRole?: Readonly<Record<Role, number>>;
  readonly terminalScoreContributions?: {
    readonly worlds: number;
    readonly captives: number;
    readonly losses: number;
    readonly intelligence: number;
  };
  readonly winner: Role | null;
  readonly reason: string;
  readonly finalVp: Readonly<Record<Role, number>>;
}

/**
 * Role-filtered projection safe to send to a human UI or AI PlayerAgent.
 * Never includes host RNG internals, authoritative revision, or unrevealed opponent secrets.
 */
export interface ObservedState {
  readonly viewerRole: Role;
  readonly campaignId: string;
  readonly scenarioId: string;
  /**
   * Role-scoped view revision (or baseline revision during WS-0/Phase 0 transition).
   * WS-2 populates `viewRevision` strictly per role and retires `actionCount`.
   */
  readonly revision: number;
  readonly viewRevision?: number;
  readonly turn: number;
  readonly phase: string;
  readonly pendingDecisions: readonly PendingDecision[];
  readonly visiblePrompts?: readonly VisiblePrompt[];
  readonly knownSecretBaseLocationId: string | null;
  readonly secretBaseRevealed: boolean;
  readonly actionCount: number;
  readonly turnContext?: ObservedTurnContext;
  readonly planets?: readonly ObservedPlanet[];
  readonly eliminatedOperativeCountsByRole?: Readonly<Record<Role, number>>;
  readonly deckSummary?: ObservedDeckSummary;
  readonly lastKnown?: readonly LastKnownSnapshot[];
  readonly undoStatus?: UndoStatus;
  readonly eventCursor?: number;
  readonly terminalOutcome?: ObservedTerminalOutcome;
}
