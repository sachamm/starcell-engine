import type { ObservedState, Preview, PublicCatalog } from "../../core/client.js";
import type {
  ActualController,
  CombatMode,
  CombatObjective,
  CreatureId,
  EntityId,
  EnvironId,
  LoyaltyLevel,
  MissionCode,
  OperativeId,
  PlanetControlState,
  PlanetId,
  PossessionId,
  Role,
  TransportId,
  UnitId,
} from "../../core/ids.js";

export interface Fraction {
  readonly exactNumerator?: string;
  readonly exactDenominator?: string;
  readonly numerator: number;
  readonly denominator: number;
}

export interface Term {
  readonly label: string;
  readonly delta: number | string;
  readonly sourceId?: EntityId;
  readonly privateToViewer?: boolean;
}

export interface CheckBreakdown {
  readonly title: string;
  readonly baseLabel: string;
  readonly terms: readonly Term[];
  readonly finalColumnOrTarget: string;
  readonly probability?: Fraction;
  readonly percentage?: number;
  readonly notes: readonly string[];
}

export const TIER1_QUERY_NAMES = Object.freeze([
  "previewDetectionOdds",
  "previewDefenseFire",
  "previewSearchOdds",
  "previewExposure",
  "previewMilitaryCombat",
  "previewOperativeCombatRound",
  "previewBreakOff",
  "previewMissionSummary",
  "previewContinueMission",
  "previewLossAllocation",
  "explainPlanetControl",
  "previewRebellion",
  "previewReorganization",
  "previewControlChange",
  "previewItemUse",
  "explainMissionEligibility",
  "explainHealing",
  "explainVictory",
] as const);

export const TIER2_QUERY_NAMES_LIST = Object.freeze([
  "previewHyperjump",
  "previewOrbitalInterception",
  "previewSpaceCombat",
  "previewRakingFire",
  "previewOrbitalLanding",
  "previewDeterminedAssault",
  "previewDominoCascade",
  "previewRepairCheck",
  "previewHqRelocation",
  "previewHqDisclosure",
  "previewHqSweep",
] as const);

export const TIER3_QUERY_NAMES_LIST = Object.freeze([
  "previewTaxation",
  "explainUpkeepObligations",
  "explainStrategicAssignment",
  "previewAtrocityBacklash",
  "explainGalacticVictory",
] as const);

export const ALL_QUERY_NAMES = Object.freeze([
  ...TIER1_QUERY_NAMES,
  ...TIER2_QUERY_NAMES_LIST,
  ...TIER3_QUERY_NAMES_LIST,
] as const);

export type PreviewKind = (typeof ALL_QUERY_NAMES)[number];

export interface DetectionOddsPreview {
  readonly breakdown: CheckBreakdown;
  readonly outcomes: Readonly<Record<"U" | "D" | "Dd" | "E", Fraction>>;
}

export interface DefenseFirePreview {
  readonly breakdown: CheckBreakdown;
  readonly expectedUnitLossRange: readonly [number, number];
  readonly baseDownProbability: Fraction;
  readonly baseLevelDropProbability: Fraction;
}

export interface SearchOddsPreview {
  readonly breakdown: CheckBreakdown;
  readonly foundProbability: Fraction;
  readonly consumesRng: boolean;
  readonly publicBaseSearchStrength?: number;
  readonly searcherBonusDelta?: number;
}

export interface ExposurePreview {
  readonly becomesDetected: boolean;
  readonly clearsDetected: boolean;
  readonly contagionRisk: boolean;
  readonly reactionEligible: boolean;
  readonly notes: readonly string[];
}

export interface MilitaryCombatPreview {
  readonly breakdown: CheckBreakdown;
  readonly attackerLossRange: readonly [number, number];
  readonly defenderLossRange: readonly [number, number];
  readonly postEliminationSquadRisk: boolean;
}

export interface OperativeCombatRoundPreview {
  readonly mode: CombatMode;
  readonly objective: CombatObjective;
  readonly breakdown: CheckBreakdown;
  readonly orderedShieldMath: string | null;
  readonly attackerWoundRange: readonly [number, number];
  readonly defenderWoundRange: readonly [number, number];
  readonly captureProbability: Fraction;
  readonly captureMarkProbability?: Fraction;
}

export interface BreakOffPreview {
  readonly activeThreshold: number | null;
  readonly inactiveThreshold: number | null;
  readonly activeProbability: Fraction | null;
  readonly inactiveProbability: Fraction | null;
  readonly failedActivePenaltyShift: number;
}

export interface MissionSummaryPreview {
  readonly exactFraction?: Fraction;
  readonly missionCode: MissionCode;
  readonly bonusDraws: number;
  readonly breakdown: CheckBreakdown;
  readonly singleLetterProbabilities: readonly { readonly letters: number; readonly probability: Fraction }[];
}

export interface ContinueMissionPreview {
  readonly missionCode: MissionCode;
  readonly stepsToUnrest: number;
  readonly bankedShift: number;
  readonly otherUnlockersRemaining: boolean;
  readonly drawsRemainingForRebellion: number;
  readonly summaryNote: string;
}

export interface LossAllocationPreview {
  readonly lossCeiling: number;
  readonly maxFeasibleRemoval: number;
  readonly selectedStrength: number;
  readonly valid: boolean;
  readonly reason: string | null;
}

export interface PlanetControlExplanation {
  readonly planetId: PlanetId;
  readonly controlState: PlanetControlState;
  readonly actualController: ActualController;
  readonly loyalty: LoyaltyLevel | null;
  readonly loyaltyLocked: boolean;
  readonly nextTransitionRequirements: readonly string[];
  readonly nextBaseRepairParity: "odd" | "even" | null;
  readonly estimatedRebellionYieldFp: number;
}

export interface RebellionPreview {
  readonly planetId: PlanetId;
  readonly popularSurgeActive: boolean;
  readonly environResourceFp: Readonly<Record<EnvironId, number>>;
  readonly immediateCombatEnvironIds: readonly EnvironId[];
}

export interface ReorganizationPreview {
  readonly environId: EnvironId;
  readonly militaryCount: number;
  readonly stackingLimit: number;
  readonly overflowCount: number;
  readonly contagionTriggered: boolean;
}

export interface ControlChangePreview {
  readonly planetId: PlanetId;
  readonly beforeController: ActualController;
  readonly afterController: ActualController;
  readonly notes: readonly string[];
}

export interface ItemUsePreview {
  readonly possessionId: PossessionId;
  readonly modeId: string;
  readonly privateToViewer: boolean;
  readonly breakdownProbability: Fraction | null;
  readonly summary: string;
}

export interface MissionEligibilityExplanation {
  readonly missionCode: MissionCode;
  readonly eligible: boolean;
  readonly reasons: readonly string[];
}

export interface HealingExplanation {
  readonly operativeId: OperativeId;
  readonly eligibleForNaturalHealing: boolean;
  readonly eligibleForActiveHealing: boolean;
  readonly reason: string;
}

export interface VictoryExplanation {
  readonly winningPredicateId?: EntityId;
  readonly contributions?: {
    readonly worlds: number;
    readonly captives: number;
    readonly losses: number;
    readonly intelligence: number;
  };
  readonly insurgentVp: number;
  readonly vpThreshold: number;
  readonly turn: number;
  readonly turnLimit: number;
  readonly insurgentInstantVictoryStatus: readonly string[];
  readonly hegemonyInstantVictoryStatus: readonly string[];
}

/**
 * Frozen contract for all 18 shared-formula preview and explanation queries (v5 §5.2).
 */
export interface RulesQuerySet {
  previewDetectionOdds(
    view: ObservedState,
    catalog: PublicCatalog,
    params: {
      readonly planetId: PlanetId;
      readonly transportId: TransportId;
      readonly pilotId: OperativeId;
      readonly declaredItemIds?: readonly PossessionId[];
    },
  ): Preview<DetectionOddsPreview>;

  previewDefenseFire(
    view: ObservedState,
    catalog: PublicCatalog,
    params: { readonly planetId: PlanetId; readonly unitIds: readonly UnitId[] },
  ): Preview<DefenseFirePreview>;

  previewSearchOdds(
    view: ObservedState,
    catalog: PublicCatalog,
    params: {
      readonly environId: EnvironId;
      readonly searchType: "military" | "operative";
      readonly searcherIds: readonly EntityId[];
      readonly leaderId?: OperativeId | null;
      readonly declaredItemIds?: readonly PossessionId[];
      readonly declaredSearcherItemIds?: readonly PossessionId[];
      readonly searcherBonusDelta?: number;
      readonly targetGroupId?: EntityId | null;
    },
  ): Preview<SearchOddsPreview>;

  previewExposure(
    view: ObservedState,
    catalog: PublicCatalog,
    params: {
      readonly operativeIds: readonly OperativeId[];
      readonly destinationEnvironId: EnvironId;
      readonly viaTransport: boolean;
    },
  ): Preview<ExposurePreview>;

  previewMilitaryCombat(
    view: ObservedState,
    catalog: PublicCatalog,
    params: {
      readonly environId: EnvironId;
      readonly attackerRole: Role;
      readonly attackerLeaderId?: OperativeId | null;
      readonly defenderLeaderId?: OperativeId | null;
      readonly isRebellionCombat?: boolean;
    },
  ): Preview<MilitaryCombatPreview>;

  previewOperativeCombatRound(
    view: ObservedState,
    catalog: PublicCatalog,
    params: {
      readonly environId: EnvironId;
      readonly mode: CombatMode;
      readonly objective: CombatObjective;
      readonly activeDefenderIds: readonly OperativeId[];
      readonly declaredItemIds?: readonly PossessionId[];
      readonly attackerIds?: readonly OperativeId[];
      readonly attackerComponents?: readonly (number | bigint)[];
      readonly defenderComponents?: readonly (number | bigint)[];
      readonly source?: "operatives" | "squad" | "creature" | "hostile_residents" | "security_drones";
      readonly breakOffAttempt?: "none" | "inactive_only" | "all";
      readonly round?: number;
      readonly creatureId?: CreatureId;
      readonly creatureWounds?: number;
    },
  ): Preview<OperativeCombatRoundPreview>;

  previewBreakOff(
    view: ObservedState,
    catalog: PublicCatalog,
    params: {
      readonly environId: EnvironId;
      readonly attempt: "none" | "inactive_only" | "all";
      readonly activeDefenderIds?: readonly OperativeId[];
      readonly attackerIds?: readonly OperativeId[];
      readonly attackerComponents?: readonly (number | bigint)[];
      readonly defenderComponents?: readonly (number | bigint)[];
      readonly mode?: CombatMode;
      readonly objective?: CombatObjective;
      readonly source?: "operatives" | "squad" | "creature" | "hostile_residents" | "security_drones";
      readonly declaredItemIds?: readonly PossessionId[];
      readonly column?: number;
      readonly creatureId?: CreatureId;
      readonly creatureWounds?: number;
      readonly round?: number;
    },
  ): Preview<BreakOffPreview>;

  previewMissionSummary(
    view: ObservedState,
    catalog: PublicCatalog,
    params: {
      readonly expandedDiceRows?: readonly import("../../core/campaign.js").ExpandedDiceRowDef[];
      readonly evasion?: number;
      readonly transportOffense?: number;
      readonly environId?: EnvironId;
      readonly planetId?: PlanetId;
      readonly missionCode: MissionCode;
      readonly memberIds: readonly OperativeId[];
      readonly declaredItemIds?: readonly PossessionId[];
      readonly bonusDrawDelta?: number;
      readonly bonusDrawsBlocked?: boolean;
      readonly maxBonusDraws?: number;
      readonly homeworldRoyaltyDrawDelta?: number;
      readonly sovereignDiplomacyDrawDelta?: number;
      readonly deckComposition?: {
        readonly drawPileSize: number;
        readonly drawPileHits: number;
        readonly discardPileSize: number;
        readonly discardPileHits: number;
      };
    },
  ): Preview<MissionSummaryPreview>;

  previewContinueMission(
    view: ObservedState,
    catalog: PublicCatalog,
    params: {
      readonly environId: EnvironId;
      readonly groupId: EntityId;
    },
  ): Preview<ContinueMissionPreview>;

  previewLossAllocation(
    view: ObservedState,
    catalog: PublicCatalog,
    params: {
      readonly environId: EnvironId;
      readonly selectedUnitIds: readonly UnitId[];
      readonly lossCeiling: number;
    },
  ): Preview<LossAllocationPreview>;

  explainPlanetControl(
    view: ObservedState,
    catalog: PublicCatalog,
    planetId: PlanetId,
  ): Preview<PlanetControlExplanation>;

  previewRebellion(
    view: ObservedState,
    catalog: PublicCatalog,
    planetId: PlanetId,
  ): Preview<RebellionPreview>;

  previewReorganization(
    view: ObservedState,
    catalog: PublicCatalog,
    params: {
      readonly environId: EnvironId;
      readonly militaryStackOperativeIds: readonly OperativeId[];
      readonly missionStackOperativeIds: readonly OperativeId[];
    },
  ): Preview<ReorganizationPreview>;

  previewControlChange(
    view: ObservedState,
    catalog: PublicCatalog,
    params: {
      readonly planetId: PlanetId;
      readonly actionSummary: Readonly<Record<string, unknown>>;
    },
  ): Preview<ControlChangePreview>;

  previewItemUse(
    view: ObservedState,
    catalog: PublicCatalog,
    params: {
      readonly possessionId: PossessionId;
      readonly modeId: string;
    },
  ): Preview<ItemUsePreview>;

  explainMissionEligibility(
    view: ObservedState,
    catalog: PublicCatalog,
    params: {
      readonly environId: EnvironId;
      readonly missionCode: MissionCode;
      readonly memberIds: readonly OperativeId[];
    },
  ): Preview<MissionEligibilityExplanation>;

  explainHealing(
    view: ObservedState,
    catalog: PublicCatalog,
    operativeId: OperativeId,
  ): Preview<HealingExplanation>;

  explainVictory(view: ObservedState, catalog: PublicCatalog): Preview<VictoryExplanation>;
}
