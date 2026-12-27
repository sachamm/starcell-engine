import type { Condition, MissionDef } from "../../core/campaign.js";
import type { ObservedState, PublicCatalog } from "../../core/client.js";
import type { EnvironId, MissionCode, OperativeId, Role } from "../../core/ids.js";
import { isLoyaltyLocked, oppositeRole, shiftLoyaltyValue } from "../queries/tables.js";

const CAMP_ALLOWED_MISSION_CODES: ReadonlySet<MissionCode> = new Set([
  "D",
  "C",
  "S",
  "I",
  "T",
  "F",
]);

type ObservedPlanet = NonNullable<ObservedState["planets"]>[number];
type ObservedEnviron = ObservedPlanet["environs"][number];

export interface ObservedMissionAssignmentCandidate {
  readonly environId: EnvironId;
  readonly missionCode: MissionCode;
  readonly role: Role;
  readonly memberIds: readonly OperativeId[];
  readonly isCamp: boolean;
  readonly targetOperativeId?: OperativeId | null;
  readonly coAssignedCodesInEnviron?: readonly MissionCode[];
  readonly reservePoolNonEmpty?: boolean;
  readonly possessionDeckNonEmpty?: boolean;
  readonly activeOperativesLteStartingCount?: boolean;
  readonly excludedMissionCodes?: readonly MissionCode[];
}

export interface MissionPrerequisiteEvaluation {
  readonly eligible: boolean;
  readonly reasons: readonly string[];
}

function findEnvironInCatalog(catalog: PublicCatalog, environId: EnvironId) {
  for (const sys of catalog.systems) {
    for (const p of sys.planets) {
      const e = p.environs.find((x) => x.id === environId);
      if (e !== undefined) return e;
    }
  }
  return undefined;
}

function findObservedLocation(
  view: ObservedState,
  environId: EnvironId,
): { readonly planet: ObservedPlanet; readonly environ: ObservedEnviron } | null {
  for (const p of view.planets ?? []) {
    const e = p.environs.find((x) => x.id === environId);
    if (e !== undefined) return { planet: p, environ: e };
  }
  return null;
}

function getBaseCharStat(
  catalog: PublicCatalog,
  opId: OperativeId,
  stat: string,
): number {
  const c = catalog.characters.find((x) => x.id === opId);
  if (c === undefined) return 0;
  switch (stat) {
    case "combat":
      return c.combat;
    case "endurance":
      return c.endurance;
    case "intelligence":
      return c.intelligence;
    case "leadership":
      return c.leadership;
    case "diplomacy":
      return c.diplomacy;
    case "navigation":
      return c.navigation;
    default:
      return 0;
  }
}

function evaluateObservedCondition(
  cond: Condition,
  view: ObservedState,
  catalog: PublicCatalog,
  planet: ObservedPlanet,
  environ: ObservedEnviron,
  candidate: ObservedMissionAssignmentCandidate,
): boolean {
  const enemyRole = oppositeRole(candidate.role);
  const envDef = findEnvironInCatalog(catalog, environ.id);
  const actorKind = candidate.isCamp ? "camp" : "operative_group";
  const primaryOpId = candidate.memberIds[0];

  switch (cond.kind) {
    case "actor_role":
      return candidate.role === cond.role;

    case "actor_kind":
      return actorKind === cond.is;

    case "planet_control_state":
      return cond.states.includes(planet.controlState);

    case "planet_controlled_by": {
      if (cond.controller === "actor") return planet.actualController === candidate.role;
      if (cond.controller === "opponent") return planet.actualController === enemyRole;
      if (cond.controller === "none") return planet.actualController === "neither";
      return planet.actualController === cond.controller;
    }

    case "planet_loyalty_in":
      return planet.loyalty !== null && cond.levels.includes(planet.loyalty);

    case "loyalty_favors": {
      if (planet.loyalty === null) return false;
      const side =
        cond.side === "phasing"
          ? candidate.role
          : cond.side === "non_phasing"
            ? enemyRole
            : cond.side;
      return side === "hegemony" ? planet.loyalty > 0 : planet.loyalty < 0;
    }

    case "environ_type_in":
      return envDef !== undefined && cond.types.includes(envDef.environType);

    case "has_coup_rating":
      return (envDef?.coupRating !== null && envDef?.coupRating !== undefined) === cond.expected;

    case "has_coup_marker":
      return planet.coupMarker === cond.expected;

    case "friendly_camp_in_environ": {
      const hasCamp = candidate.role === "insurgent" && environ.hasInsurgentCamp;
      return hasCamp === cond.expected;
    }

    case "enemy_present_in_environ": {
      const hasEnemyMil = environ.military.some(
        (m) => m.role === enemyRole && (m.kind === "revealed_unit" || m.count > 0),
      );
      const hasEnemyOp = environ.operatives.some(
        (o) =>
          o.role === enemyRole &&
          (o.lane === "military_stack" || o.lane === "mission_stack"),
      );
      if (cond.unitKind === "military") return hasEnemyMil;
      if (cond.unitKind === "operative") return hasEnemyOp;
      return hasEnemyMil || hasEnemyOp;
    }

    case "detected_enemy_operative_present": {
      const envsToCheck = cond.scope === "environ" ? [environ] : planet.environs;
      return envsToCheck.some((e) =>
        e.operatives.some(
          (o) =>
            o.role === enemyRole &&
            (o.lane === "military_stack" || (o.lane === "mission_stack" && o.detected)),
        ),
      );
    }

    case "enemy_leader_with_military": {
      const hasEnemyMil = environ.military.some(
        (m) => m.role === enemyRole && (m.kind === "revealed_unit" || m.count > 0),
      );
      if (!hasEnemyMil) return false;
      return environ.operatives.some((o) => {
        if (o.role !== enemyRole || o.lane !== "military_stack") return false;
        const c = catalog.characters.find((x) => x.id === o.id);
        return c !== undefined && c.leadership >= 1;
      });
    }

    case "base_state": {
      const expectedController = cond.owner === "actor" ? candidate.role : enemyRole;
      if (planet.actualController !== expectedController) return false;
      if (planet.pdbStatus !== cond.status) return false;
      if (cond.minLevel !== undefined && planet.pdbLevel < cond.minLevel) return false;
      return true;
    }

    case "friendly_prisoner_present": {
      const envsToCheck = cond.scope === "environ" ? [environ] : planet.environs;
      return envsToCheck.some((e) =>
        e.operatives.some((o) => o.role === candidate.role && o.lane === "prisoner"),
      );
    }

    case "enemy_prisoner_present": {
      const envsToCheck = cond.scope === "environ" ? [environ] : planet.environs;
      return envsToCheck.some((e) =>
        e.operatives.some((o) => o.role === enemyRole && o.lane === "prisoner"),
      );
    }

    case "pool_nonempty": {
      const targetRole: Role = cond.role === "actor" ? candidate.role : cond.role;
      if (targetRole === candidate.role && candidate.reservePoolNonEmpty !== undefined) {
        return candidate.reservePoolNonEmpty;
      }
      const roleChars = catalog.characters.filter((c) => c.role === targetRole);
      if (roleChars.length === 0) return false;
      const activeIds = new Set<string>();
      for (const p of view.planets ?? []) {
        for (const e of p.environs) {
          for (const o of e.operatives) {
            if (o.role === targetRole) activeIds.add(o.id);
          }
        }
      }
      const eliminatedCount = view.eliminatedOperativeCountsByRole?.[targetRole] ?? 0;
      return roleChars.length > activeIds.size + eliminatedCount;
    }

    case "active_operatives_lte_starting_count":
      if (candidate.activeOperativesLteStartingCount !== undefined) {
        return candidate.activeOperativesLteStartingCount;
      }
      return true;

    case "possession_deck_nonempty":
      if (candidate.possessionDeckNonEmpty !== undefined) {
        return candidate.possessionDeckNonEmpty;
      }
      return catalog.possessions.length > 0;

    case "co_assigned_mission_can_reach_loyalty": {
      if (planet.loyalty === null || isLoyaltyLocked(planet.controlState)) return false;
      const coCodes = new Set<MissionCode>();
      for (const grp of environ.missionGroups) {
        if (grp.role === candidate.role && !grp.aborted && cond.codes.includes(grp.missionCode)) {
          coCodes.add(grp.missionCode);
        }
      }
      for (const code of candidate.coAssignedCodesInEnviron ?? []) {
        if (cond.codes.includes(code)) coCodes.add(code);
      }
      let maxCombinedShift = 0;
      for (const code of coCodes) {
        const mDef = catalog.missions.find((m) => m.code === code && m.role === candidate.role);
        maxCombinedShift += mDef !== undefined ? mDef.maxLetters : 2;
      }
      if (maxCombinedShift <= 0) return false;
      const shifted = shiftLoyaltyValue(planet.loyalty, maxCombinedShift, "toward_actor", candidate.role);
      return candidate.role === "insurgent" ? shifted <= cond.level : shifted >= cond.level;
    }

    case "actor_min_stat": {
      if (primaryOpId === undefined) return false;
      const op = environ.operatives.find((o) => o.id === primaryOpId);
      let val = getBaseCharStat(catalog, primaryOpId, cond.stat);
      if (cond.stat === "combat" && op !== undefined) {
        val = Math.max(0, val - op.wounds);
      }
      return val >= cond.min;
    }

    case "group_any_min_stat": {
      // R-P2-2: Check ALL memberIds independently of ordering!
      for (const opId of candidate.memberIds) {
        const op = environ.operatives.find((o) => o.id === opId);
        let val = getBaseCharStat(catalog, opId, cond.stat);
        if (cond.useEffective && cond.stat === "combat" && op !== undefined) {
          val = Math.max(0, val - op.wounds);
        }
        if (val >= cond.min) return true;
      }
      return false;
    }

    case "actor_has_tag": {
      if (primaryOpId === undefined) return false;
      const c = catalog.characters.find((x) => x.id === primaryOpId);
      return c?.tags?.includes(cond.tag) ?? false;
    }

    case "co_located_with":
      return environ.operatives.some(
        (o) =>
          o.id === cond.operativeId &&
          (o.lane === "military_stack" || o.lane === "mission_stack"),
      );

    case "mission_code_in":
      return cond.codes.includes(candidate.missionCode);

    case "all_of":
      return cond.conditions.every((sub) =>
        evaluateObservedCondition(sub, view, catalog, planet, environ, candidate),
      );

    case "any_of":
      return cond.conditions.some((sub) =>
        evaluateObservedCondition(sub, view, catalog, planet, environ, candidate),
      );

    case "not":
      return !evaluateObservedCondition(cond.condition, view, catalog, planet, environ, candidate);
  }
}

function describeConditionFailure(cond: Condition): string {
  switch (cond.kind) {
    case "planet_control_state":
      return `Requires planet state in [${cond.states.join(", ")}].`;
    case "planet_loyalty_in":
      return `Requires planet loyalty in [${cond.levels.join(", ")}].`;
    case "has_coup_rating":
      return cond.expected ? "Environ has no Coup rating." : "Environ has a Coup rating.";
    case "has_coup_marker":
      return cond.expected ? "Planet requires a Coup marker." : "Planet already has a Coup marker.";
    case "friendly_camp_in_environ":
      return cond.expected ? "Requires a friendly Insurgent camp here." : "Insurgent camp already exists here.";
    case "enemy_present_in_environ":
      return `Requires enemy ${cond.unitKind} presence in this Environ.`;
    case "detected_enemy_operative_present":
      return `Requires a detected enemy operative in this ${cond.scope}.`;
    case "base_state":
      return `Requires ${cond.owner} defense base to be ${cond.status}.`;
    case "friendly_prisoner_present":
      return `Requires a friendly prisoner in this ${cond.scope}.`;
    case "enemy_prisoner_present":
      return `Requires an enemy prisoner in this ${cond.scope}.`;
    case "group_any_min_stat":
      return `Requires a group member with ${cond.stat} >= ${cond.min}.`;
    case "pool_nonempty":
      return "No reserve operatives available in pool.";
    case "possession_deck_nonempty":
      return "Possession deck is empty.";
    case "co_assigned_mission_can_reach_loyalty":
      return `Requires unrest (${cond.level}) or co-assigned ${cond.codes.join("/")} able to reach it.`;
    default:
      return `Prerequisite "${cond.kind}" is not met.`;
  }
}

/**
 * Shared browser-safe mission assignment prerequisite evaluator (U-P1-1, R-P2-3).
 * Used by both `missions.assign` legal builder option gating and `validateIntent`.
 */
export function evaluateObservedMissionPrerequisites(
  view: ObservedState,
  catalog: PublicCatalog,
  candidate: ObservedMissionAssignmentCandidate,
): MissionPrerequisiteEvaluation {
  const reasons: string[] = [];
  const loc = findObservedLocation(view, candidate.environId);
  if (loc === null) {
    return { eligible: false, reasons: [`Unknown environ "${candidate.environId}".`] };
  }
  const missionDef: MissionDef | undefined = catalog.missions.find(
    (m) => m.code === candidate.missionCode && m.role === candidate.role,
  );
  if (missionDef === undefined) {
    return {
      eligible: false,
      reasons: [`Mission "${candidate.missionCode}" is not available for ${candidate.role}.`],
    };
  }
  if (!missionDef.availableTiers.includes(catalog.ruleset.tier)) {
    reasons.push(`Mission "${candidate.missionCode}" is not available in ${catalog.ruleset.tier} tier.`);
  }

  // Duplicate code in same Environ check (against already-active groups on view)
  const duplicateOnBoard = loc.environ.missionGroups.some(
    (g) => g.role === candidate.role && g.missionCode === candidate.missionCode && !g.aborted,
  );
  if (duplicateOnBoard) {
    reasons.push(`Mission "${candidate.missionCode}" is already assigned in this Environ.`);
  }
  if (candidate.excludedMissionCodes?.includes(candidate.missionCode)) {
    reasons.push(`Mission "${candidate.missionCode}" is not eligible for assignment here.`);
  }

  if (candidate.isCamp) {
    if (candidate.role !== "insurgent") {
      reasons.push("Only Insurgent may assign a camp mission.");
    } else if (!loc.environ.hasInsurgentCamp) {
      reasons.push("No Insurgent camp in this Environ.");
    }
    if (!missionDef.allowedForCamp || !CAMP_ALLOWED_MISSION_CODES.has(candidate.missionCode)) {
      reasons.push(`Insurgent camp cannot perform mission "${candidate.missionCode}".`);
    }
  } else {
    if (candidate.memberIds.length === 0) {
      reasons.push("At least one eligible operative is required.");
    }
    for (const opId of candidate.memberIds) {
      const op = loc.environ.operatives.find((o) => o.id === opId);
      if (op === undefined || op.role !== candidate.role || op.lane !== "mission_stack") {
        reasons.push(`Operative "${opId}" is not in this Environ's mission stack.`);
      } else if (op.disabledThisPhase) {
        reasons.push(`Operative "${opId}" is disabled this phase.`);
      }
    }
  }

  // Assassination target validation
  if (candidate.missionCode === "A") {
    const enemyRole = oppositeRole(candidate.role);
    const detectedEnemies = loc.environ.operatives.filter(
      (o) =>
        o.role === enemyRole &&
        (o.lane === "military_stack" || (o.lane === "mission_stack" && o.detected)),
    );
    if (candidate.targetOperativeId !== undefined && candidate.targetOperativeId !== null) {
      if (!detectedEnemies.some((e) => e.id === candidate.targetOperativeId)) {
        reasons.push(`Assassination target "${candidate.targetOperativeId}" is not a detected enemy here.`);
      }
    } else if (detectedEnemies.length === 0) {
      reasons.push("Requires a detected enemy operative in this Environ.");
    }
  }

  for (const cond of missionDef.assignPrerequisites) {
    if (!evaluateObservedCondition(cond, view, catalog, loc.planet, loc.environ, candidate)) {
      reasons.push(describeConditionFailure(cond));
    }
  }

  return {
    eligible: reasons.length === 0,
    reasons,
  };
}
