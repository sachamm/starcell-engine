/**
 * Complete closed `VictoryConditionAST` evaluator for Tier 3 Galactic
 * (`docs/RULES_SPEC_T3.md` §5, `docs/DATA_CONTRACT.md` §11).
 *
 * Key normative invariants:
 * - Reversible Insurgent Territorial VP using highest single matching planet class only
 *   (non-stacking: centralSeat > firstProvinceCapital > otherCapital > starFaringHomeworld > standardPlanet).
 * - Destroyed planets contribute 0 territorial VP.
 * - Territorial victory threshold (>= 26 VP default) evaluated at end of every Hegemony Player Turn (PT2 & PT4).
 * - Turn 20 deadline with `scoringRole`, `deadlineScoreThreshold` vs `tieBreaker`.
 * - Exact conjunction for `instant_exposed_hq_zero_planets`:
 *   `hqRevealed === true && insurgentControlledPlanetCount === 0` (HQ disclosure alone NEVER wins).
 * - Respects `disableExposedHqInstantDefeat`.
 * - `graduatedEndgameWithoutInstantVictory` (`VAR-EO-14`) replaces the whole AST: no outcome before the
 *   deadline, then the shared graduated VP ladder (which can end in a draw).
 * - Deterministic `terminalPrecedence`:
 *   `instant_all_operatives_neutralized > instant_exposed_hq_zero_planets > insurgent_territorial_threshold > turn_deadline_hegemony`.
 */

import type {
  InstantVictoryPredicate,
  PlanetClassWeightsDef,
  ScoringMetric,
  SubjectSelector,
  VictoryConditionAstDef,
} from "../../core/campaign.js";
import type { EntityId, PlanetId, Role } from "../../core/ids.js";
import {
  classifyGalacticPlanet,
  DEFAULT_GALACTIC_PLANET_CLASS_WEIGHTS,
  DEFAULT_GALACTIC_TERRITORIAL_VP_THRESHOLD,
} from "../queries/galactic-queries.js";
import { classifyGraduatedVpLadder } from "../variants/politics-and-galactic.js";
import type { GalacticPlanetState, GalacticState, GalacticVictoryOutcome } from "./types.js";

export type GalacticEvaluationWindow =
  | "immediate"
  | "end_of_hegemony_player_turn"
  | "end_of_game_turn";

export const DEFAULT_GALACTIC_TERMINAL_PRECEDENCE: readonly EntityId[] = Object.freeze([
  "instant_all_operatives_neutralized",
  "instant_exposed_hq_zero_planets",
  "insurgent_territorial_threshold",
  "turn_deadline_hegemony",
]);

function toVictoryPlanetInput(planet: GalacticPlanetState) {
  return {
    planetId: planet.id,
    isDestroyed: planet.politicalState === "destroyed",
    controlState: planet.controlState,
    actualController: planet.actualController,
    loyalty: planet.loyalty,
    initialLoyalty: planet.initialLoyalty,
    isCentralGovernmentSeat: planet.isCentralGovernmentSeat,
    isFirstProvinceCapital: planet.isFirstProvinceCapital,
    isProvincialCapital: planet.isProvincialCapital,
    isStarFaringHomeworld: planet.isStarFaringHomeworld,
  };
}

export function getGalacticControlledPlanetIds(
  state: GalacticState,
  role: Role,
): readonly PlanetId[] {
  return Object.values(state.planets)
    .filter((p) => p.politicalState === "active" && p.actualController === role)
    .map((p) => p.id);
}

/**
 * Computes reversible territorial VP for `scoringRole` using highest single matching planet class
 * (strictly non-stacking). Destroyed planets always score 0 VP.
 */
export function computeGalacticTerritorialVp(
  state: GalacticState,
  scoringRole: Role = "insurgent",
  weights: PlanetClassWeightsDef = DEFAULT_GALACTIC_PLANET_CLASS_WEIGHTS,
): number {
  let total = 0;
  for (const planet of Object.values(state.planets)) {
    if (planet.politicalState === "destroyed" || planet.actualController !== scoringRole) {
      continue;
    }
    total += classifyGalacticPlanet(toVictoryPlanetInput(planet), weights).vpValue;
  }
  return total;
}

/**
 * Evaluates a closed `InstantVictoryPredicate` against GalacticState.
 */
export function evaluateGalacticInstantPredicate(
  state: GalacticState,
  predicate: InstantVictoryPredicate,
): boolean {
  const activePlanets = Object.values(state.planets).filter(
    (p) => p.politicalState === "active",
  );

  switch (predicate.kind) {
    case "all_of":
      return predicate.predicates.every((p) => evaluateGalacticInstantPredicate(state, p));
    case "any_of":
      return predicate.predicates.some((p) => evaluateGalacticInstantPredicate(state, p));
    case "any_planet_controlled":
      return getGalacticControlledPlanetIds(state, predicate.role).length > 0;
    case "all_planets_controlled":
      return (
        activePlanets.length > 0 &&
        activePlanets.every((p) => p.actualController === predicate.role)
      );
    case "specific_planet_plus_others_controlled": {
      const controlled = getGalacticControlledPlanetIds(state, predicate.role);
      if (!controlled.includes(predicate.planetId)) {
        return false;
      }
      return controlled.length - 1 >= predicate.otherCount;
    }
    case "min_operatives_neutralized": {
      const targetOps = Object.values(state.operatives).filter(
        (op) => op.role === predicate.targetRole && op.lane !== "reserve",
      );
      const neutralized = targetOps.filter(
        (op) => op.lane === "eliminated" || op.lane === "prisoner",
      ).length;
      if (predicate.count === "all") {
        return targetOps.length > 0 && neutralized === targetOps.length;
      }
      return neutralized >= predicate.count;
    }
    case "multi_named_planets_plus_others_controlled":
    case "active_military_unit_count":
      return false;
    case "hq_revealed":
      return state.hq.mode !== "disabled" && state.hq.revealed === true;
    case "controlled_planet_count": {
      const count = getGalacticControlledPlanetIds(state, predicate.role).length;
      if (predicate.op === "eq") return count === predicate.count;
      if (predicate.op === "gte") return count >= predicate.count;
      return count <= predicate.count;
    }
  }
}

function selectPlanetsForSubject(
  state: GalacticState,
  subject: SubjectSelector,
): readonly GalacticPlanetState[] {
  if (subject.kind === "named_planet_ids") {
    return subject.planetIds
      .map((pid) => (Object.hasOwn(state.planets, pid) ? state.planets[pid] : undefined))
      .filter((p): p is GalacticPlanetState => p !== undefined);
  }
  return Object.values(state.planets);
}

function evaluateScoringScheduleEntry(
  state: GalacticState,
  entry: {
    readonly scoringRole: Role;
    readonly metric: ScoringMetric;
    readonly subject: SubjectSelector;
    readonly weight: number;
    readonly planetClassWeights?: PlanetClassWeightsDef;
    readonly cap?: number;
  },
  fallbackWeights: PlanetClassWeightsDef = DEFAULT_GALACTIC_PLANET_CLASS_WEIGHTS,
): number {
  let raw = 0;
  const weights = entry.planetClassWeights ?? fallbackWeights;

  switch (entry.metric) {
    case "controlled_planets_weighted": {
      const planets = selectPlanetsForSubject(state, entry.subject);
      for (const p of planets) {
        if (p.politicalState === "active" && p.actualController === entry.scoringRole) {
          raw += classifyGalacticPlanet(toVictoryPlanetInput(p), weights).vpValue * entry.weight;
        }
      }
      break;
    }
    case "political_loyalty_delta": {
      const planets = selectPlanetsForSubject(state, entry.subject);
      for (const p of planets) {
        if (p.politicalState === "active") {
          const delta =
            entry.scoringRole === "hegemony"
              ? p.loyalty - p.initialLoyalty
              : p.initialLoyalty - p.loyalty;
          raw += delta * entry.weight;
        }
      }
      break;
    }
    case "operatives_eliminated": {
      const targetRole =
        entry.subject.kind === "all_role_operatives" || entry.subject.kind === "role"
          ? entry.subject.role
          : entry.scoringRole === "insurgent"
            ? "hegemony"
            : "insurgent";
      const count = Object.values(state.operatives).filter(
        (op) => op.role === targetRole && op.lane === "eliminated",
      ).length;
      raw = count * entry.weight;
      break;
    }
    case "operatives_captured": {
      const targetRole =
        entry.subject.kind === "all_role_operatives" || entry.subject.kind === "role"
          ? entry.subject.role
          : entry.scoringRole === "insurgent"
            ? "hegemony"
            : "insurgent";
      const count = Object.values(state.operatives).filter(
        (op) => op.role === targetRole && op.lane === "prisoner",
      ).length;
      raw = count * entry.weight;
      break;
    }
    case "intel_mission_vp_capped": {
      const targetRole =
        entry.subject.kind === "role" ? entry.subject.role : entry.scoringRole;
      raw = (state.intelMissionVpByRole[targetRole] ?? 0) * entry.weight;
      break;
    }
    case "named_planet_subset_controlled": {
      const planets = selectPlanetsForSubject(state, entry.subject);
      const count = planets.filter(
        (p) => p.politicalState === "active" && p.actualController === entry.scoringRole,
      ).length;
      raw = count * entry.weight;
      break;
    }
    case "hq_revealed_status": {
      raw = state.hq.revealed ? entry.weight : 0;
      break;
    }
    case "planets_in_control_state":
    case "planets_at_loyalty":
      // These schedules are Province-only.
      break;
    case "rebellions_active": {
      const planets = selectPlanetsForSubject(state, entry.subject);
      const count = planets.filter(
        (p) => p.politicalState === "active" && p.controlState === "rebellion",
      ).length;
      raw = count * entry.weight;
      break;
    }
    default:
      return assertNever(entry.metric);
  }

  if (entry.cap !== undefined) {
    return Math.min(entry.cap, raw);
  }
  return raw;
}

function isWindowMatching(
  ruleWindow: GalacticEvaluationWindow,
  currentWindow: GalacticEvaluationWindow,
): boolean {
  if (ruleWindow === "immediate") {
    return true;
  }
  if (ruleWindow === "end_of_hegemony_player_turn") {
    return (
      currentWindow === "end_of_hegemony_player_turn" ||
      currentWindow === "end_of_game_turn"
    );
  }
  return currentWindow === "end_of_game_turn";
}

/**
 * Default canonical Tier 3 Galactic `VictoryConditionAstDef` (`docs/RULES_SPEC_T3.md` §5).
 */
export function createDefaultGalacticVictoryAst(turnLimit = 20): VictoryConditionAstDef {
  const ast: VictoryConditionAstDef = {
    instantPredicates: [
      {
        id: "instant_all_operatives_neutralized",
        winner: "hegemony",
        evaluationWindow: "immediate",
        condition: {
          kind: "min_operatives_neutralized",
          targetRole: "insurgent",
          count: "all",
        },
      },
      {
        id: "instant_exposed_hq_zero_planets",
        winner: "hegemony",
        evaluationWindow: "immediate",
        condition: {
          kind: "all_of",
          predicates: [
            { kind: "hq_revealed" },
            { kind: "controlled_planet_count", role: "insurgent", op: "eq", count: 0 },
          ],
        },
      },
    ],
    runningTerritorialSchedule: {
      id: "insurgent_territorial_threshold",
      role: "insurgent",
      evaluationWindow: "end_of_hegemony_player_turn",
      threshold: DEFAULT_GALACTIC_TERRITORIAL_VP_THRESHOLD,
      weights: DEFAULT_GALACTIC_PLANET_CLASS_WEIGHTS,
    },
    endOfGameScoring: {
      id: "turn_deadline_hegemony",
      turnDeadline: turnLimit,
      evaluationWindow: "end_of_game_turn",
      deadlineScoreThreshold: {
        role: "insurgent",
        minScore: DEFAULT_GALACTIC_TERRITORIAL_VP_THRESHOLD,
      },
      tieBreaker: "hegemony",
      schedules: [
        {
          scoringRole: "insurgent",
          metric: "controlled_planets_weighted",
          subject: { kind: "all_planets" },
          weight: 1,
          planetClassWeights: DEFAULT_GALACTIC_PLANET_CLASS_WEIGHTS,
        },
      ],
    },
    terminalPrecedence: DEFAULT_GALACTIC_TERMINAL_PRECEDENCE,
  };
  return Object.freeze(ast);
}

/**
 * Authoritative closed `VictoryConditionAST` evaluator.
 */
export function evaluateGalacticVictory(
  state: GalacticState,
  window: GalacticEvaluationWindow,
): GalacticVictoryOutcome | null {
  const ast = state.victoryConditionAst ?? createDefaultGalacticVictoryAst(state.turnLimit);
  const scoringRole: Role =
    ast.runningTerritorialSchedule?.role ??
    ast.endOfGameScoring?.deadlineScoreThreshold?.role ??
    ast.endOfGameScoring?.schedules[0]?.scoringRole ??
    "insurgent";
  const territorialWeights =
    ast.runningTerritorialSchedule?.weights ?? DEFAULT_GALACTIC_PLANET_CLASS_WEIGHTS;
  const territorialThreshold =
    ast.runningTerritorialSchedule?.threshold ?? DEFAULT_GALACTIC_TERRITORIAL_VP_THRESHOLD;
  const insurgentTerritorialVp = computeGalacticTerritorialVp(
    state,
    scoringRole,
    territorialWeights,
  );

  // `VAR-EO-14` replaces every ordinary victory path: play continues to the deadline and the
  // Insurgent territorial VP is then classified on the graduated ladder.
  if (state.ruleset.variantFlags.graduatedEndgameWithoutInstantVictory === true) {
    const turnDeadline = ast.endOfGameScoring?.turnDeadline ?? state.turnLimit;
    if (window !== "end_of_game_turn" || state.turn < turnDeadline) {
      return null;
    }
    const ladderVp = computeGalacticTerritorialVp(state, "insurgent", territorialWeights);
    const ladder = classifyGraduatedVpLadder(ladderVp);
    return Object.freeze({
      winner: ladder.winner === "draw" ? "none" : ladder.winner,
      reason: "graduated_endgame_ladder",
      ladderTier: ladder.tier,
      scoringRole: "insurgent",
      insurgentTerritorialVp: ladderVp,
      territorialThreshold,
      turn: state.turn,
      playerTurnOrdinal: state.playerTurnOrdinal,
    });
  }

  const instantById = new Map(ast.instantPredicates.map((p) => [p.id, p]));
  const exposedHqDisabled = Boolean(state.ruleset.variantFlags.disableExposedHqInstantDefeat);

  for (const ruleId of ast.terminalPrecedence) {
    // 1. Instant predicates
    const instant = instantById.get(ruleId);
    if (instant !== undefined) {
      if (exposedHqDisabled && instant.id === "instant_exposed_hq_zero_planets") {
        continue;
      }
      if (
        isWindowMatching(instant.evaluationWindow, window) &&
        evaluateGalacticInstantPredicate(state, instant.condition)
      ) {
        return Object.freeze({
          winner: instant.winner,
          reason: instant.id,
          scoringRole,
          insurgentTerritorialVp,
          territorialThreshold,
          turn: state.turn,
          playerTurnOrdinal: state.playerTurnOrdinal,
        });
      }
      continue;
    }

    // 2. Running territorial schedule (e.g., >= 26 VP at PT2/PT4)
    if (
      ast.runningTerritorialSchedule !== undefined &&
      ast.runningTerritorialSchedule.id === ruleId
    ) {
      const sched = ast.runningTerritorialSchedule;
      if (
        isWindowMatching(sched.evaluationWindow, window) &&
        insurgentTerritorialVp >= sched.threshold
      ) {
        return Object.freeze({
          winner: sched.role,
          reason: sched.id,
          scoringRole: sched.role,
          insurgentTerritorialVp,
          territorialThreshold: sched.threshold,
          turn: state.turn,
          playerTurnOrdinal: state.playerTurnOrdinal,
        });
      }
      continue;
    }

    // 3. End-of-game turn deadline scoring (e.g., Turn 20)
    if (ast.endOfGameScoring !== undefined && ast.endOfGameScoring.id === ruleId) {
      const eog = ast.endOfGameScoring;
      if (window === "end_of_game_turn" && state.turn >= eog.turnDeadline) {
        const scoresByRole: Record<Role, number> = { insurgent: 0, hegemony: 0 };
        for (const entry of eog.schedules) {
          scoresByRole[entry.scoringRole] += evaluateScoringScheduleEntry(
            state,
            entry,
            territorialWeights,
          );
        }

        let winner: Role;
        if (eog.deadlineScoreThreshold !== undefined) {
          const thresholdRole = eog.deadlineScoreThreshold.role;
          // A missed threshold is a loss for the threshold role; `tieBreaker` only settles
          // tied comparative scores.
          winner =
            scoresByRole[thresholdRole] >= eog.deadlineScoreThreshold.minScore
              ? thresholdRole
              : thresholdRole === "insurgent"
                ? "hegemony"
                : "insurgent";
        } else if (scoresByRole.insurgent > scoresByRole.hegemony) {
          winner = "insurgent";
        } else if (scoresByRole.hegemony > scoresByRole.insurgent) {
          winner = "hegemony";
        } else {
          winner = eog.tieBreaker;
        }

        return Object.freeze({
          winner,
          reason: eog.id,
          scoringRole,
          insurgentTerritorialVp: scoresByRole[scoringRole],
          territorialThreshold: eog.deadlineScoreThreshold?.minScore ?? territorialThreshold,
          turn: state.turn,
          playerTurnOrdinal: state.playerTurnOrdinal,
        });
      }
    }
  }

  return null;
}

function assertNever(metric: never): never {
  throw new RangeError("Unknown scoring metric " + metric);
}
