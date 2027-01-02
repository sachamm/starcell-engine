import type { InstantVictoryPredicate, VictoryConditionAstDef } from "../core/campaign.js";
import type { GameOutcome } from "../core/frames.js";
import type { Role } from "../core/ids.js";
import { oppositeRole } from "../core/loyalty.js";
import type { GameState } from "../core/state.js";
import { resolveEffectiveUnitTemplate } from "../core/unit-resolve.js";
import type { RuleContext } from "./contracts.js";
import {
  findScenarioDef,
  getActualController,
  getControlledPlanetIds,
  requireBoard,
} from "./politics/state-helpers.js";
import {
  evaluateVictoryConditionAst,
  getProvinceAstVpThreshold,
  scoreVictoryConditionAst,
  scoreVictoryConditionAstContributions,
  type VictoryPlanet,
  type VictorySnapshot,
} from "./province/victory.js";

type ProvinceVictoryWindow = VictoryConditionAstDef["instantPredicates"][number]["evaluationWindow"];

export function buildProvinceVictorySnapshot(
  state: GameState,
  context: RuleContext,
): VictorySnapshot | null {
  const board = state.board;
  if (board?.province === undefined) return null;
  const scenario = findScenarioDef(context.campaign, state.scenarioId);
  const { province } = board;
  const galaxy = context.campaign.galaxy;
  const classes = new Map(
    context.campaign.units.map((t) => [t.id, resolveEffectiveUnitTemplate(t, "province").unitClass]),
  );
  const homeworldPlanetIds = new Set(
    Object.values(galaxy.populationHomeworlds ?? {}).flat(),
  );
  const firstCapitalId = galaxy.provinces?.[0]?.capitalPlanetId;
  const capitalIds = new Set(
    (galaxy.provinces ?? []).map((p) => p.capitalPlanetId),
  );
  const planets: VictoryPlanet[] = [];
  const seenPlanetIds = new Set<string>();
  for (const sys of galaxy.systems) {
    for (const def of sys.planets) {
      const p = board.planets[def.id];
      if (p === undefined) continue;
      seenPlanetIds.add(def.id);
      const initial =
        scenario.planetOverrides?.[def.id]?.loyalty ??
        (scenario.setupMode === "early_uprising" ? def.earlyStart : def.lateStart);
      planets.push({
        planetId: def.id,
        controlState: p.controlState,
        loyalty: p.loyalty,
        actualController: getActualController(board, def.id, context.ruleset.config),
        ...(initial !== undefined ? { initialLoyalty: initial } : {}),
        isCentralSeat: def.isCentralGovernmentSeat ?? false,
        isFirstProvinceCapital: firstCapitalId === def.id,
        isProvincialCapital: def.isProvincialCapital ?? capitalIds.has(def.id),
        isStarFaringHomeworld: homeworldPlanetIds.has(def.id),
      });
    }
  }
  for (const p of Object.values(board.planets)) {
    if (seenPlanetIds.has(p.id)) continue;
    planets.push({
      planetId: p.id,
      controlState: p.controlState,
      loyalty: p.loyalty,
      actualController: getActualController(board, p.id, context.ruleset.config),
    });
  }
  const retiredSubstituteCountByRole =
    board.retiredSubstituteCountByRole ??
    (province.economy as { readonly retiredSubstituteCountByRole?: Partial<Record<Role, number>> })
      .retiredSubstituteCountByRole;
  const hqState = province.hq;
  const hq =
    hqState !== undefined && "hqRevealed" in hqState
      ? { mode: hqState.mode, hqRevealed: hqState.hqRevealed }
      : { mode: context.ruleset.config.hqMode ?? "disabled", hqRevealed: false };

  return {
    clock: province.clock,
    planets,
    operatives: Object.values(board.operatives),
    units: Object.values(board.units).map((u) => {
      const unitClass = classes.get(u.templateId);
      return unitClass !== undefined
        ? { role: u.role, status: u.status, unitClass }
        : { role: u.role, status: u.status };
    }),
    hq,
    ...(retiredSubstituteCountByRole !== undefined ? { retiredSubstituteCountByRole } : {}),
    ...(province.intelMissionVpByRole !== undefined
      ? { intelMissionVpByRole: province.intelMissionVpByRole }
      : {}),
  };
}

export function getEffectiveVpThreshold(state: GameState, context: RuleContext): number {
  const scenario = findScenarioDef(context.campaign, state.scenarioId);
  if (state.board?.province !== undefined && scenario.victoryConditionAst !== undefined) {
    return getProvinceAstVpThreshold(scenario.victoryConditionAst);
  }
  return scenario.victorySchedule.vpThreshold;
}

export function evaluateProvinceVictory(
  state: GameState,
  context: RuleContext,
  window: ProvinceVictoryWindow,
): GameOutcome | null {
  const board = state.board;
  if (board?.province === undefined) return null;
  const scenario = findScenarioDef(context.campaign, state.scenarioId);
  const ast = scenario.victoryConditionAst;
  if (ast === undefined) return null;
  const snapshot = buildProvinceVictorySnapshot(state, context);
  if (snapshot === null) return null;
  const result = evaluateVictoryConditionAst(snapshot, ast, window);
  if (result === null) return null;

  const captured: Record<Role, number> = { insurgent: 0, hegemony: 0 };
  for (const op of Object.values(board.operatives)) {
    if (op.lane === "prisoner") captured[op.role] += 1;
  }
  const contributions = scoreVictoryConditionAstContributions(snapshot, ast);

  return Object.freeze({
    winner: result.winner,
    winningPredicateId: result.winningPredicateId,
    reason:
      result.winningPredicateId === ast.endOfGameScoring?.id
        ? "turn_limit_vp"
        : "instant_victory",
    insurgentVp: result.finalVp.insurgent,
    vpThreshold: getProvinceAstVpThreshold(ast),
    turn: state.turn,
    endedAtPhase: result.endedAtPhase,
    endedAtTurn: result.endedAtTurn,
    endedAtTurnSlot: result.endedAtTurnSlot,
    endedAtActiveTurnRole: result.endedAtActiveTurnRole,
    terminalCapturedCountsByRole: Object.freeze(captured),
    terminalScoreContributions: Object.freeze(contributions),
  });
}

/**
 * Computes the Insurgent Victory Point total from the current board state.
 * On Province (`board.province !== undefined`), `victoryConditionAst` is the sole
 * authority using exact `BigInt` accumulation. On Tier 1, uses `victorySchedule`.
 */
export function computeInsurgentVp(state: GameState, context: RuleContext): number {
  const board = requireBoard(state);
  const scenario = findScenarioDef(context.campaign, state.scenarioId);
  if (board.province !== undefined && scenario.victoryConditionAst !== undefined) {
    const snapshot = buildProvinceVictorySnapshot(state, context);
    if (snapshot !== null) {
      return Number(scoreVictoryConditionAst(snapshot, scenario.victoryConditionAst).insurgent);
    }
  }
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
      const activeLiving = targetOps.length - neutralized;
      const retired =
        board.retiredSubstituteCountByRole?.[predicate.targetRole] ??
        province?.economy.retiredSubstituteCountByRole?.[predicate.targetRole] ??
        0;
      if (predicate.count === "all") return neutralized + retired > 0 && activeLiving === 0;
      return neutralized + retired >= predicate.count;
    }
    case "multi_named_planets_plus_others_controlled": {
      if (config.tier !== "province") return false;
      const namedSet = new Set(predicate.planetIds);
      if (predicate.planetIds.length === 0 || namedSet.size !== predicate.planetIds.length) {
        return false;
      }
      const ids = getControlledPlanetIds(board, predicate.role, config);
      return predicate.planetIds.every(id => ids.includes(id)) &&
        ids.filter(id => !namedSet.has(id)).length >= predicate.otherCount;
    }
    case "active_military_unit_count": {
      if (config.tier !== "province") return false;
      const n = Object.values(board.units).filter((u) => {
        if (u.role !== predicate.role || u.status === "pool" || u.status === "eliminated") {
          return false;
        }
        if (predicate.includeSpecialists === false) {
          const tpl = context.campaign.units.find((t) => t.id === u.templateId);
          if (tpl !== undefined && resolveEffectiveUnitTemplate(tpl, "province").unitClass === "specialist_ambush") {
            return false;
          }
        }
        return true;
      }).length;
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
 * Evaluates Instant Victory conditions.
 * On Province (`board.province !== undefined`), `victoryConditionAst` is the sole authority.
 * On Tier 1, preserves RUL-08 & RUL-09 precedence bit-identically.
 */
export function evaluateInstantVictory(
  state: GameState,
  context: RuleContext,
  timing: "active_turn" | "interphase",
): GameOutcome | null {
  const board = requireBoard(state);
  if (board.province !== undefined) {
    return evaluateProvinceVictory(
      state,
      context,
      timing === "active_turn" ? "immediate" : "end_of_game_turn",
    );
  }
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
  const board = requireBoard(state);
  const scenario = findScenarioDef(context.campaign, state.scenarioId);
  if (board.province !== undefined && scenario.victoryConditionAst !== undefined) {
    const astOutcome = evaluateProvinceVictory(state, context, "end_of_game_turn");
    if (astOutcome !== null) {
      return astOutcome;
    }
    const snapshot = buildProvinceVictorySnapshot(state, context)!;
    const ast = scenario.victoryConditionAst;
    const scores = scoreVictoryConditionAst(snapshot, ast);
    const end = ast.endOfGameScoring;
    const threshold = end?.deadlineScoreThreshold;
    const winner: Role =
      threshold !== undefined
        ? scores[threshold.role] >= BigInt(threshold.minScore)
          ? threshold.role
          : oppositeRole(threshold.role)
        : scores.insurgent === scores.hegemony
          ? (end?.tieBreaker ?? "hegemony")
          : scores.insurgent > scores.hegemony
            ? "insurgent"
            : "hegemony";
    const captured: Record<Role, number> = { insurgent: 0, hegemony: 0 };
    for (const op of Object.values(board.operatives)) {
      if (op.lane === "prisoner") captured[op.role] += 1;
    }
    return Object.freeze({
      winner,
      ...(end?.id !== undefined ? { winningPredicateId: end.id } : {}),
      reason: "turn_limit_vp",
      insurgentVp: Number(scores.insurgent),
      vpThreshold: getProvinceAstVpThreshold(ast),
      turn: state.turn,
      endedAtPhase: board.province.clock.phase,
      endedAtTurn: board.province.clock.gameTurn,
      endedAtTurnSlot: board.province.clock.turnSlot,
      endedAtActiveTurnRole: board.province.clock.activeRole,
      terminalCapturedCountsByRole: Object.freeze(captured),
      terminalScoreContributions: Object.freeze(
        scoreVictoryConditionAstContributions(snapshot, ast),
      ),
    });
  }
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
