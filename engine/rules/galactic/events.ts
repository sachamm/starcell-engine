/**
 * Declarative `Effect[]` execution and phase-targeted activation for Tier 3 Galactic Events.
 *
 * Strictly browser-safe (zero `node:*` imports) and deterministic (uses host `state.rng`).
 */

import type { Condition, Effect, GalacticEventDef, PlanetarySecretDef, StatKey } from "../../core/campaign.js";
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
  GalacticOperativeState,
  GalacticPlanetState,
  GalacticState,
  GalacticStepResult,
  GalacticUnitState,
  PendingQuestioningResolutionState,
} from "./types.js";

export interface EffectExecutionScope {
  readonly planetId?: PlanetId;
  readonly environId?: EnvironId;
  readonly actorRole?: Role;
  readonly actorOperativeId?: OperativeId;
  readonly missionGroupOperativeIds?: readonly OperativeId[];
  readonly designatedTargetOperativeId?: OperativeId;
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
      return activePlanets.some((p) => (side === "hegemony" ? p.loyalty > 0 : p.loyalty < 0));
    }
    case "environ_type_in":
      return scopedEnvirons.some((env) => condition.types.includes(env.environType));
    case "has_coup_rating":
      return scopedEnvirons.some((env) => (env.coupRating ?? 0) > 0) === condition.expected;
    case "has_coup_marker":
      return scopedEnvirons.some((env) => Boolean(env.hasCoupMarker)) === condition.expected;
    case "friendly_camp_in_environ":
      return (
        scopedEnvirons.some((env) => Boolean(env.friendlyCampRoles?.includes(actorRole))) ===
        condition.expected
      );
    case "pool_nonempty": {
      const role = condition.role === "actor" ? actorRole : condition.role;
      return Object.entries(state.unitPool).some(([tplId, count]) => {
        const tpl = Object.hasOwn(state.unitTemplates, tplId)
          ? state.unitTemplates[tplId]
          : undefined;
        return tpl !== undefined && tpl.role === role && count > 0;
      });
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
          isOperativeActiveDeployed(op) &&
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
        (op) => op.role === actorRole && op.lane !== "eliminated",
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
      const actors = getScopedActorOperatives();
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

function applySingleGalacticEffect(
  state: GalacticState,
  effect: Effect,
  eventId: EntityId,
  targetPhase: string,
  appliedKinds: Effect["kind"][],
  scope?: EffectExecutionScope,
): GalacticState {
  appliedKinds.push(effect.kind);
  const actorRole = scope?.actorRole ?? state.activeRole;
  const scopedPlanetId = scope?.planetId;

  switch (effect.kind) {
    case "conditional": {
      const branch = evaluateGalacticCondition(state, effect.when, scope)
        ? effect.then
        : (effect.else ?? []);
      return applyGalacticEffectList(state, branch, eventId, targetPhase, appliedKinds, scope);
    }

    case "choose_one": {
      const feasible = effect.options.filter(
        (opt) =>
          opt.feasibleWhen === undefined || evaluateGalacticCondition(state, opt.feasibleWhen, scope),
      );
      if (feasible.length === 0) {
        return state;
      }
      let nextState = state;
      let chosen = feasible[0]!;
      if (effect.chooser === "random" && feasible.length > 1) {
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
      for (const pid of Object.keys(state.planets).sort()) {
        if (scopedPlanetId !== undefined && pid !== scopedPlanetId) continue;
        const planet = state.planets[pid]!;
        if (planet.politicalState !== "active" || isGalacticPlanetLoyaltyLocked(planet)) {
          continue;
        }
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
        } else {
          updatedPlanets[pid] = {
            ...planet,
            loyalty: nextLoyalty,
          };
        }
      }
      return { ...state, planets: updatedPlanets };
    }

    case "set_loyalty": {
      const updatedPlanets: Record<PlanetId, GalacticPlanetState> = { ...state.planets };
      for (const pid of Object.keys(state.planets).sort()) {
        if (scopedPlanetId !== undefined && pid !== scopedPlanetId) continue;
        const planet = state.planets[pid]!;
        if (planet.politicalState !== "active" || isGalacticPlanetLoyaltyLocked(planet)) {
          continue;
        }
        updatedPlanets[pid] = { ...planet, loyalty: effect.level };
      }
      return { ...state, planets: updatedPlanets };
    }

    case "start_rebellion": {
      const updatedPlanets: Record<PlanetId, GalacticPlanetState> = { ...state.planets };
      for (const pid of Object.keys(state.planets).sort()) {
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
      }
      return { ...state, planets: updatedPlanets };
    }

    case "stop_rebellion": {
      const updatedPlanets: Record<PlanetId, GalacticPlanetState> = { ...state.planets };
      for (const pid of Object.keys(state.planets).sort()) {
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
      }
      return { ...state, planets: updatedPlanets };
    }

    case "set_pdb_status": {
      const ownerRole = resolveEffectOwnerRole(state, effect.owner, scope);
      const updatedPlanets: Record<PlanetId, GalacticPlanetState> = { ...state.planets };
      for (const pid of Object.keys(state.planets).sort()) {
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
      for (const pid of Object.keys(state.planets).sort()) {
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

    case "eliminate_enemy_units": {
      const enemyRole = oppositeRole(actorRole);
      const updatedUnits: Record<UnitId, GalacticUnitState> = { ...state.units };
      const candidates: UnitId[] = [];
      const affectedPlanetIds = new Set<PlanetId>();
      for (const uid of Object.keys(state.units).sort()) {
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
      for (const uid of Object.keys(state.units).sort()) {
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
      for (const oid of Object.keys(state.operatives).sort()) {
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
          .sort()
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
      for (const oid of Object.keys(state.operatives).sort()) {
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
        .sort()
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
          .sort();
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
          .sort();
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
      for (const oid of Object.keys(state.operatives).sort()) {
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
        .sort()
        .find((oid) => {
          const op = state.operatives[oid]!;
          return (
            op.role === enemyRole &&
            op.lane !== "eliminated" &&
            op.lane !== "prisoner" &&
            op.lane !== "reserve" &&
            !op.disabled &&
            (scopedPlanetId === undefined || op.planetId === scopedPlanetId) &&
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
  scope?: EffectExecutionScope,
): GalacticState {
  let current = state;
  for (const effect of effects) {
    current = applySingleGalacticEffect(current, effect, eventId, targetPhase, appliedKinds, scope);
  }
  return current;
}

/**
 * Executes a Galactic Event's declarative `Effect[]` list against `GalacticState`.
 */
export function executeGalacticEventEffects(
  state: GalacticState,
  def: GalacticEventDef,
): { readonly state: GalacticState; readonly appliedEffectKinds: readonly Effect["kind"][] } {
  if (def.effects.length === 0) {
    return { state, appliedEffectKinds: [] };
  }
  const appliedKinds: Effect["kind"][] = [];
  const nextState = applyGalacticEffectList(state, def.effects, def.id, def.targetPhase, appliedKinds);
  return { state: nextState, appliedEffectKinds: appliedKinds };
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
    },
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

    const exec = executeGalacticEventEffects(current, def);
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
