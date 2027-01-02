import type {
  EntityId,
  EnvironId,
  OperativeId,
  PlanetId,
  PossessionId,
  Role,
  SystemId,
  TransportId,
  UnitId,
  UnitTemplateId,
} from "../../core/ids.js";
import type { HqDecisionPayloadMap } from "../hq/types.js";
import type { ForcePointDeploymentSource } from "./economy.js";
import type { SpaceCombatPosture } from "./space-combat.js";
import { TIER2_DECISION_KINDS, type Tier2DecisionKind } from "./types.js";

export interface Tier2DecisionPayloadMap extends HqDecisionPayloadMap {
  readonly "province.purchaseUnits": {
    readonly role: Role;
    readonly unitTemplateId: UnitTemplateId;
    readonly count: number;
    readonly deploymentSource: ForcePointDeploymentSource;
  };
  readonly "province.upgradePdb": {
    readonly role: Role;
    readonly planetId: PlanetId;
    readonly operation: "place_up" | "raise_level" | "reduce_level";
  };
  readonly "province.deployReinforcements": {
    readonly role: Role;
    readonly reinforcementId: EntityId;
    readonly targetPlanetId: PlanetId;
  };
  readonly "space.move": {
    readonly unitIds: readonly UnitId[];
    readonly targetPlanetId: PlanetId;
  };
  readonly "space.hyperjump": {
    readonly unitIds: readonly UnitId[];
    readonly fromSystemId: SystemId;
    readonly useConcealedNav2?: boolean;
    readonly toSystemId: SystemId;
    readonly targetPlanetId: PlanetId | null;
  };
  readonly "space.recoverDrift": {
    readonly unitIds: readonly UnitId[];
    readonly targetSystemId: SystemId;
    readonly targetPlanetId: PlanetId | null;
  };
  readonly "space.interceptEntryExit": {
    readonly planetId: PlanetId;
    readonly stackUnitIds: readonly UnitId[];
  };
  readonly "space.interceptStationary": {
    readonly planetId: PlanetId;
    readonly stackUnitIds: readonly UnitId[];
  };
  readonly "space.declareBattle": {
    readonly planetId: PlanetId;
    readonly targetKind: "interception" | "open_fleet" | "pdb";
    readonly attackerUnitIds: readonly UnitId[];
    readonly defenderUnitIds: readonly UnitId[];
  };
  readonly "space.nameLeader": {
    readonly battleId: EntityId;
    readonly leaderId: OperativeId | null;
  };
  readonly "space.combatPosture": {
    readonly battleId: EntityId;
    readonly posture: SpaceCombatPosture;
  };
  readonly "space.allocateLosses": {
    readonly battleId: EntityId;
    readonly selectedUnitIds: readonly UnitId[];
  };
  readonly "space.fleetDetachAttack": {
    readonly planetId: PlanetId;
    readonly detachmentUnitIds: readonly UnitId[];
    readonly targetTransportId: TransportId;
    readonly withdrawRequested: boolean;
  };
  readonly "space.rakeFire": {
    readonly planetId: PlanetId;
    readonly firerUnitIds: readonly UnitId[];
    readonly targetUnitIds: readonly UnitId[];
  };
  readonly "space.reorganizeOrbit": {
    readonly planetId: PlanetId;
  };
  readonly "space.loadTransport": {
    readonly carrierUnitId: UnitId;
    readonly groundUnitIds: readonly UnitId[];
  };
  readonly "space.unloadTransport": {
    readonly carrierUnitId: UnitId;
    readonly groundUnitIds: readonly UnitId[];
  };
  readonly "space.transferCharacters": {
    readonly operativeId: OperativeId;
    readonly targetMilitaryUnitId: UnitId;
  };
  readonly "landing.surfaceMove": {
    readonly planetId: PlanetId;
    readonly targetEnvironId: EnvironId;
    readonly landingPriorityOrder?: readonly UnitId[];
    readonly landingUnitIds: readonly UnitId[];
  };
  readonly "landing.blockadeSelect": {
    readonly planetId: PlanetId;
    readonly targetEnvironId: EnvironId;
    readonly landingPriorityOrder: readonly UnitId[];
  };
  readonly "landing.determinedAssault": {
    readonly environId: EnvironId;
    readonly attackingUnitIds: readonly UnitId[];
    readonly declare: boolean;
  };
  readonly "province.repairPossession": {
    readonly repairerId: OperativeId;
    readonly itemId: PossessionId | TransportId;
    readonly itemKind: "possession" | "transport";
  };
  readonly "province.summonSovereign": {
    readonly role: Role;
    readonly sovereignId: EntityId;
    readonly operativeIds: readonly OperativeId[];
  };
  readonly "province.orbitalRescue": {
    readonly planetId: PlanetId;
    readonly transportId: TransportId;
    readonly pilotId: OperativeId;
    readonly passengerIds: readonly OperativeId[];
  };
}

export interface Tier2DecisionDescriptor<K extends Tier2DecisionKind = Tier2DecisionKind> {
  readonly kind: K;
  readonly subsystem:
    | "province_economy"
    | "space_movement"
    | "space_combat"
    | "landings"
    | "repair"
    | "sovereigns"
    | "missions"
    | "hidden_hq";
  readonly surface: "map" | "slideover" | "bar" | "inspect";
  readonly allowedRoles: readonly Role[];
}

export const TIER2_DECISION_CATALOG: Readonly<Record<Tier2DecisionKind, Tier2DecisionDescriptor>> =
  Object.freeze({
    "province.purchaseUnits": Object.freeze({
      kind: "province.purchaseUnits",
      subsystem: "province_economy",
      surface: "slideover",
      allowedRoles: Object.freeze(["insurgent", "hegemony"] as const),
    }),
    "province.upgradePdb": Object.freeze({
      kind: "province.upgradePdb",
      subsystem: "province_economy",
      surface: "map",
      allowedRoles: Object.freeze(["insurgent", "hegemony"] as const),
    }),
    "province.deployReinforcements": Object.freeze({
      kind: "province.deployReinforcements",
      subsystem: "province_economy",
      surface: "map",
      allowedRoles: Object.freeze(["insurgent", "hegemony"] as const),
    }),
    "space.move": Object.freeze({
      kind: "space.move",
      subsystem: "space_movement",
      surface: "map",
      allowedRoles: Object.freeze(["insurgent", "hegemony"] as const),
    }),
    "space.hyperjump": Object.freeze({
      kind: "space.hyperjump",
      subsystem: "space_movement",
      surface: "map",
      allowedRoles: Object.freeze(["insurgent", "hegemony"] as const),
    }),
    "space.recoverDrift": Object.freeze({
      kind: "space.recoverDrift",
      subsystem: "space_movement",
      surface: "map",
      allowedRoles: Object.freeze(["insurgent", "hegemony"] as const),
    }),
    "space.interceptEntryExit": Object.freeze({
      kind: "space.interceptEntryExit",
      subsystem: "space_combat",
      surface: "map",
      allowedRoles: Object.freeze(["insurgent", "hegemony"] as const),
    }),
    "space.interceptStationary": Object.freeze({
      kind: "space.interceptStationary",
      subsystem: "space_combat",
      surface: "bar",
      allowedRoles: Object.freeze(["insurgent", "hegemony"] as const),
    }),
    "space.declareBattle": Object.freeze({
      kind: "space.declareBattle",
      subsystem: "space_combat",
      surface: "slideover",
      allowedRoles: Object.freeze(["insurgent", "hegemony"] as const),
    }),
    "space.nameLeader": Object.freeze({
      kind: "space.nameLeader",
      subsystem: "space_combat",
      surface: "slideover",
      allowedRoles: Object.freeze(["insurgent", "hegemony"] as const),
    }),
    "space.combatPosture": Object.freeze({
      kind: "space.combatPosture",
      subsystem: "space_combat",
      surface: "slideover",
      allowedRoles: Object.freeze(["insurgent", "hegemony"] as const),
    }),
    "space.allocateLosses": Object.freeze({
      kind: "space.allocateLosses",
      subsystem: "space_combat",
      surface: "slideover",
      allowedRoles: Object.freeze(["insurgent", "hegemony"] as const),
    }),
    "space.fleetDetachAttack": Object.freeze({
      kind: "space.fleetDetachAttack",
      subsystem: "space_combat",
      surface: "slideover",
      allowedRoles: Object.freeze(["insurgent", "hegemony"] as const),
    }),
    "space.rakeFire": Object.freeze({
      kind: "space.rakeFire",
      subsystem: "space_combat",
      surface: "bar",
      allowedRoles: Object.freeze(["insurgent", "hegemony"] as const),
    }),
    "space.reorganizeOrbit": Object.freeze({
      kind: "space.reorganizeOrbit",
      subsystem: "space_movement",
      surface: "map",
      allowedRoles: Object.freeze(["insurgent", "hegemony"] as const),
    }),
    "space.loadTransport": Object.freeze({
      kind: "space.loadTransport",
      subsystem: "space_movement",
      surface: "inspect",
      allowedRoles: Object.freeze(["insurgent", "hegemony"] as const),
    }),
    "space.unloadTransport": Object.freeze({
      kind: "space.unloadTransport",
      subsystem: "space_movement",
      surface: "inspect",
      allowedRoles: Object.freeze(["insurgent", "hegemony"] as const),
    }),
    "space.transferCharacters": Object.freeze({
      kind: "space.transferCharacters",
      subsystem: "space_movement",
      surface: "slideover",
      allowedRoles: Object.freeze(["insurgent", "hegemony"] as const),
    }),
    "landing.surfaceMove": Object.freeze({
      kind: "landing.surfaceMove",
      subsystem: "landings",
      surface: "map",
      allowedRoles: Object.freeze(["insurgent", "hegemony"] as const),
    }),
    "landing.blockadeSelect": Object.freeze({
      kind: "landing.blockadeSelect",
      subsystem: "landings",
      surface: "slideover",
      allowedRoles: Object.freeze(["insurgent", "hegemony"] as const),
    }),
    "landing.determinedAssault": Object.freeze({
      kind: "landing.determinedAssault",
      subsystem: "landings",
      surface: "slideover",
      allowedRoles: Object.freeze(["insurgent", "hegemony"] as const),
    }),
    "province.repairPossession": Object.freeze({
      kind: "province.repairPossession",
      subsystem: "repair",
      surface: "slideover",
      allowedRoles: Object.freeze(["insurgent", "hegemony"] as const),
    }),
    "province.summonSovereign": Object.freeze({
      kind: "province.summonSovereign",
      subsystem: "sovereigns",
      surface: "slideover",
      allowedRoles: Object.freeze(["insurgent", "hegemony"] as const),
    }),
    "province.orbitalRescue": Object.freeze({
      kind: "province.orbitalRescue",
      subsystem: "missions",
      surface: "slideover",
      allowedRoles: Object.freeze(["insurgent", "hegemony"] as const),
    }),
    "hq.setupSelect": Object.freeze({
      kind: "hq.setupSelect",
      subsystem: "hidden_hq",
      surface: "map",
      allowedRoles: Object.freeze(["insurgent"] as const),
    }),
    "hq.initiateRelocation": Object.freeze({
      kind: "hq.initiateRelocation",
      subsystem: "hidden_hq",
      surface: "map",
      allowedRoles: Object.freeze(["insurgent"] as const),
    }),
    "hq.sweep": Object.freeze({
      kind: "hq.sweep",
      subsystem: "hidden_hq",
      surface: "slideover",
      allowedRoles: Object.freeze(["hegemony"] as const),
    }),
  });

export function isTier2DecisionKind(kind: string): kind is Tier2DecisionKind {
  return (TIER2_DECISION_KINDS as readonly string[]).includes(kind);
}

export function validateTier2DecisionRole(
  kind: Tier2DecisionKind,
  role: Role,
): { readonly ok: true } | { readonly ok: false; readonly code: string; readonly message: string } {
  const descriptor = TIER2_DECISION_CATALOG[kind];
  if (!descriptor.allowedRoles.includes(role)) {
    return {
      ok: false,
      code: "ROLE_NOT_ALLOWED",
      message: `Role "${role}" is not permitted to submit "${kind}".`,
    };
  }
  return { ok: true };
}
