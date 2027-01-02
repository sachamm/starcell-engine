import type { ProvinceCondition, StatKey } from "./campaign.js";
import type {
  ActualController, EnvironType, LoyaltyLevel, MissionCode, PdbLevel, PdbStatus, PlanetControlState, Role,
} from "./ids.js";
import { isLoyaltyLocked, oppositeRole, shiftLoyaltyValue } from "./loyalty.js";

export type ObservedTruth = boolean | "unknown";
export type LocationKey =
  | { readonly kind: "environ"; readonly environId: string }
  | { readonly kind: "orbit"; readonly planetId: string }
  | { readonly kind: "drift"; readonly driftId: string };

export interface ObservedMember {
  readonly tags?: readonly string[];
  readonly stats?: Readonly<Partial<Record<StatKey, number>>>;
  readonly effectiveStats?: Readonly<Partial<Record<StatKey, number>>>;
}

/** Omitted observations carry no evidence. Use null for known absence. */
export interface ObservedConditionContext {
  readonly role: Role;
  readonly isCamp?: boolean;
  readonly missionCode?: MissionCode | null;
  readonly location?: LocationKey;
  readonly locations?: Readonly<Record<string, LocationKey | null>>;
  readonly environType?: EnvironType | null;
  readonly controlState?: PlanetControlState;
  readonly actualController?: ActualController;
  readonly loyalty?: LoyaltyLevel | null;
  readonly coupMarker?: boolean;
  readonly coupRating?: number | null;
  readonly friendlyCamp?: boolean;
  readonly enemyMilitary?: boolean;
  readonly enemyOperative?: boolean;
  readonly enemyLeaderWithMilitary?: boolean;
  readonly detectedEnemy?: Readonly<Partial<Record<"environ" | "planet", boolean>>>;
  readonly friendlyPrisoner?: Readonly<Partial<Record<"environ" | "planet", boolean>>>;
  readonly enemyPrisoner?: Readonly<Partial<Record<"environ" | "planet", boolean>>>;
  readonly friendlyPrisonerInOrbit?: boolean;
  readonly sovereignEligible?: boolean;
  readonly pdbStatus?: PdbStatus;
  readonly pdbLevel?: PdbLevel;
  readonly poolNonempty?: Readonly<Partial<Record<Role, boolean>>>;
  readonly activeOperativesLteStartingCount?: boolean;
  readonly possessionDeckNonempty?: boolean;
  readonly coAssignedMaxShifts?: Readonly<Partial<Record<MissionCode, number>>>;
  readonly members?: readonly ObservedMember[];
}

function sameLocation(a: LocationKey, b: LocationKey): boolean {
  switch (a.kind) {
    case "environ": return b.kind === a.kind && a.environId === b.environId;
    case "orbit": return b.kind === a.kind && a.planetId === b.planetId;
    case "drift": return b.kind === a.kind && a.driftId === b.driftId;
  }
}

function combine(values: readonly ObservedTruth[], all: boolean): ObservedTruth {
  if (values.includes(!all)) return !all;
  return values.includes("unknown") ? "unknown" : all;
}

export function evaluateObservedCondition(c: ProvinceCondition, ctx: ObservedConditionContext): ObservedTruth {
  const enemy = oppositeRole(ctx.role);
  switch (c.kind) {
    case "all_of":
    case "any_of":
      return combine(c.conditions.map(child => evaluateObservedCondition(child, ctx)), c.kind === "all_of");
    case "not": {
      const value = evaluateObservedCondition(c.condition, ctx);
      return value === "unknown" ? value : !value;
    }
    case "actor_role": return ctx.role === c.role;
    case "actor_kind": return ctx.isCamp === undefined ? "unknown" : ctx.isCamp === (c.is === "camp");
    case "planet_control_state": return ctx.controlState === undefined ? "unknown" : c.states.includes(ctx.controlState);
    case "planet_controlled_by": {
      const role = c.controller === "actor" ? ctx.role : c.controller === "opponent" ? enemy
        : c.controller === "none" ? "neither" : c.controller;
      return ctx.actualController === undefined ? "unknown" : ctx.actualController === role;
    }
    case "planet_loyalty_in":
    case "loyalty_favors": {
      if (ctx.loyalty === null || (ctx.controlState && isLoyaltyLocked(ctx.controlState))) return false;
      if (ctx.loyalty === undefined) return "unknown";
      if (c.kind === "planet_loyalty_in") return c.levels.includes(ctx.loyalty);
      const role = c.side === "phasing" ? ctx.role : c.side === "non_phasing" ? enemy : c.side;
      return role === "hegemony" ? ctx.loyalty > 0 : ctx.loyalty < 0;
    }
    case "environ_type_in":
      if (ctx.location && ctx.location.kind !== "environ") return false;
      return ctx.environType === undefined ? "unknown" : ctx.environType !== null && c.types.includes(ctx.environType);
    case "has_coup_rating": return ctx.coupRating === undefined ? "unknown" : (ctx.coupRating !== null) === c.expected;
    case "has_coup_marker": return ctx.coupMarker === undefined ? "unknown" : ctx.coupMarker === c.expected;
    case "friendly_camp_in_environ": return ctx.friendlyCamp === undefined ? "unknown" : ctx.friendlyCamp === c.expected;
    case "enemy_present_in_environ":
      if (c.unitKind === "military") return ctx.enemyMilitary ?? "unknown";
      if (c.unitKind === "operative") return ctx.enemyOperative ?? "unknown";
      return combine([ctx.enemyMilitary ?? "unknown", ctx.enemyOperative ?? "unknown"], false);
    case "detected_enemy_operative_present": return ctx.detectedEnemy?.[c.scope] ?? "unknown";
    case "enemy_leader_with_military": return ctx.enemyLeaderWithMilitary ?? "unknown";
    case "base_state":
      return combine([
        ctx.actualController === undefined ? "unknown" : ctx.actualController === (c.owner === "actor" ? ctx.role : enemy),
        ctx.pdbStatus === undefined ? "unknown" : ctx.pdbStatus === c.status,
        c.minLevel === undefined ? true : ctx.pdbLevel === undefined ? "unknown" : ctx.pdbLevel >= c.minLevel,
      ], true);
    case "friendly_prisoner_present": return ctx.friendlyPrisoner?.[c.scope] ?? "unknown";
    case "enemy_prisoner_present": return ctx.enemyPrisoner?.[c.scope] ?? "unknown";
    case "friendly_prisoner_in_orbit": return ctx.friendlyPrisonerInOrbit ?? "unknown";
    case "sovereign_eligible": return ctx.sovereignEligible ?? "unknown";
    case "pool_nonempty": return ctx.poolNonempty?.[c.role === "actor" ? ctx.role : c.role] ?? "unknown";
    case "active_operatives_lte_starting_count": return ctx.activeOperativesLteStartingCount ?? "unknown";
    case "possession_deck_nonempty": return ctx.possessionDeckNonempty ?? "unknown";
    case "co_assigned_mission_can_reach_loyalty": {
      if (ctx.loyalty === null || (ctx.controlState && isLoyaltyLocked(ctx.controlState))) return false;
      if (ctx.loyalty === undefined || !ctx.coAssignedMaxShifts) return "unknown";
      let delta = 0;
      for (const code of new Set(c.codes)) delta += ctx.coAssignedMaxShifts[code] ?? 0;
      const level = shiftLoyaltyValue(ctx.loyalty, delta, "toward_actor", ctx.role);
      return delta > 0 && (ctx.role === "insurgent" ? level <= c.level : level >= c.level);
    }
    case "actor_min_stat":
    case "group_any_min_stat": {
      if (!ctx.members) return "unknown";
      const members = c.kind === "actor_min_stat" ? ctx.members.slice(0, 1) : ctx.members;
      return combine(members.map(m => {
        const value = (c.kind === "actor_min_stat" || c.useEffective ? m.effectiveStats : m.stats)?.[c.stat];
        return value === undefined ? "unknown" : value >= c.min;
      }), false);
    }
    case "actor_has_tag": return ctx.members?.[0]?.tags?.includes(c.tag) ?? "unknown";
    case "co_located_with": {
      const other = ctx.locations?.[c.operativeId];
      if (other === null) return false;
      return ctx.location && other ? sameLocation(ctx.location, other) : "unknown";
    }
    case "mission_code_in": return ctx.missionCode === undefined ? "unknown"
      : ctx.missionCode !== null && c.codes.includes(ctx.missionCode);
  }
}
