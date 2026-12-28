import type { DecisionWindow } from "./decisions.js";
import type {
  CardId,
  CombatMode,
  CombatObjective,
  EntityId,
  EnvironId,
  GrantId,
  MissionCode,
  OperativeId,
  PdbLevel,
  PlanetId,
  PossessionId,
  Role,
  TransportId,
  UnitId,
} from "./ids.js";

export const ALL_FRAME_KINDS = [
  "movement",
  "detection",
  "defense_fire",
  "reaction",
  "military_combat",
  "loss_allocation",
  "search",
  "operative_combat",
  "mission_environ",
  "mission_card",
  "mission_group_resolution",
  "bonus_draw_batch",
  "rebellion_spawn",
  "rebellion_combat_sequence",
  "mission_cleanup",
  "stabilization",
] as const;

export type ResolutionFrameKind = (typeof ALL_FRAME_KINDS)[number];

export interface MovementFrame {
  readonly kind: "movement";
  readonly frameId: string;
  readonly role: Role;
  readonly originEnvironId: EnvironId | null;
  readonly destinationEnvironId: EnvironId;
  readonly cohortIds: readonly EntityId[];
  readonly passengerIds: readonly OperativeId[];
  readonly escortUnitIds: readonly UnitId[];
  readonly transportId: TransportId | null;
  readonly mode: "foot" | "transport" | "military_escort";
  readonly stage: "in_transit" | "departure_check" | "arrival_check" | "landing";
  readonly consumedMovementEntityIds: readonly EntityId[];
  readonly declaredItemIds?: readonly PossessionId[];
}

export interface DetectionFrame {
  readonly kind: "detection";
  readonly frameId: string;
  readonly role: Role;
  readonly leg: "departure" | "arrival" | "intra_planet";
  readonly planetId: PlanetId;
  readonly baseLevel: PdbLevel;
  readonly transportId: TransportId;
  readonly pilotId: OperativeId;
  readonly declaredItemIds: readonly PossessionId[];
  readonly outcome: "U" | "D" | "Dd" | "E" | null;
  readonly accumulatedDamage: number;
  readonly survivorIds: readonly OperativeId[];
}

export interface DefenseFireFrame {
  readonly kind: "defense_fire";
  readonly frameId: string;
  readonly attackerRole: Role;
  readonly targetRole: Role;
  readonly planetId: PlanetId;
  readonly destinationEnvironId: EnvironId;
  readonly frozenCohortUnitIds: readonly UnitId[];
  readonly frozenProfile: Readonly<Record<string, unknown>>;
  readonly rolledUnitLosses: number | null;
  readonly returnBaseDamage: number | null;
  readonly destinationSurvivorsHandled: boolean;
}

export interface ReactionFrame {
  readonly kind: "reaction";
  readonly frameId: string;
  readonly reactingRole: Role;
  readonly eligibleDestinationIds: readonly EnvironId[];
  readonly consumedDestinationIds: readonly EnvironId[];
  readonly currentDestinationId: EnvironId | null;
  readonly usedMoverIds: readonly EntityId[];
  readonly reactionAllowed: false;
}

export interface MilitaryCombatFrame {
  readonly kind: "military_combat";
  readonly frameId: string;
  readonly phasingRole: Role;
  readonly remainingEnvironIds: readonly EnvironId[];
  readonly currentEnvironId: EnvironId | null;
  readonly declarationStage: "select_environ" | "phasing_declare" | "non_phasing_declare" | "name_leaders" | "resolve" | "post_elimination";
  readonly attackerRole: Role | null;
  readonly attackerLeaderId: OperativeId | null;
  readonly defenderLeaderId: OperativeId | null;
  readonly revealGrantIds: readonly GrantId[];
  readonly frozenInputs: Readonly<Record<string, unknown>> | null;
  readonly rolledLosses: { readonly attacker: number; readonly defender: number } | null;
}

/**
 * Private simultaneous military combat loss allocation (RUL-21).
 */
export interface LossAllocationFrame {
  readonly kind: "loss_allocation";
  readonly frameId: string;
  readonly context: "military_combat" | "defense_fire" | "stack_overflow";
  readonly environId: EnvironId;
  readonly eligibleUnitSnapshot: Readonly<Record<Role, readonly UnitId[]>>;
  readonly lossCeiling: Readonly<Record<Role, number>>;
  readonly maxFeasibleRemoval: Readonly<Record<Role, number>>;
  readonly simultaneousSelections: Partial<Record<Role, readonly UnitId[]>>;
  readonly applied: boolean;
}

export interface SearchFrame {
  readonly kind: "search";
  readonly frameId: string;
  readonly searchingRole: Role;
  readonly targetEnvironId: EnvironId;
  readonly targetGroupId: EntityId | null;
  readonly remainingSearchTypes: readonly ("military" | "operative")[];
  readonly chosenOrder: readonly ("military" | "operative")[];
  readonly detachedOperativeIds: readonly OperativeId[];
  readonly revealedMilitaryGrantIds: readonly GrantId[];
  readonly consumedSearcherIds: readonly EntityId[];
  readonly activeSearcherIds?: readonly EntityId[];
  readonly activeLeaderId?: OperativeId | null;
  readonly returnStage: "choose_order" | "run_search" | "post_combat" | "complete";
}

export interface OperativeCombatFrame {
  readonly kind: "operative_combat";
  readonly frameId: string;
  readonly source: "operatives" | "squad" | "creature" | "hostile_residents" | "security_drones";
  readonly environId: EnvironId;
  readonly attackerRole: Role | null;
  readonly defenderRole: Role;
  readonly attackerIds: readonly EntityId[];
  readonly defenderIds: readonly OperativeId[];
  readonly activeDefenderIds: readonly OperativeId[];
  readonly inactiveDefenderIds: readonly OperativeId[];
  readonly round: number;
  readonly weaponMode: CombatMode | null;
  readonly objective: CombatObjective | null;
  readonly posture: Readonly<Record<string, unknown>> | null;
  readonly modifiers: Readonly<Record<string, unknown>>;
  readonly rolls: { readonly attacker?: number; readonly defender?: number } | null;
  readonly pendingWoundAllocations: Readonly<Record<string, number>>;
  readonly combatCaptiveIds: readonly OperativeId[];
  readonly returnStage: "engage" | "posture" | "resolve_round" | "allocate_wounds" | "resolve_disabled" | "complete";
}

export interface MissionEnvironFrame {
  readonly kind: "mission_environ";
  readonly frameId: string;
  readonly phasingRole: Role;
  readonly environId: EnvironId;
  readonly remainingGroupIds: readonly EntityId[];
  readonly drawLimit: number;
  readonly drawCount: number;
  readonly stopReason: "completed_limit" | "stopped_early" | "all_groups_finished" | null;
  readonly bonusEligible: boolean;
  readonly seenEventIds: readonly EntityId[];
  readonly resolvedConflictGroups: readonly string[];
}

export interface MissionCardFrame {
  readonly kind: "mission_card";
  readonly frameId: string;
  readonly environId: EnvironId;
  readonly cardId: CardId;
  readonly eventCursor: number;
  readonly letterCursor: number;
  readonly processedTargetIds: readonly EntityId[];
  readonly pendingMultiGroupCompletionIds: readonly EntityId[];
  readonly parentSeenEventIds?: readonly EntityId[];
  readonly parentResolvedConflictGroups?: readonly string[];
  readonly frozenMatchingGroupIds?: readonly EntityId[];
  readonly chosenOptionId?: string | undefined;
}

export interface MissionGroupResolutionFrame {
  readonly kind: "mission_group_resolution";
  readonly frameId: string;
  readonly groupId: EntityId;
  readonly missionCode: MissionCode;
  readonly memberIds: readonly OperativeId[];
  readonly accumulatedLetters: number;
  readonly bankedState: "pending" | "banked" | "deferred";
  readonly aborted: boolean;
  readonly declaredPossessionIds: readonly PossessionId[];
  readonly chosenOptionId?: string | undefined;
}

export interface BonusDrawBatchFrame {
  readonly kind: "bonus_draw_batch";
  readonly frameId: string;
  readonly environId: EnvironId;
  readonly groupId: EntityId;
  readonly reservedCardIds: readonly CardId[];
  readonly resolvedLetters: number;
  readonly failureEffectStatus: "pending" | "applied" | "not_applicable";
  readonly chosenOptionId?: string | undefined;
}

export interface RebellionSpawnFrame {
  readonly kind: "rebellion_spawn";
  readonly frameId: string;
  readonly planetId: PlanetId;
  readonly remainingPlacementEnvironIds: readonly EnvironId[];
  readonly withheldUnitIds: readonly UnitId[];
  readonly placedCombatEnvironIds: readonly EnvironId[];
  readonly fpByEnviron?: Readonly<Record<EnvironId, number>>;
}

export interface RebellionCombatSequenceFrame {
  readonly kind: "rebellion_combat_sequence";
  readonly frameId: string;
  readonly planetId: PlanetId;
  readonly eligibleCombatEnvironIds: readonly EnvironId[];
  readonly completedEnvironIds: readonly EnvironId[];
}

export interface MissionCleanupFrame {
  readonly kind: "mission_cleanup";
  readonly frameId: string;
  readonly environId: EnvironId;
  readonly deferredCompletionGroupIds: readonly EntityId[];
  readonly outstandingFailureRollGroupIds: readonly EntityId[];
  readonly cardsRestored: boolean;
  readonly finalReshuffleDone: boolean;
  readonly chosenOptionId?: string | undefined;
}

export interface StabilizationFrame {
  readonly kind: "stabilization";
  readonly frameId: string;
  readonly pendingCustodyIds: readonly OperativeId[];
  readonly pendingTransportReassignments: readonly TransportId[];
  readonly pendingStackOverflowEnvironIds: readonly EnvironId[];
  readonly controlFixpointPending: boolean;
  readonly instantVictoryCheckPending: boolean;
}

export type ResolutionFrame =
  | MovementFrame
  | DetectionFrame
  | DefenseFireFrame
  | ReactionFrame
  | MilitaryCombatFrame
  | LossAllocationFrame
  | SearchFrame
  | OperativeCombatFrame
  | MissionEnvironFrame
  | MissionCardFrame
  | MissionGroupResolutionFrame
  | BonusDrawBatchFrame
  | RebellionSpawnFrame
  | RebellionCombatSequenceFrame
  | MissionCleanupFrame
  | StabilizationFrame;

export interface FrameResult {
  readonly frameId: string;
  readonly kind: ResolutionFrameKind;
  readonly status: "completed" | "cancelled";
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface GameOutcome {
  readonly winner: Role;
  readonly reason: "instant_victory" | "turn_limit_vp" | "concession";
  readonly insurgentVp: number;
  readonly vpThreshold: number;
  readonly turn: number;
}

export type EngineFaultCode =
  | "UNREGISTERED_FRAME_HANDLER"
  | "INVARIANT_VIOLATION"
  | "STATE_CORRUPTION"
  | "UNHANDLED_EXCEPTION";

export type StepResult =
  | { readonly kind: "continue"; readonly frame: ResolutionFrame }
  | { readonly kind: "push"; readonly parent: ResolutionFrame; readonly child: ResolutionFrame }
  | { readonly kind: "await"; readonly frame: ResolutionFrame; readonly decision: DecisionWindow }
  | { readonly kind: "complete"; readonly result: FrameResult }
  | { readonly kind: "terminal"; readonly outcome: GameOutcome }
  | { readonly kind: "fault"; readonly code: EngineFaultCode };
