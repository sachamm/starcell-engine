/**
 * Phase 3.0 Decoupled Generic Forward Model Types (`RulesState`, branded `SimState`,
 * `PublicRules`, `BeliefParticle`, `ChanceNode`, `ChanceSource`, `ForwardStepResult`).
 *
 * Strictly browser-safe & AI-safe:
 * - Zero `node:*` imports.
 * - NEVER imports authoritative `GameState`, host RNG (`rng.ts`/`rng-v2.ts`), or `LocalGameHost`.
 * - `SimState` is structurally unassignable from authoritative `GameState`.
 */

import type { ActionPayload } from "../../core/actions.js";
import type { Effect, PlanetClassWeightsDef, ScenarioDef, VictoryScheduleDef } from "../../core/campaign.js";
import type { PublicCatalog } from "../../core/catalog.js";
import type { HqMode, RuleTableMap, RulesetConfig, RulesTier } from "../../core/config.js";
import type { DecisionKind } from "../../core/decisions.js";
import type { EnvironId, OperativeId, PlanetId, Role, UnitId, UnitTemplateId } from "../../core/ids.js";
import type {
  ObservedEnvironV2,
  ObservedHqImmutableFactV2,
  ObservedStateV2,
} from "../../core/observation.js";

type ObservedDeckSummary = NonNullable<ObservedStateV2["deckSummary"]>;
type ObservedMissionGroup = ObservedEnvironV2["missionGroups"][number];
type ObservedOperative = ObservedEnvironV2["operatives"][number];
type ObservedTerminalOutcome = NonNullable<ObservedStateV2["terminalOutcome"]>;

/**
 * Opaque host-issued AI randomness interface (zero host RNG internals).
 */
export interface AgentRng {
  nextU32(): number;
  nextFloat(): number;
  nextInt(maxExclusive: number): number;
  fork(label: string): AgentRng;
}

declare const SIM_STATE_BRAND: unique symbol;

export type Brand<T, B extends string> = T & { readonly [SIM_STATE_BRAND]: B };

export interface PublicRules {
  readonly rulesHash: string;
  readonly ruleset: RulesetConfig;
  readonly catalog: PublicCatalog;
}

export interface RulesUnitState {
  readonly id: UnitId;
  readonly templateId: UnitTemplateId;
  readonly role: Role;
  readonly environId: EnvironId;
  readonly environAffinity?: string;
  readonly environCombat: number;
  readonly mobile: boolean;
  readonly revealed: boolean;
  readonly revealedThroughTurn?: number;
  /** Viewer-local handle preserved for projection consistency when unit is concealed. */
  readonly concealedHandle?: string;
  readonly concealedFirstObservedSeq?: number;
  readonly planetId?: PlanetId | null;
  readonly driftSystemId?: string | null;
  readonly status?: string;
  readonly orbitalStackKind?: string | null;
  readonly spaceCombat?: number;
  readonly unitClass?: string;
  readonly creationOrdinal?: number;
  readonly creationRank?: number;
  readonly loadedGroundUnitIds?: readonly UnitId[];
  readonly carrierUnitId?: UnitId | null;
  readonly revealedThroughHyperjumpTransitId?: string;
  readonly revealedThroughSearchScopeId?: string;
  readonly revealedThroughCombatScopeId?: string;
}

export interface RulesEnvironState {
  readonly id: EnvironId;
  readonly planetId: PlanetId;
  readonly unitIds: readonly UnitId[];
  readonly operatives: readonly ObservedOperative[];
  readonly missionGroups: readonly ObservedMissionGroup[];
  readonly hasInsurgentCamp: boolean;
  readonly campUsableTurn?: number;
  readonly reactionStatus: "available" | "used" | "not_eligible";
  readonly size?: number;
  readonly coupRating?: number | null;
  readonly hidingCapacity?: number;
  readonly searchModifier?: number;
  readonly environType?: string;
  readonly actionSection?: "urban" | "wild" | "special";
  readonly isHqEligible?: boolean;
}

export interface RulesPlanetState {
  readonly id: PlanetId;
  readonly controlState: string;
  readonly actualController: string;
  readonly loyalty: number | null;
  readonly coupMarker: boolean;
  readonly pdbLevel: number;
  readonly pdbStatus: string;
  readonly popularSurgeEnvironId: EnvironId | null;
  readonly environIds: readonly EnvironId[];
  readonly provinceId?: string;
  readonly taxValue?: number;
  readonly isProvincialCapital?: boolean;
  readonly isFirstProvinceCapital?: boolean;
  readonly isCentralGovernmentSeat?: boolean;
  readonly isStarFaringHomeworld?: boolean;
  readonly taxScheduleSlot?: number;
}

export interface RulesProvinceState {
  readonly clock: {
    readonly turnSlot: 1 | 2;
    readonly playerTurnOrdinal: number;
    readonly strategicStage: "setup" | "reinforcements" | "player_turn" | "control_checkpoint" | "game_over";
    readonly segment: string;
    readonly phase: import("../../core/phases.js").ProvincePhase;
    readonly activeRole: Role;
  };
  readonly orbits: NonNullable<ObservedStateV2["orbits"]>;
  readonly driftStacks: NonNullable<ObservedStateV2["driftStacks"]>;
  readonly sovereigns: NonNullable<ObservedStateV2["sovereigns"]>;
  readonly concealedNav2DeclaredThisSegment?: boolean | null;
  readonly hqSearchGroupsUsedThisPhase?: readonly string[];
  readonly searchersConsumedThisPhase?: readonly OperativeId[];
  readonly closedHqSweepEnvironIds?: readonly EnvironId[];
  readonly retiredSubstituteCountByRole?: Readonly<Record<Role, number>>;
  readonly currentTurnAccrualByRole?: Partial<Record<Role, number>>;
  readonly pdbUpgradesThisTurn?: Readonly<Record<PlanetId, number>>;
  readonly unitPoolRemaining?: Readonly<Record<UnitTemplateId, number>>;
  readonly purchasedCaps?: NonNullable<ObservedStateV2["economy"]>["purchasedCaps"];
  readonly publicEliminatedUnitCountsByTemplate?: ObservedStateV2["publicEliminatedUnitCountsByTemplate"];
  readonly publicScheduledReinforcementsDeliveredByTemplate?: ObservedStateV2["publicScheduledReinforcementsDeliveredByTemplate"];
  readonly pendingOffMapRoster?: Readonly<Record<Role, OffMapRoster>>;
  readonly pendingOffMapEntryByRole?: Partial<Record<Role, OffMapRoster>>;
  readonly inoperativePossessionIds?: readonly string[];
  readonly itemRespondOptOutsByRole?: Partial<Record<Role, readonly string[]>>;
  readonly disclosedPossessionsByRole?: ObservedStateV2["disclosedPossessionsByRole"];
  readonly searchContinuation?: ObservedStateV2["searchContinuation"];
  readonly operativeCombatContinuation?: ObservedStateV2["operativeCombatContinuation"];
  readonly missionSelectionContinuation?: ObservedStateV2["missionSelectionContinuation"];
  readonly consecutiveNonProgressRounds?: number;
  readonly frozenParticipantBonuses?: import("../../core/frames.js").OperativeCombatFrame["frozenParticipantBonuses"];
  readonly provinceSetup?: PublicCatalog["provinceSetup"];
  readonly pendingDominoQueue?: readonly Readonly<Record<string, unknown>>[];
  readonly repairedPossessionIdsThisTurn?: readonly string[];
  readonly interceptionConsumedUnitIdsThisTurn?: readonly UnitId[];
  readonly attackedPdbUnitIdsThisTurn?: readonly UnitId[];
  readonly movedWithMilitaryThisOperationsPhaseIds?: readonly string[];
  readonly openFleetBattleFoughtPlanetIds?: readonly PlanetId[];
  readonly nextFactSeq?: number;
}

interface OffMapRoster {
  readonly operativeIds: readonly OperativeId[];
  readonly transportIds: readonly string[];
  readonly heldOperativeIds?: readonly OperativeId[];
  readonly heldTransportIds?: readonly string[];
}

export interface RulesHqState {
  readonly nextFactSeq?: number;
  readonly inTransitCourierPilotId?: OperativeId | null;
  readonly inTransitCourierTransportId?: string | null;
  readonly courierAlreadyDetected?: boolean;
  readonly attemptBreakOffOnArrival?: boolean;
  readonly interruptedPendingCheckpoint?: boolean;
  readonly departureOutcome?: string | null;
  readonly mode: HqMode;
  readonly exists: boolean;
  readonly destroyed: boolean;
  readonly locationEnvironId: EnvironId | null;
  readonly locationPlanetId: PlanetId | null;
  readonly hqRevealed: boolean;
  readonly inTransitDestinationEnvironId: EnvironId | null;
  readonly inTransitDestinationPlanetId: PlanetId | null;
  readonly departureDetected: boolean;
  readonly cooldownRemainingPlayerTurns: number;
  readonly excludedPlanetIds: readonly PlanetId[];
  readonly immutableFacts: readonly ObservedHqImmutableFactV2[];
  /** Private Insurgent RP/FP balance (in `relocatable_extension`, hidden from Hegemony). */
  readonly insurgentPrivateBalance: number;
  /** Unobserved private relocation debits sampled in a belief particle. */
  readonly unobservedRelocationDebits: number;
}

export interface RulesDeckState {
  /** Sampled identities ordered resolving, reserved, then discarded. Never projected. */
  readonly outsideDrawPile: readonly string[];
  readonly shuffled?: boolean;
  readonly drawPile: readonly string[];
  readonly discardPileCount: number;
  readonly resolvingCount: number;
  readonly reservedBonusCount: number;
}

export interface RulesEconomyState {
  readonly resourcesByRole: Readonly<Record<Role, number>>;
  readonly forcePointsByRole: Readonly<Record<Role, number>>;
}

export interface RulesGalacticState {
  readonly turnSlot: 1 | 2 | 3 | 4;
  readonly playerTurnOrdinal: number;
  readonly activeAssignmentCardId: string | null;
  readonly assignmentQueue: readonly string[];
  readonly planetarySecrets: Readonly<Record<PlanetId, string | null>>;
}

/**
 * Pure simulation state excluding host RNG and authoritative `actionLog`.
 * Uses flat maps for copy-on-write structural sharing across Tier 1, Tier 2, and Tier 3 rollouts.
 */
export interface RulesState {
  readonly province?: RulesProvinceState | null;
  readonly sovereignDefs?: PublicCatalog["sovereigns"];
  readonly characters?: PublicCatalog["characters"];
  readonly campaignId: string;
  readonly scenarioId: string;
  readonly tier: RulesTier;
  readonly viewerRole: Role;
  readonly obsSeq: number;
  readonly turn: number;
  readonly turnLimit: number;
  readonly phase: string;
  readonly activeTurnRole: Role;
  readonly intelObjective: Readonly<Record<Role, boolean>>;
  readonly eliminatedOperativesByRole?: Readonly<Record<Role, number>>;
  readonly movedUnitIds?: readonly UnitId[];
  readonly cardEvents?: PublicCatalog["actionCards"];
  readonly unitTemplates?: PublicCatalog["units"];
  readonly withheldRebels?: readonly RulesUnitState[];
  readonly encounterSystems?: PublicCatalog["systems"];
  readonly sentryFallbacks?: PublicCatalog["sentryFallbacks"];
  /** Internal continuation, never projected onto the deciding seat. */
  readonly pendingEffectChoice?: {
    readonly groupId: string;
    readonly unitEffect?: Extract<Effect, { kind: "eliminate_enemy_units" | "subvert_enemy_units" }>;
    readonly choices: Extract<Effect, { kind: "choose_one" }>["options"];
    readonly remaining: readonly Effect[];
    readonly stage: "event" | "outcome" | "failure";
  } | null;
  readonly pendingMissionSearch?: { environId: string; targetGroupId: string; remainingSearchTypes: string[] } | null;
  readonly pendingMissionCard?: string | null;
  readonly eventOptOuts?: readonly string[];
  readonly missionPhaseExtraBonusDraws?: number;
  readonly missionEventHistory?: readonly string[];
  readonly missionDraw?: NonNullable<ObservedStateV2["missionDraw"]> | null;
  readonly movedOperativeIds?: readonly OperativeId[];
  readonly resolvedCombatEnvironIds?: readonly EnvironId[];
  readonly phasingDeclinedCombatEnvironIds?: readonly EnvironId[];
  readonly setupPool?: NonNullable<ObservedStateV2["setupPool"]>;
  readonly consumedSearcherIds?: readonly OperativeId[];
  readonly resolvedSearchKeys?: readonly string[];
  readonly taxationResolvedThisTurn?: boolean;
  readonly transportStatsById: Readonly<Record<string, { readonly maneuver: number; readonly ignorePilotNavCap: boolean }>>;
  readonly pilotNavigationById: Readonly<Record<string, number>>;
  readonly operativeIntelligenceById?: Readonly<Record<string, number>>;
  readonly reserveOperatives?: readonly Pick<PublicCatalog["characters"][number], "id" | "role" | "signatureTransportId">[];
  readonly transports?: PublicCatalog["transports"];
  readonly combatBoosts?: readonly { id: string; delta: number; turn: number; phase: string }[];
  readonly postLossEnvironId?: EnvironId | null;
  readonly possessionClassification?: "faq" | "as_printed";
  readonly unavailablePossessionIds?: readonly string[];
  readonly possessions?: PublicCatalog["possessions"];
  readonly oncePerGameCreaturesUsed?: readonly string[];
  readonly creatures?: PublicCatalog["creatures"];
  readonly speciesProfiles?: PublicCatalog["speciesProfiles"];
  readonly operativeStatsById?: Readonly<
    Record<
      string,
      {
        readonly combat: number;
        readonly endurance: number;
        readonly intelligence: number;
        readonly navigation?: number;
        readonly diplomacy?: number;
        readonly leadership?: number;
      }
    >
  >;
  readonly galacticVpThreshold?: number;
  readonly galacticPlanetClassWeights?: PlanetClassWeightsDef;
  readonly variantFlags: RulesetConfig["variantFlags"];
  readonly tableOverrides?: Partial<RuleTableMap>;
  readonly persistInspectedMobileVisibility?: boolean;
  /** Shared immutable lookup of Action Card section letters by cardId (5069412719). */
  readonly actionCardLettersById?: Readonly<
    Record<
      string,
      {
        readonly urban: readonly string[];
        readonly special: readonly string[];
        readonly wild: readonly string[];
      }
    >
  >;
  /** Shared immutable lookup of Mission completion rules by `${role}:${code}` (5069412719). */
  readonly missionDefsByKey?: Readonly<
    Record<
      string,
      {
        readonly minLetters: number;
        readonly maxLetters: number;
        readonly bonusDrawFormula?: import("../../core/campaign.js").BonusDrawFormula;
        readonly multiLetterBehavior: "immediate_single" | "bank_or_continue";
        readonly onFailureEffects?: readonly Effect[];
        readonly outcomesByLetterCount: Readonly<Record<string, readonly Effect[]>>;
      }
    >
  >;
  readonly planetOrder: readonly PlanetId[];
  readonly planets: Readonly<Record<PlanetId, RulesPlanetState>>;
  readonly environs: Readonly<Record<EnvironId, RulesEnvironState>>;
  readonly units: Readonly<Record<UnitId, RulesUnitState>>;
  readonly deck: RulesDeckState | null;
  readonly waitingOn: readonly { readonly role: Role; readonly waiting: true }[];
  readonly hasActiveDecision: boolean;
  /** Role that owns `activeDecisionKind`/`activeDecisionOrdinal` (never projected to opponent). */
  readonly searchResponseContext?: Readonly<Record<string, unknown>> | null;
  readonly rebellion?: import("../../core/observation.js").RebellionContinuation | null;
  readonly campSweepContext?: Readonly<Record<string, unknown>> | null;
  readonly prisonerContext?: Readonly<Record<string, unknown>> | null;
  readonly bonusOrderContext?: Readonly<Record<string, unknown>> | null;
  readonly ruleset?: RulesetConfig;
  readonly optionalDetection?: boolean;
  readonly transit?: {
    readonly detection?: NonNullable<NonNullable<ObservedStateV2["transit"]>["detection"]>;
    readonly planetId: PlanetId;
    readonly destinationEnvironId: EnvironId;
    readonly units: readonly RulesUnitState[];
    readonly passengers: readonly ObservedOperative[];
  } | null;
  /** Private simultaneous selections, never projected to the other player. */
  readonly pendingCombatLosses?: {
    readonly selected: readonly UnitId[];
    readonly remaining: readonly { role: Role; context: Readonly<Record<string, unknown>> }[];
  } | null;
  readonly lossContext?: Readonly<Record<string, unknown>> | null;
  readonly optionContext?: Readonly<Record<string, unknown>> | null;
  readonly rewardContext?: Readonly<Record<string, unknown>> | null;
  readonly leaderContext?: Readonly<Record<string, unknown>> | null;
  /** Deferred until other choices from the same card have finished. */
  readonly pendingIntelResponse?: { environId: EnvironId; groupId: string; bonus: boolean } | null;
  readonly itemResponseContext?: Readonly<Record<string, unknown>> | null;
  readonly reorganizationContext?: Readonly<Record<string, unknown>> | null;
  readonly reactionContext?: Readonly<Record<string, unknown>> | null;
  /** Private to a simulated encounter. Only negation can restore confiscated possessions. */
  readonly combatConfiscations?: Readonly<Record<string, Pick<ObservedOperative, "ownedPossessionIds" | "possessionCount"> & {
    readonly ownerMetadata?: Readonly<Record<string, {
      readonly inoperative: boolean;
      readonly usedThisPhaseCount: Readonly<Record<string, number>>;
    }>>;
  }>>;
  readonly operativeCombatContext?: Readonly<Record<string, unknown>> | null;
  readonly orderedCombatEnvironId?: string | null;
  readonly pendingBankGroupIds?: readonly string[];
  readonly activeDecisionOwnerRole?: Role;
  readonly activeDecisionKind?: DecisionKind | null;
  readonly activeDecisionOrdinal?: number | null;
  readonly hq: RulesHqState;
  readonly economy: RulesEconomyState;
  readonly galactic: RulesGalacticState | null;
  readonly victoryConditionAst?: ScenarioDef["victoryConditionAst"];
  readonly initialLoyaltyByPlanet?: Readonly<Record<string, number>>;
  readonly victorySchedule: VictoryScheduleDef;
  readonly instantVictory?: ScenarioDef["instantVictory"];
  readonly terminalOutcome: ObservedTerminalOutcome | null;
  /** Explicitly forbidden so authoritative `GameState` is structurally unassignable. */
  readonly rng?: never;
  readonly actionLog?: never;
}

/**
 * Branded determinized simulation state. Structurally unassignable from authoritative `GameState`.
 */
export type SimState = Brand<RulesState, "determinized">;

export interface BeliefParticle {
  readonly hqInTransitCourierPilotId?: OperativeId | null;
  readonly hqInTransitCourierTransportId?: string | null;
  readonly hqDepartureDetected?: boolean;
  readonly hqCourierAlreadyDetected?: boolean;
  readonly hqAttemptBreakOffOnArrival?: boolean;
  readonly hqInterruptedPendingCheckpoint?: boolean;
  readonly currentTurnRelocationCount?: number;
  readonly currentTurnTreasuryByHypothesis?: {
    readonly gameTurn: number;
    readonly relocationBoundaryCrossed: boolean;
    readonly balanceByRelocationCount: Readonly<Record<number, number>>;
  };
  readonly availablePossessionIds?: readonly string[];
  /** Pinned reserve samples for sides with known or inferred recruitment history. */
  readonly reserveOperativeIdsByRole?: Partial<Record<Role, readonly string[]>>;
  /** Optional pinned unit template assignments per concealed stack key (`${environId}::${role}`). */
  readonly concealedUnits?: Readonly<Record<string, readonly UnitTemplateId[]>>;
  /** Sampled hidden HQ environ & planet for `fixed_baseline` or `relocatable_extension`. */
  readonly hqLocationEnvironId?: EnvironId | null;
  readonly hqLocationPlanetId?: PlanetId | null;
  readonly hqRevealed?: boolean;
  readonly hqInTransitDestinationEnvironId?: EnvironId | null;
  readonly hqInTransitDestinationPlanetId?: PlanetId | null;
  readonly hqCooldownRemainingPlayerTurns?: number;
  /** Sampled unobserved private relocation debits under `relocatable_extension`. */
  readonly unobservedRelocationDebits?: number;
  /** Sampled top-of-deck card IDs for determinized draw simulation. */
  readonly actionDeckOrder?: readonly string[];
  /** Sampled hidden Strategic Assignment queue (Tier 3). */
  readonly strategicAssignmentQueue?: readonly string[];
  /** Sampled hidden planetary secrets (Tier 3). */
  readonly planetarySecrets?: Readonly<Record<PlanetId, string | null>>;
}

export interface ChanceOutcome<T> {
  readonly value: T;
  readonly probability: number;
}

export interface ChanceNode<T> {
  readonly id: string;
  readonly kind: "die_roll" | "discrete" | "bernoulli" | "draw_card";
  readonly outcomes: readonly ChanceOutcome<T>[];
}

export interface ChanceSource {
  resolve<T>(node: ChanceNode<T>): T;
}

export interface ForwardModelEvent {
  readonly kind: string;
  readonly data: Readonly<Record<string, unknown>>;
}

export interface ForwardStepResult<S extends RulesState> {
  readonly state: S;
  readonly events: readonly ForwardModelEvent[];
  readonly terminal: boolean;
  readonly outcome: ObservedTerminalOutcome | null;
}

export interface ActionCategorySummary {
  readonly category: string;
  readonly count: number;
}

/**
 * Public-only legal action space reconstructible strictly from `(ObservedStateV2, PublicRules)`.
 */
export interface LegalActionSpace {
  enumerate(limit?: number): readonly ActionPayload[];
  contains(action: ActionPayload): boolean;
  sample(rng: AgentRng): ActionPayload;
  categories(): readonly ActionCategorySummary[];
}

export type { ActionPayload, ObservedDeckSummary, ObservedStateV2, ObservedTerminalOutcome };
