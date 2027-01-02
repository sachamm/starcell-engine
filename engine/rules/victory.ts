import type { InstantVictoryPredicate } from "../core/campaign.js";
import type { GameOutcome } from "../core/frames.js";
import type { Role } from "../core/ids.js";
import type { GameState } from "../core/state.js";
import type { RuleContext } from "./contracts.js";
import {
  findScenarioDef,
  getActualController,
  getControlledPlanetIds,
  requireBoard,
} from "./politics/state-helpers.js";

/**
 * Computes the Insurgent Victory Point total from the current board state
 * according to the scenario's VictoryScheduleDef (SS-SCN-04).
 * `intelObjective` is scored at most once per faction.
 */
export function computeInsurgentVp(state: GameState, context: RuleContext): number {
  const board = requireBoard(state);
  const scenario = findScenarioDef(context.campaign, state.scenarioId);
  const schedule = scenario.victorySchedule;
  let vp = 0;

  for (const planet of Object.values(board.planets)) {
    if (planet.controlState === "insurgent_controlled") {
      vp += schedule.insurgentControlledPlanet;
    } else if (planet.controlState === "rebellion") {
      vp += schedule.rebellionPlanet;
    } else {
      // hegemony_controlled or rebellion_stopped
      if (planet.loyalty === -2) {
        vp += schedule.unrestNonRebellionPlanet;
      } else if (planet.loyalty === 2) {
        vp += schedule.patrioticPlanet;
      }
    }
  }

  for (const op of Object.values(board.operatives)) {
    if (op.lane === "eliminated") {
      vp +=
        op.role === "hegemony"
          ? schedule.killedEnemyOperative
          : schedule.killedFriendlyOperative;
    } else if (op.lane === "prisoner") {
      vp +=
        op.role === "hegemony"
          ? schedule.capturedEnemyOperative
          : schedule.capturedFriendlyOperative;
    }
  }

  if (board.intelObjective.insurgent) {
    vp += schedule.insurgentIntelObjective;
  }
  if (board.intelObjective.hegemony) {
    vp += schedule.hegemonyIntelObjective;
  }

  return vp;
}

export function evaluateInstantVictoryPredicate(
  state: GameState,
  context: RuleContext,
  predicate: InstantVictoryPredicate,
): boolean {
  const board = requireBoard(state);
  const config = context.ruleset.config;
  const planetIds = Object.keys(board.planets);
  const province = (board as typeof board & { readonly province?: {
    readonly hq: { readonly hqRevealed: boolean };
    readonly economy: { readonly retiredSubstituteCountByRole?: Partial<Record<Role, number>> };
  } }).province;

  switch (predicate.kind) {
    case "all_of":
      return predicate.predicates.every((p) =>
        evaluateInstantVictoryPredicate(state, context, p),
      );
    case "any_of":
      return predicate.predicates.some((p) =>
        evaluateInstantVictoryPredicate(state, context, p),
      );
    case "any_planet_controlled":
      return getControlledPlanetIds(board, predicate.role, config).length > 0;
    case "all_planets_controlled":
      return (
        planetIds.length > 0 &&
        planetIds.every((pid) => getActualController(board, pid, config) === predicate.role)
      );
    case "specific_planet_plus_others_controlled": {
      const controlled = getControlledPlanetIds(board, predicate.role, config);
      if (!controlled.includes(predicate.planetId)) {
        return false;
      }
      return controlled.length - 1 >= predicate.otherCount;
    }
    case "min_operatives_neutralized": {
      const targetOps = Object.values(board.operatives).filter(
        (op) => op.role === predicate.targetRole && op.lane !== "reserve",
      );
      const neutralized = targetOps.filter(
        (op) => op.lane === "eliminated" || op.lane === "prisoner",
      ).length;
      const retired = province?.economy.retiredSubstituteCountByRole?.[predicate.targetRole] ?? 0;
      if (predicate.count === "all") return neutralized + retired > 0 && neutralized === targetOps.length;
      return neutralized + retired >= predicate.count;
    }
    case "multi_named_planets_plus_others_controlled": {
      if (config.tier !== "province") return false;
      const ids = getControlledPlanetIds(board, predicate.role, config);
      return predicate.planetIds.every(id => ids.includes(id)) &&
        ids.filter(id => !predicate.planetIds.includes(id)).length >= predicate.otherCount;
    }
    case "active_military_unit_count": {
      if (config.tier !== "province") return false;
      const n = Object.values(board.units).filter(u => u.role === predicate.role &&
        u.status !== "pool" && u.status !== "eliminated" && (predicate.includeSpecialists !== false ||
          context.campaign.units.find(t => t.id === u.templateId)?.unitClass !== "specialist_ambush")).length;
      return predicate.op === "eq" ? n === predicate.count : predicate.op === "gte" ? n >= predicate.count : n <= predicate.count;
    }
    case "hq_revealed":
      return config.hqMode !== "disabled" && province?.hq.hqRevealed === true;
    case "controlled_planet_count": {
      const count = getControlledPlanetIds(board, predicate.role, config).length;
      if (predicate.op === "eq") {
        return count === predicate.count;
      }
      if (predicate.op === "gte") {
        return count >= predicate.count;
      }
      return count <= predicate.count;
    }
  }
}

/**
 * Evaluates Instant Victory conditions with RUL-08 & RUL-09 precedence:
 * - If both sides meet Instant Victory simultaneously during an active turn, the active turn owner wins.
 * - If both sides meet Instant Victory simultaneously at Interphase, compare Insurgent VP vs vpThreshold
 *   (>= threshold => Insurgent, else Hegemony).
 */
export function evaluateInstantVictory(
  state: GameState,
  context: RuleContext,
  timing: "active_turn" | "interphase",
): GameOutcome | null {
  const scenario = findScenarioDef(context.campaign, state.scenarioId);
  const insWin =
    scenario.instantVictory.insurgent !== undefined &&
    evaluateInstantVictoryPredicate(state, context, scenario.instantVictory.insurgent);
  const hegWin =
    scenario.instantVictory.hegemony !== undefined &&
    evaluateInstantVictoryPredicate(state, context, scenario.instantVictory.hegemony);

  if (!insWin && !hegWin) {
    return null;
  }

  const insurgentVp = computeInsurgentVp(state, context);
  const vpThreshold = scenario.victorySchedule.vpThreshold;

  let winner: Role;
  if (insWin && !hegWin) {
    winner = "insurgent";
  } else if (hegWin && !insWin) {
    winner = "hegemony";
  } else if (timing === "active_turn") {
    winner = state.activeTurnRole ?? "insurgent";
  } else {
    winner = insurgentVp >= vpThreshold ? "insurgent" : "hegemony";
  }

  return Object.freeze({
    winner,
    reason: "instant_victory",
    insurgentVp,
    vpThreshold,
    turn: state.turn,
  });
}

export function evaluateTurnLimitVictory(
  state: GameState,
  context: RuleContext,
): GameOutcome {
  const scenario = findScenarioDef(context.campaign, state.scenarioId);
  const insurgentVp = computeInsurgentVp(state, context);
  const vpThreshold = scenario.victorySchedule.vpThreshold;
  const winner: Role = insurgentVp >= vpThreshold ? "insurgent" : "hegemony";

  return Object.freeze({
    winner,
    reason: "turn_limit_vp",
    insurgentVp,
    vpThreshold,
    turn: state.turn,
  });
}
