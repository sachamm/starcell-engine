/**
 * Declarative `Effect[]` execution and phase-targeted activation for Tier 3 Galactic Events.
 *
 * Strictly browser-safe (zero `node:*` imports) and deterministic (uses host `state.rng`).
 */

import type { Condition, Effect, GalacticEventDef } from "../../core/campaign.js";
import type { EntityId, OperativeId, PdbLevel, PlanetId, Role, UnitId } from "../../core/ids.js";
import type { PresentationBeat } from "../../core/presentation.js";
import { rollDie } from "../../core/rng.js";
import { clampLoyalty } from "../queries/galactic-queries.js";
import { appendPresentationBeat, makePatch } from "./beats.js";
import type {
  ActiveGalacticEventModifier,
  GalacticPlanetState,
  GalacticState,
  GalacticStepResult,
  GalacticUnitState,
} from "./types.js";

function oppositeRole(role: Role): Role {
  return role === "hegemony" ? "insurgent" : "hegemony";
}

function resolveEffectOwnerRole(state: GalacticState, owner: "actor" | "opponent"): Role {
  return owner === "actor" ? state.activeRole : oppositeRole(state.activeRole);
}

function evaluateGalacticCondition(state: GalacticState, condition: Condition): boolean {
  const activePlanets = Object.values(state.planets).filter((p) => p.politicalState === "active");

  switch (condition.kind) {
    case "all_of":
      return condition.conditions.every((c) => evaluateGalacticCondition(state, c));
    case "any_of":
      return condition.conditions.some((c) => evaluateGalacticCondition(state, c));
    case "not":
      return !evaluateGalacticCondition(state, condition.condition);
    case "actor_role":
      return state.activeRole === condition.role;
    case "planet_control_state":
      return activePlanets.some((p) => condition.states.includes(p.controlState));
    case "planet_controlled_by": {
      const targetController =
        condition.controller === "actor"
          ? state.activeRole
          : condition.controller === "opponent"
            ? oppositeRole(state.activeRole)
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
          ? state.activeRole
          : condition.side === "non_phasing"
            ? oppositeRole(state.activeRole)
            : condition.side;
      return activePlanets.some((p) => (side === "hegemony" ? p.loyalty > 0 : p.loyalty < 0));
    }
    case "pool_nonempty": {
      const role = condition.role === "actor" ? state.activeRole : condition.role;
      return Object.entries(state.unitPool).some(([tplId, count]) => {
        const tpl = state.unitTemplates[tplId];
        return tpl !== undefined && tpl.role === role && count > 0;
      });
    }
    case "base_state": {
      const ownerRole = resolveEffectOwnerRole(state, condition.owner);
      return activePlanets.some(
        (p) =>
          p.actualController === ownerRole &&
          p.pdbStatus === condition.status &&
          (condition.minLevel === undefined || p.pdbLevel >= condition.minLevel),
      );
    }
    case "enemy_present_in_environ": {
      const enemyRole = oppositeRole(state.activeRole);
      if (condition.unitKind === "military" || condition.unitKind === "any") {
        if (
          Object.values(state.units).some((u) => u.status === "on_map" && u.role === enemyRole)
        ) {
          return true;
        }
      }
      if (condition.unitKind === "operative" || condition.unitKind === "any") {
        if (
          Object.values(state.operatives).some(
            (op) =>
              op.role === enemyRole &&
              op.lane !== "eliminated" &&
              op.lane !== "prisoner" &&
              op.lane !== "reserve",
          )
        ) {
          return true;
        }
      }
      return false;
    }
    case "friendly_prisoner_present":
      return Object.values(state.operatives).some(
        (op) => op.role === state.activeRole && op.lane === "prisoner",
      );
    default:
      return true;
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
): GalacticState {
  appliedKinds.push(effect.kind);

  switch (effect.kind) {
    case "conditional": {
      const branch = evaluateGalacticCondition(state, effect.when)
        ? effect.then
        : (effect.else ?? []);
      return applyGalacticEffectList(state, branch, eventId, targetPhase, appliedKinds);
    }

    case "choose_one": {
      const chosen = effect.options.find(
        (opt) => opt.feasibleWhen === undefined || evaluateGalacticCondition(state, opt.feasibleWhen),
      );
      if (chosen === undefined) {
        return state;
      }
      return applyGalacticEffectList(state, chosen.effects, eventId, targetPhase, appliedKinds);
    }

    case "roll_table": {
      const drawn = rollDie(state.rng, 6, "dice");
      const nextState: GalacticState = { ...state, rng: drawn.next };
      const row = effect.rows.find((r) => drawn.value >= r.from && drawn.value <= r.to);
      if (row === undefined) {
        return nextState;
      }
      return applyGalacticEffectList(nextState, row.effects, eventId, targetPhase, appliedKinds);
    }

    case "shift_loyalty": {
      const signedDelta =
        effect.direction === "toward_hegemony"
          ? effect.delta
          : effect.direction === "toward_insurgent"
            ? -effect.delta
            : effect.direction === "toward_actor"
              ? state.activeRole === "hegemony"
                ? effect.delta
                : -effect.delta
              : state.activeRole === "hegemony"
                ? -effect.delta
                : effect.delta;

      const updatedPlanets: Record<PlanetId, GalacticPlanetState> = { ...state.planets };
      for (const pid of Object.keys(state.planets).sort()) {
        const planet = state.planets[pid]!;
        if (planet.politicalState !== "active") continue;
        const nextLoyalty = clampLoyalty(planet.loyalty + signedDelta);
        const triggerRebellion =
          effect.allowTriggerRebellion &&
          signedDelta < 0 &&
          planet.loyalty === -2 &&
          planet.controlState !== "rebellion";
        updatedPlanets[pid] = {
          ...planet,
          loyalty: nextLoyalty,
          ...(triggerRebellion
            ? { controlState: "rebellion" as const, actualController: "insurgent" as const }
            : {}),
        };
      }
      return { ...state, planets: updatedPlanets };
    }

    case "set_loyalty": {
      const updatedPlanets: Record<PlanetId, GalacticPlanetState> = { ...state.planets };
      for (const pid of Object.keys(state.planets).sort()) {
        const planet = state.planets[pid]!;
        if (planet.politicalState !== "active") continue;
        updatedPlanets[pid] = { ...planet, loyalty: effect.level };
      }
      return { ...state, planets: updatedPlanets };
    }

    case "start_rebellion": {
      const updatedPlanets: Record<PlanetId, GalacticPlanetState> = { ...state.planets };
      for (const pid of Object.keys(state.planets).sort()) {
        const planet = state.planets[pid]!;
        if (planet.politicalState !== "active") continue;
        updatedPlanets[pid] = {
          ...planet,
          controlState: "rebellion",
          actualController: "insurgent",
        };
      }
      return { ...state, planets: updatedPlanets };
    }

    case "stop_rebellion": {
      const updatedPlanets: Record<PlanetId, GalacticPlanetState> = { ...state.planets };
      for (const pid of Object.keys(state.planets).sort()) {
        const planet = state.planets[pid]!;
        if (planet.politicalState !== "active" || planet.controlState !== "rebellion") continue;
        updatedPlanets[pid] = {
          ...planet,
          controlState: "rebellion_stopped",
        };
      }
      return { ...state, planets: updatedPlanets };
    }

    case "set_pdb_status": {
      const ownerRole = resolveEffectOwnerRole(state, effect.owner);
      const updatedPlanets: Record<PlanetId, GalacticPlanetState> = { ...state.planets };
      for (const pid of Object.keys(state.planets).sort()) {
        const planet = state.planets[pid]!;
        if (planet.politicalState !== "active" || planet.actualController !== ownerRole) continue;
        updatedPlanets[pid] = { ...planet, pdbStatus: effect.status };
      }
      return { ...state, planets: updatedPlanets };
    }

    case "modify_pdb_level": {
      const ownerRole = resolveEffectOwnerRole(state, effect.owner);
      const updatedPlanets: Record<PlanetId, GalacticPlanetState> = { ...state.planets };
      for (const pid of Object.keys(state.planets).sort()) {
        const planet = state.planets[pid]!;
        if (planet.politicalState !== "active" || planet.actualController !== ownerRole) continue;
        const clamped = Math.max(0, Math.min(2, planet.pdbLevel + effect.delta)) as PdbLevel;
        updatedPlanets[pid] = { ...planet, pdbLevel: clamped };
      }
      return { ...state, planets: updatedPlanets };
    }

    case "eliminate_enemy_units": {
      const enemyRole = oppositeRole(state.activeRole);
      const updatedUnits: Record<UnitId, GalacticUnitState> = { ...state.units };
      let eliminated = 0;
      for (const uid of Object.keys(state.units).sort()) {
        if (eliminated >= effect.maxUnits) break;
        const unit = state.units[uid]!;
        if (unit.status !== "on_map" || unit.role !== enemyRole) continue;
        updatedUnits[uid] = {
          ...unit,
          status: "eliminated",
          provinceId: null,
          planetId: null,
          environId: null,
        };
        eliminated += 1;
      }
      return { ...state, units: updatedUnits };
    }

    case "reveal_enemy_military": {
      const enemyRole = oppositeRole(state.activeRole);
      const updatedUnits: Record<UnitId, GalacticUnitState> = { ...state.units };
      for (const uid of Object.keys(state.units).sort()) {
        const unit = state.units[uid]!;
        if (unit.status === "on_map" && unit.role === enemyRole && !unit.revealed) {
          updatedUnits[uid] = { ...unit, revealed: true };
        }
      }
      return { ...state, units: updatedUnits };
    }

    case "free_prisoners": {
      const updatedOps = { ...state.operatives };
      let freed = 0;
      for (const oid of Object.keys(state.operatives).sort()) {
        if (freed >= effect.maxCount) break;
        const op = state.operatives[oid]!;
        if (op.lane !== "prisoner") continue;
        updatedOps[oid] = {
          ...op,
          lane: "mission_stack",
          guardedByOperativeId: null,
          disturbedThisTurn: false,
        };
        freed += 1;
      }
      return { ...state, operatives: updatedOps };
    }

    case "heal_operatives": {
      const updatedOps = { ...state.operatives };
      for (const oid of Object.keys(state.operatives).sort()) {
        const op = state.operatives[oid]!;
        if (op.lane === "eliminated" || op.wounds <= 0) continue;
        const nextWounds =
          effect.amount === "all" ? 0 : Math.max(0, op.wounds - Math.max(0, effect.amount));
        updatedOps[oid] = { ...op, wounds: nextWounds };
      }
      return { ...state, operatives: updatedOps };
    }

    case "wound_operative": {
      const updatedOps = { ...state.operatives };
      const targetId = Object.keys(state.operatives)
        .sort()
        .find((oid) => {
          const op = state.operatives[oid]!;
          return op.lane !== "eliminated" && op.lane !== "reserve";
        });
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
      return { ...state, operatives: updatedOps };
    }

    case "kill_operatives": {
      const updatedOps = { ...state.operatives };
      const maxKills = effect.count === "all" ? Number.POSITIVE_INFINITY : effect.count;
      let killed = 0;
      for (const oid of Object.keys(state.operatives).sort()) {
        if (killed >= maxKills) break;
        const op = state.operatives[oid]!;
        if (op.lane === "eliminated" || op.lane === "reserve") continue;
        updatedOps[oid] = {
          ...op,
          lane: "eliminated",
          wounds: op.maxEndurance,
          planetId: null,
          environId: null,
        };
        killed += 1;
      }
      return { ...state, operatives: updatedOps };
    }

    case "detect_operatives": {
      const enemyRole = oppositeRole(state.activeRole);
      const updatedOps = { ...state.operatives };
      for (const oid of Object.keys(state.operatives).sort()) {
        const op = state.operatives[oid]!;
        if (op.lane === "eliminated" || op.lane === "reserve") continue;
        const matchesRole =
          effect.scope === "enemy_in_environ" || effect.scope === "enemy_on_planet"
            ? op.role === enemyRole
            : true;
        if (matchesRole && !op.detected) {
          updatedOps[oid] = { ...op, detected: true };
        }
      }
      return { ...state, operatives: updatedOps };
    }

    case "disable_enemy_operative": {
      const enemyRole = oppositeRole(state.activeRole);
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
            (!effect.targetFilter.detected || op.detected)
          );
        });
      if (targetId !== undefined) {
        updatedOps[targetId] = { ...state.operatives[targetId]!, disabled: true };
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
): GalacticState {
  let current = state;
  for (const effect of effects) {
    current = applySingleGalacticEffect(current, effect, eventId, targetPhase, appliedKinds);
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
