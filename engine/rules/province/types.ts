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
  readonly purchasedCaps?: Partial<Record<Role, Partial<Record<import("../../core/campaign.js").SpecialPurchaseTag, number>>>>;
  readonly pdbUpgradesThisTurn?: Readonly<Record<PlanetId, number>>;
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
