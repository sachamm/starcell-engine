/**
 * Milestone 2B — Tier 3 Galactic domain types, 18 DecisionKinds, state contracts,
 * and action payloads (`docs/RULES_SPEC_T3.md`).
 */

import type {
  Effect,
  GalacticEventDef,
  PlanetarySecretDef,
  StatKey,
  StrategicAssignmentDef,
  UnitTemplateDef,
  VictoryConditionAstDef,
} from "../../core/campaign.js";
import type { HqMode, RulesetConfig } from "../../core/config.js";
import type {
  CombatMode,
  EntityId,
  EnvironId,
  EnvironType,
  LoyaltyLevel,
  MissionCode,
  OperativeId,
  PdbLevel,
  PdbStatus,
  PlanetControlState,
  PlanetId,
  PromptId,
  Role,
  SystemId,
  UnitId,
  UnitTemplateId,
} from "../../core/ids.js";
import type { PresentationBeat } from "../../core/presentation.js";
import type { SeededRngState } from "../../core/rng.js";
import type { AtrocityKind, TaxRateChoice } from "../queries/galactic-queries.js";
import type { RequiredPlayerChoice } from "./events.js";
import type { GraduatedEndgameTier } from "../variants/politics-and-galactic.js";

import {
  TIER3_DECISION_KINDS as GALACTIC_DECISION_KINDS,
  type Tier3DecisionKind as GalacticDecisionKind,
} from "../../core/decisions.js";
export { GALACTIC_DECISION_KINDS, type GalacticDecisionKind };

export type GalacticTurnSlot = 1 | 2 | 3 | 4;

export type GalacticSetupStage =
  | "setup_place_secrets"
  | "setup_arrange_assignments"
  | "setup_select_hq"
  | "setup_deploy_hegemony"
  | "setup_deploy_insurgent"
  | "complete";

export type GalacticStage =
  | "setup"
  | "galactic_event"
  | "resource_administration"
  | "strategic_assignment"
  | "pt1_insurgent"
  | "pt2_hegemony"
  | "mid_turn_checkpoint"
  | "pt3_insurgent"
  | "pt4_hegemony"
  | "end_of_turn_checkpoint"
  | "game_over";

export type GalacticCheckpointSubStep =
  | "relocation_recheck"
  | "control_and_cleanup"
  | "victory_evaluation"
  | "cooldown_decrement";

export type GalacticResourceAdminSubStage =
  | "taxation"
  | "upkeep"
  | "purchase"
  | "pdb_posture"
  | "done";

export interface GalacticProvinceState {
  readonly id: EntityId;
  readonly name: string;
  readonly capitalPlanetId: PlanetId;
  readonly taxScheduleSlot: number;
  readonly adjacentProvinceIds: readonly EntityId[];
  readonly capitalLost: boolean;
  readonly lastTaxedTurn: number | null;
}

export interface GalacticSystemState {
  readonly id: SystemId;
  readonly provinceId: EntityId;
  readonly hqForbidden: boolean;
  readonly planetIds: readonly PlanetId[];
}

export interface GalacticPlanetState {
  readonly id: PlanetId;
  readonly systemId: SystemId;
  readonly provinceId: EntityId;
  readonly taxValue: number;
  readonly loyalty: LoyaltyLevel;
  readonly initialLoyalty: LoyaltyLevel;
  readonly controlState: PlanetControlState;
  readonly actualController: Role | "neither";
  readonly politicalState: "active" | "destroyed";
  readonly pdbLevel: PdbLevel;
  readonly pdbStatus: PdbStatus;
  readonly pdbUpkeepCost: number;
  readonly effectivePdbLevelDelta?: number;
  readonly isProvincialCapital: boolean;
  readonly isFirstProvinceCapital: boolean;
  readonly isCentralGovernmentSeat: boolean;
  readonly isStarFaringHomeworld: boolean;
  readonly secretEligible: boolean;
  readonly suppressedUntilTurn: number | null;
  readonly popularSurgeEnvironId?: EnvironId | null;
  readonly environIds: readonly EnvironId[];
  readonly sovereign?: {
    readonly id: EntityId;
    readonly activationThreshold: number;
    readonly alignmentEligibility: readonly Role[];
    readonly activated?: boolean;
  };
}

export interface GalacticMissionPhaseFlags {
  readonly blockEnemySearch: boolean;
  readonly blockCreatures: boolean;
  readonly blockBonusDraws: boolean;
  readonly extraBonusDraws: number;
  readonly negatedMissionCodes?: readonly MissionCode[];
}

export interface GalacticEnvironState {
  readonly id: EnvironId;
  readonly planetId: PlanetId;
  readonly environType: EnvironType;
  readonly size?: number;
  readonly isHqEligible: boolean;
  readonly devastated: boolean;
  readonly suppressed: boolean;
  readonly suppressedUntilTurn?: number | null;
  readonly coupRating?: number | null;
  readonly hasCoupMarker?: boolean;
  readonly friendlyCampRoles?: readonly Role[];
  readonly missionPhaseFlags?: GalacticMissionPhaseFlags;
}

export type UnitRecruitmentCategory = "urban" | "wild" | "space" | "any";
export type UnitRecruitmentSource =
  | "hq_only"
  | "resource_track"
  | "force_points"
  | "uprising"
  | "off_map_reinforcement";

export interface GalacticUnitTemplate {
  readonly id: UnitTemplateId;
  readonly role: Role;
  readonly category?: UnitTemplateDef["category"];
  readonly resourceCost: number;
  readonly upkeepCost: number;
  readonly unpaidUpkeepBehavior: "replace_or_remove" | "remove";
  readonly replacementUnitId?: UnitTemplateId;
  readonly recruitmentCategory: UnitRecruitmentCategory;
  readonly recruitmentSources: readonly UnitRecruitmentSource[];
  readonly atrocityCapabilities: readonly AtrocityKind[];
  readonly environCombat: number;
  readonly spaceCombat: number;
  readonly mobile?: boolean;
}

export interface GalacticUnitState {
  readonly id: UnitId;
  readonly templateId: UnitTemplateId;
  readonly role: Role;
  readonly provinceId: EntityId | null;
  readonly planetId: PlanetId | null;
  readonly environId: EnvironId | null;
  readonly originEnvironId?: EnvironId | null;
  readonly status: "on_map" | "withheld" | "eliminated" | "pool";
  readonly revealed: boolean;
  readonly revealedUntilTurnEnd?: boolean;
}

export interface GalacticActiveStatModifier {
  readonly id: EntityId;
  readonly sourceId: EntityId;
  readonly stat: StatKey;
  readonly delta: number;
  readonly duration: "passive" | "combat_round" | "combat" | "phase" | "until_next_same_segment";
  readonly appliesTo: "owner" | "owner_force";
  readonly expiresAtTurn?: number;
  readonly expiresAtStage?: GalacticStage;
  readonly expiresAtPhase?: string;
  readonly combatSide?: "attacker" | "defender" | "any";
  readonly combatModeFilter?: CombatMode | "any";
  readonly searcherKinds?: readonly ("military" | "operative")[];
  readonly missionCodeFilter?: readonly MissionCode[];
  readonly stage?: "before_firefight_multiplier";
  readonly includeBoostableTraits?: boolean;
}

export interface GalacticOperativeState {
  readonly id: OperativeId;
  readonly role: Role;
  readonly planetId: PlanetId | null;
  readonly environId: EnvironId | null;
  readonly lane: "military_stack" | "mission_stack" | "prisoner" | "eliminated" | "reserve";
  readonly wounds: number;
  readonly maxEndurance: number;
  readonly intelligence: number;
  readonly navigation: number;
  readonly spaceLeadership: number;
  readonly combat?: number;
  readonly diplomacy?: number;
  readonly hiding?: number;
  readonly search?: number;
  readonly evasion?: number;
  readonly leadership?: number;
  readonly tags?: readonly string[];
  readonly detected: boolean;
  readonly disabled: boolean;
  readonly disabledUntilPhaseEnd?: boolean;
  readonly guardedByOperativeId: OperativeId | null;
  readonly questioningPrisonerId: OperativeId | null;
  readonly disturbedThisTurn: boolean;
  readonly healingConsumedThisTurn?: boolean;
  readonly suspendedQuestioningHealingPending: boolean;
  readonly activeStatModifiers?: readonly GalacticActiveStatModifier[];
}

export interface ActiveGalacticEventRecord {
  readonly eventId: EntityId;
  readonly name: string;
  readonly duration: GalacticEventDef["duration"];
  readonly drawnOnTurn: number;
  readonly targetPhase?: string;
}

export interface ActiveGalacticEventModifier {
  readonly eventId: EntityId;
  readonly targetPhase: string;
  readonly effect: Effect;
  readonly appliedOnTurn: number;
}

export interface GalacticEventDeckState {
  readonly catalog: Readonly<Record<EntityId, GalacticEventDef>>;
  readonly drawPile: readonly EntityId[];
  readonly activeEvents: readonly ActiveGalacticEventRecord[];
  readonly resolvedEventIds: readonly EntityId[];
  readonly activeEventModifiers?: readonly ActiveGalacticEventModifier[];
  readonly firedEventKeysThisStage?: readonly string[];
}

export interface StrategicAssignmentState {
  readonly catalog: Readonly<Record<EntityId, StrategicAssignmentDef>>;
  readonly queueOrder: readonly EntityId[];
  readonly nextIndex: number;
  readonly activeCardId: EntityId | null;
  readonly restrictionsLifted: boolean;
  readonly reconstructionCount: number;
  readonly insurgentPeekedCardId: EntityId | null;
  readonly emergencyMoveUsedThisTurn: boolean;
}

export interface PlacedPlanetarySecretState {
  readonly planetId: PlanetId;
  readonly secretId: EntityId;
  readonly secretType: PlanetarySecretDef["secretType"];
  readonly revealed: boolean;
  readonly inspectedByRoles: readonly Role[];
  readonly permanentlyRemoved: boolean;
  readonly removableByArchive: boolean;
  readonly rebellionResourceExempt: boolean;
  readonly oneShot: boolean;
  readonly consumed: boolean;
}

export interface HqExclusionFact {
  readonly planetId: PlanetId;
  readonly recordedAtTurn: number;
  readonly recordedAtPlayerTurnOrdinal: number;
  readonly reason: "galactic_intel_gain";
}

export interface GalacticHqState {
  readonly mode: HqMode;
  readonly locationEnvironId: EnvironId | null;
  readonly locationPlanetId: PlanetId | null;
  readonly revealed: boolean;
  readonly disclosedOnTurn: number | null;
  readonly intelGainCount: number;
  readonly excludedPlanetFacts: readonly HqExclusionFact[];
  readonly destroyed: boolean;
  readonly resourcePurchasesPermanentlyProhibited: boolean;
  /**
   * Optional hook fields for `relocatable_extension` interoperability at PT2/PT4 checkpoints.
   */
  readonly inTransitDestinationEnvironId: EnvironId | null;
  readonly inTransitDestinationPlanetId: PlanetId | null;
  readonly relocationDepartureDetected?: boolean;
  readonly cooldownRemainingPlayerTurns: number;
}

export interface AtrocityOpportunityState {
  readonly active: boolean;
  /** Seat whose mission triggered the opportunity. */
  readonly triggerRole: Role | null;
  /** Seat that may declare or decline; set by `openAtrocityOpportunity`. */
  readonly deciderRole?: Role;
  readonly planetId: PlanetId | null;
  readonly environId: EnvironId | null;
  readonly usedThisOpportunity: boolean;
}

export interface AtrocityHistoryRecord {
  readonly turn: number;
  readonly playerTurnOrdinal: number;
  readonly actorRole: Role;
  readonly atrocityKind: AtrocityKind;
  readonly planetId: PlanetId;
  readonly environId: EnvironId | null;
  readonly unitId: UnitId;
}

export interface GalacticQuestDef {
  readonly id: EntityId;
  readonly requiredFlags?: readonly string[];
  readonly setFlags?: readonly string[];
  readonly rewardResources?: number;
}

export interface GalacticPossessionState {
  readonly id: EntityId;
  readonly zone: "deck" | "owned" | "removed";
  readonly ownerOperativeId: OperativeId | null;
  readonly tags?: readonly string[];
}

export interface GalacticQuestProgressState {
  readonly completedQuestIds: readonly EntityId[];
  readonly flags: Readonly<Record<string, boolean>>;
}

export interface PendingResourceTheftState {
  readonly operativeId: OperativeId;
  readonly targetPlanetId: PlanetId;
}

export interface PendingQuestioningResolutionState {
  readonly interrogatorId: OperativeId;
  readonly prisonerId: OperativeId;
}

/** Where a pending Galactic Intelligence reward was earned, so cancellations can be scoped. */
export interface PendingIntelRewardOriginState {
  readonly operativeId: OperativeId;
  readonly environId: EnvironId;
  readonly planetId: PlanetId | null;
}

export interface SecretResolutionSelections {
  readonly optionIds: readonly string[];
  readonly unitIdGroups: readonly (readonly UnitId[])[];
  readonly operativeIdGroups: readonly (readonly OperativeId[])[];
  readonly possessionIds: readonly EntityId[];
  readonly stats: readonly StatKey[];
}

/**
 * A publicly revealed Planetary Secret whose effects still need decisions. The reveal is already
 * committed; no effect applies until every choice has been made by its own seat.
 * HOST-ONLY: `choice` may name concealed units. Clients see it through `buildGalacticPrompt`.
 */
export interface PendingSecretResolutionState {
  readonly planetId: PlanetId;
  readonly environId: EnvironId | null;
  readonly actorOperativeId: OperativeId | null;
  readonly missionGroupOperativeIds: readonly OperativeId[] | null;
  readonly designatedTargetOperativeId: OperativeId | null;
  readonly selections: SecretResolutionSelections;
  readonly choice: RequiredPlayerChoice;
}

export interface PendingOrbitalStrikeState {
  readonly actorRole: Role;
  readonly operativeId: OperativeId;
  readonly targetPlanetId: PlanetId;
  readonly targetEnvironId: EnvironId;
}

export interface PendingSpecialQuestState {
  readonly questId: EntityId;
  readonly operativeId: OperativeId;
  readonly targetPlanetId: PlanetId;
}

export interface GalacticVictoryOutcome {
  /** `"none"` is a completed match without a winner (graduated-ladder draw). */
  readonly winner: Role | "none";
  readonly reason: string;
  /** Present only when `VAR-EO-14` resolved the match on the graduated VP ladder. */
  readonly ladderTier?: GraduatedEndgameTier;
  readonly scoringRole: Role;
  readonly insurgentTerritorialVp: number;
  readonly territorialThreshold: number;
  readonly turn: number;
  readonly playerTurnOrdinal: number;
}

export interface GalacticState {
  readonly turn: number;
  readonly turnLimit: number;
  readonly turnSlot: GalacticTurnSlot;
  readonly playerTurnOrdinal: number;
  readonly activeRole: Role;
  readonly setupStage: GalacticSetupStage;
  readonly stage: GalacticStage;
  readonly subPhase: string;
  readonly resourceAdminSubStage: GalacticResourceAdminSubStage;
  readonly upkeepCompletedThisTurn: boolean;
  readonly purchaseCompletedByRole: Readonly<Record<Role, boolean>>;
  readonly pdbPostureCompletedByRole: Readonly<Record<Role, boolean>>;
  readonly ruleset: RulesetConfig;
  readonly resourceCaps: Readonly<Record<Role, number>>;
  readonly resources: Readonly<Record<Role, number>>;
  readonly provinces: Readonly<Record<EntityId, GalacticProvinceState>>;
  readonly systems: Readonly<Record<SystemId, GalacticSystemState>>;
  readonly planets: Readonly<Record<PlanetId, GalacticPlanetState>>;
  readonly environs: Readonly<Record<EnvironId, GalacticEnvironState>>;
  readonly unitTemplates: Readonly<Record<UnitTemplateId, GalacticUnitTemplate>>;
  readonly unitPool: Readonly<Record<UnitTemplateId, number>>;
  readonly units: Readonly<Record<UnitId, GalacticUnitState>>;
  readonly operatives: Readonly<Record<OperativeId, GalacticOperativeState>>;
  readonly startingOperativeCountByRole?: Readonly<Record<Role, number>>;
  readonly possessions?: Readonly<Record<EntityId, GalacticPossessionState>>;
  readonly archiveDiscoveryAuthorized?: boolean;
  readonly authorizedArchiveDiscoveryPlanetIds?: readonly PlanetId[];
  readonly galacticEvents: GalacticEventDeckState;
  readonly strategicAssignments: StrategicAssignmentState;
  readonly planetarySecretCatalog: Readonly<Record<EntityId, PlanetarySecretDef>>;
  readonly planetarySecrets: Readonly<Record<PlanetId, PlacedPlanetarySecretState>>;
  readonly hq: GalacticHqState;
  readonly atrocityOpportunity: AtrocityOpportunityState;
  readonly atrocityHistory: readonly AtrocityHistoryRecord[];
  readonly questCatalog?: Readonly<Record<EntityId, GalacticQuestDef>>;
  readonly questProgress: GalacticQuestProgressState;
  readonly intelMissionVpByRole: Readonly<Record<Role, number>>;
  readonly intelObjectiveAchievedByRole?: Readonly<Record<Role, boolean>>;
  readonly pendingArchiveTrapPlanetId: PlanetId | null;
  readonly pendingSecretResolution?: PendingSecretResolutionState | null;
  /** Planets whose secret a resolved orbital-intelligence object or trait may reveal remotely. */
  readonly authorizedOrbitalIntelPlanetIds?: readonly PlanetId[];
  readonly pendingIntelRewardRole: Role | null;
  readonly pendingIntelRewardOrigin?: PendingIntelRewardOriginState | null;
  readonly pendingResourceTheft: PendingResourceTheftState | null;
  readonly pendingQuestioningResolution: PendingQuestioningResolutionState | null;
  readonly pendingOrbitalStrike: PendingOrbitalStrikeState | null;
  readonly pendingSpecialQuest: PendingSpecialQuestState | null;
  readonly victoryConditionAst?: VictoryConditionAstDef;
  readonly populationHomeworldPlanetIds: readonly PlanetId[];
  readonly rng: SeededRngState;
  readonly outcome: GalacticVictoryOutcome | null;
  readonly checkpointLog: readonly {
    readonly turn: number;
    readonly turnSlot: GalacticTurnSlot;
    readonly subSteps: readonly GalacticCheckpointSubStep[];
  }[];
  readonly presentationBeats: readonly PresentationBeat[];
  readonly nextBeatSeq: number;
  readonly nextUnitSeq: number;
}

// --- Typed Action Payloads for all 18 Tier 3 DecisionKinds ---

export interface SetupPlaceSecretsAction {
  readonly kind: "galactic.setupPlaceSecrets";
  readonly placements: readonly { readonly planetId: PlanetId; readonly secretId: EntityId }[];
}

export interface SetupArrangeAssignmentsAction {
  readonly kind: "galactic.setupArrangeAssignments";
  readonly orderedCardIds: readonly EntityId[];
}

export interface SetupDeployAction {
  readonly kind: "galactic.setupDeploy";
  readonly role: Role;
  readonly unitPlacements: readonly {
    readonly unitTemplateId: UnitTemplateId;
    readonly planetId: PlanetId;
    readonly environId: EnvironId;
  }[];
  readonly operativePlacements: readonly {
    readonly operativeId: OperativeId;
    readonly planetId: PlanetId;
    readonly environId: EnvironId;
  }[];
}

export interface DeclareTaxationAction {
  readonly kind: "galactic.declareTaxation";
  readonly provinceId: EntityId;
  readonly ratesByPlanetId: Readonly<Record<PlanetId, TaxRateChoice>>;
}

export interface PayUpkeepAction {
  readonly kind: "galactic.payUpkeep";
  readonly paidUnitIds: readonly UnitId[];
  readonly paidPdbPlanetIds: readonly PlanetId[];
}

export interface PurchaseUnitsAction {
  readonly kind: "galactic.purchaseUnits";
  readonly role: Role;
  readonly purchases: readonly {
    readonly unitTemplateId: UnitTemplateId;
    readonly planetId: PlanetId;
    readonly environId: EnvironId;
    readonly recruitmentCategoryDeclared?: UnitRecruitmentCategory;
    readonly useTurn1Exception?: boolean;
  }[];
}

export interface AdjustPdbPostureAction {
  readonly kind: "galactic.adjustPdbPosture";
  readonly role: Role;
  readonly adjustments: readonly {
    readonly planetId: PlanetId;
    readonly action: "upgrade_level" | "restore_down" | "set_up" | "set_down";
    readonly resourceCost?: number;
  }[];
}

export interface RevealAssignmentAction {
  readonly kind: "galactic.revealAssignment";
  readonly chosenOptionIdByEventId?: Readonly<Record<EntityId, string | readonly string[]>>;
  readonly chosenUnitIdsByEventId?: Readonly<
    Record<EntityId, readonly UnitId[] | readonly (readonly UnitId[])[]>
  >;
  readonly chosenOperativeIdsByEventId?: Readonly<
    Record<EntityId, readonly OperativeId[] | readonly (readonly OperativeId[])[]>
  >;
  readonly chosenPossessionIdsByEventId?: Readonly<Record<EntityId, readonly EntityId[]>>;
  readonly chosenStatByEventId?: Readonly<Record<EntityId, StatKey | readonly StatKey[]>>;
}

export interface ReconstructAssignmentsAction {
  readonly kind: "galactic.reconstructAssignments";
  readonly orderedCardIds: readonly EntityId[];
}

export interface EmergencyMoveAction {
  readonly kind: "galactic.emergencyMove";
  readonly unitIds: readonly UnitId[];
  readonly fromProvinceId: EntityId;
  readonly toProvinceId: EntityId;
  readonly destinationPlanetId: PlanetId;
  readonly destinationEnvironId: EnvironId;
}

/**
 * Commits a reveal, or answers the pending choice of a committed one. Selections are consumed in
 * order, only for choices that belong to `chooserRole`. When the chooser does not own the
 * candidates, concealed ones are selected with `CONCEALED_CHOICE_ID`, never by unit ID.
 */
export interface RevealSecretAction {
  readonly kind: "galactic.revealSecret";
  readonly planetId: PlanetId;
  /** Submitting seat, bound by the host like every other action role. Defaults to `insurgent`. */
  readonly chooserRole?: Role;
  readonly environId?: EnvironId;
  readonly discovererOperativeId?: OperativeId;
  readonly missionGroupOperativeIds?: readonly OperativeId[];
  readonly designatedTargetOperativeId?: OperativeId;
  readonly chosenOptionId?: string;
  readonly chosenOptionIds?: readonly string[];
  readonly chosenUnitIds?: readonly UnitId[];
  readonly chosenUnitIdGroups?: readonly (readonly UnitId[])[];
  readonly chosenOperativeIds?: readonly OperativeId[];
  readonly chosenOperativeIdGroups?: readonly (readonly OperativeId[])[];
  readonly chosenPossessionIds?: readonly EntityId[];
  readonly chosenStat?: StatKey;
  /** Ordered selections, one per `owner_choice` stat effect. */
  readonly chosenStats?: readonly StatKey[];
  readonly viaOrbitalIntel?: boolean;
  readonly discoverySource?: "opposing_search" | "archive";
}

export interface ArchiveRemoveTrapAction {
  readonly kind: "galactic.archiveRemoveTrap";
  readonly planetId: PlanetId;
}

export interface DeclareAtrocityAction {
  readonly kind: "galactic.declareAtrocity";
  readonly actorRole: Role;
  readonly unitId: UnitId;
  readonly atrocityKind: AtrocityKind;
  readonly planetId: PlanetId;
  readonly environId: EnvironId | null;
}

/** Closes an open opportunity without an atrocity; every other seat rule still applies. */
export interface DeclineAtrocityAction {
  readonly kind: "galactic.declareAtrocity";
  readonly actorRole: Role;
  readonly decline: true;
}

export interface QuestionPrisonerAction {
  readonly kind: "galactic.questionPrisoner";
  readonly interrogatorId: OperativeId;
  readonly prisonerId: OperativeId;
  readonly mode: "start" | "resolve" | "suspend_and_heal_choice";
  readonly allowPrisonerHealing?: boolean;
}

export interface ChooseIntelRewardAction {
  readonly kind: "galactic.chooseIntelReward";
  readonly reward:
    | { readonly kind: "inspect_secret"; readonly planetId: PlanetId }
    | { readonly kind: "peek_next_assignment" }
    | { readonly kind: "reveal_hegemony_stack"; readonly environId: EnvironId };
}

export interface OrbitalStrikeAction {
  readonly kind: "galactic.orbitalStrike";
  readonly actorRole: Role;
  readonly operativeId: OperativeId;
  readonly targetPlanetId: PlanetId;
  readonly targetEnvironId: EnvironId;
  readonly attributeUsed: "spaceLeadership" | "navigation";
  readonly abort?: boolean;
}

export interface ResourceTheftAction {
  readonly kind: "galactic.resourceTheft";
  readonly operativeId: OperativeId;
  readonly targetPlanetId: PlanetId;
  readonly deductFromHegemony?: boolean;
  readonly skip?: boolean;
}

export interface SpecialQuestAction {
  readonly kind: "galactic.specialQuest";
  readonly questId: EntityId;
  readonly operativeId: OperativeId;
  readonly targetPlanetId: PlanetId;
  readonly choiceId?: string;
  readonly defer?: boolean;
}

export type GalacticAction =
  | SetupPlaceSecretsAction
  | SetupArrangeAssignmentsAction
  | SetupDeployAction
  | DeclareTaxationAction
  | PayUpkeepAction
  | PurchaseUnitsAction
  | AdjustPdbPostureAction
  | RevealAssignmentAction
  | ReconstructAssignmentsAction
  | EmergencyMoveAction
  | RevealSecretAction
  | ArchiveRemoveTrapAction
  | DeclareAtrocityAction
  | DeclineAtrocityAction
  | QuestionPrisonerAction
  | ChooseIntelRewardAction
  | OrbitalStrikeAction
  | ResourceTheftAction
  | SpecialQuestAction;

export interface GalacticDecisionPrompt {
  readonly promptId: PromptId;
  readonly role: Role;
  readonly kind: GalacticDecisionKind;
  readonly passLabel: string | null;
  readonly context: Readonly<Record<string, unknown>>;
}

export type GalacticValidationResult =
  | { readonly valid: true }
  | { readonly valid: false; readonly reason: string };

export interface GalacticStepResult {
  readonly state: GalacticState;
  readonly beats: readonly PresentationBeat[];
  readonly detail?: Readonly<Record<string, unknown>>;
}
