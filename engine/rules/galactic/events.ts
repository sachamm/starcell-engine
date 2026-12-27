/**
 * Declarative `Effect[]` execution and phase-targeted activation for Tier 3 Galactic Events.
 *
 * Strictly browser-safe (zero `node:*` imports) and deterministic (uses host `state.rng`).
 */

import type { Condition, Effect, GalacticEventDef, PlanetarySecretDef, StatKey } from "../../core/campaign.js";
import { compareOrdinal } from "../../core/canonical.js";
import type {
  EntityId,
  EnvironId,
  MissionCode,
  OperativeId,
  PdbLevel,
  PlanetId,
  Role,
  UnitId,
} from "../../core/ids.js";
import type { PresentationBeat } from "../../core/presentation.js";
import { nextInt, rollDie } from "../../core/rng.js";
import { clampLoyalty } from "../queries/galactic-queries.js";
import { classifyMilitaryPresence, lookupPlanetControlCell } from "../tables/planet-control.js";
import { appendPresentationBeat, makePatch } from "./beats.js";
import type {
  ActiveGalacticEventModifier,
  GalacticEnvironState,
  GalacticMissionPhaseFlags,
  GalacticOperativeState,
  GalacticPlanetState,
  GalacticState,
  GalacticStepResult,
  GalacticUnitState,
  GalacticUnitTemplate,
  PendingQuestioningResolutionState,
} from "./types.js";

export interface EffectExecutionScope {
  readonly planetId?: PlanetId;
  readonly environId?: EnvironId;
  readonly actorRole?: Role;
  readonly actorOperativeId?: OperativeId;
  readonly missionGroupOperativeIds?: readonly OperativeId[];
  readonly designatedTargetOperativeId?: OperativeId;
  readonly chosenOptionId?: string;
  readonly chosenOptionIds?: readonly string[];
  readonly actorKind?: "operative_group" | "camp";
  readonly missionCode?: MissionCode;
  readonly possessionDeckNonempty?: boolean;
  readonly coAssignedMissionCodes?: readonly MissionCode[];
  readonly startingOperativeCount?: number;
}

function isGalacticPlanetLoyaltyLocked(planet: GalacticPlanetState): boolean {
  return (
    planet.controlState === "rebellion" ||
    planet.controlState === "insurgent_controlled"
  );
}

function isGalacticPlanetCampInvalid(planet: GalacticPlanetState): boolean {
  return (
    planet.politicalState === "destroyed" ||
    planet.controlState === "rebellion" ||
    planet.controlState === "insurgent_controlled" ||
    planet.loyalty <= -1
  );
}

/**
 * Removes Insurgent camps from planets whose political state, control state, or loyalty
 * invalidates Insurgent camps (matching `enforceCampRemovalForPlanet`).
 */
export function enforceGalacticCampRemovalForPlanets(
  state: GalacticState,
  planetIds: Iterable<PlanetId>,
): GalacticState {
  let changed = false;
  const nextEnvirons: Record<EnvironId, GalacticEnvironState> = { ...state.environs };
  for (const pid of planetIds) {
    if (!Object.hasOwn(state.planets, pid)) {
      continue;
    }
    const planet = state.planets[pid]!;
    if (!isGalacticPlanetCampInvalid(planet)) {
      continue;
    }
    for (const eid of planet.environIds) {
      if (!Object.hasOwn(nextEnvirons, eid)) {
        continue;
      }
      const env = nextEnvirons[eid]!;
      if (env.friendlyCampRoles === undefined || !env.friendlyCampRoles.includes("insurgent")) {
        continue;
      }
      const remaining = env.friendlyCampRoles.filter((role) => role !== "insurgent");
      if (remaining.length > 0) {
        nextEnvirons[eid] = { ...env, friendlyCampRoles: remaining };
      } else {
        const { friendlyCampRoles: _removed, ...rest } = env;
        nextEnvirons[eid] = rest;
      }
      changed = true;
    }
  }
  return changed ? { ...state, environs: nextEnvirons } : state;
}

/**
 * Recomputes a single active planet's `actualController` (and instant Note 3 `rebellion_stopped`
 * conversion) from the shared Control Matrix without applying interphase-only Note 1.
 */
export function recomputeGalacticPlanetControl(
  planet: GalacticPlanetState,
  units: Readonly<Record<UnitId, GalacticUnitState>>,
  ruleset: GalacticState["ruleset"],
): GalacticPlanetState {
  if (planet.politicalState === "destroyed") {
    return planet;
  }
  let hasHegemonyMil = false;
  let hasInsurgentMil = false;
  for (const unit of Object.values(units)) {
    if (unit.status !== "on_map" || unit.planetId !== planet.id) {
      continue;
    }
    if (unit.role === "hegemony") hasHegemonyMil = true;
    if (unit.role === "insurgent") hasInsurgentMil = true;
  }
  const presence = classifyMilitaryPresence(hasHegemonyMil, hasInsurgentMil);
  const cell = lookupPlanetControlCell(
    planet.controlState,
    planet.pdbStatus,
    presence,
    ruleset,
  );
  if (cell.note3InstantHegemonyControl) {
    const hegCell = lookupPlanetControlCell(
      "hegemony_controlled",
      planet.pdbStatus,
      presence,
      ruleset,
    );
    if (
      planet.controlState === "hegemony_controlled" &&
      planet.actualController === hegCell.actualController
    ) {
      return planet;
    }
    return {
      ...planet,
      controlState: "hegemony_controlled",
      actualController: hegCell.actualController,
    };
  }
  if (planet.actualController === cell.actualController) {
    return planet;
  }
  return {
    ...planet,
    actualController: cell.actualController,
  };
}

/**
 * Recomputes `actualController` (and instant Note 3 conversion) for the specified planets
 * (or all planets if omitted), returning a shallowly updated map only when changed.
 */
export function recomputeGalacticPlanetsControl(
  planets: Readonly<Record<PlanetId, GalacticPlanetState>>,
  units: Readonly<Record<UnitId, GalacticUnitState>>,
  ruleset: GalacticState["ruleset"],
  targetPlanetIds?: Iterable<PlanetId>,
): Record<PlanetId, GalacticPlanetState> {
  const next: Record<PlanetId, GalacticPlanetState> = { ...planets };
  const ids = targetPlanetIds ?? Object.keys(planets);
  for (const pid of ids) {
    if (!Object.hasOwn(next, pid)) continue;
    next[pid] = recomputeGalacticPlanetControl(next[pid]!, units, ruleset);
  }
  return next;
}

/**
 * Syncs `pendingQuestioningResolution` against the latest operatives map so releasing
 * or eliminating either participant also clears any stale questioning completion token.
 */
export function syncPendingQuestioningResolution(
  state: GalacticState,
  operatives: Readonly<Record<OperativeId, GalacticOperativeState>>,
): PendingQuestioningResolutionState | null {
  const pending = state.pendingQuestioningResolution;
  if (pending === null) {
    return null;
  }
  const interrogator = Object.hasOwn(operatives, pending.interrogatorId)
    ? operatives[pending.interrogatorId]
    : undefined;
  if (interrogator === undefined || interrogator.questioningPrisonerId !== pending.prisonerId) {
    return null;
  }
  return pending;
}

function getOperativeStatValue(op: GalacticOperativeState, stat: StatKey): number {
  switch (stat) {
    case "intelligence":
      return op.intelligence;
    case "navigation":
      return op.navigation;
    case "leadership":
      return op.leadership ?? op.spaceLeadership;
    case "endurance":
      return op.maxEndurance;
    case "combat":
      return op.combat ?? 0;
    case "diplomacy":
      return op.diplomacy ?? 0;
    case "hiding":
      return op.hiding ?? 0;
    case "search":
      return op.search ?? 0;
    case "evasion":
      return op.evasion ?? 0;
    case "mission_bonus_draws":
    case "military_combat_shift":
    case "character_combat_shift":
    case "wound_reduction":
      return 0;
  }
}

function getScopedEnvirons(
  state: GalacticState,
  scope: EffectExecutionScope | undefined,
  activePlanets: readonly GalacticPlanetState[],
): readonly GalacticEnvironState[] {
  if (scope?.environId !== undefined) {
    const env = Object.hasOwn(state.environs, scope.environId)
      ? state.environs[scope.environId]
      : undefined;
    return env !== undefined && !env.devastated ? [env] : [];
  }
  const activePlanetIds = new Set(activePlanets.map((p) => p.id));
  return Object.values(state.environs).filter(
    (env) => !env.devastated && activePlanetIds.has(env.planetId),
  );
}

function matchesLocationScope(
  entity: { readonly planetId: PlanetId | null; readonly environId: EnvironId | null },
  scope: EffectExecutionScope | undefined,
): boolean {
  if (scope?.environId !== undefined && entity.environId !== scope.environId) {
    return false;
  }
  if (scope?.planetId !== undefined && entity.planetId !== scope.planetId) {
    return false;
  }
  return true;
}

function isOperativeActiveDeployed(op: GalacticOperativeState): boolean {
  return op.lane !== "eliminated" && op.lane !== "prisoner" && op.lane !== "reserve";
}

/**
 * Clears dangling questioning and guard references after prisoners are freed or operatives eliminated.
 */
export function clearDanglingQuestioningReferences(
  operatives: Readonly<Record<OperativeId, GalacticOperativeState>>,
): Record<OperativeId, GalacticOperativeState> {
  const next: Record<OperativeId, GalacticOperativeState> = {};
  for (const [oid, op] of Object.entries(operatives)) {
    let questioningPrisonerId = op.questioningPrisonerId;
    if (questioningPrisonerId !== null) {
      const target = operatives[questioningPrisonerId];
      if (op.lane === "eliminated" || target === undefined || target.lane !== "prisoner") {
        questioningPrisonerId = null;
      }
    }

    let guardedByOperativeId = op.guardedByOperativeId;
    if (guardedByOperativeId !== null) {
      const guard = operatives[guardedByOperativeId];
      if (op.lane !== "prisoner" || guard === undefined || guard.lane === "eliminated") {
        guardedByOperativeId = null;
      }
    }

    next[oid] =
      questioningPrisonerId !== op.questioningPrisonerId ||
      guardedByOperativeId !== op.guardedByOperativeId
        ? { ...op, questioningPrisonerId, guardedByOperativeId }
        : op;
  }
  return next;
}

/**
 * Clears phase-duration operative disabling applied by Galactic Events while leaving
 * manually set permanent `disabled: true` flags untouched.
 */
export function clearPhaseDisabledOperatives(state: GalacticState): GalacticState {
  let changed = false;
  const updatedOperatives: Record<OperativeId, GalacticOperativeState> = {};
  for (const [oid, op] of Object.entries(state.operatives)) {
    if (op.disabledUntilPhaseEnd === true) {
      changed = true;
      updatedOperatives[oid] = {
        ...op,
        disabled: false,
        disabledUntilPhaseEnd: false,
      };
    } else {
      updatedOperatives[oid] = op;
    }
  }
  return changed ? { ...state, operatives: updatedOperatives } : state;
}

function oppositeRole(role: Role): Role {
  return role === "hegemony" ? "insurgent" : "hegemony";
}

function resolveEffectOwnerRole(
  state: GalacticState,
  owner: "actor" | "opponent",
  scope?: EffectExecutionScope,
): Role {
  const actorRole = scope?.actorRole ?? state.activeRole;
  return owner === "actor" ? actorRole : oppositeRole(actorRole);
}

function evaluateGalacticCondition(
  state: GalacticState,
  condition: Condition,
  scope?: EffectExecutionScope,
): boolean {
  const actorRole = scope?.actorRole ?? state.activeRole;
  const activePlanets = Object.values(state.planets).filter(
    (p) =>
      p.politicalState === "active" &&
      (scope?.planetId === undefined || p.id === scope.planetId),
  );
  const scopedEnvirons = getScopedEnvirons(state, scope, activePlanets);
  const getScopedActorOperatives = (): GalacticOperativeState[] => {
    if (scope?.actorOperativeId !== undefined) {
      const op = Object.hasOwn(state.operatives, scope.actorOperativeId)
        ? state.operatives[scope.actorOperativeId]
        : undefined;
      return op !== undefined && isOperativeActiveDeployed(op) ? [op] : [];
    }
    return Object.values(state.operatives).filter(
      (op) =>
        op.role === actorRole &&
        isOperativeActiveDeployed(op) &&
        matchesLocationScope(op, scope),
    );
  };
  const getScopedGroupOperatives = (): GalacticOperativeState[] => {
    if (scope?.missionGroupOperativeIds !== undefined) {
      const result: GalacticOperativeState[] = [];
      for (const oid of new Set(scope.missionGroupOperativeIds)) {
        const op = Object.hasOwn(state.operatives, oid) ? state.operatives[oid] : undefined;
        if (op !== undefined && op.role === actorRole && isOperativeActiveDeployed(op)) {
          result.push(op);
        }
      }
      return result;
    }
    return getScopedActorOperatives();
  };

  switch (condition.kind) {
    case "all_of":
      return condition.conditions.every((c) => evaluateGalacticCondition(state, c, scope));
    case "any_of":
      return condition.conditions.some((c) => evaluateGalacticCondition(state, c, scope));
    case "not":
      return !evaluateGalacticCondition(state, condition.condition, scope);
    case "actor_role":
      return actorRole === condition.role;
    case "actor_kind":
      return (scope?.actorKind ?? "operative_group") === condition.is;
    case "planet_control_state":
      return activePlanets.some((p) => condition.states.includes(p.controlState));
    case "planet_controlled_by": {
      const targetController =
        condition.controller === "actor"
          ? actorRole
          : condition.controller === "opponent"
            ? oppositeRole(actorRole)
            : condition.controller === "none"
              ? "neither"
              : condition.controller;
      return activePlanets.some((p) => p.actualController === targetController);
    }
    case "planet_loyalty_in":
      return activePlanets.some((p) => condition.levels.includes(p.loyalty));
    case "loyalty_favors": {
      const side =
        condition.side === "phasing"
          ? actorRole
          : condition.side === "non_phasing"
            ? oppositeRole(actorRole)
            : condition.side;
      return activePlanets.some(
        (p) =>
          !isGalacticPlanetLoyaltyLocked(p) &&
          (side === "hegemony" ? p.loyalty > 0 : p.loyalty < 0),
      );
    }
    case "environ_type_in":
      return scopedEnvirons.some((env) => condition.types.includes(env.environType));
    case "has_coup_rating":
      return (
        scopedEnvirons.some((env) => env.coupRating !== undefined && env.coupRating !== null) ===
        condition.expected
      );
    case "has_coup_marker":
      return scopedEnvirons.some((env) => Boolean(env.hasCoupMarker)) === condition.expected;
    case "friendly_camp_in_environ":
      return (
        scopedEnvirons.some((env) => Boolean(env.friendlyCampRoles?.includes(actorRole))) ===
        condition.expected
      );
    case "pool_nonempty": {
      const role = condition.role === "actor" ? actorRole : condition.role;
      return Object.values(state.operatives).some(
        (op) => op.role === role && op.lane === "reserve",
      );
    }
    case "base_state": {
      const ownerRole = resolveEffectOwnerRole(state, condition.owner, scope);
      return activePlanets.some(
        (p) =>
          p.actualController === ownerRole &&
          p.pdbStatus === condition.status &&
          (condition.minLevel === undefined || p.pdbLevel >= condition.minLevel),
      );
    }
    case "enemy_present_in_environ": {
      const enemyRole = oppositeRole(actorRole);
      if (condition.unitKind === "military" || condition.unitKind === "any") {
        if (
          Object.values(state.units).some(
            (u) =>
              u.status === "on_map" &&
              u.role === enemyRole &&
              matchesLocationScope(u, scope),
          )
        ) {
          return true;
        }
      }
      if (condition.unitKind === "operative" || condition.unitKind === "any") {
        if (
          Object.values(state.operatives).some(
            (op) =>
              op.role === enemyRole &&
              isOperativeActiveDeployed(op) &&
              matchesLocationScope(op, scope),
          )
        ) {
          return true;
        }
      }
      return false;
    }
    case "detected_enemy_operative_present": {
      const enemyRole = oppositeRole(actorRole);
      return Object.values(state.operatives).some((op) => {
        if (op.role !== enemyRole || !isOperativeActiveDeployed(op) || !op.detected) {
          return false;
        }
        if (condition.scope === "environ" && scope?.environId !== undefined) {
          return op.environId === scope.environId;
        }
        return scope?.planetId === undefined || op.planetId === scope.planetId;
      });
    }
    case "enemy_leader_with_military": {
      const enemyRole = oppositeRole(actorRole);
      const enemyMilitaryEnvirons = new Set(
        Object.values(state.units)
          .filter(
            (u) =>
              u.status === "on_map" &&
              u.role === enemyRole &&
              u.environId !== null &&
              matchesLocationScope(u, scope),
          )
          .map((u) => u.environId!),
      );
      return Object.values(state.operatives).some(
        (op) =>
          op.role === enemyRole &&
          op.lane === "military_stack" &&
          op.environId !== null &&
          enemyMilitaryEnvirons.has(op.environId) &&
          (op.leadership ?? op.spaceLeadership) > 0,
      );
    }
    case "friendly_prisoner_present":
      return Object.values(state.operatives).some((op) => {
        if (op.role !== actorRole || op.lane !== "prisoner") {
          return false;
        }
        if (condition.scope === "environ" && scope?.environId !== undefined) {
          return op.environId === scope.environId;
        }
        return scope?.planetId === undefined || op.planetId === scope.planetId;
      });
    case "active_operatives_lte_starting_count": {
      if (scope?.startingOperativeCount === undefined) {
        return false;
      }
      const activeCount = Object.values(state.operatives).filter(
        (op) => op.role === actorRole && op.lane !== "eliminated" && op.lane !== "reserve",
      ).length;
      return activeCount <= scope.startingOperativeCount;
    }
    case "possession_deck_nonempty":
      return scope?.possessionDeckNonempty === true;
    case "co_assigned_mission_can_reach_loyalty": {
      const codes = scope?.coAssignedMissionCodes ?? [];
      if (!codes.some((code) => condition.codes.includes(code))) {
        return false;
      }
      return activePlanets.some((p) => {
        const delta = condition.level - p.loyalty;
        return Math.abs(delta) <= 2;
      });
    }
    case "actor_min_stat": {
      const actors = getScopedActorOperatives();
      if (actors.length === 0) {
        return false;
      }
      return actors.some((op) => getOperativeStatValue(op, condition.stat) >= condition.min);
    }
    case "group_any_min_stat": {
      const actors = getScopedGroupOperatives();
      if (actors.length === 0) {
        return false;
      }
      return actors.some((op) => getOperativeStatValue(op, condition.stat) >= condition.min);
    }
    case "actor_has_tag": {
      const actors = getScopedActorOperatives();
      return actors.some((op) => op.tags?.includes(condition.tag) === true);
    }
    case "co_located_with": {
      const target = Object.hasOwn(state.operatives, condition.operativeId)
        ? state.operatives[condition.operativeId]
        : undefined;
      if (target === undefined || !isOperativeActiveDeployed(target) || target.environId === null) {
        return false;
      }
      return getScopedActorOperatives().some((op) => op.environId === target.environId);
    }
    case "mission_code_in":
      return scope?.missionCode !== undefined && condition.codes.includes(scope.missionCode);
    default: {
      const _exhaustive: never = condition;
      void _exhaustive;
      return false;
    }
  }
}

function inferUnitCategory(tpl: GalacticUnitTemplate): GalacticUnitTemplate["category"] {
  if (tpl.category !== undefined) {
    return tpl.category;
  }
  if (
    tpl.recruitmentSources.includes("hq_only") ||
    tpl.unpaidUpkeepBehavior === "replace_or_remove" ||
    tpl.atrocityCapabilities.length > 0
  ) {
    return "elite";
  }
  if (tpl.spaceCombat > 0) {
    return "space";
  }
  if (tpl.role === "insurgent") {
    return tpl.mobile ? "insurgent_mobile" : "insurgent_garrison";
  }
  if (tpl.environCombat >= 2) {
    return "line";
  }
  return tpl.mobile ? "patrol" : "militia";
}

function appendEventModifier(
  state: GalacticState,
  eventId: EntityId,
  targetPhase: string,
  effect: Effect,
): GalacticState {
  const existing = state.galacticEvents.activeEventModifiers ?? [];
  const nextModifier: ActiveGalacticEventModifier = Object.freeze({
    eventId,
    targetPhase,
    effect,
    appliedOnTurn: state.turn,
  });
  return {
    ...state,
    galacticEvents: {
      ...state.galacticEvents,
      activeEventModifiers: [...existing, nextModifier],
    },
  };
}

function resolveChoiceSelections(scope?: EffectExecutionScope): readonly string[] {
  if (scope?.chosenOptionIds !== undefined) {
    return scope.chosenOptionIds;
  }
  return scope?.chosenOptionId !== undefined ? [scope.chosenOptionId] : [];
}

function applyRebellionUprisingRecruitment(
  state: GalacticState,
  planetId: PlanetId,
  preferredEnvironId?: EnvironId,
): GalacticState {
  const planet = Object.hasOwn(state.planets, planetId) ? state.planets[planetId] : undefined;
  if (planet === undefined || planet.politicalState !== "active") {
    return state;
  }

  const militiaTplId = Object.keys(state.unitTemplates)
    .sort(compareOrdinal)
    .find((tplId) => {
      const tpl = state.unitTemplates[tplId]!;
      const available = Object.hasOwn(state.unitPool, tplId) ? state.unitPool[tplId]! : 0;
      return (
        tpl.role === "insurgent" &&
        tpl.recruitmentSources.includes("uprising") &&
        available > 0
      );
    });

  const preferredEnv =
    preferredEnvironId !== undefined && Object.hasOwn(state.environs, preferredEnvironId)
      ? state.environs[preferredEnvironId]
      : undefined;
  const targetEnvironId =
    preferredEnv !== undefined && preferredEnv.planetId === planetId && !preferredEnv.devastated
      ? preferredEnv.id
      : ([...planet.environIds]
          .sort(compareOrdinal)
          .find((eid) => Object.hasOwn(state.environs, eid) && !state.environs[eid]!.devastated) ??
        null);

  let updatedUnits = state.units;
  let updatedPool = state.unitPool;
  let nextUnitSeq = state.nextUnitSeq;
  if (militiaTplId !== undefined && targetEnvironId !== null) {
    const unitId = `gal-unit-${nextUnitSeq}`;
    nextUnitSeq += 1;
    updatedUnits = {
      ...state.units,
      [unitId]: {
        id: unitId,
        templateId: militiaTplId,
        role: "insurgent",
        provinceId: planet.provinceId,
        planetId: planet.id,
        environId: targetEnvironId,
        status: "on_map",
        revealed: true,
      },
    };
    updatedPool = {
      ...state.unitPool,
      [militiaTplId]: state.unitPool[militiaTplId]! - 1,
    };
  }

  const secret = Object.hasOwn(state.planetarySecrets, planetId)
    ? state.planetarySecrets[planetId]
    : undefined;
  const secretExemptsCredit =
    secret !== undefined && !secret.permanentlyRemoved && secret.rebellionResourceExempt;
  const credit = secretExemptsCredit ? 0 : Math.max(0, Math.floor(planet.taxValue));
  const nextInsurgentResources = Math.min(
    Math.max(0, state.resourceCaps.insurgent),
    Math.max(0, state.resources.insurgent + credit),
  );
  const nextPlanets =
    updatedUnits !== state.units
      ? recomputeGalacticPlanetsControl(state.planets, updatedUnits, state.ruleset, [planetId])
      : state.planets;

  return {
    ...state,
    planets: nextPlanets,
    units: updatedUnits,
    unitPool: updatedPool,
    nextUnitSeq,
    resources: {
      ...state.resources,
      insurgent: nextInsurgentResources,
    },
  };
}

function applySingleGalacticEffect(
  state: GalacticState,
  effect: Effect,
  eventId: EntityId,
  targetPhase: string,
  appliedKinds: Effect["kind"][],
  scope: EffectExecutionScope | undefined,
  choiceCursor: { index: number },
): GalacticState {
  appliedKinds.push(effect.kind);
  const actorRole = scope?.actorRole ?? state.activeRole;
  const scopedPlanetId = scope?.planetId;

  switch (effect.kind) {
    case "conditional": {
      const branch = evaluateGalacticCondition(state, effect.when, scope)
        ? effect.then
        : (effect.else ?? []);
      return applyGalacticEffectList(
        state,
        branch,
        eventId,
        targetPhase,
        appliedKinds,
        scope,
        choiceCursor,
      );
    }

    case "choose_one": {
      const feasible = effect.options.filter(
        (opt) =>
          opt.feasibleWhen === undefined || evaluateGalacticCondition(state, opt.feasibleWhen, scope),
      );
      if (feasible.length === 0) {
        return state;
      }
      if (effect.chooser === "random") {
        let nextState = state;
        let chosen = feasible[0]!;
        if (feasible.length > 1) {
          const draw = nextInt(state.rng, 0, feasible.length - 1, "dice");
          nextState = { ...state, rng: draw.next };
          chosen = feasible[draw.value]!;
        }
        return applyGalacticEffectList(
          nextState,
          chosen.effects,
          eventId,
          targetPhase,
          appliedKinds,
          scope,
          choiceCursor,
        );
      }
      const selections = resolveChoiceSelections(scope);
      if (feasible.length === 1) {
        if (
          choiceCursor.index < selections.length &&
          selections[choiceCursor.index] === feasible[0]!.id
        ) {
          choiceCursor.index += 1;
        } else if (
          scope?.chosenOptionIds === undefined &&
          scope?.chosenOptionId !== undefined &&
          choiceCursor.index === 0 &&
          feasible[0]!.id !== scope.chosenOptionId
        ) {
          throw new Error(
            `Invalid choose_one option "${scope.chosenOptionId}" for event "${eventId}" (feasible: ${feasible[0]!.id}).`,
          );
        }
        return applyGalacticEffectList(
          state,
          feasible[0]!.effects,
          eventId,
          targetPhase,
          appliedKinds,
          scope,
          choiceCursor,
        );
      }
      const selectedId = selections[choiceCursor.index];
      choiceCursor.index += 1;
      const chosen =
        selectedId !== undefined
          ? feasible.find((opt) => opt.id === selectedId)
          : undefined;
      if (chosen === undefined) {
        throw new Error(
          `choose_one (${effect.chooser}) #${choiceCursor.index - 1} for event "${eventId}" requires an explicit chosenOptionId among: ${feasible.map((o) => o.id).join(", ")}.`,
        );
      }
      return applyGalacticEffectList(
        state,
        chosen.effects,
        eventId,
        targetPhase,
        appliedKinds,
        scope,
        choiceCursor,
      );
    }

    case "roll_table": {
      const drawn = rollDie(state.rng, 6, "dice");
      const nextState: GalacticState = { ...state, rng: drawn.next };
      const row = effect.rows.find((r) => drawn.value >= r.from && drawn.value <= r.to);
      if (row === undefined) {
        return nextState;
      }
      return applyGalacticEffectList(
        nextState,
        row.effects,
        eventId,
        targetPhase,
        appliedKinds,
        scope,
        choiceCursor,
      );
    }

    case "shift_loyalty": {
      const signedDelta =
        effect.direction === "toward_hegemony"
          ? effect.delta
          : effect.direction === "toward_insurgent"
            ? -effect.delta
            : effect.direction === "toward_actor"
              ? actorRole === "hegemony"
                ? effect.delta
                : -effect.delta
              : actorRole === "hegemony"
                ? -effect.delta
                : effect.delta;

      const updatedPlanets: Record<PlanetId, GalacticPlanetState> = { ...state.planets };
      const shiftedPlanetIds: PlanetId[] = [];
      const newlyRebelledPlanetIds: PlanetId[] = [];
      for (const pid of Object.keys(state.planets).sort(compareOrdinal)) {
        if (scopedPlanetId !== undefined && pid !== scopedPlanetId) continue;
        const planet = state.planets[pid]!;
        if (planet.politicalState !== "active" || isGalacticPlanetLoyaltyLocked(planet)) {
          continue;
        }
        shiftedPlanetIds.push(pid);
        const nextLoyalty = clampLoyalty(planet.loyalty + signedDelta);
        const triggerRebellion =
          effect.allowTriggerRebellion &&
          signedDelta < 0 &&
          planet.loyalty === -2 &&
          (planet.controlState === "hegemony_controlled" ||
            planet.controlState === "rebellion_stopped");
        if (triggerRebellion) {
          let hasHeg = false;
          let hasIns = false;
          for (const u of Object.values(state.units)) {
            if (u.status !== "on_map" || u.planetId !== pid) continue;
            if (u.role === "hegemony") hasHeg = true;
            if (u.role === "insurgent") hasIns = true;
          }
          const cell = lookupPlanetControlCell(
            "rebellion",
            planet.pdbStatus,
            classifyMilitaryPresence(hasHeg, hasIns),
            state.ruleset,
          );
          updatedPlanets[pid] = {
            ...planet,
            loyalty: nextLoyalty,
            controlState: "rebellion",
            actualController: cell.actualController,
          };
          newlyRebelledPlanetIds.push(pid);
        } else {
          updatedPlanets[pid] = {
            ...planet,
            loyalty: nextLoyalty,
          };
        }
      }
      let nextState: GalacticState = { ...state, planets: updatedPlanets };
      if (effect.placeCoupMarker === true && shiftedPlanetIds.length > 0) {
        const updatedEnvirons: Record<EnvironId, GalacticEnvironState> = { ...state.environs };
        let environsChanged = false;
        for (const pid of shiftedPlanetIds) {
          const explicitEnv =
            scope?.environId !== undefined && Object.hasOwn(state.environs, scope.environId)
              ? state.environs[scope.environId]
              : undefined;
          if (explicitEnv !== undefined && !explicitEnv.devastated && explicitEnv.planetId === pid) {
            if (!explicitEnv.hasCoupMarker) {
              updatedEnvirons[explicitEnv.id] = { ...explicitEnv, hasCoupMarker: true };
              environsChanged = true;
            }
            continue;
          }
          const nonDevastated = [...state.planets[pid]!.environIds]
            .sort(compareOrdinal)
            .map((eid) => (Object.hasOwn(state.environs, eid) ? state.environs[eid] : undefined))
            .filter((env): env is GalacticEnvironState => env !== undefined && !env.devastated);
          const coupRated = nonDevastated.filter(
            (env) => env.coupRating !== undefined && env.coupRating !== null,
          );
          const targets = coupRated.length > 0 ? coupRated : nonDevastated;
          for (const env of targets) {
            if (!env.hasCoupMarker) {
              updatedEnvirons[env.id] = { ...env, hasCoupMarker: true };
              environsChanged = true;
            }
          }
        }
        if (environsChanged) {
          nextState = { ...nextState, environs: updatedEnvirons };
        }
      }
      for (const pid of newlyRebelledPlanetIds) {
        nextState = applyRebellionUprisingRecruitment(nextState, pid, scope?.environId);
      }
      return enforceGalacticCampRemovalForPlanets(nextState, shiftedPlanetIds);
    }

    case "set_loyalty": {
      const updatedPlanets: Record<PlanetId, GalacticPlanetState> = { ...state.planets };
      const touchedPlanetIds: PlanetId[] = [];
      for (const pid of Object.keys(state.planets).sort(compareOrdinal)) {
        if (scopedPlanetId !== undefined && pid !== scopedPlanetId) continue;
        const planet = state.planets[pid]!;
        if (planet.politicalState !== "active" || isGalacticPlanetLoyaltyLocked(planet)) {
          continue;
        }
        updatedPlanets[pid] = { ...planet, loyalty: effect.level };
        touchedPlanetIds.push(pid);
      }
      return enforceGalacticCampRemovalForPlanets(
        { ...state, planets: updatedPlanets },
        touchedPlanetIds,
      );
    }

    case "start_rebellion": {
      const updatedPlanets: Record<PlanetId, GalacticPlanetState> = { ...state.planets };
      const rebelledPlanetIds: PlanetId[] = [];
      for (const pid of Object.keys(state.planets).sort(compareOrdinal)) {
        if (scopedPlanetId !== undefined && pid !== scopedPlanetId) continue;
        const planet = state.planets[pid]!;
        if (
          planet.politicalState !== "active" ||
          (planet.controlState !== "hegemony_controlled" &&
            planet.controlState !== "rebellion_stopped")
        ) {
          continue;
        }
        let hasHeg = false;
        let hasIns = false;
        for (const u of Object.values(state.units)) {
          if (u.status !== "on_map" || u.planetId !== pid) continue;
          if (u.role === "hegemony") hasHeg = true;
          if (u.role === "insurgent") hasIns = true;
        }
        const cell = lookupPlanetControlCell(
          "rebellion",
          planet.pdbStatus,
          classifyMilitaryPresence(hasHeg, hasIns),
          state.ruleset,
        );
        updatedPlanets[pid] = {
          ...planet,
          controlState: "rebellion",
          actualController: cell.actualController,
        };
        rebelledPlanetIds.push(pid);
      }
      let nextState: GalacticState = { ...state, planets: updatedPlanets };
      for (const pid of rebelledPlanetIds) {
        nextState = applyRebellionUprisingRecruitment(nextState, pid, scope?.environId);
      }
      return enforceGalacticCampRemovalForPlanets(nextState, rebelledPlanetIds);
    }

    case "stop_rebellion": {
      const updatedPlanets: Record<PlanetId, GalacticPlanetState> = { ...state.planets };
      const stoppedPlanetIds: PlanetId[] = [];
      for (const pid of Object.keys(state.planets).sort(compareOrdinal)) {
        if (scopedPlanetId !== undefined && pid !== scopedPlanetId) continue;
        const planet = state.planets[pid]!;
        if (
          planet.politicalState !== "active" ||
          (planet.controlState !== "rebellion" &&
            planet.controlState !== "insurgent_controlled")
        ) {
          continue;
        }
        updatedPlanets[pid] = recomputeGalacticPlanetControl(
          {
            ...planet,
            controlState: "rebellion_stopped",
            loyalty: -2,
          },
          state.units,
          state.ruleset,
        );
        stoppedPlanetIds.push(pid);
      }
      return enforceGalacticCampRemovalForPlanets(
        { ...state, planets: updatedPlanets },
        stoppedPlanetIds,
      );
    }

    case "set_pdb_status": {
      const ownerRole = resolveEffectOwnerRole(state, effect.owner, scope);
      const updatedPlanets: Record<PlanetId, GalacticPlanetState> = { ...state.planets };
      for (const pid of Object.keys(state.planets).sort(compareOrdinal)) {
        if (scopedPlanetId !== undefined && pid !== scopedPlanetId) continue;
        const planet = state.planets[pid]!;
        if (planet.politicalState !== "active" || planet.actualController !== ownerRole) continue;
        updatedPlanets[pid] = recomputeGalacticPlanetControl(
          { ...planet, pdbStatus: effect.status },
          state.units,
          state.ruleset,
        );
      }
      return { ...state, planets: updatedPlanets };
    }

    case "modify_pdb_level": {
      const ownerRole = resolveEffectOwnerRole(state, effect.owner, scope);
      const updatedPlanets: Record<PlanetId, GalacticPlanetState> = { ...state.planets };
      for (const pid of Object.keys(state.planets).sort(compareOrdinal)) {
        if (scopedPlanetId !== undefined && pid !== scopedPlanetId) continue;
        const planet = state.planets[pid]!;
        if (planet.politicalState !== "active" || planet.actualController !== ownerRole) continue;
        if (effect.effectiveOnly === true) {
          updatedPlanets[pid] = {
            ...planet,
            effectivePdbLevelDelta: (planet.effectivePdbLevelDelta ?? 0) + effect.delta,
          };
        } else {
          const clamped = Math.max(0, Math.min(2, planet.pdbLevel + effect.delta)) as PdbLevel;
          updatedPlanets[pid] = { ...planet, pdbLevel: clamped };
        }
      }
      return { ...state, planets: updatedPlanets };
    }

    case "establish_camp": {
      const targetEnvironId =
        scope?.environId ??
        (scope?.actorOperativeId !== undefined && Object.hasOwn(state.operatives, scope.actorOperativeId)
          ? (state.operatives[scope.actorOperativeId]!.environId ?? undefined)
          : undefined);
      if (targetEnvironId === undefined || !Object.hasOwn(state.environs, targetEnvironId)) {
        return state;
      }
      const env = state.environs[targetEnvironId]!;
      if (env.devastated) {
        return state;
      }
      const envPlanet = Object.hasOwn(state.planets, env.planetId)
        ? state.planets[env.planetId]
        : undefined;
      if (
        actorRole === "insurgent" &&
        (envPlanet === undefined || isGalacticPlanetCampInvalid(envPlanet))
      ) {
        return state;
      }
      const nextRoles = Array.from(
        new Set<Role>([...(env.friendlyCampRoles ?? []), actorRole]),
      ).sort(compareOrdinal);
      return {
        ...state,
        environs: {
          ...state.environs,
          [targetEnvironId]: {
            ...env,
            friendlyCampRoles: nextRoles,
          },
        },
      };
    }

    case "record_popular_surge": {
      const updatedPlanets: Record<PlanetId, GalacticPlanetState> = { ...state.planets };
      for (const pid of Object.keys(state.planets).sort(compareOrdinal)) {
        if (scopedPlanetId !== undefined && pid !== scopedPlanetId) continue;
        const planet = state.planets[pid]!;
        if (planet.politicalState !== "active") continue;
        const explicitEnv =
          scope?.environId !== undefined && Object.hasOwn(state.environs, scope.environId)
            ? state.environs[scope.environId]
            : undefined;
        const surgeEnvironId =
          explicitEnv !== undefined && explicitEnv.planetId === pid && !explicitEnv.devastated
            ? explicitEnv.id
            : ([...planet.environIds]
                .sort(compareOrdinal)
                .find((eid) => Object.hasOwn(state.environs, eid) && !state.environs[eid]!.devastated) ??
              null);
        updatedPlanets[pid] = {
          ...planet,
          popularSurgeEnvironId: surgeEnvironId,
        };
      }
      return { ...state, planets: updatedPlanets };
    }

    case "set_mission_phase_flag": {
      const activePlanets = Object.keys(state.planets)
        .sort(compareOrdinal)
        .map((pid) => state.planets[pid]!)
        .filter(
          (p) =>
            p.politicalState === "active" &&
            (scopedPlanetId === undefined || p.id === scopedPlanetId),
        );
      const scopedEnvirons = getScopedEnvirons(state, scope, activePlanets);
      if (scopedEnvirons.length === 0) {
        return state;
      }
      const updatedEnvirons: Record<EnvironId, GalacticEnvironState> = { ...state.environs };
      for (const env of scopedEnvirons) {
        const currentFlags: GalacticMissionPhaseFlags = env.missionPhaseFlags ?? {
          blockEnemySearch: false,
          blockCreatures: false,
          blockBonusDraws: false,
          extraBonusDraws: 0,
        };
        let nextFlags: GalacticMissionPhaseFlags = currentFlags;
        switch (effect.flag) {
          case "block_enemy_search":
            nextFlags = { ...currentFlags, blockEnemySearch: Boolean(effect.value) };
            break;
          case "block_creatures":
            nextFlags = { ...currentFlags, blockCreatures: Boolean(effect.value) };
            break;
          case "block_bonus_draws":
            nextFlags = { ...currentFlags, blockBonusDraws: Boolean(effect.value) };
            break;
          case "grant_extra_bonus_draw":
            nextFlags = {
              ...currentFlags,
              extraBonusDraws:
                currentFlags.extraBonusDraws + (typeof effect.value === "number" ? effect.value : 1),
            };
            break;
        }
        updatedEnvirons[env.id] = { ...env, missionPhaseFlags: nextFlags };
      }
      return { ...state, environs: updatedEnvirons };
    }

    case "set_intel_objective": {
      return {
        ...state,
        intelObjectiveAchievedByRole: {
          hegemony: state.intelObjectiveAchievedByRole?.hegemony ?? false,
          insurgent: state.intelObjectiveAchievedByRole?.insurgent ?? false,
          [actorRole]: true,
        },
        intelMissionVpByRole: {
          ...state.intelMissionVpByRole,
          [actorRole]: (state.intelMissionVpByRole[actorRole] ?? 0) + 1,
        },
      };
    }

    case "recruit_operative": {
      const reserves = Object.keys(state.operatives)
        .sort(compareOrdinal)
        .filter((oid) => {
          const op = state.operatives[oid]!;
          return op.role === actorRole && op.lane === "reserve";
        });
      if (reserves.length === 0 || effect.count <= 0) {
        return state;
      }

      const firstValidEnvironOnPlanet = (pid: PlanetId): EnvironId | null => {
        const planet = Object.hasOwn(state.planets, pid) ? state.planets[pid] : undefined;
        if (planet === undefined || planet.politicalState !== "active") {
          return null;
        }
        return (
          [...planet.environIds]
            .sort(compareOrdinal)
            .find((eid) => Object.hasOwn(state.environs, eid) && !state.environs[eid]!.devastated) ??
          null
        );
      };

      let deployPlanetId: PlanetId | null = null;
      let deployEnvironId: EnvironId | null = null;

      if (scope?.environId !== undefined && Object.hasOwn(state.environs, scope.environId)) {
        const env = state.environs[scope.environId]!;
        const planet = Object.hasOwn(state.planets, env.planetId) ? state.planets[env.planetId] : undefined;
        if (!env.devastated && planet !== undefined && planet.politicalState === "active") {
          deployPlanetId = env.planetId;
          deployEnvironId = env.id;
        }
      }
      if (deployEnvironId === null && scopedPlanetId !== undefined) {
        const eid = firstValidEnvironOnPlanet(scopedPlanetId);
        if (eid !== null) {
          deployPlanetId = scopedPlanetId;
          deployEnvironId = eid;
        }
      }
      if (
        deployEnvironId === null &&
        actorRole === "insurgent" &&
        !state.hq.destroyed &&
        state.hq.locationEnvironId !== null &&
        Object.hasOwn(state.environs, state.hq.locationEnvironId)
      ) {
        const hqEnv = state.environs[state.hq.locationEnvironId]!;
        const hqPlanet = Object.hasOwn(state.planets, hqEnv.planetId)
          ? state.planets[hqEnv.planetId]
          : undefined;
        if (!hqEnv.devastated && hqPlanet !== undefined && hqPlanet.politicalState === "active") {
          deployPlanetId = hqEnv.planetId;
          deployEnvironId = hqEnv.id;
        }
      }
      if (deployEnvironId === null) {
        const sortedPlanetIds = Object.keys(state.planets).sort(compareOrdinal);
        const controlledPlanetIds = sortedPlanetIds.filter(
          (pid) => state.planets[pid]!.actualController === actorRole,
        );
        for (const pid of [...controlledPlanetIds, ...sortedPlanetIds]) {
          const eid = firstValidEnvironOnPlanet(pid);
          if (eid !== null) {
            deployPlanetId = pid;
            deployEnvironId = eid;
            break;
          }
        }
      }
      if (deployPlanetId === null || deployEnvironId === null) {
        return state;
      }

      const inheritDetected = Object.values(state.operatives).some(
        (op) =>
          op.role === actorRole &&
          op.lane === "mission_stack" &&
          op.environId === deployEnvironId &&
          op.detected,
      );
      let nextRng = state.rng;
      const pool = [...reserves];
      const updatedOps = { ...state.operatives };
      for (let i = 0; i < effect.count && pool.length > 0; i += 1) {
        const draw = nextInt(nextRng, 0, pool.length - 1, "dice");
        nextRng = draw.next;
        const [oid] = pool.splice(draw.value, 1);
        const op = updatedOps[oid!]!;
        updatedOps[oid!] = {
          ...op,
          lane: "mission_stack",
          planetId: deployPlanetId,
          environId: deployEnvironId,
          detected: inheritDetected,
        };
      }
      return { ...state, rng: nextRng, operatives: updatedOps };
    }

    case "capture_mission_group": {
      const rawIds =
        scope?.missionGroupOperativeIds !== undefined
          ? [...new Set(scope.missionGroupOperativeIds)]
          : scope?.actorOperativeId !== undefined
            ? [scope.actorOperativeId]
            : Object.keys(state.operatives).filter((oid) => {
                const op = state.operatives[oid]!;
                return (
                  op.role === actorRole &&
                  op.lane === "mission_stack" &&
                  matchesLocationScope(op, scope)
                );
              });
      const candidates = rawIds
        .sort(compareOrdinal)
        .filter((oid) => {
          const op = Object.hasOwn(state.operatives, oid) ? state.operatives[oid] : undefined;
          return op !== undefined && op.role === actorRole && isOperativeActiveDeployed(op);
        });
      if (candidates.length === 0) {
        return state;
      }

      const captorRole = oppositeRole(actorRole);
      const sortedOpIds = Object.keys(state.operatives).sort(compareOrdinal);
      const updatedOps = { ...state.operatives };
      let changed = false;

      for (const oid of candidates) {
        const op = updatedOps[oid]!;
        if (effect.requireEnemyPresenceInEnviron) {
          if (op.environId === null) {
            continue;
          }
          const hasEnemyUnit = Object.values(state.units).some(
            (u) => u.status === "on_map" && u.role === captorRole && u.environId === op.environId,
          );
          const hasEnemyOp = Object.values(state.operatives).some(
            (other) =>
              other.role === captorRole &&
              isOperativeActiveDeployed(other) &&
              other.environId === op.environId,
          );
          if (!hasEnemyUnit && !hasEnemyOp) {
            continue;
          }
        }
        const guardId =
          op.environId !== null
            ? (sortedOpIds.find((otherId) => {
                const other = state.operatives[otherId]!;
                return (
                  other.role === captorRole &&
                  isOperativeActiveDeployed(other) &&
                  other.environId === op.environId
                );
              }) ?? null)
            : null;
        updatedOps[oid] = {
          ...op,
          lane: "prisoner",
          detected: false,
          guardedByOperativeId: guardId,
          disturbedThisTurn: false,
          suspendedQuestioningHealingPending: false,
        };
        changed = true;
      }
      if (!changed) {
        return state;
      }
      const cleanedOps = clearDanglingQuestioningReferences(updatedOps);
      return {
        ...state,
        operatives: cleanedOps,
        pendingQuestioningResolution: syncPendingQuestioningResolution(state, cleanedOps),
      };
    }

    case "subvert_enemy_units": {
      if (scope?.environId === undefined || !Object.hasOwn(state.environs, scope.environId)) {
        return state;
      }
      const env = state.environs[scope.environId]!;
      const envPlanet = Object.hasOwn(state.planets, env.planetId) ? state.planets[env.planetId] : undefined;
      if (env.devastated || envPlanet === undefined || envPlanet.politicalState !== "active") {
        return state;
      }
      const enemyRole = oppositeRole(actorRole);
      const enemyUnitIds = Object.keys(state.units)
        .sort(compareOrdinal)
        .filter((uid) => {
          const u = state.units[uid]!;
          return u.status === "on_map" && u.role === enemyRole && u.environId === env.id;
        });
      let chosenMatches: UnitId[] | null = null;
      let chosenCount = 0;
      for (const opt of effect.removeOptions) {
        const matching = enemyUnitIds.filter((uid) => {
          const tplId = state.units[uid]!.templateId;
          const tpl = Object.hasOwn(state.unitTemplates, tplId) ? state.unitTemplates[tplId] : undefined;
          return tpl !== undefined && inferUnitCategory(tpl) === opt.unitCategory;
        });
        if (matching.length >= opt.count) {
          chosenMatches = matching;
          chosenCount = opt.count;
          break;
        }
      }
      if (chosenMatches === null) {
        return state;
      }

      const updatedUnits: Record<UnitId, GalacticUnitState> = { ...state.units };
      for (const uid of chosenMatches.slice(0, chosenCount)) {
        const u = updatedUnits[uid]!;
        updatedUnits[uid] = {
          ...u,
          status: "eliminated",
          provinceId: null,
          planetId: null,
          environId: null,
        };
      }

      const updatedPool = { ...state.unitPool };
      let nextUnitSeq = state.nextUnitSeq;
      const spawnTplId = Object.keys(state.unitTemplates)
        .sort(compareOrdinal)
        .find((tplId) => {
          const tpl = state.unitTemplates[tplId]!;
          const available = Object.hasOwn(updatedPool, tplId) ? updatedPool[tplId]! : 0;
          if (tpl.role !== actorRole || available <= 0) {
            return false;
          }
          if (inferUnitCategory(tpl) !== effect.spawnUnitCategory) {
            return false;
          }
          if (effect.matchEnvironType && tpl.recruitmentCategory !== "any") {
            if (tpl.recruitmentCategory === "urban" && env.environType !== "urban") {
              return false;
            }
            if (tpl.recruitmentCategory === "space") {
              return false;
            }
            if (tpl.recruitmentCategory === "wild" && env.environType === "urban") {
              return false;
            }
          }
          return true;
        });
      if (spawnTplId !== undefined) {
        updatedPool[spawnTplId] = updatedPool[spawnTplId]! - 1;
        const unitId = `gal-unit-${nextUnitSeq}`;
        nextUnitSeq += 1;
        updatedUnits[unitId] = {
          id: unitId,
          templateId: spawnTplId,
          role: actorRole,
          provinceId: envPlanet.provinceId,
          planetId: env.planetId,
          environId: env.id,
          status: "on_map",
          revealed: true,
        };
      }

      const nextPlanets = recomputeGalacticPlanetsControl(
        state.planets,
        updatedUnits,
        state.ruleset,
        [env.planetId],
      );
      return {
        ...state,
        planets: nextPlanets,
        units: updatedUnits,
        unitPool: updatedPool,
        nextUnitSeq,
      };
    }

    case "eliminate_enemy_units": {
      const enemyRole = oppositeRole(actorRole);
      const updatedUnits: Record<UnitId, GalacticUnitState> = { ...state.units };
      const candidates: UnitId[] = [];
      const affectedPlanetIds = new Set<PlanetId>();
      for (const uid of Object.keys(state.units).sort(compareOrdinal)) {
        const unit = state.units[uid]!;
        if (unit.status !== "on_map" || unit.role !== enemyRole) {
          continue;
        }
        if (effect.targetScope === "environ" && scope?.environId !== undefined) {
          if (unit.environId !== scope.environId) {
            continue;
          }
        } else if (scopedPlanetId !== undefined && unit.planetId !== scopedPlanetId) {
          continue;
        }
        if (effect.staticMilitiaOnly === true) {
          const tpl = Object.hasOwn(state.unitTemplates, unit.templateId)
            ? state.unitTemplates[unit.templateId]
            : undefined;
          if (tpl === undefined || tpl.mobile === true || tpl.environCombat !== 1 || tpl.spaceCombat > 0) {
            continue;
          }
        }
        candidates.push(uid);
      }
      let nextRng = state.rng;
      const pool = [...candidates];
      let eliminated = 0;
      while (eliminated < effect.maxUnits && pool.length > 0) {
        let idx = 0;
        if (effect.chooser === "random" && pool.length > 1) {
          const draw = nextInt(nextRng, 0, pool.length - 1, "dice");
          nextRng = draw.next;
          idx = draw.value;
        }
        const [uid] = pool.splice(idx, 1);
        const unit = updatedUnits[uid!]!;
        if (unit.planetId !== null) {
          affectedPlanetIds.add(unit.planetId);
        }
        updatedUnits[uid!] = {
          ...unit,
          status: "eliminated",
          provinceId: null,
          planetId: null,
          environId: null,
        };
        eliminated += 1;
      }
      const nextPlanets =
        affectedPlanetIds.size > 0
          ? recomputeGalacticPlanetsControl(state.planets, updatedUnits, state.ruleset, affectedPlanetIds)
          : state.planets;
      return { ...state, rng: nextRng, units: updatedUnits, planets: nextPlanets };
    }

    case "reveal_enemy_military": {
      const enemyRole = oppositeRole(actorRole);
      const updatedUnits: Record<UnitId, GalacticUnitState> = { ...state.units };
      for (const uid of Object.keys(state.units).sort(compareOrdinal)) {
        const unit = state.units[uid]!;
        if (unit.status !== "on_map" || unit.role !== enemyRole || unit.revealed) {
          continue;
        }
        if (effect.scope === "environ" && scope?.environId !== undefined) {
          if (unit.environId !== scope.environId) {
            continue;
          }
        } else if (scopedPlanetId !== undefined && unit.planetId !== scopedPlanetId) {
          continue;
        }
        updatedUnits[uid] = { ...unit, revealed: true, revealedUntilTurnEnd: true };
      }
      return { ...state, units: updatedUnits };
    }

    case "free_prisoners": {
      const updatedOps = { ...state.operatives };
      let freed = 0;
      for (const oid of Object.keys(state.operatives).sort(compareOrdinal)) {
        if (freed >= effect.maxCount) break;
        const op = state.operatives[oid]!;
        if (op.lane !== "prisoner" || op.role !== actorRole || !matchesLocationScope(op, scope)) {
          continue;
        }
        updatedOps[oid] = {
          ...op,
          lane: "mission_stack",
          guardedByOperativeId: null,
          disturbedThisTurn: false,
          suspendedQuestioningHealingPending: false,
        };
        freed += 1;
      }
      const cleanedOps = clearDanglingQuestioningReferences(updatedOps);
      return {
        ...state,
        operatives: cleanedOps,
        pendingQuestioningResolution: syncPendingQuestioningResolution(state, cleanedOps),
      };
    }

    case "heal_operatives": {
      // Strictly mirror shared interpreter `same_stack` semantics:
      // only heal wounded friendly operatives in the discovering operative's exact (role, environId, lane) stack.
      let anchor: GalacticOperativeState | undefined;
      if (scope?.actorOperativeId !== undefined) {
        const candidate = Object.hasOwn(state.operatives, scope.actorOperativeId)
          ? state.operatives[scope.actorOperativeId]
          : undefined;
        if (
          candidate === undefined ||
          candidate.environId === null ||
          (candidate.lane !== "military_stack" && candidate.lane !== "mission_stack")
        ) {
          return state;
        }
        anchor = candidate;
      } else {
        const anchorId = Object.keys(state.operatives)
          .sort(compareOrdinal)
          .find((oid) => {
            const op = state.operatives[oid]!;
            return (
              op.role === actorRole &&
              (op.lane === "military_stack" || op.lane === "mission_stack") &&
              op.environId !== null &&
              matchesLocationScope(op, scope)
            );
          });
        if (anchorId === undefined) {
          return state;
        }
        anchor = state.operatives[anchorId]!;
      }

      const updatedOps = { ...state.operatives };
      for (const oid of Object.keys(state.operatives).sort(compareOrdinal)) {
        const op = state.operatives[oid]!;
        if (
          op.role !== anchor.role ||
          op.environId !== anchor.environId ||
          op.lane !== anchor.lane ||
          op.wounds <= 0
        ) {
          continue;
        }
        const nextWounds =
          effect.amount === "all" ? 0 : Math.max(0, op.wounds - Math.max(0, effect.amount));
        updatedOps[oid] = { ...op, wounds: nextWounds };
      }
      return { ...state, operatives: updatedOps };
    }

    case "wound_operative": {
      const updatedOps = { ...state.operatives };
      const activeIds = Object.keys(state.operatives)
        .sort(compareOrdinal)
        .filter((oid) => {
          const op = state.operatives[oid]!;
          return (
            op.lane !== "eliminated" &&
            op.lane !== "reserve" &&
            matchesLocationScope(op, scope)
          );
        });
      let pool: OperativeId[];
      if (effect.target === "active_actor" && scope?.actorOperativeId !== undefined) {
        const actorOp = Object.hasOwn(state.operatives, scope.actorOperativeId)
          ? state.operatives[scope.actorOperativeId]
          : undefined;
        pool =
          actorOp !== undefined && actorOp.lane !== "eliminated" && actorOp.lane !== "reserve"
            ? [scope.actorOperativeId]
            : [];
      } else if (effect.target === "active_actor") {
        const roleFiltered = activeIds.filter((oid) => state.operatives[oid]!.role === actorRole);
        pool = roleFiltered.length > 0 ? roleFiltered : activeIds;
      } else if (effect.target === "mission_group") {
        const groupIds =
          scope?.missionGroupOperativeIds ??
          (scope?.actorOperativeId !== undefined ? [scope.actorOperativeId] : []);
        pool = [...groupIds]
          .filter((oid) => {
            const op = Object.hasOwn(state.operatives, oid) ? state.operatives[oid] : undefined;
            return op !== undefined && op.lane !== "eliminated" && op.lane !== "reserve";
          })
          .sort(compareOrdinal);
      } else {
        pool = activeIds.filter((oid) => state.operatives[oid]!.lane === "mission_stack");
      }
      let nextRng = state.rng;
      let targetId: OperativeId | undefined = pool[0];
      if (effect.chooser === "random" && pool.length > 1) {
        const draw = nextInt(nextRng, 0, pool.length - 1, "dice");
        nextRng = draw.next;
        targetId = pool[draw.value];
      }
      if (targetId !== undefined) {
        const op = state.operatives[targetId]!;
        const nextWounds = op.wounds + Math.max(0, effect.wounds);
        const eliminated = nextWounds >= op.maxEndurance;
        updatedOps[targetId] = {
          ...op,
          wounds: nextWounds,
          lane: eliminated ? "eliminated" : op.lane,
          planetId: eliminated ? null : op.planetId,
          environId: eliminated ? null : op.environId,
        };
      }
      const cleanedOps = clearDanglingQuestioningReferences(updatedOps);
      return {
        ...state,
        rng: nextRng,
        operatives: cleanedOps,
        pendingQuestioningResolution: syncPendingQuestioningResolution(state, cleanedOps),
      };
    }

    case "kill_operatives": {
      const updatedOps = { ...state.operatives };
      const maxKills = effect.count === "all" ? Number.POSITIVE_INFINITY : effect.count;
      let candidateIds: OperativeId[];
      if (effect.scope === "designated_target") {
        const targetId = scope?.designatedTargetOperativeId;
        const targetOp =
          targetId !== undefined && Object.hasOwn(state.operatives, targetId)
            ? state.operatives[targetId]
            : undefined;
        candidateIds =
          targetId !== undefined &&
          targetOp !== undefined &&
          targetOp.lane !== "eliminated" &&
          targetOp.lane !== "reserve"
            ? [targetId]
            : [];
      } else {
        const groupIds =
          scope?.missionGroupOperativeIds ??
          (scope?.actorOperativeId !== undefined ? [scope.actorOperativeId] : []);
        candidateIds = [...new Set(groupIds)]
          .filter((oid) => {
            const op = Object.hasOwn(state.operatives, oid) ? state.operatives[oid] : undefined;
            return op !== undefined && op.lane !== "eliminated" && op.lane !== "reserve";
          })
          .sort(compareOrdinal);
      }
      const pool = candidateIds;
      let nextRng = state.rng;
      let killed = 0;
      while (killed < maxKills && pool.length > 0) {
        let idx = 0;
        if (effect.chooser === "random" && pool.length > 1) {
          const draw = nextInt(nextRng, 0, pool.length - 1, "dice");
          nextRng = draw.next;
          idx = draw.value;
        }
        const [oid] = pool.splice(idx, 1);
        const op = updatedOps[oid!]!;
        updatedOps[oid!] = {
          ...op,
          lane: "eliminated",
          wounds: op.maxEndurance,
          planetId: null,
          environId: null,
        };
        killed += 1;
      }
      const cleanedOps = clearDanglingQuestioningReferences(updatedOps);
      return {
        ...state,
        rng: nextRng,
        operatives: cleanedOps,
        pendingQuestioningResolution: syncPendingQuestioningResolution(state, cleanedOps),
      };
    }

    case "detect_operatives": {
      const enemyRole = oppositeRole(actorRole);
      const missionGroupSet =
        effect.scope === "mission_group"
          ? new Set(
              scope?.missionGroupOperativeIds ??
                (scope?.actorOperativeId !== undefined ? [scope.actorOperativeId] : []),
            )
          : null;
      const updatedOps = { ...state.operatives };
      for (const oid of Object.keys(state.operatives).sort(compareOrdinal)) {
        const op = state.operatives[oid]!;
        if (op.lane === "eliminated" || op.lane === "reserve") {
          continue;
        }
        if (missionGroupSet !== null) {
          if (!missionGroupSet.has(oid)) {
            continue;
          }
        } else {
          const inScope =
            effect.scope === "enemy_on_planet"
              ? scopedPlanetId === undefined || op.planetId === scopedPlanetId
              : matchesLocationScope(op, scope);
          if (!inScope) {
            continue;
          }
        }
        const matchesRole =
          effect.scope === "enemy_in_environ" || effect.scope === "enemy_on_planet"
            ? op.role === enemyRole
            : effect.scope === "phasing_in_environ"
              ? op.role === actorRole
              : true;
        if (matchesRole && !op.detected) {
          updatedOps[oid] = { ...op, detected: true };
        }
      }
      return { ...state, operatives: updatedOps };
    }

    case "disable_enemy_operative": {
      const enemyRole = oppositeRole(actorRole);
      const updatedOps = { ...state.operatives };
      const targetId: OperativeId | undefined = Object.keys(state.operatives)
        .sort(compareOrdinal)
        .find((oid) => {
          const op = state.operatives[oid]!;
          const inLocation = effect.targetFilter.samePlanet
            ? scopedPlanetId === undefined || op.planetId === scopedPlanetId
            : scope?.environId !== undefined
              ? op.environId === scope.environId
              : scopedPlanetId === undefined;
          return (
            op.role === enemyRole &&
            op.lane !== "eliminated" &&
            op.lane !== "prisoner" &&
            op.lane !== "reserve" &&
            !op.disabled &&
            inLocation &&
            (!effect.targetFilter.detected || op.detected)
          );
        });
      if (targetId !== undefined) {
        updatedOps[targetId] = {
          ...state.operatives[targetId]!,
          disabled: true,
          disabledUntilPhaseEnd: true,
        };
      }
      return { ...state, operatives: updatedOps };
    }

    default:
      return appendEventModifier(state, eventId, targetPhase, effect);
  }
}

function applyGalacticEffectList(
  state: GalacticState,
  effects: readonly Effect[],
  eventId: EntityId,
  targetPhase: string,
  appliedKinds: Effect["kind"][],
  scope: EffectExecutionScope | undefined,
  choiceCursor: { index: number },
): GalacticState {
  let current = state;
  for (const effect of effects) {
    current = applySingleGalacticEffect(
      current,
      effect,
      eventId,
      targetPhase,
      appliedKinds,
      scope,
      choiceCursor,
    );
  }
  return current;
}

/**
 * Executes a Galactic Event's declarative `Effect[]` list against `GalacticState`.
 */
export function executeGalacticEventEffects(
  state: GalacticState,
  def: GalacticEventDef,
  scope?: EffectExecutionScope,
): { readonly state: GalacticState; readonly appliedEffectKinds: readonly Effect["kind"][] } {
  if (def.effects.length === 0) {
    return { state, appliedEffectKinds: [] };
  }
  const appliedKinds: Effect["kind"][] = [];
  const nextState = applyGalacticEffectList(
    state,
    def.effects,
    def.id,
    def.targetPhase,
    appliedKinds,
    scope,
    { index: 0 },
  );
  return { state: nextState, appliedEffectKinds: appliedKinds };
}

/**
 * Checks whether an effect list requires explicit player option IDs for any reachable
 * non-random `choose_one` nodes under the supplied discovery context (resolving sibling
 * and nested choice nodes independently via cursor position).
 */
export function findRequiredPlayerChoiceOptions(
  state: GalacticState,
  effects: readonly Effect[],
  scope?: EffectExecutionScope,
  choiceCursor: { index: number } = { index: 0 },
): {
  readonly chooser: "phasing" | "non_phasing" | "owner";
  readonly choiceIndex: number;
  readonly feasibleOptionIds: readonly string[];
} | null {
  const selections = resolveChoiceSelections(scope);
  for (const effect of effects) {
    if (effect.kind === "conditional") {
      const branch = evaluateGalacticCondition(state, effect.when, scope)
        ? effect.then
        : (effect.else ?? []);
      const nested = findRequiredPlayerChoiceOptions(state, branch, scope, choiceCursor);
      if (nested !== null) {
        return nested;
      }
      continue;
    }
    if (effect.kind === "choose_one" && effect.chooser !== "random") {
      const feasible = effect.options.filter(
        (opt) =>
          opt.feasibleWhen === undefined || evaluateGalacticCondition(state, opt.feasibleWhen, scope),
      );
      if (feasible.length === 0) {
        continue;
      }
      if (feasible.length === 1) {
        if (
          choiceCursor.index < selections.length &&
          selections[choiceCursor.index] === feasible[0]!.id
        ) {
          choiceCursor.index += 1;
        } else if (
          scope?.chosenOptionIds === undefined &&
          scope?.chosenOptionId !== undefined &&
          choiceCursor.index === 0 &&
          feasible[0]!.id !== scope.chosenOptionId
        ) {
          return {
            chooser: effect.chooser,
            choiceIndex: choiceCursor.index,
            feasibleOptionIds: [feasible[0]!.id],
          };
        }
        const nested = findRequiredPlayerChoiceOptions(
          state,
          feasible[0]!.effects,
          scope,
          choiceCursor,
        );
        if (nested !== null) {
          return nested;
        }
        continue;
      }
      const selectedId = selections[choiceCursor.index];
      const currentIdx = choiceCursor.index;
      choiceCursor.index += 1;
      const chosen =
        selectedId !== undefined
          ? feasible.find((opt) => opt.id === selectedId)
          : undefined;
      if (chosen === undefined) {
        return {
          chooser: effect.chooser,
          choiceIndex: currentIdx,
          feasibleOptionIds: feasible.map((opt) => opt.id),
        };
      }
      const nested = findRequiredPlayerChoiceOptions(state, chosen.effects, scope, choiceCursor);
      if (nested !== null) {
        return nested;
      }
    }
  }
  return null;
}

/**
 * Executes a Planetary Secret's declarative `Effect[]` list scoped to its discovery planet.
 */
export function executePlanetarySecretEffects(
  state: GalacticState,
  def: PlanetarySecretDef,
  context: {
    readonly planetId: PlanetId;
    readonly environId?: EnvironId;
    readonly actorRole?: Role;
    readonly actorOperativeId?: OperativeId;
    readonly missionGroupOperativeIds?: readonly OperativeId[];
    readonly designatedTargetOperativeId?: OperativeId;
    readonly chosenOptionId?: string;
    readonly chosenOptionIds?: readonly string[];
  },
): { readonly state: GalacticState; readonly appliedEffectKinds: readonly Effect["kind"][] } {
  if (def.effects.length === 0) {
    return { state, appliedEffectKinds: [] };
  }
  const appliedKinds: Effect["kind"][] = [];
  const nextState = applyGalacticEffectList(
    state,
    def.effects,
    def.id,
    def.revealTiming,
    appliedKinds,
    {
      planetId: context.planetId,
      actorRole: context.actorRole ?? "insurgent",
      ...(context.environId !== undefined ? { environId: context.environId } : {}),
      ...(context.actorOperativeId !== undefined
        ? { actorOperativeId: context.actorOperativeId }
        : {}),
      ...(context.missionGroupOperativeIds !== undefined
        ? { missionGroupOperativeIds: context.missionGroupOperativeIds }
        : {}),
      ...(context.designatedTargetOperativeId !== undefined
        ? { designatedTargetOperativeId: context.designatedTargetOperativeId }
        : {}),
      ...(context.chosenOptionId !== undefined ? { chosenOptionId: context.chosenOptionId } : {}),
      ...(context.chosenOptionIds !== undefined
        ? { chosenOptionIds: context.chosenOptionIds }
        : {}),
    },
    { index: 0 },
  );
  return { state: nextState, appliedEffectKinds: appliedKinds };
}

/**
 * Checks whether an active Galactic Event's `targetPhase` matches one of the active phase aliases.
 */
function doesEventTargetPhaseMatch(targetPhase: string, phases: readonly string[]): boolean {
  return targetPhase === "any" || phases.includes(targetPhase);
}

/**
 * Applies effects for all active (`until_game_turn_end` / `permanent`) Galactic Events
 * whose `targetPhase` matches any of `phases`.
 *
 * No-ops silently when no matching active events have nonempty `effects`.
 */
export function applyActiveGalacticEventsForPhase(
  state: GalacticState,
  phases: string | readonly string[],
  options?: { readonly chosenOptionIdByEventId?: Readonly<Record<EntityId, string | readonly string[]>> },
): GalacticStepResult {
  const phaseList = typeof phases === "string" ? [phases] : phases;
  let current = state;
  const beats: PresentationBeat[] = [];

  for (const active of state.galacticEvents.activeEvents) {
    const def = current.galacticEvents.catalog[active.eventId];
    if (def === undefined || def.effects.length === 0) {
      continue;
    }
    if (!doesEventTargetPhaseMatch(def.targetPhase, phaseList)) {
      continue;
    }

    const choice =
      options?.chosenOptionIdByEventId !== undefined &&
      Object.hasOwn(options.chosenOptionIdByEventId, def.id)
        ? options.chosenOptionIdByEventId[def.id]
        : undefined;
    const scope =
      choice === undefined
        ? undefined
        : typeof choice === "string"
          ? { chosenOptionId: choice }
          : { chosenOptionIds: choice };
    const exec = executeGalacticEventEffects(current, def, scope);
    current = exec.state;

    const beatRes = appendPresentationBeat(current, {
      kind: "galactic.event_effects_applied",
      actorRole: null,
      procedureRoot: "galactic.event_stage",
      summary: `Applied active Galactic Event "${def.name}" (${def.duration}) effects for phase "${phaseList[0]}".`,
      detail: {
        eventId: def.id,
        duration: def.duration,
        targetPhase: def.targetPhase,
        triggeredPhases: phaseList,
        appliedEffectKinds: exec.appliedEffectKinds,
      },
      patches: [makePatch("galactic_event_active", [def.id])],
    });
    current = beatRes.state;
    beats.push(beatRes.beat);
  }

  return { state: current, beats };
}
