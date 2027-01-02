import { provinceObservation, provinceStacks } from "./province.js";
import type { Condition, MissionDef } from "../../core/campaign.js";
import type { ObservedState, PublicCatalog } from "../../core/client.js";
import type { EnvironId, MissionCode, OperativeId, Role } from "../../core/ids.js";
import { getBaseStat, getEffectiveOperativeStat } from "../../core/operative-stats.js";
import { isLoyaltyLocked, oppositeRole, shiftLoyaltyValue } from "../queries/tables.js";

type Declaration = Readonly<Record<string, unknown>>;

/** Partition legacy declarations by owner before applying manifest order to each group. */
export function normalizeMissionAssignDeclarations(payload: Declaration, manifest: readonly { id: string }[],
  owner: (item: string) => string | null | undefined): Declaration[] | null {
  const groups = "assignments" in payload ? payload["assignments"] : [payload];
  if (!Array.isArray(groups)) return null;
  const assigned = new Set<string>();
  function read(source: Declaration): string[] | null {
    if ("declaredItemIds" in source && "declaredPossessionIds" in source) return null;
    const raw = "declaredItemIds" in source ? source["declaredItemIds"] :
      "declaredPossessionIds" in source ? source["declaredPossessionIds"] : [];
    if (!Array.isArray(raw)) return null;
    for (const id of raw) {
      if (typeof id !== "string" || assigned.has(id) || !manifest.some(p => p.id === id)) return null;
      assigned.add(id);
    }
    return raw;
  }
  const items = new Map<string, number>();
  const members: string[][] = [];
  for (const [index, g] of groups.entries()) {
    if (!g || typeof g !== "object" || Array.isArray(g)) return null;
    const ids = "memberIds" in g ? g.memberIds : [];
    if (!Array.isArray(ids) || ids.some(id => typeof id !== "string") || new Set(ids).size !== ids.length ||
        (g.isCamp && ids.length)) return null;
    members.push(ids);
    const declarations = read(g);
    if (!declarations) return null;
    for (const id of declarations) {
      if (!ids.includes(owner(id))) return null;
      items.set(id, index);
    }
  }
  const root = "assignments" in payload ? read(payload) : [];
  if (!root) return null;
  for (const id of root) {
    const op = owner(id);
    const indices = members.flatMap((ids, i) => op && ids.includes(op) ? [i] : []);
    if (indices.length !== 1) return null;
    items.set(id, indices[0]!);
  }
  return groups.map((g: Declaration, i) => {
    const { declaredItemIds, ...rest } = g;
    return { ...rest, declaredPossessionIds: manifest.filter(p => items.get(p.id) === i).map(p => p.id) };
  });
}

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
  readonly location?: { readonly kind: "orbit"; readonly planetId: string };
  readonly sovereignEligible?: boolean;
  readonly friendlyPrisonerInOrbit?: boolean;
  readonly environId?: EnvironId;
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

type ConditionArea = Pick<ObservedEnviron, "operatives" | "military" | "missionGroups" | "hasInsurgentCamp"> &
  { readonly id: string | null };

export function evaluateObservedCondition(
  cond: Condition,
  view: ObservedState,
  catalog: PublicCatalog,
  planet: ObservedPlanet,
  environ: ConditionArea,
  candidate: ObservedMissionAssignmentCandidate,
): boolean | "unknown" {
  const province = catalog.ruleset.tier === "province";
  const enemyRole = oppositeRole(candidate.role);
  const envDef = environ.id === null ? undefined : findEnvironInCatalog(catalog, environ.id);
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
      if (province && enemyRole !== view.viewerRole) return "unknown";
      const hasEnemyMil = environ.military.some(
        (m) => m.role === enemyRole && (m.kind === "revealed_unit" || m.count > 0),
      );
      if (!hasEnemyMil) return false;
      return environ.operatives.some((o) => {
        if (o.role !== enemyRole || o.lane !== "military_stack") return false;
        const c = province ? [...catalog.characters, ...catalog.substituteTemplates ?? []]
          .find(x => x.id === (o.characterDefId ?? o.id)) : catalog.characters.find((x) => x.id === o.id);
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

    case "sovereign_eligible": {
      if (!province) return candidate.sovereignEligible === true;
      if (planet.controlState === "rebellion" && !catalog.ruleset.variantFlags.expandedSovereignActivationAndPolitics)
        return false;
      const observed = provinceObservation(view).sovereigns;
      return !!catalog.sovereigns?.some(s => {
        const runtime = Object.entries(observed ?? {}).find(([key, value]) =>
          ("sovereignId" in value ? value.sovereignId : key) === s.id)?.[1];
        if (!runtime || ("status" in runtime ? runtime.status !== "unsummoned" :
            runtime.activated || runtime.capturedOrRemoved || runtime.assassinated) ||
            s.homePlanetId !== planet.id || s.homeEnvironId !== environ.id ||
            !s.sovereignConfig.alignmentEligibility.includes(candidate.role)) return false;
        const populations = catalog.systems.flatMap(sys => sys.planets).find(p => p.id === planet.id)?.starFaringPopulations ?? [];
        if (populations.length > 1 && !s.homePopulationId) return false;
        const home = s.homePopulationId ?? populations[0];
        let regional = 0, matching = 0;
        for (const sys of catalog.systems) for (const p of sys.planets) {
          const state = view.planets?.find(v => v.id === p.id)?.controlState;
          if (state !== "rebellion" && state !== "insurgent_controlled") continue;
          if (sys.provinceId === s.provinceId) regional++;
          if (home && p.starFaringPopulations?.includes(home)) matching++;
        }
        return Math.max(regional, matching) >= (s.sovereignConfig.activationThreshold ?? 2);
      });
    }
    case "friendly_prisoner_in_orbit": return province ? provinceStacks(view).some(a =>
      a.kind === "orbit" && a.id === planet.id && a.stack.operatives.some(o =>
        o.role === candidate.role && o.lane === "prisoner")) : candidate.friendlyPrisonerInOrbit === true;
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
      if (province && targetRole !== view.viewerRole) return "unknown";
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
      if (province && (candidate.role !== "insurgent" || view.viewerRole !== "insurgent" ||
          candidate.possessionDeckNonEmpty === undefined)) return "unknown";
      if (candidate.possessionDeckNonEmpty !== undefined) {
        return candidate.possessionDeckNonEmpty;
      }
      return catalog.possessions.length > 0;

    case "co_assigned_mission_can_reach_loyalty": {
      if (province && candidate.coAssignedCodesInEnviron === undefined) return "unknown";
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

    case "actor_min_stat":
    case "group_any_min_stat": {
      const members = cond.kind === "actor_min_stat" ? candidate.memberIds.slice(0, 1) : candidate.memberIds;
      const effective = cond.kind === "actor_min_stat" || cond.useEffective;
      if (province && effective && candidate.role !== view.viewerRole) return "unknown";
      return members.some((id) => {
        const op = environ.operatives.find((o) => o.id === id);
        const character = province ? [...catalog.characters, ...catalog.substituteTemplates ?? []]
          .find(c => c.id === (op?.characterDefId ?? id)) : catalog.characters.find((c) => c.id === id);
        if (op === undefined || character === undefined) return false;
        const value = effective
          ? getEffectiveOperativeStat(
              { wounds: op.wounds, activeModifiers: op.statModifiers ?? [] }, character, cond.stat,
            )
          : getBaseStat(character, cond.stat);
        return value >= cond.min;
      });
    }

    case "actor_has_tag": {
      if (primaryOpId === undefined) return false;
      const op = environ.operatives.find(o => o.id === primaryOpId);
      const c = province ? [...catalog.characters, ...catalog.substituteTemplates ?? []]
        .find(x => x.id === (op?.characterDefId ?? primaryOpId)) : catalog.characters.find((x) => x.id === primaryOpId);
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
    case "any_of": {
      const decisive = cond.kind === "any_of";
      let unknown = false;
      for (const sub of cond.conditions) {
        const value = evaluateObservedCondition(sub, view, catalog, planet, environ, candidate);
        if (value === decisive) return decisive;
        if (value === "unknown") unknown = true;
      }
      return unknown ? "unknown" : !decisive;
    }
    case "not": {
      const value = evaluateObservedCondition(cond.condition, view, catalog, planet, environ, candidate);
      return value === "unknown" ? value : !value;
    }
  }
}

// Describe the condition itself. The caller decides whether its presence or absence blocks the order.
function conditionLabel(cond: Condition, catalog: PublicCatalog): string {
  const words = (value: string) => value.replaceAll("_", " ");
  const level = (n: number) => n === -2 ? "Unrest (−2)" : String(n);
  switch (cond.kind) {
    case "planet_control_state": return "planet status of " + cond.states.map(words).join(" or ");
    case "planet_loyalty_in": return "loyalty at " + cond.levels.map(level).join(" or ");
    case "has_coup_rating": return cond.expected ? "a Coup rating here" : "a site without a Coup rating";
    case "has_coup_marker": return cond.expected ? "a Coup marker" : "a planet without a Coup marker";
    case "friendly_camp_in_environ": return cond.expected ? "a friendly camp here" : "a site without a friendly camp";
    case "enemy_present_in_environ": return cond.unitKind === "any" ? "an enemy presence here" : "an enemy " + cond.unitKind + " presence here";
    case "detected_enemy_operative_present": return "a detected enemy operative in this " + cond.scope;
    case "base_state": return (cond.owner === "actor" ? "a friendly" : "an enemy") + " defense base that is " +
      cond.status + (cond.minLevel === undefined ? "" : " at level " + cond.minLevel + " or higher");
    case "sovereign_eligible": return "an eligible sovereign at home";
    case "friendly_prisoner_in_orbit": return "a friendly prisoner in orbit";
    case "friendly_prisoner_present": return "a friendly prisoner in this " + cond.scope;
    case "enemy_prisoner_present": return "an enemy prisoner in this " + cond.scope;
    case "group_any_min_stat": return "a group member with " + cond.stat + " of at least " + cond.min;
    case "pool_nonempty": return "an operative in reserve";
    case "possession_deck_nonempty": return "a nonempty possession deck";
    case "co_assigned_mission_can_reach_loyalty":
      return "a " + cond.codes.join(" or ") + " mission assigned here that can reach " + level(cond.level);
    case "actor_role": return "the " + cond.role + " side";
    case "actor_kind": return cond.is === "camp" ? "a camp" : "an operative group";
    case "actor_min_stat": return cond.stat + " of at least " + cond.min;
    case "actor_has_tag": return "the " + words(cond.tag) + " trait";
    case "planet_controlled_by": return cond.controller === "none" ? "an uncontrolled planet" :
      "control by " + (cond.controller === "actor" ? "your side" : "the " + cond.controller);
    case "loyalty_favors": return "loyalty favoring the " + words(cond.side) + " side";
    case "environ_type_in": return cond.types.join(" or ") + " terrain";
    case "enemy_leader_with_military": return "an enemy leader with troops here";
    case "active_operatives_lte_starting_count": return "no more than the starting number of active operatives";
    case "co_located_with": return (catalog.characters.find(c => c.id === cond.operativeId)?.name ?? "a specific operative") + " here";
    case "mission_code_in": return "mission " + cond.codes.join(" or ");
    case "not": return "the absence of " + conditionLabel(cond.condition, catalog);
    case "all_of":
    case "any_of": return "(" + cond.conditions.map(c => conditionLabel(c, catalog))
      .join(cond.kind === "all_of" ? " and " : " or ") + ")";
  }
}

function describeConditionFailure(cond: Condition, met: (c: Condition) => boolean, catalog: PublicCatalog): string {
  if (cond.kind === "not") return "Blocked by " + conditionLabel(cond.condition, catalog) + ".";
  if (cond.kind === "all_of" || cond.kind === "any_of") {
    const reasons = cond.conditions.filter(c => !met(c)).map(c => describeConditionFailure(c, met, catalog));
    return [...new Set(reasons)].map((text, i) => i === 0 || cond.kind === "all_of" ? text :
      "Or " + text.charAt(0).toLowerCase() + text.slice(1)).join(" ");
  }
  return "Requires " + conditionLabel(cond, catalog) + ".";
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
  const province = catalog.ruleset.tier === "province";
  const orbit = province && candidate.location?.kind === "orbit" ? candidate.location.planetId : undefined;
  const planet = view.planets?.find(p => p.id === orbit);
  const box = orbit && provinceObservation(view).orbits?.[orbit];
  const loc = orbit ? planet && box ? { planet, environ: { ...box, id: null, hasInsurgentCamp: false,
    missionGroups: box.missionGroups ?? [] } } : null : findObservedLocation(view, candidate.environId ?? "");
  if (province && (["H", "Q"].includes(candidate.missionCode) || (orbit && candidate.missionCode !== "J")))
    reasons.push("Mission unavailable at this location.");
  if (orbit && box) {
    if (catalog.ruleset.corrections.enforceSingleOrbitalRescuePerOrbit && box.orbitalRescueUsedThisPhase)
      reasons.push("Rescue already attempted in this orbit.");
    if (!box.operatives.some(o => o.role === candidate.role && o.lane === "prisoner"))
      reasons.push("A friendly orbital prisoner is required.");
    if (!box.operatives.some(o => {
      const def = [...catalog.characters, ...catalog.substituteTemplates ?? []].find(c => c.id === (o.characterDefId ?? o.id));
      return candidate.memberIds.includes(o.id) && o.transportId && !o.transportDamaged &&
        catalog.transports.some(t => t.id === o.transportId && t.passengers >= candidate.memberIds.length + 1) &&
        !box.transports?.some(t => (t.id ?? t.transportId) === o.transportId && (t.damaged || t.ownerOperativeId !== o.id)) &&
        def && getEffectiveOperativeStat({ wounds: o.wounds, activeModifiers: o.statModifiers ?? [] }, def, "navigation") >= 2;
    })) reasons.push("Rescue requires an owner-pilot with navigation 2.");
  }
  if (loc === null) {
    return { eligible: false, reasons: [`Unknown environ "${candidate.environId}".`] };
  }
  const missionDef: MissionDef | undefined = catalog.missions.find(
    (m) => m.code === candidate.missionCode && m.role === candidate.role && (!province ||
      (m.availableTiers.includes("province") && (m.locationScope ?? "environ") === (orbit ? "orbit_prisoner" : "environ"))),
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
  if (duplicateOnBoard && (!orbit || catalog.ruleset.corrections.enforceSingleOrbitalRescuePerOrbit)) {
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

  const met = (cond: Condition) => evaluateObservedCondition(cond, view, catalog, loc.planet, loc.environ, candidate) !== false;
  for (const cond of missionDef.assignPrerequisites) {
    if (!met(cond)) {
      const reason = describeConditionFailure(cond, met, catalog);
      if (!reasons.some(item => item.toLowerCase() === reason.toLowerCase())) reasons.push(reason);
    }
  }

  return {
    eligible: reasons.length === 0,
    reasons,
  };
}
