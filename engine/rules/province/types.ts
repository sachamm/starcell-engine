import type { HqMode } from "../../core/config.js";
import type {
  EntityId,
  EnvironId,
  LoyaltyLevel,
  OperativeId,
  PdbLevel,
  PdbStatus,
  PlanetControlState,
  PlanetId,
  PossessionId,
  Role,
  SystemId,
  TransportId,
  UnitId,
  UnitTemplateId,
} from "../../core/ids.js";
import type { HqState } from "../hq/types.js";

import { TIER2_DECISION_KINDS, type Tier2DecisionKind } from "../../core/decisions.js";
export { TIER2_DECISION_KINDS, type Tier2DecisionKind };

export type ProvinceTurnSlot = 1 | 2;

import type { ProvincePhase } from "../../core/phases.js";
export type { ProvincePhase } from "../../core/phases.js";
import type { EnvironType } from "../../core/ids.js";
import type { ProvinceProjectionInput } from "../../core/projection/province.js";
import type { StarSystemBoardState } from "../../core/state.js";

export type ProvinceBoard = Omit<StarSystemBoardState, "province"> & { readonly province: ProvinceState };

export interface CommittedOffMapEntryOrder {
  readonly unitIds: readonly UnitId[];
  readonly escortOperativeIds?: readonly OperativeId[];
  readonly escortTransportIds?: readonly TransportId[];
  readonly entryRouteId: string;
  readonly entrySystemId: SystemId;
  readonly targetSystemId: SystemId;
  readonly targetPlanetId: PlanetId;
  readonly destination: { readonly kind: "orbit"; readonly planetId: PlanetId } |
    { readonly kind: "environ"; readonly planetId: PlanetId; readonly environId: EnvironId };
  readonly cargoAssignments?: readonly { readonly carrierUnitId: UnitId; readonly groundUnitId: UnitId }[];
}

export interface PersonalEntryOrder {
  readonly transportId: TransportId;
  readonly pilotId: OperativeId;
  readonly passengerIds: readonly OperativeId[];
}

export interface PendingOffMapEntry {
  readonly operativeIds: readonly OperativeId[];
  readonly transportIds: readonly TransportId[];
  readonly committedPersonalEntryOrders?: readonly PersonalEntryOrder[];
  readonly heldOperativeIds?: readonly OperativeId[];
  readonly heldTransportIds?: readonly TransportId[];
}

export interface PendingPurchaseBatch {
  readonly id: EntityId;
  readonly role: Role;
  readonly source: "setup_fp" | "turn_fp" | "off_map_fp";
  readonly unitIds: readonly UnitId[];
  readonly fixed?: boolean;
  readonly occurrenceId?: string;
  readonly allowedEntrySystemIds?: readonly SystemId[];
  readonly entryGroupCount?: number;
  readonly minFpPerGroup?: number;
  readonly requireDistinctRoutes?: boolean;
  readonly committedEntryOrders?: readonly CommittedOffMapEntryOrder[];
}

export interface DeferredReinforcementRef {
  readonly occurrenceId: string;
  readonly reinforcementId: EntityId;
  readonly triggeredTurn: number;
  readonly remainingCount: number;
}

export interface DueReinforcementEntry {
  readonly occurrenceId: string;
  readonly id: EntityId;
  readonly role: Role;
  readonly turn: number;
  readonly unitTemplateId: UnitTemplateId;
  readonly count: number;
  readonly environType?: EnvironType;
  readonly allowedEntrySystemIds?: readonly SystemId[];
}

export interface ProvinceClock {
  readonly gameTurn: number;
  readonly strategicStage: "setup" | "reinforcements" | "player_turn" | "control_checkpoint" | "game_over";
  readonly playerTurnOrdinal: number;
  readonly turnSlot: ProvinceTurnSlot;
  readonly activeRole: Role;
  readonly phase: ProvincePhase;
  readonly segment: string;
  readonly interruptStack: readonly string[];
}

export type DriftState = "none" | "minor_drift" | "deep_drift";

export interface SpaceUnitState {
  readonly unitId: UnitId;
  readonly templateId: UnitTemplateId;
  readonly role: Role;
  readonly systemId: SystemId;
  readonly planetId: PlanetId | null;
  readonly spaceCombat: number;
  readonly environCombat: number;
  readonly navigationRating: number;
  readonly transportCapacity: number;
  readonly loadedGroundUnitIds: readonly UnitId[];
  readonly canInterceptInOrbit: boolean;
  readonly canRakeFire: boolean;
  readonly isIntercepting: boolean;
  readonly interceptionConsumedThisTurn: boolean;
  readonly interceptionGroupId: EntityId | null;
  readonly driftState: DriftState;
  readonly driftSystemId?: SystemId | null;
  readonly enteredPlayerTurnOrdinal?: number;
  readonly unitClass?: string;
  readonly status?: string;
  readonly movedThisPhase: boolean;
  readonly attackedPdbThisTurn: boolean;
  readonly damaged: boolean;
}

export interface SpaceOperativeLink {
  readonly operativeId: OperativeId;
  readonly role: Role;
  readonly startOfTurnMilitaryUnitIds: readonly UnitId[];
  readonly currentMilitaryUnitId: UnitId | null;
  readonly spaceLeadership: number;
  readonly groundLeadership: number;
  readonly navigation: number;
  readonly intelligence: number;
  readonly diplomacy: number;
  readonly eliteOfficer: boolean;
  readonly homePlanetIds: readonly PlanetId[];
  readonly royalAffiliationIds: readonly EntityId[];
}

export interface ProvincePlanetState {
  readonly isCentralGovernmentSeat?: boolean;
  readonly planetId: PlanetId;
  readonly systemId: SystemId;
  readonly provinceId: EntityId;
  readonly loyalty: LoyaltyLevel;
  readonly controlState: PlanetControlState;
  readonly pdbLevel: PdbLevel;
  readonly pdbStatus: PdbStatus;
  readonly pdbTemporarilySuppressed: boolean;
  readonly isProvincialCapital: boolean;
  readonly starFaringPopulations: readonly EntityId[];
  readonly orbitalRescueUsedThisPhase: boolean;
  readonly sovereignId: EntityId | null;
}

export interface ProvinceEconomyState {
  readonly pendingPurchases?: readonly PendingPurchaseBatch[];
  readonly dueReinforcements?: readonly DueReinforcementEntry[];
  readonly deferredReinforcements?: readonly DeferredReinforcementRef[];
  readonly currentTurnAccrualByRole?: Readonly<Record<Role, number>>;
  readonly accruedPlayerTurnOrdinal?: number;
  readonly purchasingComplete?: boolean;
  readonly scheduledReserveUnitIds?: readonly UnitId[];
  readonly unitPoolRemaining?: Readonly<Record<UnitTemplateId, number>>;
  readonly purchasedCaps?: Partial<Record<Role, Partial<Record<import("../../core/campaign.js").SpecialPurchaseTag, number>>>>;
  readonly pdbUpgradesThisTurn?: Readonly<Record<PlanetId, number | {
    readonly placedUp: boolean;
    readonly levelsRaised: number;
    readonly fpSpent: number;
  }>>;
  readonly forcePointsByRole: Readonly<Record<Role, number>>;
  readonly poolRemainingByTemplate: Readonly<Record<UnitTemplateId, number>>;
  readonly pendingOffMapReinforcements: readonly {
    readonly id: EntityId;
    readonly role: Role;
    readonly unitTemplateId: UnitTemplateId;
    readonly count: number;
    readonly elite: boolean;
    readonly entrySystemId: SystemId;
  }[];
}

export interface SovereignRuntimeState {
  readonly status?: "unsummoned" | "summoned" | "assassinated" | "removed";
  readonly controller?: Role | null;
  readonly location?: { readonly kind: "environ"; readonly environId: EnvironId } |
    { readonly kind: "orbit"; readonly planetId: PlanetId };
  readonly movedThisTurn?: boolean;
  readonly performedActiveActionThisTurn?: boolean;
  readonly wounds?: number;
  readonly detected?: boolean;
  readonly currentMilitaryUnitId?: UnitId | null;
  readonly orbitalStackKind?: "unintercepted" | "interception" | null;
  readonly homeEnvironId?: EnvironId;
  readonly homePopulationId?: EntityId;
  readonly spaceLeadership?: number;
  readonly sovereignId: EntityId;
  readonly provinceId: EntityId;
  readonly homePlanetId: PlanetId;
  readonly activationThreshold: number;
  readonly alignmentEligibility: readonly Role[];
  readonly localRecruitmentBonus: number;
  readonly activeRole: Role | null;
  readonly activated: boolean;
  readonly capturedOrRemoved: boolean;
  readonly assassinated: boolean;
}

export interface ProvinceState {
  readonly capitalLossLocksPdbPosture?: boolean;
  readonly openFleetBattleFoughtPlanetIds?: readonly PlanetId[];
  readonly concealedNav2DeclaredThisSegment?: boolean | null;
  readonly preMoveLedger?: {
    readonly loadedPairKeys: readonly string[];
    readonly unloadedPairKeysAtBoundary: readonly string[];
    readonly visitedTransferTargetsByOperative: Readonly<Record<EntityId, readonly string[]>>;
  };
  readonly committedEntryOrders?: readonly CommittedOffMapEntryOrder[];
  readonly committedPersonalEntryOrders?: readonly PersonalEntryOrder[];
  readonly pendingOffMapEntryByRole?: Partial<Record<Role, PendingOffMapEntry>>;
  readonly driftRecoveryEligibleStackIds?: readonly EntityId[];
  readonly blockingLedgerByPlanet?: Readonly<Record<PlanetId, {
    readonly segment: "landing" | "reaction";
    readonly blockingRole: Role;
    readonly eligibleMovingOrbitalUnits: number;
    readonly publicEnemyBlockCandidateCount: number;
    readonly landingPriorityOrder: readonly UnitId[];
    readonly availableBlockers: number;
    readonly blockedUnitIds: readonly UnitId[];
    readonly totalBlockade: boolean;
  }>>;
  readonly resolvingMissionEnvironId?: EnvironId | null;
  readonly pendingDominoQueue?: readonly {
    readonly id: EntityId;
    readonly family: 1 | 2 | 3;
    readonly actingRole: Role;
    readonly sourcePlanetId: PlanetId;
    readonly populationIds: readonly EntityId[];
    readonly systemTargetsRemaining: number;
    readonly colonyQuotasByPopulation: Readonly<Record<EntityId, number | "all">>;
    readonly shiftedPlanetIds: readonly PlanetId[];
  }[];
  readonly orbits?: NonNullable<ProvinceProjectionInput["orbits"]>;
  readonly driftStacks?: NonNullable<ProvinceProjectionInput["driftStacks"]>;
  readonly cargoByCarrier?: Readonly<Record<UnitId, readonly UnitId[]>>;
  readonly interceptionConsumedUnitIdsThisTurn?: readonly UnitId[];
  readonly attackedPdbUnitIdsThisTurn?: readonly UnitId[];
  readonly clock: ProvinceClock;
  readonly hqMode: HqMode;
  readonly allowStationaryOrbitalInterception: boolean;
  readonly hq: HqState;
  readonly planets: Readonly<Record<PlanetId, ProvincePlanetState>>;
  readonly spaceUnits: Readonly<Record<UnitId, SpaceUnitState>>;
  readonly spaceOperatives: Readonly<Record<OperativeId, SpaceOperativeLink>>;
  readonly economy: ProvinceEconomyState;
  readonly sovereigns: Readonly<Record<EntityId, SovereignRuntimeState>>;
}

export interface ProvinceValidationError {
  readonly ok: false;
  readonly code: string;
  readonly message: string;
}

export interface ProvinceValidationOk {
  readonly ok: true;
}

export type ProvinceValidation = ProvinceValidationOk | ProvinceValidationError;
