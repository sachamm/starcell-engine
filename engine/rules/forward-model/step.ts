import { getEffectiveOperativeStat } from "../../core/operative-stats.js";
import { allowsSameCardRebellion } from "../policies/index.js";
import { detectionBaseDelta } from "../../core/catalog.js";
/**
 * Phase 3.0 Generic Forward Model Stepper (`step<S extends RulesState>`).
 *
 * - Generic over `<S extends RulesState>` so `SimState` branding is preserved across
 *   arbitrary multi-step rollouts (`step(simState, action, chance).state` has type `SimState`).
 * - Copy-on-write structural sharing: touches ONLY modified entities/maps (zero `deepCloneJson`)
 *   so median `step()` runs well under `30 µs` (Tiers 1–2) and `75 µs` (Tier 3).
 * - Preserves the exact Tier 3 Galactic 4-player-turn cycle (`turnSlot: 1 -> 2 -> 3 -> 4 -> nextTurn slot 1`)
 *   with monotonic `playerTurnOrdinal` and mid-turn / end-of-turn checkpoints.
 * - Evaluates terminal rollout outcomes using `state.victorySchedule` matching
 *   `evaluateTurnLimitVictory()` in `engine/rules/victory.ts`.
 * - Resolves all randomness strictly through `ChanceSource` (supporting both `RngChanceSource`
 *   and `EnumeratingChanceSource`).
 */

import { computeMaxFeasibleLossRemoval } from "../politics/state-helpers.js";
import { applyMissionEffects, expireStatModifiers, removeMissionFatalities, removePlanetCamps, resolveCardEvent } from "./mission-event.js";
import { stepOperativeCombat } from "./operative-combat.js";
import type { ActionPayload } from "../../core/actions.js";
import type { Effect, InstantVictoryPredicate } from "../../core/campaign.js";
import { DEFAULT_STAR_SYSTEM_RULESET_CONFIG } from "../../core/config.js";
import { evaluateBonusDrawFormula, isLoyaltyLocked, shiftLoyaltyValue } from "../queries/tables.js";
import type { EnvironId, LoyaltyLevel, PdbLevel, PlanetId, Role, UnitId } from "../../core/ids.js";
import type { ObservedHqImmutableFactV2 } from "../../core/observation.js";
import { canRepairBase, normalizePlanetControlState, recomputePlanetsControl } from "./control.js";
import {
  computePlanetTaxation,
  scoreGalacticDeadline,
  classifyGalacticEndgameLadder,
  type GalacticVictoryPlanetInput,
  DEFAULT_GALACTIC_PLANET_CLASS_WEIGHTS,
  DEFAULT_GALACTIC_TERRITORIAL_VP_THRESHOLD,
  HEGEMONY_DEFAULT_RESOURCE_CAP,
  type TaxRateChoice,
} from "../queries/galactic-queries.js";
import {
  buildDetectionProfile,
  resolveDetectionRoll,
} from "../tables/detection.js";
import {
  buildMilitaryCombatProfile,
  lookupMilitaryCrtCell,
  resolveDefenseFireRoll,
} from "../tables/military-crt.js";
import { lookupSearchCell, resolveSearchCheck } from "../tables/search.js";
import { makeBernoulliNode, makeDieRollNode } from "./chance.js";
import type {
  ChanceSource,
  ForwardModelEvent,
  ForwardStepResult,
  ObservedTerminalOutcome,
  RulesEnvironState,
  RulesGalacticState,
  RulesState,
  RulesUnitState,
} from "./types.js";

const T1_PHASE_ORDER = [
  "turn_start_heal",
  "movement",
  "reaction",
  "military_combat",
  "search",
  "mission",
  "turn_end_heal",
  "interphase",
] as const;

const T3_PT1_PHASES = [
  "galactic_event",
  "resource_administration",
  "strategic_assignment",
  "active_healing",
  "interplanetary_movement",
  "stationary_interception",
  "space_combat",
  "hq_transit_init",
  "character_movement",
  "surface_movement_and_landings",
  "enemy_reaction",
  "environ_military_combat",
  "orbit_reorganization",
  "opposing_search",
  "active_missions",
  "end_of_player_turn",
] as const;

const T3_PT2_PHASES = [
  "active_healing",
  "interplanetary_movement",
  "stationary_interception",
  "space_combat",
  "character_movement",
  "surface_movement_and_landings",
  "enemy_reaction",
  "environ_military_combat",
  "orbit_reorganization",
  "opposing_search",
  "active_missions",
  "end_of_player_turn",
  "mid_turn_checkpoint",
] as const;

const T3_PT3_PHASES = [
  "active_healing",
  "interplanetary_movement",
  "stationary_interception",
  "space_combat",
  "hq_transit_init",
  "character_movement",
  "surface_movement_and_landings",
  "enemy_reaction",
  "environ_military_combat",
  "orbit_reorganization",
  "opposing_search",
  "active_missions",
  "end_of_player_turn",
] as const;

const T3_PT4_PHASES = [
  "active_healing",
  "interplanetary_movement",
  "stationary_interception",
  "space_combat",
  "character_movement",
  "surface_movement_and_landings",
  "enemy_reaction",
  "environ_military_combat",
  "orbit_reorganization",
  "opposing_search",
  "active_missions",
  "end_of_player_turn",
  "end_of_turn_checkpoint",
] as const;

function appendHqConfirmedFactFrom(
  facts: readonly ObservedHqImmutableFactV2[],
  state: RulesState,
  environId: EnvironId,
  planetId: PlanetId | null,
): readonly ObservedHqImmutableFactV2[] {
  const nextIdx = facts.length + 1;
  const fact: ObservedHqImmutableFactV2 = {
    id: `fact_hq_confirmed_${state.turn}_${state.obsSeq}_${nextIdx}`,
    kind: "hq_confirmed",
    turn: state.turn,
    playerTurnOrdinal: state.galactic?.playerTurnOrdinal ?? state.turn,
    ...(planetId !== null ? { planetId } : {}),
    environId,
    text: `HQ confirmed at ${environId}, T${state.turn}`,
  };
  return [...facts, fact];
}

function appendHqConfirmedFact(
  state: RulesState,
  environId: EnvironId,
  planetId: PlanetId | null,
): readonly ObservedHqImmutableFactV2[] {
  return appendHqConfirmedFactFrom(state.hq.immutableFacts, state, environId, planetId);
}

function appendHqTransportFact(
  facts: readonly ObservedHqImmutableFactV2[],
  state: RulesState,
  kind: "detected_transport_departure" | "detected_transport_arrival",
  planetId: PlanetId | null,
): readonly ObservedHqImmutableFactV2[] {
  const nextIdx = facts.length + 1;
  const fact: ObservedHqImmutableFactV2 = {
    id: `fact_${kind}_${state.turn}_${state.obsSeq}_${nextIdx}`,
    kind,
    turn: state.turn,
    playerTurnOrdinal: state.galactic?.playerTurnOrdinal ?? state.turn,
    ...(planetId !== null ? { planetId } : {}),
    text:
      kind === "detected_transport_departure"
        ? `Transport departure detected${planetId !== null ? ` at ${planetId}` : ""}, T${state.turn}`
        : `Transport arrival detected${planetId !== null ? ` at ${planetId}` : ""}, T${state.turn}`,
  };
  return [...facts, fact];
}

/**
 * Evaluates Insurgent VP and terminal outcome strictly from `state.victorySchedule`,
 * matching `computeInsurgentVp()` / `evaluateTurnLimitVictory()` in `engine/rules/victory.ts`.
 */
export function evaluateForwardModelVictory(
  state: RulesState,
  reason: "turn_limit_vp" | "instant_victory" = "turn_limit_vp",
): ObservedTerminalOutcome {
  // Tier 3 Galactic uses Galactic territorial VP (5/5/4/3/1) against threshold 26 (5068650978).
  if (state.tier === "galactic") {
    const ast = state.victoryConditionAst;
    const running = ast?.runningTerritorialSchedule;
    const weights = running?.weights ?? state.galacticPlanetClassWeights ?? DEFAULT_GALACTIC_PLANET_CLASS_WEIGHTS;
    const graduated = state.variantFlags.graduatedEndgameWithoutInstantVictory;
    const scoringRole = graduated ? "insurgent" : running?.role ?? "insurgent";
    const threshold = running?.threshold ?? state.galacticVpThreshold ?? DEFAULT_GALACTIC_TERRITORIAL_VP_THRESHOLD;
    const deadline = ast?.endOfGameScoring;
    if (!graduated && reason === "turn_limit_vp" && deadline && state.turn >= deadline.turnDeadline) {
      const planets = Object.values(state.planets).map((p): GalacticVictoryPlanetInput => ({
        planetId: p.id, isDestroyed: p.controlState === "destroyed",
        controlState: p.controlState as GalacticVictoryPlanetInput["controlState"],
        actualController: p.actualController as GalacticVictoryPlanetInput["actualController"],
        loyalty: (p.loyalty ?? 0) as LoyaltyLevel,
        initialLoyalty: (state.initialLoyaltyByPlanet?.[p.id] ?? 0) as LoyaltyLevel,
        isCentralGovernmentSeat: !!p.isCentralGovernmentSeat, isFirstProvinceCapital: !!p.isFirstProvinceCapital,
        isProvincialCapital: !!p.isProvincialCapital, isStarFaringHomeworld: !!p.isStarFaringHomeworld,
      }));
      const operatives = Object.values(state.environs).flatMap(e => e.operatives);
      const { winner, scoresByRole } = scoreGalacticDeadline({ planets, operatives,
        ...(state.eliminatedOperativesByRole && { eliminatedOperativesByRole: state.eliminatedOperativesByRole }),
        intelMissionVpByRole: { insurgent: Number(state.intelObjective.insurgent), hegemony: Number(state.intelObjective.hegemony) },
      }, deadline, state.hq.hqRevealed, weights);
      return { winner, reason, finalVp: scoresByRole };
    }
    let territorialVp = 0;

    for (const planetId of state.planetOrder) {
      const planet = state.planets[planetId];
      if (planet === undefined || planet.controlState === "destroyed") continue;
      if (planet.actualController !== scoringRole) continue;

      if (planet.isCentralGovernmentSeat) {
        territorialVp += weights.centralSeat;
      } else if (planet.isFirstProvinceCapital) {
        territorialVp += weights.firstProvinceCapital;
      } else if (planet.isProvincialCapital) {
        territorialVp += weights.otherCapital;
      } else if (planet.isStarFaringHomeworld) {
        territorialVp += weights.starFaringHomeworld;
      } else {
        territorialVp += weights.standardPlanet;
      }
    }

    if (graduated && reason === "turn_limit_vp") {
      const ladder = classifyGalacticEndgameLadder(territorialVp);
      return { winner: ladder.winner === "none" ? null : ladder.winner, reason: "graduated_endgame_ladder",
        finalVp: { insurgent: territorialVp, hegemony: 0 } };
    }
    const opponent = scoringRole === "insurgent" ? "hegemony" : "insurgent";
    const winner: Role = territorialVp >= threshold ? scoringRole : opponent;
    const oppositeVp = territorialVp === 0 ? 0 : -territorialVp;
    return {
      winner,
      reason,
      finalVp: {
        insurgent: scoringRole === "insurgent" ? territorialVp : oppositeVp,
        hegemony: scoringRole === "hegemony" ? territorialVp : oppositeVp,
      },
    };
  }

  const schedule = state.victorySchedule;
  let insurgentVp = 0;

  for (const planetId of state.planetOrder) {
    const planet = state.planets[planetId];
    if (planet === undefined) continue;
    if (planet.controlState === "insurgent_controlled" || planet.controlState === "insurgent_state") {
      insurgentVp += schedule.insurgentControlledPlanet;
    } else if (planet.controlState === "rebellion" || planet.controlState === "in_rebellion") {
      insurgentVp += schedule.rebellionPlanet;
    } else if (planet.loyalty === -2) {
      insurgentVp += schedule.unrestNonRebellionPlanet;
    } else if (planet.loyalty === 2) {
      insurgentVp += schedule.patrioticPlanet;
    }
  }

  const seenOperatives = new Set<string>();
  const inEnvEliminated: Record<Role, number> = { insurgent: 0, hegemony: 0 };
  for (const env of Object.values(state.environs)) {
    for (const op of env.operatives) {
      if (seenOperatives.has(op.id)) continue;
      seenOperatives.add(op.id);
      if (op.lane === "eliminated") {
        inEnvEliminated[op.role] += 1;
      } else if (op.lane === "prisoner") {
        insurgentVp +=
          op.role === "hegemony"
            ? schedule.capturedEnemyOperative
            : schedule.capturedFriendlyOperative;
      }
    }
  }

  const totalEliminatedHeg = Math.max(
    inEnvEliminated.hegemony,
    state.eliminatedOperativesByRole?.hegemony ?? 0,
  );
  const totalEliminatedIns = Math.max(
    inEnvEliminated.insurgent,
    state.eliminatedOperativesByRole?.insurgent ?? 0,
  );
  insurgentVp += totalEliminatedHeg * schedule.killedEnemyOperative;
  insurgentVp += totalEliminatedIns * schedule.killedFriendlyOperative;

  if (state.intelObjective.insurgent) {
    insurgentVp += schedule.insurgentIntelObjective;
  }
  if (state.intelObjective.hegemony) {
    insurgentVp += schedule.hegemonyIntelObjective;
  }

  const winner: Role = insurgentVp >= schedule.vpThreshold ? "insurgent" : "hegemony";
  return {
    winner,
    reason,
    finalVp: {
      insurgent: insurgentVp,
      hegemony: insurgentVp === 0 ? 0 : -insurgentVp,
    },
  };
}

function evaluateForwardInstantPredicate(
  state: RulesState,
  predicate: InstantVictoryPredicate,
): boolean {
  const controlledBy = (role: Role): string[] =>
    state.planetOrder.filter((pid) => state.planets[pid]?.actualController === role);

  switch (predicate.kind) {
    case "all_of":
      return predicate.predicates.every((p) => evaluateForwardInstantPredicate(state, p));
    case "any_of":
      return predicate.predicates.some((p) => evaluateForwardInstantPredicate(state, p));
    case "any_planet_controlled":
      return controlledBy(predicate.role).length > 0;
    case "all_planets_controlled":
      return (
        state.planetOrder.length > 0 &&
        controlledBy(predicate.role).length === state.planetOrder.length
      );
    case "specific_planet_plus_others_controlled": {
      const ctrl = controlledBy(predicate.role);
      return ctrl.includes(predicate.planetId) && ctrl.length - 1 >= predicate.otherCount;
    }
    case "min_operatives_neutralized": {
      const seen = new Set<string>();
      let activeCount = 0;
      let neutralized = state.eliminatedOperativesByRole?.[predicate.targetRole] ?? 0;
      const groups = Object.values(state.environs).map(env => env.operatives);
      if (state.tier === "province" && state.transit) groups.push(state.transit.passengers);
      for (const group of groups) {
        for (const op of group) {
          if (op.role !== predicate.targetRole || op.lane === "reserve" || seen.has(op.id)) continue;
          seen.add(op.id);
          if (op.lane === "prisoner") {
            neutralized += 1;
          } else if (op.lane !== "eliminated") {
            activeCount += 1;
          }
        }
      }
      if (predicate.count === "all") {
        return neutralized > 0 && activeCount === 0;
      }
      return neutralized >= predicate.count;
    }
    case "multi_named_planets_plus_others_controlled": {
      if (state.tier !== "province") return false;
      const ids = controlledBy(predicate.role);
      return predicate.planetIds.every(id => ids.includes(id)) &&
        ids.filter(id => !predicate.planetIds.includes(id)).length >= predicate.otherCount;
    }
    case "active_military_unit_count": {
      if (state.tier !== "province") return false;
      const units = new Map(Object.values(state.units).map(unit => [unit.id, unit]));
      for (const unit of state.transit?.units ?? []) units.set(unit.id, unit);
      const count = [...units.values()].filter(u => u.role === predicate.role &&
        (predicate.includeSpecialists !== false ||
          state.unitTemplates?.find(t => t.id === u.templateId)?.unitClass !== "specialist_ambush")).length;
      return predicate.op === "eq" ? count === predicate.count :
        predicate.op === "gte" ? count >= predicate.count : count <= predicate.count;
    }
    case "hq_revealed":
      return state.hq.mode !== "disabled" && state.hq.hqRevealed;
    case "controlled_planet_count": {
      const count = controlledBy(predicate.role).length;
      if (predicate.op === "eq") return count === predicate.count;
      if (predicate.op === "gte") return count >= predicate.count;
      return count <= predicate.count;
    }
  }
}

/**
 * Evaluates Instant Victory predicates at checkpoints (matching `evaluateInstantVictory()`
 * in `engine/rules/victory.ts` and Galactic immediate/checkpoint victory rules).
 */
export function evaluateForwardModelInstantVictory(
  state: RulesState,
  timing: "active_turn" | "interphase",
): ObservedTerminalOutcome | null {
  const suppressInstant = state.tier === "galactic" && state.variantFlags.graduatedEndgameWithoutInstantVictory;
  if (!suppressInstant && state.instantVictory !== undefined) {
    const insWin =
      state.instantVictory.insurgent !== undefined &&
      evaluateForwardInstantPredicate(state, state.instantVictory.insurgent);
    const hegWin =
      state.instantVictory.hegemony !== undefined &&
      evaluateForwardInstantPredicate(state, state.instantVictory.hegemony);

    if (insWin || hegWin) {
      const base = evaluateForwardModelVictory(state, "instant_victory");
      let winner: Role;
      if (insWin && !hegWin) {
        winner = "insurgent";
      } else if (hegWin && !insWin) {
        winner = "hegemony";
      } else if (timing === "active_turn") {
        winner = state.activeTurnRole;
      } else {
        winner = base.finalVp.insurgent >= state.victorySchedule.vpThreshold ? "insurgent" : "hegemony";
      }
      return {
        winner,
        reason: "instant_victory",
        finalVp: base.finalVp,
      };
    }
  }

  // Galactic normative checkpoint victory precedence:
  // instant_all_operatives_neutralized > instant_exposed_hq_zero_planets > insurgent_territorial_threshold
  if (state.tier === "galactic") {
    const allOpsNeutralized = !suppressInstant && evaluateForwardInstantPredicate(state, {
      kind: "min_operatives_neutralized",
      targetRole: "insurgent",
      count: "all",
    });
    if (allOpsNeutralized) {
      const base = evaluateForwardModelVictory(state, "instant_victory");
      return {
        winner: "hegemony",
        reason: "instant_all_operatives_neutralized",
        finalVp: base.finalVp,
      };
    }

    const insControlledCount = state.planetOrder.filter(
      (pid) => state.planets[pid]?.actualController === "insurgent",
    ).length;
    if (!suppressInstant && !state.variantFlags.disableExposedHqInstantDefeat && state.hq.mode !== "disabled" &&
        state.hq.hqRevealed && insControlledCount === 0) {
      const base = evaluateForwardModelVictory(state, "instant_victory");
      return {
        winner: "hegemony",
        reason: "instant_exposed_hq_zero_planets",
        finalVp: base.finalVp,
      };
    }

    const ast = state.victoryConditionAst;
    const running = ast?.runningTerritorialSchedule;
    const endOfTurn = state.galactic?.turnSlot === 4;
    if (!suppressInstant && timing === "interphase" && (!ast || running) &&
        (running?.evaluationWindow !== "end_of_game_turn" || endOfTurn)) {
      const role = running?.role ?? "insurgent";
      const threshold = running?.threshold ?? state.galacticVpThreshold ?? DEFAULT_GALACTIC_TERRITORIAL_VP_THRESHOLD;
      const base = evaluateForwardModelVictory(state, "instant_victory");
      if (base.finalVp[role] >= threshold) {
        return {
          winner: role,
          reason: running?.id ?? "insurgent_territorial_threshold",
          finalVp: base.finalVp,
        };
      }
    }
  }

  return null;
}

interface NextPhaseTransition {
  readonly phase: string;
  readonly turn: number;
  readonly activeTurnRole: Role;
  readonly galactic: RulesGalacticState | null;
  readonly runCheckpoint: boolean;
  readonly playerTurnEnded: boolean;
  readonly terminal: boolean;
}

function nextPhaseForTier(state: RulesState): NextPhaseTransition {
  if (state.tier === "galactic") {
    const curGalactic: RulesGalacticState = state.galactic ?? {
      turnSlot: state.activeTurnRole === "insurgent" ? 1 : 2,
      playerTurnOrdinal: Math.max(1, (state.turn - 1) * 4 + (state.activeTurnRole === "insurgent" ? 1 : 2)),
      activeAssignmentCardId: null,
      assignmentQueue: [],
      planetarySecrets: {},
    };
    const slot = curGalactic.turnSlot;
    const slotPhases: readonly string[] =
      slot === 1
        ? T3_PT1_PHASES
        : slot === 2
          ? T3_PT2_PHASES
          : slot === 3
            ? T3_PT3_PHASES
            : T3_PT4_PHASES;

    const idx = slotPhases.indexOf(state.phase);
    if (idx >= 0 && idx < slotPhases.length - 1) {
      const nextPhase = slotPhases[idx + 1]!;
      return {
        phase: nextPhase,
        turn: state.turn,
        activeTurnRole: state.activeTurnRole,
        galactic: curGalactic,
        runCheckpoint: nextPhase === "mid_turn_checkpoint" || nextPhase === "end_of_turn_checkpoint",
        playerTurnEnded: false,
        terminal: false,
      };
    }

    // End of current player-turn slot -> advance slot 1->2->3->4->(nextTurn, slot 1)
    if (slot === 1) {
      return {
        phase: T3_PT2_PHASES[0],
        turn: state.turn,
        activeTurnRole: "hegemony",
        galactic: {
          ...curGalactic,
          turnSlot: 2,
          playerTurnOrdinal: curGalactic.playerTurnOrdinal + 1,
        },
        runCheckpoint: false,
        playerTurnEnded: true,
        terminal: false,
      };
    }
    if (slot === 2) {
      // Mid-turn checkpoint completed -> advance to PT3 (Insurgent) in SAME game turn!
      return {
        phase: T3_PT3_PHASES[0],
        turn: state.turn,
        activeTurnRole: "insurgent",
        galactic: {
          ...curGalactic,
          turnSlot: 3,
          playerTurnOrdinal: curGalactic.playerTurnOrdinal + 1,
        },
        runCheckpoint: state.phase !== "mid_turn_checkpoint",
        playerTurnEnded: true,
        terminal: false,
      };
    }
    if (slot === 3) {
      return {
        phase: T3_PT4_PHASES[0],
        turn: state.turn,
        activeTurnRole: "hegemony",
        galactic: {
          ...curGalactic,
          turnSlot: 4,
          playerTurnOrdinal: curGalactic.playerTurnOrdinal + 1,
        },
        runCheckpoint: false,
        playerTurnEnded: true,
        terminal: false,
      };
    }

    // End of slot 4 (end_of_turn_checkpoint) -> check turn limit or advance Game Turn to slot 1
    const nextTurn = state.turn + 1;
    if (nextTurn > (state.victoryConditionAst?.endOfGameScoring?.turnDeadline ?? state.turnLimit)) {
      return {
        phase: "game_over",
        turn: state.turn,
        activeTurnRole: "hegemony",
        galactic: curGalactic,
        runCheckpoint: state.phase !== "end_of_turn_checkpoint",
        playerTurnEnded: true,
        terminal: true,
      };
    }
    return {
      phase: T3_PT1_PHASES[0],
      turn: nextTurn,
      activeTurnRole: "insurgent",
      galactic: {
        ...curGalactic,
        turnSlot: 1,
        playerTurnOrdinal: curGalactic.playerTurnOrdinal + 1,
      },
      runCheckpoint: state.phase !== "end_of_turn_checkpoint",
      playerTurnEnded: true,
      terminal: false,
    };
  }

  if (state.tier === "province") {
    const normalizedPhase =
      state.phase === "stationary_orbital_interception"
        ? "stationary_interception"
        : state.phase === "missions"
          ? "active_missions"
          : state.phase === "unspent_fp_expiry"
            ? "control_checkpoint_cleanup"
            : state.phase === "cleanup_and_victory"
              ? "control_checkpoint_victory"
              : state.phase;

    switch (normalizedPhase) {
      case "reinforcements_and_fp":
        return {
          phase: "active_healing",
          turn: state.turn,
          activeTurnRole: "insurgent",
          galactic: null,
          runCheckpoint: false,
          playerTurnEnded: false,
          terminal: false,
        };
      case "active_healing":
        return {
          phase: "interplanetary_movement",
          turn: state.turn,
          activeTurnRole: state.activeTurnRole,
          galactic: null,
          runCheckpoint: false,
          playerTurnEnded: false,
          terminal: false,
        };
      case "interplanetary_movement":
        return {
          phase: "stationary_interception",
          turn: state.turn,
          activeTurnRole: state.activeTurnRole,
          galactic: null,
          runCheckpoint: false,
          playerTurnEnded: false,
          terminal: false,
        };
      case "stationary_interception":
        return {
          phase: "space_combat",
          turn: state.turn,
          activeTurnRole: state.activeTurnRole,
          galactic: null,
          runCheckpoint: false,
          playerTurnEnded: false,
          terminal: false,
        };
      case "space_combat":
        return {
          phase:
            state.activeTurnRole === "insurgent" && state.hq.mode === "relocatable_extension"
              ? "hq_transit_init"
              : "character_movement",
          turn: state.turn,
          activeTurnRole: state.activeTurnRole,
          galactic: null,
          runCheckpoint: false,
          playerTurnEnded: false,
          terminal: false,
        };
      case "hq_transit_init":
        return {
          phase: "character_movement",
          turn: state.turn,
          activeTurnRole: state.activeTurnRole,
          galactic: null,
          runCheckpoint: false,
          playerTurnEnded: false,
          terminal: false,
        };
      case "character_movement":
        return {
          phase: "surface_movement_and_landings",
          turn: state.turn,
          activeTurnRole: state.activeTurnRole,
          galactic: null,
          runCheckpoint: false,
          playerTurnEnded: false,
          terminal: false,
        };
      case "surface_movement_and_landings":
        return {
          phase: "enemy_reaction",
          turn: state.turn,
          activeTurnRole: state.activeTurnRole,
          galactic: null,
          runCheckpoint: false,
          playerTurnEnded: false,
          terminal: false,
        };
      case "enemy_reaction":
        return {
          phase: "environ_military_combat",
          turn: state.turn,
          activeTurnRole: state.activeTurnRole,
          galactic: null,
          runCheckpoint: false,
          playerTurnEnded: false,
          terminal: false,
        };
      case "environ_military_combat":
        return {
          phase: "orbit_reorganization",
          turn: state.turn,
          activeTurnRole: state.activeTurnRole,
          galactic: null,
          runCheckpoint: false,
          playerTurnEnded: false,
          terminal: false,
        };
      case "orbit_reorganization":
        return {
          phase: "opposing_search",
          turn: state.turn,
          activeTurnRole: state.activeTurnRole,
          galactic: null,
          runCheckpoint: false,
          playerTurnEnded: false,
          terminal: false,
        };
      case "opposing_search":
        return {
          phase: "active_missions",
          turn: state.turn,
          activeTurnRole: state.activeTurnRole,
          galactic: null,
          runCheckpoint: false,
          playerTurnEnded: false,
          terminal: false,
        };
      case "active_missions":
        return {
          phase: "end_of_player_turn",
          turn: state.turn,
          activeTurnRole: state.activeTurnRole,
          galactic: null,
          runCheckpoint: false,
          playerTurnEnded: false,
          terminal: false,
        };
      case "end_of_player_turn":
        if (state.activeTurnRole === "insurgent") {
          return {
            phase: "active_healing",
            turn: state.turn,
            activeTurnRole: "hegemony",
            galactic: null,
            runCheckpoint: false,
            playerTurnEnded: true,
            terminal: false,
          };
        }
        return {
          phase: "control_checkpoint_recheck",
          turn: state.turn,
          activeTurnRole: "hegemony",
          galactic: null,
          runCheckpoint: true,
          playerTurnEnded: false,
          terminal: false,
        };
      case "control_checkpoint_recheck":
        return {
          phase: "control_checkpoint_cleanup",
          turn: state.turn,
          activeTurnRole: "hegemony",
          galactic: null,
          runCheckpoint: false,
          playerTurnEnded: false,
          terminal: false,
        };
      case "control_checkpoint_cleanup":
        return {
          phase: "control_checkpoint_victory",
          turn: state.turn,
          activeTurnRole: "hegemony",
          galactic: null,
          runCheckpoint: false,
          playerTurnEnded: false,
          terminal: false,
        };
      case "control_checkpoint_victory":
        return {
          phase: "control_checkpoint_cooldown",
          turn: state.turn,
          activeTurnRole: "hegemony",
          galactic: null,
          runCheckpoint: false,
          playerTurnEnded: true,
          terminal: false,
        };
      case "control_checkpoint_cooldown":
      default: {
        const nextTurn = state.turn + 1;
        if (nextTurn > state.turnLimit) {
          return {
            phase: "game_over",
            turn: state.turn,
            activeTurnRole: state.activeTurnRole,
            galactic: null,
            runCheckpoint: false,
            playerTurnEnded: false,
            terminal: true,
          };
        }
        return {
          phase: "reinforcements_and_fp",
          turn: nextTurn,
          activeTurnRole: "insurgent",
          galactic: null,
          runCheckpoint: false,
          playerTurnEnded: false,
          terminal: false,
        };
      }
    }
  }

  // Tier 1 (Star System: 2 player turns per Game Turn)
  const order = T1_PHASE_ORDER;
  const normalizedT1Phase = state.phase === "missions" ? "mission" : state.phase;
  const idx = (order as readonly string[]).indexOf(normalizedT1Phase);
  if (idx >= 0 && idx < order.length - 1) {
    const nextPhase = order[idx + 1]!;
    return {
      phase: nextPhase,
      turn: state.turn,
      activeTurnRole: state.activeTurnRole,
      galactic: null,
      runCheckpoint: false,
      playerTurnEnded: false,
      terminal: false,
    };
  }

  if (state.activeTurnRole === "insurgent") {
    return {
      phase: order[0]!,
      turn: state.turn,
      activeTurnRole: "hegemony",
      galactic: null,
      runCheckpoint: false,
      playerTurnEnded: true,
      terminal: false,
    };
  }

  const nextTurn = state.turn + 1;
  if (nextTurn > state.turnLimit) {
    return {
      phase: "game_over",
      turn: state.turn,
      activeTurnRole: state.activeTurnRole,
      galactic: null,
      runCheckpoint: false,
      playerTurnEnded: true,
      terminal: true,
    };
  }

  return {
    phase: order[0]!,
    turn: nextTurn,
    activeTurnRole: "insurgent",
    galactic: null,
    runCheckpoint: false,
    playerTurnEnded: true,
    terminal: false,
  };
}

/**
 * Natural healing before advancing past `turn_end_heal` (T1) or `active_healing` (T2/T3):
 * clears `wounds = 0` for eligible `role` operatives with `actedThisTurn === false`.
 */
function applyForwardModelNaturalHealing(
  environs: RulesState["environs"],
  role: Role,
): RulesState["environs"] {
  let nextEnvirons: Record<EnvironId, RulesEnvironState> | null = null;
  for (const [eid, env] of Object.entries(environs)) {
    let envChanged = false;
    const nextOps = env.operatives.map((op) => {
      if (
        op.role === role &&
        op.wounds > 0 &&
        !op.actedThisTurn &&
        (op.lane === "mission_stack" || op.lane === "military_stack" || op.lane === "prisoner")
      ) {
        envChanged = true;
        return { ...op, wounds: 0 };
      }
      return op;
    });
    if (envChanged) {
      if (nextEnvirons === null) {
        nextEnvirons = { ...environs };
      }
      nextEnvirons[eid] = { ...env, operatives: nextOps };
    }
  }
  return nextEnvirons ?? environs;
}

/**
 * Resets `actedThisTurn = false` for all operatives of `role` when their player turn ends.
 */
function resetOperativesActedThisTurn(
  environs: RulesState["environs"],
  role: Role,
): RulesState["environs"] {
  let nextEnvirons: Record<EnvironId, RulesEnvironState> | null = null;
  for (const [eid, env] of Object.entries(environs)) {
    let envChanged = false;
    const nextOps = env.operatives.map((op) => {
      if (op.role === role && op.actedThisTurn) {
        envChanged = true;
        return { ...op, actedThisTurn: false };
      }
      return op;
    });
    if (envChanged) {
      if (nextEnvirons === null) {
        nextEnvirons = { ...environs };
      }
      nextEnvirons[eid] = { ...env, operatives: nextOps };
    }
  }
  return nextEnvirons ?? environs;
}

/**
 * Clears temporary `disabledThisPhase = false` across all operatives when advancing phases (5068903253).
 */
function clearOperativesDisabledThisPhase(
  environs: RulesState["environs"],
): RulesState["environs"] {
  let nextEnvirons: Record<EnvironId, RulesEnvironState> | null = null;
  for (const [eid, env] of Object.entries(environs)) {
    let envChanged = false;
    const nextOps = env.operatives.map((op) => {
      if (op.disabledThisPhase) {
        envChanged = true;
        return { ...op, disabledThisPhase: false };
      }
      return op;
    });
    if (envChanged) {
      if (nextEnvirons === null) {
        nextEnvirons = { ...environs };
      }
      nextEnvirons[eid] = { ...env, operatives: nextOps };
    }
  }
  return nextEnvirons ?? environs;
}

function resumeBattle<S extends RulesState>(next: S, area: RulesEnvironState,
  ordinal: RulesState["activeDecisionOrdinal"], chance: ChanceSource, events: ForwardModelEvent[]): ForwardStepResult<S> {
  const survivors = (["insurgent", "hegemony"] as const).filter(role =>
    area.unitIds.some(uid => next.units[uid]?.role === role && next.units[uid]!.environCombat > 0));
  const attacker = survivors[0];
  const exposed = area.operatives.filter(o => o.lane === "military_stack" && o.role !== attacker);
  if (survivors.length === 1 && attacker && exposed.length) {
    return { state: { ...next, postLossEnvironId: area.id, hasActiveDecision: true,
      activeDecisionKind: "opcombat.engage", activeDecisionOwnerRole: attacker,
      activeDecisionOrdinal: (ordinal ?? 0) + 1,
      operativeCombatContext: { source: "squad", environId: area.id, round: 1,
        attackerIds: ["squad_" + attacker], defenderIds: exposed.map(o => o.id),
        allowedModes: ["firefight"], passAllowed: false } }, events, terminal: false, outcome: null };
  }
  return finishLossCombat(next, area, chance, events);
}

function finishLossCombat<S extends RulesState>(state: S, area: RulesEnvironState, chance: ChanceSource,
  events: ForwardModelEvent[]): ForwardStepResult<S> {
  let ops = area.operatives;
  for (const role of ["insurgent", "hegemony"] as const) {
    if (area.unitIds.some(id => state.units[id]?.role === role && state.units[id]!.environCombat > 0)) continue;
    ops = applyMissionStackContagion(ops.map(o => o.role === role && o.lane === "military_stack"
      ? { ...o, lane: "mission_stack" } : o), role);
  }
  const next: S = { ...state, postLossEnvironId: null, environs: { ...state.environs, [area.id]: { ...area, operatives: ops } } };
  if (state.rebellion?.inCombat) return continueRebellion<S>({ ...next,
    rebellion: { ...state.rebellion, inCombat: false } }, chance, events);
  return { state: next, events, terminal: false, outcome: null };
}

function grantPossession(area: RulesEnvironState, recipient: string, id: string): RulesEnvironState {
  return { ...area, operatives: area.operatives.map(op => op.id !== recipient ? op : {
    ...op, ownedPossessionIds: [...(op.ownedPossessionIds ?? []), id],
    possessionCount: (op.possessionCount ?? op.ownedPossessionIds?.length ?? 0) + 1,
  }) };
}

/**
 * Applies mission-stack detection contagion after landing in `dstEnv` (5069214193):
 * if any friendly `mission_stack` operative in the environ is detected, propagate `detected = true`
 * to all friendly `mission_stack` operatives in that environ (leaving `military_stack` untouched).
 */
function applyMissionStackContagion(
  operatives: RulesEnvironState["operatives"],
  role: Role,
): RulesEnvironState["operatives"] {
  const anyDetected = operatives.some(
    (op) => op.role === role && op.lane === "mission_stack" && op.detected,
  );
  if (!anyDetected) {
    return operatives;
  }
  let changed = false;
  const next = operatives.map((op) => {
    if (op.role === role && op.lane === "mission_stack" && !op.detected) {
      changed = true;
      return { ...op, detected: true };
    }
    return op;
  });
  return changed ? next : operatives;
}

function clearDecisionMetadata(state: RulesState): Partial<RulesState> {
  if (state.activeDecisionOwnerRole === undefined) {
    return { hasActiveDecision: false };
  }
  return {
    hasActiveDecision: false,
    ...(state.reorganizationContext ? { reorganizationContext: null } : {}),
    ...(state.reactionContext ? { reactionContext: null } : {}),
    ...(state.orderedCombatEnvironId ? { orderedCombatEnvironId: null } : {}),
    activeDecisionKind: null,
    activeDecisionOrdinal: null,
  };
}

function reconcileCustody<S extends RulesState>(state: S, events: ForwardModelEvent[]): S {
  for (const area of Object.values(state.environs)) {
    for (const prisoner of area.operatives) {
      if (prisoner.lane !== "prisoner") continue;
      const role = prisoner.role === "insurgent" ? "hegemony" : "insurgent";
      const env = state.environs[area.id]!;
      const guardUnitIds = env.unitIds.filter(id => state.units[id]?.role === role);
      const eligibleGuardIds = [
        ...env.operatives.filter(op => op.role === role &&
          (op.lane === "mission_stack" || op.lane === "military_stack")).map(op => op.id),
        ...guardUnitIds,
      ];
      // Observations redact a guard that is a concealed unit. It holds the prisoner while any captor unit remains.
      if (prisoner.guardedById ? eligibleGuardIds.includes(prisoner.guardedById) : guardUnitIds.length > 0) continue;
      const context = { prisonerId: prisoner.id, environId: env.id, eligibleGuardIds };
      if (eligibleGuardIds.length) return { ...state, hasActiveDecision: true,
        activeDecisionOwnerRole: role, activeDecisionKind: "custody.assignGuard",
        activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1, prisonerContext: context };
      const operatives = applyMissionStackContagion(env.operatives.map(op => op.id === prisoner.id
        ? { ...op, guardedById: null, lane: "mission_stack" } : op), prisoner.role);
      state = { ...state, environs: { ...state.environs, [env.id]: { ...env, operatives } } };
      events.push({ kind: "custody.prisoner_freed", data: { ...context, reason: "no_guard_remaining" } });
    }
  }
  if (state.phase === "reaction" && state.tier === "star_system") {
    const eligibleDestinationIds = Object.values(state.environs).filter(env =>
      env.unitIds.some(id => state.units[id]?.role === state.activeTurnRole) ||
      env.operatives.some(op => op.role === state.activeTurnRole && op.lane === "mission_stack" && op.detected)
    ).map(env => env.id).sort();
    if (eligibleDestinationIds.length) return { ...state, hasActiveDecision: true,
      activeDecisionKind: "reaction.move", activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1,
      activeDecisionOwnerRole: state.activeTurnRole === "insurgent" ? "hegemony" : "insurgent",
      reactionContext: { eligibleDestinationIds, usedMoverIds: [] } };
  }
  return state;
}

/**
 * Shared phase-advancement transition used by `advance_phase`, `pass`,
 * `{ pass: true }` / `{ done: true }` on optional phase actions, and `missions.drawOrStop` (`stop`).
 */
function advancePhaseStep<S extends RulesState>(
  state: S,
  chance: ChanceSource,
  events: ForwardModelEvent[],
): ForwardStepResult<S> {
  // Resolve one stack at a time before movement ends.
  if (["movement", "surface_movement_and_landings", "interplanetary_movement"].includes(state.phase)) {
    for (const id of Object.keys(state.environs).sort()) {
      const env = state.environs[id]!;
      if (env.size === undefined) continue;
      const friendly = env.unitIds.filter(id => state.units[id]?.role === state.activeTurnRole);
      if (friendly.length <= env.size) continue;
      const count = friendly.length - env.size;
      return { state: { ...state, ...clearDecisionMetadata(state), obsSeq: state.obsSeq + 1,
        hasActiveDecision: true, activeDecisionKind: "stack.overflow", activeDecisionOwnerRole: state.activeTurnRole,
        activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1,
        lossContext: { context: "stack_overflow", environId: env.id, eligibleUnitIds: friendly,
          lossCeiling: count, maxFeasibleRemoval: count } }, events, terminal: false, outcome: null };
    }
  }
  const next = nextPhaseForTier(state);
  if (state.combatBoosts?.length) {
    const stats = { ...state.operativeStatsById };
    const combatBoosts = state.combatBoosts.filter(boost => {
      if (next.turn < boost.turn || next.phase !== boost.phase) return true;
      const op = stats[boost.id];
      if (op) stats[boost.id] = { ...op, combat: op.combat - boost.delta };
      return false;
    });
    state = { ...state, operativeStatsById: stats, combatBoosts };
  }
  if (next.phase !== state.phase || next.turn !== state.turn) {
    state = expireStatModifiers(state, ["phase", "until_next_same_segment"], next.turn, next.phase);
  }
  let nextHq = state.hq;
  let nextEnvirons = state.environs;
  let nextPlanets = state.planets;

  if (next.phase !== state.phase && ["mission", "missions", "active_missions"].includes(state.phase)) {
    const planets = { ...nextPlanets };
    for (const planet of Object.values(planets)) {
      if (planet.popularSurgeEnvironId !== null) planets[planet.id] = { ...planet, popularSurgeEnvironId: null };
    }
    nextPlanets = planets;
  }

  // 0. Natural healing before advancing past end-of-turn healing (`turn_end_heal` T1 / `end_of_player_turn` T2-T3)
  if ((state.phase === "turn_end_heal" || state.phase === "end_of_player_turn") &&
      state.activeDecisionKind !== "turn.replaceTransport") {
    nextEnvirons = applyForwardModelNaturalHealing(nextEnvirons, state.activeTurnRole);
  }

  // 0b. Clear temporary `disabledThisPhase` across all operatives at phase boundaries (5068903253)
  if (next.phase !== state.phase) {
    nextEnvirons = clearOperativesDisabledThisPhase(nextEnvirons);
  }

  // 1. Relocation destination recheck & completion strictly BEFORE victory evaluation
  if (
    next.runCheckpoint &&
    state.hq.mode === "relocatable_extension" &&
    state.hq.inTransitDestinationEnvironId !== null
  ) {
    const dstEnvId = state.hq.inTransitDestinationEnvironId;
    const dstEnv = nextEnvirons[dstEnvId];
    const destinationOccupiedByHegemony =
      dstEnv === undefined ||
      dstEnv.unitIds.some((uid) => state.units[uid]?.role === "hegemony");

    if (destinationOccupiedByHegemony) {
      const interruptionCooldown = state.tier === "galactic" ? 4 : 2;
      nextHq = {
        ...state.hq,
        inTransitDestinationEnvironId: null,
        inTransitDestinationPlanetId: null,
        departureDetected: false,
        cooldownRemainingPlayerTurns: interruptionCooldown,
      };
    } else {
      const observers = Object.values(nextEnvirons).some(env => env.planetId === dstEnv.planetId &&
        (env.unitIds.some(id => state.units[id]?.role === "hegemony") ||
          env.operatives.some(op => op.role === "hegemony" && (op.lane === "mission_stack" || op.lane === "military_stack"))));
      const arrivalDetected = (state.tier !== "galactic" || observers) &&
        chance.resolve(makeBernoulliNode("hq_arr_" + dstEnvId, state.tier === "galactic" ? 1 / 6 : 0.25));
      const keepRevealed = state.hq.hqRevealed && (state.hq.departureDetected || arrivalDetected);
      let nextFacts = state.hq.immutableFacts;
      // Record generic planet-level arrival detection independently of HQ confirmation (5068952589)
      if (arrivalDetected) {
        nextFacts = appendHqTransportFact(
          nextFacts,
          state,
          "detected_transport_arrival",
          state.hq.inTransitDestinationPlanetId,
        );
      }
      if (keepRevealed) {
        nextFacts = appendHqConfirmedFactFrom(
          nextFacts,
          state,
          dstEnvId,
          state.hq.inTransitDestinationPlanetId,
        );
      }
      nextHq = {
        ...state.hq,
        locationEnvironId: dstEnvId,
        locationPlanetId: state.hq.inTransitDestinationPlanetId,
        inTransitDestinationEnvironId: null,
        inTransitDestinationPlanetId: null,
        departureDetected: false,
        hqRevealed: keepRevealed,
        immutableFacts: nextFacts,
      };
    }
  }

  // 1b. Control checkpoint Note 1 interphase conversion (end of Hegemony player turn)
  if (
    next.runCheckpoint ||
    (state.tier === "star_system" && state.phase === "interphase" && state.activeTurnRole === "hegemony")
  ) {
    nextPlanets = recomputePlanetsControl(
      state,
      nextPlanets,
      nextEnvirons,
      state.units,
      state.planetOrder,
      true,
    );
  }

  // 2. End-of-Player-Turn cooldown decrement & operative actedThisTurn reset
  if (next.playerTurnEnded) {
    nextEnvirons = resetOperativesActedThisTurn(nextEnvirons, state.activeTurnRole);
    if (nextHq.cooldownRemainingPlayerTurns > 0) {
      nextHq = {
        ...nextHq,
        cooldownRemainingPlayerTurns: Math.max(0, nextHq.cooldownRemainingPlayerTurns - 1),
      };
    }
  }

  // 2b. Evaluate instant victory at checkpoints (5068456335) BEFORE waiting for turnLimit
  const shouldCheckInstantVictory =
    ["movement", "military_combat", "search", "opposing_search", "mission"].includes(state.phase) ||
    next.runCheckpoint ||
    state.phase === "turn_end_heal" ||
    state.phase === "interphase" ||
    state.phase === "control_checkpoint_victory" ||
    state.phase === "mid_turn_checkpoint" ||
    state.phase === "end_of_turn_checkpoint";

  if (shouldCheckInstantVictory) {
    const evalState: RulesState = {
      ...state,
      planets: nextPlanets,
      environs: nextEnvirons,
      hq: nextHq,
    };
    const timing: "active_turn" | "interphase" =
      state.phase === "interphase" ||
      state.phase === "control_checkpoint_victory" ||
      state.phase === "mid_turn_checkpoint" ||
      state.phase === "end_of_turn_checkpoint" ||
      next.runCheckpoint
        ? "interphase"
        : "active_turn";
    const instantOutcome = evaluateForwardModelInstantVictory(evalState, timing);
    if (instantOutcome !== null) {
      const nextState = {
        ...state,
        ...clearDecisionMetadata(state),
        obsSeq: state.obsSeq + 1,
        turn: next.turn,
        phase: "game_over",
        activeTurnRole: next.activeTurnRole,
        planets: nextPlanets,
        environs: nextEnvirons,
        galactic: next.galactic,
        hq: nextHq,
        waitingOn: [],
        hasActiveDecision: false,
        terminalOutcome: instantOutcome,
      } as S;
      events.push({
        kind: "game.ended",
        data: { reason: instantOutcome.reason, winner: instantOutcome.winner },
      });
      return { state: nextState, events, terminal: true, outcome: instantOutcome };
    }
  }

  // 3. Terminal evaluation using real victorySchedule (after Note 1 control updates)
  if (next.terminal) {
    const evalState: RulesState = {
      ...state,
      planets: nextPlanets,
      environs: nextEnvirons,
      hq: nextHq,
    };
    const outcome = evaluateForwardModelVictory(evalState, "turn_limit_vp");
    const nextState = {
      ...state,
      ...clearDecisionMetadata(state),
      obsSeq: state.obsSeq + 1,
      turn: next.turn,
      phase: "game_over",
      activeTurnRole: next.activeTurnRole,
      planets: nextPlanets,
      environs: nextEnvirons,
      galactic: next.galactic,
      hq: nextHq,
      waitingOn: [],
      hasActiveDecision: false,
      terminalOutcome: outcome,
    } as S;
    events.push({ kind: "game.ended", data: { reason: outcome.reason, winner: outcome.winner } });
    return { state: nextState, events, terminal: true, outcome };
  }

  const nextState = {
    ...state,
    ...clearDecisionMetadata(state),
    obsSeq: state.obsSeq + 1,
    turn: next.turn,
    phase: next.phase,
    activeTurnRole: next.activeTurnRole,
    planets: nextPlanets,
    environs: nextEnvirons,
    galactic: next.galactic,
    hq: nextHq,
    ...(state.movedUnitIds !== undefined && next.phase !== state.phase
      ? { movedUnitIds: [] }
      : {}),
    ...(state.movedOperativeIds !== undefined && next.phase !== state.phase
      ? { movedOperativeIds: [] }
      : {}),
    ...(state.resolvedCombatEnvironIds !== undefined && next.phase !== state.phase
      ? { resolvedCombatEnvironIds: [] }
      : {}),
    ...(state.phasingDeclinedCombatEnvironIds !== undefined && next.phase !== state.phase
      ? { phasingDeclinedCombatEnvironIds: [] }
      : {}),
    ...(state.eventOptOuts && next.activeTurnRole !== state.activeTurnRole && { eventOptOuts: [] }),
    ...(state.consumedSearcherIds && next.phase !== state.phase && { consumedSearcherIds: [] }),
    ...(state.resolvedSearchKeys !== undefined && next.phase !== state.phase
      ? { resolvedSearchKeys: [] }
      : {}),
    ...(state.taxationResolvedThisTurn !== undefined && next.turn > state.turn
      ? { taxationResolvedThisTurn: false }
      : {}),
  } as S;
  events.push({ kind: "phase.advanced", data: { turn: next.turn, phase: next.phase } });
  const moving = ["movement", "character_movement", "surface_movement_and_landings", "interplanetary_movement"].includes(state.phase);
  return { state: moving ? reconcileCustody(nextState, events) : nextState, events, terminal: false, outcome: null };
}

/**
 * Whole-unit casualty fulfillment: selects whole units maximizing fulfilled strength
 * WITHOUT exceeding `lossPoints` (0-1 knapsack for small stacks, fast greedy fallback).
 */
function selectWholeUnitCasualties(
  units: readonly RulesUnitState[],
  lossPoints: number,
): readonly UnitId[] {
  if (lossPoints <= 0 || units.length === 0) {
    return [];
  }
  const eligible = units.filter((u) => u.environCombat > 0 && u.environCombat <= lossPoints);
  if (eligible.length === 0) {
    return [];
  }

  // Exact DP over integer capacity <= lossPoints (lossPoints is at most 8 on CRT!)
  const cap = Math.min(lossPoints, 64);
  const bestSum = new Int32Array(cap + 1);
  const bestChoice: (readonly UnitId[])[] = Array.from({ length: cap + 1 }, () => []);

  for (const unit of eligible) {
    const w = unit.environCombat;
    for (let c = cap; c >= w; c -= 1) {
      const cand = bestSum[c - w]! + w;
      if (cand > bestSum[c]!) {
        bestSum[c] = cand;
        bestChoice[c] = [...bestChoice[c - w]!, unit.id];
      }
    }
  }
  return bestChoice[cap]!;
}

function subversionChoices(
  effect: Extract<Effect, { kind: "subvert_enemy_units" }>,
  enemies: readonly RulesUnitState[],
  templates: RulesState["unitTemplates"],
): Map<string, RulesUnitState[]> {
  const removals = new Map<string, RulesUnitState[]>();
  for (const opt of effect.removeOptions) {
    const matching = enemies.filter(u =>
      templates?.find(t => t.id === u.templateId)?.category === opt.unitCategory);
    const collect = (start: number, chosen: RulesUnitState[]) => {
      if (chosen.length === opt.count) {
        removals.set(JSON.stringify(chosen.map(u => u.id)), chosen);
        return;
      }
      for (let i = start; i <= matching.length - (opt.count - chosen.length); i++) {
        collect(i + 1, [...chosen, matching[i]!]);
      }
    };
    collect(0, []);
  }

  return removals;
}

function continueRebellion<S extends RulesState>(
  state: S, chance: ChanceSource, events: ForwardModelEvent[],
): ForwardStepResult<S> {
  const pending = state.rebellion!;
  const next: S = { ...state, ...clearDecisionMetadata(state), obsSeq: state.obsSeq + 1 };
  if (pending.placements.length || pending.battles.length) {
    return { state: { ...next, hasActiveDecision: true, activeDecisionOwnerRole: "insurgent",
      activeDecisionKind: pending.placements.length ? "rebellion.purchase" : "rebellion.attack",
      activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1 },
      events, terminal: false, outcome: null };
  }
  const finished: S = { ...next, rebellion: null, planets: recomputePlanetsControl(
    state, state.planets, state.environs, state.units, [pending.planetId]) };
  if (state.pendingBankGroupIds?.length) {
    return { state: { ...finished, hasActiveDecision: true, activeDecisionOwnerRole: state.activeTurnRole,
      activeDecisionKind: "missions.bankOrContinue", activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1 },
      events, terminal: false, outcome: null };
  }
  if (pending.bonusPending) {
    return { state: { ...finished, hasActiveDecision: true, activeDecisionOwnerRole: state.activeTurnRole,
      activeDecisionKind: "missions.bonusOrder", activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1 },
      events, terminal: false, outcome: null };
  }
  if (!pending.cleanupEnvironId) return { state: finished, events, terminal: false, outcome: null };
  const result = step(finished, { type: "missions.drawOrStop",
    data: { decision: "stop", environId: pending.cleanupEnvironId } }, chance);
  return { ...result, events: [...events, ...result.events] };
}

/**
 * Pure copy-on-write forward-model step function.
 * Preserves the exact input subtype `S` (including branded `SimState`).
 */
export function step<S extends RulesState>(
  state: S,
  action: ActionPayload,
  chance: ChanceSource,
): ForwardStepResult<S> {
  if (state.terminalOutcome !== null) {
    return {
      state,
      events: [],
      terminal: true,
      outcome: state.terminalOutcome,
    };
  }

  const data = action.data ?? {};
  const events: ForwardModelEvent[] = [];

  function finishMissionSearch(current: S, prior: ForwardModelEvent[]): ForwardStepResult<S> {
    const pending = current.pendingMissionSearch;
    const next = { ...current, ...clearDecisionMetadata(current), pendingMissionSearch: null, searchResponseContext: null } as S;
    if (pending?.remainingSearchTypes.length) {
      const env = current.environs[pending.environId];
      const group = env?.missionGroups.find(g => g.id === pending.targetGroupId && !g.aborted);
      if (group && env?.operatives.some(op => group.memberIds.includes(op.id) && op.lane === "mission_stack")) {
        return { state: { ...next, hasActiveDecision: true, activeDecisionKind: "search.declare",
          activeDecisionOwnerRole: current.activeTurnRole === "insurgent" ? "hegemony" : "insurgent",
          activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1, searchResponseContext: pending },
          events: prior, terminal: false, outcome: null };
      }
    }
    if (!next.pendingMissionCard) return { state: next, events: prior, terminal: false, outcome: null };
    const resumed = step(next, { type: "missions.drawOrStop", data: { decision: "resume" } }, chance);
    return { ...resumed, events: [...prior, ...resumed.events] };
  }

  function resumeEffects(state: S, envId: string, continuation: NonNullable<RulesState["pendingEffectChoice"]>,
    effects: NonNullable<RulesState["pendingEffectChoice"]>["remaining"], operativeTargets?: readonly string[]): ForwardStepResult<S> {
    const env = state.environs[envId];
    const target = env?.missionGroups.find(g => g.id === continuation.groupId);
    if (!env || !target) return { state, events, terminal: false, outcome: null };
    const cardId = state.pendingMissionCard ?? "";
    const resumed = applyMissionEffects<S>({ ...state, ...clearDecisionMetadata(state),
      pendingEffectChoice: null, optionContext: null, pendingMissionCard: null },
      env, target, effects, chance, events, step, cardId, undefined, operativeTargets);
    if (resumed.hasActiveDecision) return { state: { ...resumed, obsSeq: state.obsSeq + 1 },
      events, terminal: false, outcome: null };
    const result = step<S>({ ...resumed, pendingMissionCard: cardId || null },
      { type: "missions.drawOrStop", data: { environId: env.id, decision: cardId ? "letters" : "stop" } }, chance);
    return { ...result, events: [...events, ...result.events] };
  }

  switch (action.type) {
    case "hq.setupSelect": {
      const site = state.environs[String(data["environId"])];
      if (!site || site.isHqEligible === false || state.hq.mode === "disabled" ||
          state.hq.locationEnvironId !== null || state.hq.destroyed) {
        return { state, events, terminal: false, outcome: null };
      }
      const galactic = state.tier === "galactic";
      const hq = { ...state.hq, exists: true, locationEnvironId: site.id, locationPlanetId: site.planetId,
        hqRevealed: false, inTransitDestinationEnvironId: null, inTransitDestinationPlanetId: null,
        departureDetected: false };
      return { state: { ...state, ...clearDecisionMetadata(state), hq, obsSeq: state.obsSeq + 1,
        turn: 1, phase: galactic ? "setup_deploy_hegemony" : "reinforcements_and_fp",
        activeTurnRole: galactic ? "hegemony" : "insurgent", hasActiveDecision: galactic,
        activeDecisionOwnerRole: galactic ? "hegemony" : "insurgent",
        activeDecisionKind: galactic ? "galactic.setupDeploy" : null,
        activeDecisionOrdinal: galactic ? (state.activeDecisionOrdinal ?? 0) + 1 : null },
        events, terminal: false, outcome: null };
    }
    case "galactic.setupDeploy": {
      const role = state.activeDecisionOwnerRole ?? state.activeTurnRole;
      const finished = role === "insurgent";
      const units = { ...state.units };
      const environs = { ...state.environs };
      const pool = [...(state.setupPool ?? [])];
      const affected = new Set<PlanetId>();
      for (const p of Array.isArray(data["unitPlacements"]) ? data["unitPlacements"] : []) {
        const area = environs[p.environId];
        const template = state.unitTemplates?.find(t => t.id === p.unitTemplateId && t.role === role);
        const index = pool.findIndex(u => u.templateId === p.unitTemplateId);
        if (!area || !template || index < 0 || area.planetId !== p.planetId ||
            area.unitIds.filter(id => units[id]?.role === role).length >= (area.size ?? Infinity)) {
          return { state, events, terminal: false, outcome: null };
        }
        const id = pool.splice(index, 1)[0]!.id;
        units[id] = { id, role, templateId: template.id, environId: area.id, revealed: false,
          mobile: template.mobile, environCombat: template.environCombat };
        environs[area.id] = { ...area, unitIds: [...area.unitIds, id] };
        affected.add(area.planetId);
      }
      for (const p of Array.isArray(data["operativePlacements"]) ? data["operativePlacements"] : []) {
        const source = Object.values(environs).find(e => e.operatives.some(o => o.id === p.operativeId && o.role === role));
        const op = source?.operatives.find(o => o.id === p.operativeId);
        if (!source || !op || environs[p.environId]?.planetId !== p.planetId) return { state, events, terminal: false, outcome: null };
        environs[source.id] = { ...source, operatives: source.operatives.filter(o => o !== op) };
        const dest = environs[p.environId]!;
        environs[dest.id] = { ...dest, operatives: [...dest.operatives, { ...op, environId: dest.id, lane: "mission_stack" }] };
      }
      const nextRole = finished ? "hegemony" : "insurgent";
      return { state: { ...state, units, environs, setupPool: finished ? [] : pool,
        planets: recomputePlanetsControl(state, state.planets, environs, units, [...affected]),
        obsSeq: state.obsSeq + 1, phase: finished ? "galactic_event" : "setup_deploy_insurgent",
        activeTurnRole: nextRole, activeDecisionOwnerRole: nextRole, hasActiveDecision: !finished,
        activeDecisionKind: finished ? null : "galactic.setupDeploy",
        activeDecisionOrdinal: finished ? null : (state.activeDecisionOrdinal ?? 0) + 1 },
        events, terminal: false, outcome: null };
    }
    case "setup.placeForces":
    case "setup.assignPossessions": {
      const role = state.activeDecisionOwnerRole ?? state.activeTurnRole;
      const units = { ...state.units };
      const environs = { ...state.environs };
      const placing = action.type === "setup.placeForces";
      const pool = new Map((state.setupPool ?? []).map(u => [u.id, u.templateId]));
      if (placing) {
        const allowed = Object.keys(environs).filter(id =>
          state.planets[environs[id]!.planetId]?.actualController === role).sort();
        const preferred = data["operativeEnvironId"] ?? data["environId"];
        if (typeof preferred === "string" && allowed.includes(preferred)) {
          allowed.unshift(...allowed.splice(allowed.indexOf(preferred), 1));
        }
        const place = (id: string, eid: string) => {
          const tpl = state.unitTemplates?.find(t => t.id === pool.get(id) && t.role === role);
          const env = environs[eid];
          if (!tpl || !env || !allowed.includes(eid) || (tpl.environAffinity && tpl.environAffinity !== env.environType) ||
              env.unitIds.filter(uid => units[uid]?.role === role).length >= (env.size ?? Infinity)) return false;
          units[id] = { id, role, templateId: tpl.id, environId: eid, environCombat: tpl.environCombat,
            mobile: tpl.mobile, revealed: !tpl.hiddenStrength, ...(tpl.environAffinity && { environAffinity: tpl.environAffinity }) };
          environs[eid] = { ...env, unitIds: [...env.unitIds, id] };
          pool.delete(id);
          return true;
        };
        if (Array.isArray(data["unitPlacements"])) for (const p of data["unitPlacements"]) place(p.unitId, p.environId);
        for (const id of [...pool.keys()].sort()) allowed.some(eid => place(id, eid));
        const dest = allowed[0];
        if (dest) {
          const moving = Object.values(environs).flatMap(e => e.operatives)
            .filter(op => op.role === role && op.lane === "mission_stack");
          for (const area of Object.values(environs)) {
            const operatives = area.operatives.filter(op => !moving.includes(op));
            if (area.id === dest) operatives.push(...moving.map(op => ({ ...op, environId: dest })));
            environs[area.id] = { ...area, operatives };
          }
        }
      }
      const items = state.rewardContext?.["possessionIds"];
      const operativeIds = Object.values(environs).flatMap(e => e.operatives.filter(o =>
        o.role === "insurgent" && o.lane === "mission_stack").map(o => o.id));
      if (!placing && Array.isArray(items)) {
        for (const [id, owner] of Object.entries(data["assignments"] ?? {})) {
          if (!items.includes(id) || typeof owner !== "string" || !operativeIds.includes(owner)) continue;
          const area = Object.values(environs).find(e => e.operatives.some(o => o.id === owner))!;
          environs[area.id] = grantPossession(area, owner, id);
        }
      }
      const kind = placing && role === "hegemony" ? "setup.placeForces" :
        placing && Array.isArray(items) && items.length && operativeIds.length ? "setup.assignPossessions" : null;
      return { state: { ...state, units, environs, setupPool: [], obsSeq: state.obsSeq + 1,
        activeTurnRole: "insurgent", phase: kind ? state.phase : "turn_start_heal",
        activeDecisionKind: kind, hasActiveDecision: !!kind, activeDecisionOwnerRole: "insurgent",
        activeDecisionOrdinal: kind ? (state.activeDecisionOrdinal ?? 0) + 1 : null,
        rewardContext: kind === "setup.assignPossessions" ? { possessionIds: items, operativeIds } : null },
        events, terminal: false, outcome: null };
    }
    case "base.detect": {
      const crossing = state.transit;
      const check = crossing?.detection;
      const dst = crossing && state.environs[crossing.destinationEnvironId];
      const planet = crossing && state.planets[crossing.planetId];
      if (!crossing || !check || !dst || !planet) return { state, events, terminal: false, outcome: null };
      const { pilotId, transportId, leg } = check;
      const mover = state.activeTurnRole;
      const detector = mover === "insurgent" ? "hegemony" : "insurgent";
      const ship = state.transportStatsById[transportId];
      let passengers = crossing.passengers;
      let damaged = check.damaged;
      let destroyed = false;
      if (data["attempt"] === false) {
        if (leg === "departure") passengers = passengers.map(op => ({ ...op, detected: false }));
        events.push({ kind: "detection.declined", data: { planetId: planet.id, leg, transportId } });
      } else {
        const profile = buildDetectionProfile({
          maneuver: ship?.maneuver ?? 2, pilotNavigation: state.pilotNavigationById[pilotId] ?? 1,
          ignorePilotNavCap: ship?.ignorePilotNavCap ?? false, baseLevel: planet.pdbLevel as PdbLevel,
          effectivePdbDelta: check.effectivePdbDelta ?? 0, alreadyDetected: passengers.some(op => op.detected), config: state.ruleset ?? DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
        });
        const die = profile.consumesRng ? chance.resolve(makeDieRollNode("detect_" + leg + "_" + planet.id, 6)) : 1;
        const { outcome } = resolveDetectionRoll(profile, die, state.tableOverrides);
        destroyed = outcome === "E" || (outcome === "Dd" && damaged);
        damaged ||= outcome === "Dd";
        passengers = passengers.map(op => ({ ...op, detected: outcome !== "U" }));
        events.push({ kind: "detection.resolved", data: { leg, planetId: planet.id, die,
          columnKey: profile.finalColumnKey, outcome: destroyed ? "E" : outcome } });
      }
      const next: S = { ...state, obsSeq: state.obsSeq + 1, hasActiveDecision: true,
        activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1 };
      const arrival = state.planets[dst.planetId];
      if (!destroyed && leg === "departure" && arrival?.actualController === detector && arrival.pdbStatus === "up") {
        return { state: { ...next, activeDecisionKind: "base.detect", activeDecisionOwnerRole: detector,
          transit: { ...crossing, planetId: dst.planetId, passengers, detection: { ...check, leg: "arrival", damaged } } },
          events, terminal: false, outcome: null };
      }
      const landed = passengers.map(op => ({ ...op, environId: dst.id, lane: "mission_stack" as const,
        actedThisTurn: op.id === pilotId || op.actedThisTurn,
        ...((damaged || op.transportDamaged) && op.transportId === transportId ? { transportId: null, transportDamaged: false } : {}) }));
      const eliminated = { ...(state.eliminatedOperativesByRole ?? { insurgent: 0, hegemony: 0 }) };
      if (destroyed) eliminated[mover] += passengers.length;
      const ids = passengers.map(op => op.id);
      events.push({ kind: "operative.moved", data: { operativeIds: ids, toEnvironId: dst.id,
        mode: "transport", eliminatedInTransit: destroyed } });
      return { state: { ...next, transit: null, activeDecisionKind: "ops.move", activeDecisionOwnerRole: mover,
        movedOperativeIds: [...new Set([...(state.movedOperativeIds ?? []), ...ids])],
        ...(destroyed ? { eliminatedOperativesByRole: eliminated,
          unavailablePossessionIds: [...(state.unavailablePossessionIds ?? []), ...passengers.flatMap(o => o.ownedPossessionIds ?? [])],
          transports: state.transports?.filter(t => t.id !== transportId) ?? [] } :
          { environs: { ...state.environs, [dst.id]: { ...dst,
            operatives: applyMissionStackContagion([...dst.operatives, ...landed], mover) } } }) },
        events, terminal: false, outcome: null };
    }
    case "base.fire":
    case "loss.allocateTransit": {
      const crossing = state.transit;
      if (!crossing && action.type === "loss.allocateTransit") {
        return step(state, { type: "loss.allocate", data }, chance);
      }
      const dst = crossing && state.environs[crossing.destinationEnvironId];
      const planet = crossing && state.planets[crossing.planetId];
      if (!crossing || !dst || !planet) return { state, events, terminal: false, outcome: null };
      const role = state.activeTurnRole;
      const enemy = role === "insurgent" ? "hegemony" : "insurgent";
      const next: S = { ...state, ...clearDecisionMetadata(state), lossContext: null, obsSeq: state.obsSeq + 1 };
      let planets = state.planets;
      let survivors = crossing.units;
      if (action.type === "loss.allocateTransit") {
        const removed = new Set(Array.isArray(data["unitIds"]) ? data["unitIds"] : []);
        for (const u of survivors) if (removed.has(u.id)) {
          events.push({ kind: "unit.eliminated_in_transit", data: { unitId: u.id, planetId: planet.id } });
        }
        survivors = survivors.filter(u => !removed.has(u.id));
        events.push({ kind: "losses.allocated", data: { kind: action.type, removedUnitIds: [...removed] } });
      } else if (data["fire"] && (planet.pdbLevel === 1 || planet.pdbLevel === 2)) {
        const die = chance.resolve(makeDieRollNode("base_fire_" + planet.id, 6));
        const result = resolveDefenseFireRoll(planet.pdbLevel, die, state.tableOverrides);
        planets = recomputePlanetsControl(state, { ...planets, [planet.id]: { ...planet,
          pdbLevel: result.resultingBaseLevel, pdbStatus: result.resultingBaseStatus } },
          state.environs, state.units, [planet.id]);
        events.push({ kind: "defense_fire.resolved", data: { planetId: planet.id, die, ...result } });
        const victims = selectWholeUnitCasualties(survivors, result.movingUnitLosses);
        if (victims.length) {
          const strengths = Object.fromEntries(survivors.map(u => [u.id, u.environCombat]));
          return { state: { ...next, planets, hasActiveDecision: true, activeDecisionKind: "loss.allocateTransit",
            activeDecisionOwnerRole: role, activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1,
            lossContext: { context: "defense_fire", environId: dst.id, eligibleUnitIds: survivors.map(u => u.id),
              eligibleUnitStrengths: strengths, lossCeiling: result.movingUnitLosses,
              maxFeasibleRemoval: victims.reduce((n, id) => n + strengths[id]!, 0) } },
            events, terminal: false, outcome: null };
        }
      } else events.push({ kind: "defense_fire.declined", data: { planetId: planet.id } });
      const arrival = planets[dst.planetId];
      if (survivors.length && planet.id !== dst.planetId && arrival?.actualController === enemy &&
          arrival.pdbStatus === "up" && (arrival.pdbLevel === 1 || arrival.pdbLevel === 2)) {
        return { state: { ...next, planets, hasActiveDecision: true, activeDecisionKind: "base.fire",
          activeDecisionOwnerRole: enemy, activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1,
          movedUnitIds: [...(state.movedUnitIds ?? []), ...crossing.units.filter(u => !survivors.includes(u)).map(u => u.id)],
          transit: { ...crossing, units: survivors, planetId: dst.planetId } }, events, terminal: false, outcome: null };
      }
      const units = { ...state.units };
      for (const u of survivors) units[u.id] = { ...u, environId: dst.id };
      const passengers = crossing.passengers.map(op => ({ ...op, environId: dst.id,
        lane: survivors.length ? "military_stack" as const : "mission_stack" as const,
        detected: !survivors.length || op.detected }));
      const ids = survivors.map(u => u.id);
      const environs = { ...state.environs, [dst.id]: { ...dst, unitIds: [...dst.unitIds, ...ids],
        operatives: applyMissionStackContagion([...dst.operatives, ...passengers], role) } };
      events.push({ kind: "unit.moved", data: { unitIds: ids, toEnvironId: dst.id } });
      return { state: { ...next, transit: null, units, environs,
        planets: recomputePlanetsControl(state, planets, environs, units, [dst.planetId]),
        movedUnitIds: [...(state.movedUnitIds ?? []), ...crossing.units.map(u => u.id)],
        movedOperativeIds: [...(state.movedOperativeIds ?? []), ...passengers.map(o => o.id)],
        hasActiveDecision: true, activeDecisionKind: "ops.move", activeDecisionOwnerRole: role,
        activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1 }, events, terminal: false, outcome: null };
    }
    case "item.respond": {
      const ctx = state.itemResponseContext ?? {};
      const role = state.activeDecisionOwnerRole ?? state.viewerRole;
      const id = data["possessionId"];
      const mode = data["pass"] ? undefined :
        state.possessions?.find(p => p.id === id)?.modes.find(m => m.id === data["modeId"]);
      const environs = { ...state.environs };
      const ownerEnv = typeof id === "string" ? Object.values(environs).find(e =>
        e.operatives.some(o => o.role === role && o.ownedPossessionIds?.includes(id))) : undefined;
      const owner = ownerEnv?.operatives.find(o => o.role === role && o.ownedPossessionIds?.includes(String(id)));
      const envId = String(ctx["environId"] ?? state.missionDraw?.environId ?? ownerEnv?.id ?? "");
      const env = environs[envId];
      let next: S = { ...state, ...clearDecisionMetadata(state), itemResponseContext: null,
        environs, obsSeq: state.obsSeq + 1 };
      let ignored = false;
      let negated = false;
      if (mode && owner && ownerEnv) {
        let spent = mode.durability.kind === "single_use";
        if (mode.durability.kind === "breakdown" && mode.durability.rollCadence === "per_use") {
          const roll = chance.resolve(makeDieRollNode("item_breakdown_" + id, 6));
          const brokeDown = mode.durability.failOn.includes(roll);
          spent = brokeDown && mode.durability.returnToDeck;
          events.push({ kind: "possession.breakdown_roll", data: { possessionId: id, modeId: mode.id, roll, brokeDown } });
        }
        if (spent) {
          const ownedPossessionIds = owner.ownedPossessionIds!.filter(pid => pid !== id);
          environs[ownerEnv.id] = { ...ownerEnv, operatives: ownerEnv.operatives.map(op => op !== owner ? op :
            { ...op, ownedPossessionIds, possessionCount: op.possessionCount === null ? null : ownedPossessionIds.length }) };
        }
        for (const effect of mode.effects) {
          if (effect.kind === "ignore_event") {
            const tags = ctx["eventTags"];
            ignored = Array.isArray(tags) && effect.eventTags.some(t => tags.includes(t));
          } else if (effect.kind === "negate_mission") {
            negated = effect.codes.some(code => code === ctx["missionCode"]);
          } else if (effect.kind === "disable_enemy_operative") {
            const candidates = Object.values(environs).filter(e => effect.targetFilter.samePlanet
              ? e.planetId === ownerEnv.planetId : e.id === ownerEnv.id).flatMap(e => e.operatives.filter(o =>
                o.role !== role && !o.disabledThisPhase && (o.lane === "military_stack" ||
                  (o.lane === "mission_stack" && (!effect.targetFilter.detected || o.detected)))));
            const target = candidates.find(o => o.id === data["targetOperativeId"]) ??
              candidates.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)[0];
            const targetEnv = target?.environId ? environs[target.environId] : undefined;
            if (targetEnv) environs[targetEnv.id] = { ...targetEnv, operatives: targetEnv.operatives.map(o =>
              o === target ? { ...o, disabledThisPhase: true } : o) };
          } else if (effect.kind === "modify_stat" && effect.stat === "owner_choice") {
            const stats = next.operativeStatsById?.[owner.id];
            if (stats && (!effect.requireBasePositive || stats.combat > 0)) {
              next = { ...next, operativeStatsById: { ...next.operativeStatsById,
                [owner.id]: { ...stats, combat: stats.combat + effect.delta } },
                combatBoosts: [...(next.combatBoosts ?? []), {
                  id: owner.id, delta: effect.delta, turn: state.turn + 1, phase: state.phase,
                }] };
            }
          } else if (effect.kind === "claim_transport" && !owner.transportId) {
            const taken = new Set(Object.values(environs).flatMap(e => e.operatives.map(o => o.transportId)));
            const ship = state.transports?.filter(t => t.role === role && !taken.has(t.id) &&
              !effect.excludeTags.some(tag => t.tags?.includes(tag))).sort((a, b) => a.id < b.id ? -1 : 1)[0];
            const origin = environs[ownerEnv.id]!;
            if (ship) environs[origin.id] = { ...origin, operatives: origin.operatives.map(op =>
              op.id === owner.id ? { ...op, transportId: ship.id } : op) };
          } else if (effect.kind === "set_pdb_status") {
            const planet = state.planets[ownerEnv.planetId]!;
            next = { ...next, planets: recomputePlanetsControl(state, {
              ...state.planets, [planet.id]: { ...planet, pdbStatus: effect.status },
            }, environs, state.units, [planet.id]) };
          }
        }
      }
      events.push({ kind: "item.responded", data: { environId: envId, pass: !!data["pass"], ignored, negated } });
      const resume = (follow: ActionPayload) => {
        const result = step(next, follow, chance);
        return { ...result, events: [...events, ...result.events] };
      };
      if (env && ctx["triggerKey"] === "military:leaders_named") {
        return resume({ type: "combat.declare", data: { attack: true, environId: envId, attackerRole: ctx["attackerRole"],
          attackerLeaderId: ctx["attackerLeaderId"], defenderLeaderId: ctx["defenderLeaderId"] } });
      }
      if (env && ctx["triggerKey"] === "combat:round_gt_1") {
        return { state: { ...next, hasActiveDecision: true, activeDecisionKind: "opcombat.posture",
          activeDecisionOwnerRole: role, activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1,
          operativeCombatContext: ctx }, events, terminal: false, outcome: null };
      }
      if (env && ctx["trigger"] === "on_action_card_drawn" && state.pendingMissionCard) {
        const key = data["optOutTriggerKey"] ?? (data["optOut"] ? ctx["triggerKey"] : null);
        if (typeof key === "string" && key.startsWith("event:")) {
          next = { ...next, eventOptOuts: [...new Set([...(state.eventOptOuts ?? []), key])] };
        }
        const deck = state.deck;
        if (deck?.resolvingCount) next = { ...next, deck: { ...deck, resolvingCount: deck.resolvingCount - 1,
          outsideDrawPile: [...deck.outsideDrawPile.slice(1), ...deck.outsideDrawPile.slice(0, 1)],
          discardPileCount: deck.discardPileCount + 1 } };
        return resume({ type: "missions.drawOrStop", data: { environId: envId, decision: ignored ? "letters" : "event" } });
      }
      if (env && ctx["trigger"] === "on_opponent_mission_success") {
        const group = env.missionGroups.find(g => !g.aborted && g.role !== role && (!ctx["groupId"] || g.id === ctx["groupId"]) && g.missionCode === ctx["missionCode"]);
        if (group) {
          const current = environs[envId]!;
          environs[envId] = { ...current, missionGroups: current.missionGroups.map(g => g !== group ? g : {
            ...g, aborted: negated, accumulatedLetters: g.accumulatedLetters + Number(ctx["completingLetter"] === true),
          }) };
          next = { ...next, pendingBankGroupIds: [group.id, ...(state.pendingBankGroupIds ?? []).filter(id => id !== group.id)] };
          return resume({ type: "missions.bankOrContinue", data: { environId: envId, groupId: group.id,
            decision: "bank", respondedGroupId: group.id, bonusResolved: ctx["bonus"] === true } });
        }
      }
      return { state: next, events, terminal: false, outcome: null };
    }
    case "event.chooseForce": {
      const ctx = state.operativeCombatContext;
      const env = state.environs[String(ctx?.["environId"])];
      const group = env?.missionGroups.find(g => g.id === ctx?.["groupId"]);
      const source = data["force"];
      if (!env || !group || (source !== "squad" && source !== "operatives")) {
        return { state, events, terminal: false, outcome: null };
      }
      const role = group.role === "insurgent" ? "hegemony" : "insurgent";
      const attackerIds = source === "squad" ? env.unitIds.filter(id => state.units[id]?.role === role)
        : env.operatives.filter(op => op.role === role && !op.disabledThisPhase &&
          (op.lane === "mission_stack" || op.lane === "military_stack")).map(op => op.id);
      return { state: { ...state, obsSeq: state.obsSeq + 1, hasActiveDecision: true,
        activeDecisionKind: "opcombat.engage", activeDecisionOwnerRole: role,
        activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1,
        operativeCombatContext: { source, environId: env.id, groupId: group.id, round: 1, passAllowed: false,
          allowedModes: source === "squad" ? ["firefight"] : ["hand_to_hand", "firefight"],
          attackerIds, defenderIds: group.memberIds } }, events, terminal: false, outcome: null };
    }
    case "turn.replaceTransport": {
      const id = data["operativeId"];
      const eligible = state.rewardContext?.["eligibleOperativeIds"];
      const pool = state.rewardContext?.["replacementTransportIds"];
      const areas = Object.values(state.environs);
      const area = areas.find(e => e.operatives.some(o => o.id === id && o.role === "hegemony" &&
        o.transportId === null && (o.lane === "mission_stack" || o.lane === "military_stack")));
      const transportId = state.transports?.filter(t => t.role === "hegemony" && t.reusableReplacementPool &&
        (!Array.isArray(pool) || pool.includes(t.id)) &&
        !areas.some(e => e.operatives.some(o => o.transportId === t.id))).map(t => t.id).sort()[0];
      let next: S = { ...state, rewardContext: null, activeDecisionKind: "turn.replaceTransport" };
      if (area && transportId && (!Array.isArray(eligible) || eligible.includes(id))) {
        const operatives = area.operatives.map(o => o.id === id ? { ...o, transportId } : o);
        next = { ...next, environs: { ...state.environs, [area.id]: { ...area, operatives } } };
        events.push({ kind: "transport.replacement_granted", data: { operativeId: id, transportId, environId: area.id } });
      }
      return advancePhaseStep(next, chance, events);
    }
    case "opcombat.engage":
    case "opcombat.posture":
    case "opcombat.allocateWounds":
    case "opcombat.resolveDisabled": {
      const combat = stepOperativeCombat(state, action, chance, step);
      if (state.postLossEnvironId && !combat.state.hasActiveDecision) {
        return finishLossCombat(combat.state, combat.state.environs[state.postLossEnvironId]!, chance, [...combat.events]);
      }
      if (state.pendingMissionSearch && !combat.state.hasActiveDecision) {
        return finishMissionSearch(combat.state, [...combat.events]);
      }
      if (!state.pendingMissionCard || combat.state.hasActiveDecision) return combat;
      const resumed = step(combat.state, { type: "missions.drawOrStop", data: { decision: "resume" } }, chance);
      return { ...resumed, events: [...combat.events, ...resumed.events] };
    }
    case "reward.assign": {
      const ctx = state.rewardContext;
      const id = ctx?.["possessionId"];
      const area = state.environs[String(ctx?.["environId"])];
      const recipient = data["recipientOperativeId"];
      const eligible = ctx?.["eligibleOperativeIds"];
      if (!ctx || !area || typeof id !== "string" || typeof recipient !== "string" ||
          !Array.isArray(eligible) || !eligible.includes(recipient)) return { state, events, terminal: false, outcome: null };
      const remaining = ctx["remaining"];
      const next: S = { ...state, ...clearDecisionMetadata(state), rewardContext: null,
        obsSeq: state.obsSeq + 1, environs: { ...state.environs, [area.id]: grantPossession(area, recipient, id) } };
      events.push({ kind: "possession.acquired", data: { operativeId: recipient, possessionId: id } });
      const more = Array.isArray(remaining) && remaining.length > 0;
      if (!more && state.pendingIntelResponse) {
        return { state: { ...next, hasActiveDecision: true, activeDecisionOwnerRole: "insurgent",
          activeDecisionKind: "item.respond", activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1,
          pendingIntelResponse: null, itemResponseContext: { ...state.pendingIntelResponse,
            trigger: "on_opponent_mission_success", triggerKey: "mission:hegemony_I", missionCode: "I" } },
          events, terminal: false, outcome: null };
      }
      const spawn = ctx["spawn"] as RulesState["rebellion"];
      if (!more && spawn) return continueRebellion<S>({ ...next, rebellion: { ...spawn,
        ...(!!ctx["cleanup"] && { cleanupEnvironId: area.id, bonusPending: !!ctx["bonusPending"] }) } }, chance, events);
      const kind = more ? "reward.assign" : state.pendingBankGroupIds?.length ? "missions.bankOrContinue"
        : ctx["bonusPending"] ? "missions.bonusOrder" : null;
      if (kind) return { state: { ...next, hasActiveDecision: true, activeDecisionKind: kind,
        activeDecisionOwnerRole: state.activeTurnRole, activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1,
        rewardContext: more ? { ...ctx, ...remaining[0], remaining: remaining.slice(1) } : null },
        events, terminal: false, outcome: null };
      if (ctx["cleanup"]) {
        const result = step(next, { type: "missions.drawOrStop", data: { decision: "stop", environId: area.id } }, chance);
        return { ...result, events: [...events, ...result.events] };
      }
      return { state: next, events, terminal: false, outcome: null };
    }
    case "custody.reassignTransport": {
      const ctx = state.prisonerContext;
      const env = state.environs[String(ctx?.["environId"])];
      const ship = data["transportId"];
      const owner = data["ownerOperativeId"] ?? null;
      const eligible = ctx?.["eligibleOwnerIds"];
      const role = state.activeDecisionOwnerRole ?? state.viewerRole;
      if (!env || typeof ship !== "string" || ship !== ctx?.["transportId"] ||
          (owner !== null && (!Array.isArray(eligible) || !eligible.includes(owner) ||
            !env.operatives.some(op => op.id === owner && op.role === role && !op.transportId &&
              (op.lane === "mission_stack" || op.lane === "military_stack"))))) {
        return { state, events, terminal: false, outcome: null };
      }
      const operatives = env.operatives.map(op => op.id === owner
        ? { ...op, transportId: ship, transportDamaged: !!ctx?.["transportDamaged"] }
        : op.transportId === ship ? { ...op, transportId: null, transportDamaged: false } : op);
      const next: S = { ...state, ...clearDecisionMetadata(state), prisonerContext: null, obsSeq: state.obsSeq + 1,
        environs: { ...state.environs, [env.id]: { ...env, operatives } } };
      return { state: reconcileCustody(next, events), events, terminal: false, outcome: null };
    }
    case "custody.assignGuard": {
      const ctx = state.prisonerContext;
      const env = state.environs[String(ctx?.["environId"])];
      const guard = data["guardId"];
      const eligible = ctx?.["eligibleGuardIds"];
      if (!env || typeof guard !== "string" || !Array.isArray(eligible) || !eligible.includes(guard) ||
          data["prisonerId"] !== ctx?.["prisonerId"]) return { state, events, terminal: false, outcome: null };
      const operatives = env.operatives.map(o => o.id === data["prisonerId"] ? { ...o, guardedById: guard } : o);
      const next: S = { ...state, ...clearDecisionMetadata(state), prisonerContext: null, obsSeq: state.obsSeq + 1,
        environs: { ...state.environs, [env.id]: { ...env, operatives } } };
      return { state: reconcileCustody(next, events), events, terminal: false, outcome: null };
    }
    case "ops.reorganize": {
      const environs = { ...state.environs };
      const offered = state.reorganizationContext?.["eligibleEnvironIds"];
      if (data["pass"] === true) return advancePhaseStep(state, chance, events);
      if (typeof data["environId"] !== "string" || (state.reorganizationContext?.["environId"] &&
          data["environId"] !== state.reorganizationContext["environId"])) {
        return { state, events, terminal: false, outcome: null };
      }
      const mission = data["missionStackOperativeIds"];
      const military = data["militaryStackOperativeIds"];
      for (const env of Object.values(environs)) {
        if (env.id !== data["environId"]) continue;
        const ops = env.operatives.map(op => {
          if (op.role !== state.activeTurnRole || (op.lane !== "mission_stack" && op.lane !== "military_stack")) return op;
          if (Array.isArray(military) && military.includes(op.id)) return { ...op, lane: "military_stack" as const };
          if (op.lane !== "mission_stack" && Array.isArray(mission) && mission.includes(op.id)) return { ...op, lane: "mission_stack" as const, detected: false };
          return op;
        });
        environs[env.id] = { ...env, operatives: applyMissionStackContagion(ops, state.activeTurnRole) };
      }
      const remaining = Array.isArray(offered) ? offered.filter(id => id !== data["environId"]) : [];
      if (remaining.length) return { state: { ...state, environs, obsSeq: state.obsSeq + 1,
        activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1,
        reorganizationContext: { environId: remaining[0], eligibleEnvironIds: remaining } },
        events, terminal: false, outcome: null };
      return advancePhaseStep<S>({ ...state, environs }, chance, events);
    }
    case "ops.prisoners": {
      const role = state.activeTurnRole;
      const environs = { ...state.environs };
      const offered = state.prisonerContext?.["prisonerIds"];
      const assignments = data["assignments"];
      for (const entry of Array.isArray(assignments) ? assignments : []) {
        const prisonerId = entry?.prisonerId;
        const guardId = entry?.guardId;
        const env = Object.values(environs).find(e => e.operatives.some(op =>
          op.id === prisonerId && op.lane === "prisoner" && op.role !== role));
        if (!env || (Array.isArray(offered) && !offered.includes(prisonerId)) ||
            !(env.unitIds.some(id => id === guardId && state.units[id]?.role === role) ||
              env.operatives.some(op => op.id === guardId && op.role === role &&
                (op.lane === "mission_stack" || op.lane === "military_stack")))) {
          return { state, events, terminal: false, outcome: null };
        }
        environs[env.id] = { ...env, operatives: env.operatives.map(op =>
          op.id === prisonerId ? { ...op, guardedById: guardId } : op) };
      }
      return { state: { ...state, environs, prisonerContext: null, obsSeq: state.obsSeq + 1,
        hasActiveDecision: true, activeDecisionKind: "ops.move", activeDecisionOwnerRole: role,
        activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1 }, events, terminal: false, outcome: null };
    }
    case "ops.begin_movement": {
      const id = data["repairBaseId"];
      const planet = typeof id === "string" ? state.planets[id] : undefined;
      if (planet) {
        const military = planet.environIds.flatMap(eid => state.environs[eid]?.unitIds ?? []);
        if (canRepairBase(state.turn, state.activeTurnRole, planet,
            military.some(uid => state.units[uid]?.role === "hegemony"),
            military.some(uid => state.units[uid]?.role === "insurgent"), state)) {
          state = { ...state, planets: recomputePlanetsControl(state, { ...state.planets,
            [planet.id]: { ...planet, pdbStatus: "up" } }, state.environs, state.units, [planet.id]) };
          events.push({ kind: "pdb.repaired", data: { planetId: planet.id, pdbLevel: planet.pdbLevel } });
        }
      }
      // 5069363202: Keep movement phase active after ops.begin_movement and transition prompt to ops.move
      const nextState = {
        ...state,
        obsSeq: state.obsSeq + 1,
        hasActiveDecision: true,
        ...(state.activeDecisionOwnerRole !== undefined
          ? {
              activeDecisionKind: "ops.move" as const,
              activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1,
            }
          : {}),
      } as S;
      events.push({
        kind: "movement.begun",
        data: { role: state.activeTurnRole, phase: state.phase },
      });
      return { state: nextState, events, terminal: false, outcome: null };
    }

    case "reaction.move":
    case "ops.move":
    case "move_unit": {
      if (data["pass"] === true || data["done"] === true) {
        return advancePhaseStep(state, chance, events);
      }

      const toEnvironId = (data["destinationEnvironId"] ?? data["toEnvironId"]) as EnvironId | undefined;
      if (toEnvironId === undefined) {
        return { state, events, terminal: false, outcome: null };
      }
      const dstEnv = state.environs[toEnvironId];
      if (dstEnv === undefined) {
        return { state, events, terminal: false, outcome: null };
      }

      const reaction = action.type === "reaction.move" ? state.reactionContext : null;
      const used = (reaction?.["usedMoverIds"] ?? []) as readonly string[];
      function continueReaction(next: S, movers: readonly string[]): S {
        if (!reaction) return next;
        const destinations = (reaction["eligibleDestinationIds"] ?? []) as readonly string[];
        const remaining = destinations.filter(id => id !== toEnvironId);
        if (!remaining.length) return next;
        return {
          ...next, hasActiveDecision: true, activeDecisionKind: "reaction.move",
          activeDecisionOwnerRole: state.activeDecisionOwnerRole ?? state.viewerRole,
          activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1,
          reactionContext: { eligibleDestinationIds: remaining, usedMoverIds: [...used, ...movers] },
        };
      }

      // Collect ALL valid mobile unmoved military units in escortUnitIds / cohortIds / unitId (5068733133)
      const movedSet = new Set<UnitId>(reaction ? used : state.movedUnitIds ?? []);
      const candidateUnitIds: UnitId[] = [];
      const seenUnitIds = new Set<UnitId>();
      const pushCandidateUnit = (id: unknown): void => {
        if (typeof id !== "string" || seenUnitIds.has(id)) return;
        const u = state.units[id];
        if (u !== undefined && u.mobile && !movedSet.has(id)) {
          seenUnitIds.add(id);
          candidateUnitIds.push(id);
        }
      };
      if (Array.isArray(data["escortUnitIds"])) {
        for (const id of data["escortUnitIds"]) pushCandidateUnit(id);
      }
      if (Array.isArray(data["cohortIds"])) {
        for (const id of data["cohortIds"]) pushCandidateUnit(id);
      }
      if (typeof data["unitId"] === "string") {
        pushCandidateUnit(data["unitId"]);
      }

      if (candidateUnitIds.length === 0) {
        // Operative-only movement (`mode: "foot"` or `"transport"`) via passengerIds / cohortIds / pilotId (5068849371)
        const rawOpIds: string[] = [];
        const seenOpIds = new Set<string>();
        const pushOpId = (id: unknown): void => {
          if (typeof id === "string" && !seenOpIds.has(id) && state.units[id] === undefined) {
            seenOpIds.add(id);
            rawOpIds.push(id);
          }
        };
        if (action.type === "reaction.move") pushOpId(data["operativeId"]);
        if (typeof data["pilotId"] === "string") pushOpId(data["pilotId"]);
        if (Array.isArray(data["passengerIds"])) {
          for (const id of data["passengerIds"]) pushOpId(id);
        }
        if (Array.isArray(data["cohortIds"])) {
          for (const id of data["cohortIds"]) pushOpId(id);
        }
        if (rawOpIds.length === 0) {
          return { state, events, terminal: false, outcome: null };
        }

        const requestedOriginId =
          typeof data["originEnvironId"] === "string" ? data["originEnvironId"] : undefined;
        let opSrcEnv: RulesEnvironState | undefined =
          requestedOriginId !== undefined ? state.environs[requestedOriginId] : undefined;
        if (opSrcEnv === undefined) {
          for (const env of Object.values(state.environs)) {
            if (env.operatives.some((o) => rawOpIds.includes(o.id))) {
              opSrcEnv = env;
              break;
            }
          }
        }
        if (opSrcEnv === undefined || opSrcEnv.id === dstEnv.id) {
          return { state, events, terminal: false, outcome: null };
        }

        const movedOpIdsSet = new Set<string>(reaction ? used : state.movedOperativeIds ?? []);
        const moverOps = opSrcEnv.operatives.filter(
          (o) =>
            seenOpIds.has(o.id) &&
            !movedOpIdsSet.has(o.id) &&
            !o.disabledThisPhase &&
            (o.lane === "mission_stack" || o.lane === "military_stack"),
        );
        if (moverOps.length === 0) {
          return { state, events, terminal: false, outcome: null };
        }

        const moverRole = moverOps[0]!.role;
        const sameRoleOps = moverOps.filter((o) => o.role === moverRole);
        const mode =
          action.type === "reaction.move" && typeof data["transportId"] === "string" ? "transport" :
          typeof data["mode"] === "string"
            ? data["mode"]
            : opSrcEnv.planetId === dstEnv.planetId
              ? "foot"
              : "transport";

        // Foot movement cannot cross planets, and foot movers must not have already actedThisTurn
        if (mode === "foot") {
          if (opSrcEnv.planetId !== dstEnv.planetId) {
            return { state, events, terminal: false, outcome: null };
          }
          if (action.type !== "reaction.move" && sameRoleOps.every((o) => o.actedThisTurn)) {
            return { state, events, terminal: false, outcome: null };
          }
        }

        const usedTransportId =
          typeof data["transportId"] === "string" ? data["transportId"] : undefined;
        const usedPilotId =
          typeof data["pilotId"] === "string" ? data["pilotId"] : sameRoleOps[0]?.id;
        let detectedOnArrival = mode === "transport" && sameRoleOps.some(op => op.detected);
        let eliminatedInTransit = false;
        const departingShip = usedTransportId ?? sameRoleOps.find(op => op.id === usedPilotId)?.transportId;
        let shipDamaged = !!departingShip && sameRoleOps.some(op =>
          op.transportId === departingShip && op.transportDamaged);
        // Resolve transport detection for BOTH interplanetary (departure then arrival, 5069214187)
        // AND same-planet transport movement (5068903242); `mode: "foot"` skips detection.
        if (mode === "transport") {
          const legs: readonly {
            readonly leg: "departure" | "arrival" | "intra_planet";
            readonly planetId: PlanetId;
          }[] =
            opSrcEnv.planetId !== dstEnv.planetId
              ? [
                  { leg: "departure", planetId: opSrcEnv.planetId },
                  { leg: "arrival", planetId: dstEnv.planetId },
                ]
              : [{ leg: "intra_planet", planetId: dstEnv.planetId }];

          const evasion = typeof data["evasion"] === "number" ? data["evasion"] : 3;
          const declared = data["declaredItemIds"];
          const effectivePdbDelta = detectionBaseDelta(state.possessions ?? [], Array.isArray(declared)
            ? declared.filter(id => sameRoleOps.some(op => op.ownedPossessionIds?.includes(id))) : []);
          const ship = departingShip;
          const shipStats = ship ? state.transportStatsById[ship] : undefined;
          const navigation = usedPilotId ? state.pilotNavigationById[usedPilotId] : undefined;
          // Retain explicit stats for synthetic positions without catalog entries.
          const maneuver = shipStats?.maneuver ?? (
            typeof data["maneuver"] === "number"
              ? data["maneuver"]
              : evasion >= 2
                ? Math.ceil(evasion / 2)
                : 0);
          const pilotNavigation = navigation ?? (
            typeof data["pilotNavigation"] === "number"
              ? Math.max(1, data["pilotNavigation"])
              : evasion >= 2
                ? Math.floor(evasion / 2)
                : 1);
          const evasionExtraShift =
            shipStats?.maneuver === undefined && typeof data["maneuver"] !== "number" && evasion <= 0 ? -1 : 0;

          for (const { leg, planetId } of legs) {
            if (eliminatedInTransit) break;
            const planet = state.planets[planetId];
            if (
              planet !== undefined &&
              planet.actualController !== moverRole &&
              planet.actualController !== "neither" &&
              planet.pdbStatus === "up"
            ) {
              if (state.optionalDetection && !reaction && ship && usedPilotId) {
                const passengers = sameRoleOps.map(op => ({ ...op, environId: dstEnv.id,
                  actedThisTurn: op.id === usedPilotId || op.actedThisTurn,
                  detected: leg === "arrival" ? detectedOnArrival : op.detected }));
                return { state: { ...state, obsSeq: state.obsSeq + 1, hasActiveDecision: true,
                  activeDecisionOwnerRole: planet.actualController as Role, activeDecisionKind: "base.detect",
                  activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1,
                  environs: { ...state.environs, [opSrcEnv.id]: { ...opSrcEnv,
                    operatives: opSrcEnv.operatives.filter(op => !sameRoleOps.includes(op)) } },
                  transit: { planetId, destinationEnvironId: dstEnv.id, units: [], passengers,
                    detection: { leg, pilotId: usedPilotId, transportId: ship, effectivePdbDelta, damaged: shipDamaged } } },
                  events, terminal: false, outcome: null };
              }
              const profile = buildDetectionProfile({
                maneuver,
                pilotNavigation,
                ignorePilotNavCap: shipStats?.ignorePilotNavCap ?? false,
                baseLevel: Math.max(0, Math.min(2, planet.pdbLevel)) as PdbLevel,
                effectivePdbDelta, alreadyDetected: detectedOnArrival,
                ...(evasionExtraShift !== 0 ? { extraColumnShift: evasionExtraShift } : {}),
                config: state.ruleset ?? DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
              });
              const detDie = profile.consumesRng
                ? chance.resolve(makeDieRollNode(`detect_${leg}_${planetId}`, 6))
                : 1;
              const detRes = resolveDetectionRoll(profile, detDie, state.tableOverrides);
              events.push({
                kind: "detection.resolved",
                data: {
                  leg,
                  planetId,
                  die: detDie,
                  columnKey: profile.finalColumnKey,
                  outcome: shipDamaged && detRes.outcome === "Dd" ? "E" : detRes.outcome,
                },
              });
              if (detRes.outcome === "E") {
                eliminatedInTransit = true;
              } else if (detRes.outcome === "Dd") {
                if (shipDamaged) {
                  eliminatedInTransit = true;
                } else {
                  shipDamaged = true;
                  detectedOnArrival = true;
                }
              } else {
                // U clears detection from the previous leg, but never repairs the ship.
                detectedOnArrival = detRes.outcome === "D";
              }
            } else if (leg === "departure") {
              // ERR-01: ineligible departure clears detected before arrival check
              detectedOnArrival = false;
            }
          }
        }

        const movedOpIdSet = new Set(sameRoleOps.map((o) => o.id));
        const nextSrcOps = opSrcEnv.operatives.filter((o) => !movedOpIdSet.has(o.id));
        let nextEliminated = state.eliminatedOperativesByRole;
        let nextDstOps = dstEnv.operatives;

        if (eliminatedInTransit) {
          const curElim = nextEliminated ?? { insurgent: 0, hegemony: 0 };
          nextEliminated = {
            insurgent:
              curElim.insurgent + (moverRole === "insurgent" ? sameRoleOps.length : 0),
            hegemony:
              curElim.hegemony + (moverRole === "hegemony" ? sameRoleOps.length : 0),
          };
        } else {
          const arrivedOps = sameRoleOps.map((o) => {
            const losesTransport =
              mode === "transport" && shipDamaged &&
              ((usedTransportId !== undefined && o.transportId === usedTransportId) ||
                (usedPilotId !== undefined && o.id === usedPilotId) ||
                (usedTransportId === undefined && usedPilotId === undefined && o.transportId !== null));
            // 5069319753: Preserve passive passengers' `actedThisTurn` on transport movement;
            // only foot movers and the active transport pilot set `actedThisTurn: true`.
            const nextActedThisTurn =
              mode === "foot"
                ? true
                : o.id === usedPilotId
                  ? true
                  : o.actedThisTurn;
            return {
              ...o,
              environId: toEnvironId,
              ...(action.type === "reaction.move" ? { lane: "mission_stack" as const } : {}),
              actedThisTurn: action.type === "reaction.move" ? o.actedThisTurn : nextActedThisTurn,
              detected: mode === "foot" ? false : detectedOnArrival,
              ...(losesTransport ? { transportId: null, transportDamaged: false } : {}),
            };
          });
          nextDstOps = applyMissionStackContagion([...dstEnv.operatives, ...arrivedOps], moverRole);
        }

        const nextEnvirons: RulesState["environs"] = {
          ...state.environs,
          [opSrcEnv.id]: { ...opSrcEnv, operatives: nextSrcOps },
          ...(eliminatedInTransit ? {} : { [dstEnv.id]: { ...dstEnv, operatives: nextDstOps } }),
        };

        const nextState = {
          ...state,
          ...clearDecisionMetadata(state),
          obsSeq: state.obsSeq + 1,
          environs: nextEnvirons,
          movedOperativeIds: [...(state.movedOperativeIds ?? []), ...sameRoleOps.map((o) => o.id)],
          ...(eliminatedInTransit && {
            unavailablePossessionIds: [...(state.unavailablePossessionIds ?? []), ...sameRoleOps.flatMap(o => o.ownedPossessionIds ?? [])],
            transports: state.transports?.filter(t => t.id !== departingShip) ?? [],
          }),
          ...(nextEliminated !== undefined ? { eliminatedOperativesByRole: nextEliminated } : {}),
        } as S;

        events.push({
          kind: "operative.moved",
          data: {
            operativeIds: sameRoleOps.map((o) => o.id),
            fromEnvironId: opSrcEnv.id,
            toEnvironId,
            mode,
            eliminatedInTransit,
          },
        });
        return { state: continueReaction(nextState, sameRoleOps.map(o => o.id)), events, terminal: false, outcome: null };
      }

      const requestedOriginId =
        typeof data["originEnvironId"] === "string" ? data["originEnvironId"] : undefined;
      const firstUnit = state.units[candidateUnitIds[0]!]!;
      const originEnvironId =
        requestedOriginId !== undefined && state.environs[requestedOriginId] !== undefined
          ? requestedOriginId
          : firstUnit.environId;
      const srcEnv = state.environs[originEnvironId];
      if (srcEnv === undefined || srcEnv.id === dstEnv.id) {
        return { state, events, terminal: false, outcome: null };
      }

      const moverRole = firstUnit.role;
      const movingUnits = candidateUnitIds
        .map((id) => state.units[id]!)
        .filter((u) => u.environId === srcEnv.id && u.role === moverRole);
      if (movingUnits.length === 0) {
        return { state, events, terminal: false, outcome: null };
      }

      // Collect any accompanying operatives in cohortIds / passengerIds
      const movedEscortOpSet = new Set<string>(reaction ? used : state.movedOperativeIds ?? []);
      const movingOpIdSet = new Set<string>();
      const rawCohortOps = [
        ...(action.type === "reaction.move" ? [data["operativeId"]] : []),
        ...(Array.isArray(data["cohortIds"]) ? data["cohortIds"] : []),
        ...(Array.isArray(data["passengerIds"]) ? data["passengerIds"] : []),
      ];
      for (const id of rawCohortOps) {
        if (typeof id !== "string" || state.units[id] !== undefined || movedEscortOpSet.has(id)) continue;
        const op = srcEnv.operatives.find(
          (o) =>
            o.id === id &&
            o.role === moverRole &&
            !o.disabledThisPhase &&
            (o.lane === "mission_stack" || o.lane === "military_stack"),
        );
        if (op !== undefined) movingOpIdSet.add(op.id);
      }

      const movingUnitIdSet = new Set(movingUnits.map(u => u.id));
      const nextUnits = { ...state.units };
      if (srcEnv.planetId !== dstEnv.planetId) {
        const base = [state.planets[srcEnv.planetId], state.planets[dstEnv.planetId]].find(p =>
          p && p.actualController !== moverRole && p.actualController !== "neither" &&
          p.pdbStatus === "up" && (p.pdbLevel === 1 || p.pdbLevel === 2));
        if (base) {
          for (const id of movingUnitIdSet) delete nextUnits[id];
          const environs = { ...state.environs, [srcEnv.id]: { ...srcEnv,
            unitIds: srcEnv.unitIds.filter(id => !movingUnitIdSet.has(id)),
            operatives: srcEnv.operatives.filter(o => !movingOpIdSet.has(o.id)) } };
          return { state: { ...state, ...clearDecisionMetadata(state), units: nextUnits, environs,
            planets: recomputePlanetsControl(state, state.planets, environs, nextUnits, [srcEnv.planetId]),
            transit: { planetId: base.id, destinationEnvironId: dstEnv.id, units: movingUnits,
              passengers: srcEnv.operatives.filter(o => movingOpIdSet.has(o.id)) },
            obsSeq: state.obsSeq + 1, hasActiveDecision: true, activeDecisionKind: "base.fire",
            activeDecisionOwnerRole: base.actualController,
            activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1 }, events, terminal: false, outcome: null };
        }
      }
      const survivingUnitIds = [...movingUnitIdSet];
      for (const u of movingUnits) nextUnits[u.id] = { ...u, environId: toEnvironId };
      const nextSrcUnitIds = srcEnv.unitIds.filter((id) => !movingUnitIdSet.has(id));
      const nextDstUnitIds =
        survivingUnitIds.length > 0 ? [...dstEnv.unitIds, ...survivingUnitIds] : dstEnv.unitIds;

      let nextSrcOps = srcEnv.operatives;
      let nextDstOps = dstEnv.operatives;
      if (movingOpIdSet.size > 0) {
        const movedOps = srcEnv.operatives
          .filter((o) => movingOpIdSet.has(o.id))
          .map((o) => ({
            ...o,
            environId: toEnvironId,
            lane: "military_stack" as const,
          }));
        nextSrcOps = srcEnv.operatives.filter((o) => !movingOpIdSet.has(o.id));
        nextDstOps = applyMissionStackContagion([...dstEnv.operatives, ...movedOps], moverRole);
      }

      const nextEnvirons: RulesState["environs"] = {
        ...state.environs,
        [srcEnv.id]: { ...srcEnv, unitIds: nextSrcUnitIds, operatives: nextSrcOps },
        ...(survivingUnitIds.length > 0 || movingOpIdSet.size > 0
          ? { [dstEnv.id]: { ...dstEnv, unitIds: nextDstUnitIds, operatives: nextDstOps } }
          : {}),
      };
      const nextPlanets = recomputePlanetsControl(
        state,
        state.planets,
        nextEnvirons,
        nextUnits,
        [srcEnv.planetId, dstEnv.planetId],
      );
      const nextMovedUnitIds = [...(state.movedUnitIds ?? []), ...movingUnits.map((u) => u.id)];
      const nextMovedOpIds =
        movingOpIdSet.size > 0
          ? [...(state.movedOperativeIds ?? []), ...movingOpIdSet]
          : state.movedOperativeIds;

      const nextState = {
        ...state,
        ...clearDecisionMetadata(state),
        obsSeq: state.obsSeq + 1,
        planets: nextPlanets,
        units: nextUnits,
        environs: nextEnvirons,
        movedUnitIds: nextMovedUnitIds,
        ...(nextMovedOpIds !== undefined ? { movedOperativeIds: nextMovedOpIds } : {}),
      } as S;

      if (survivingUnitIds.length > 0) {
        events.push({
          kind: "unit.moved",
          data: {
            unitId: survivingUnitIds[0]!,
            unitIds: survivingUnitIds,
            fromEnvironId: srcEnv.id,
            toEnvironId,
          },
        });
      }
      return { state: continueReaction(nextState, [...movingUnits.map(u => u.id), ...movingOpIdSet]), events, terminal: false, outcome: null };
    }

    case "combat.order": {
      const id = data["environId"];
      if (typeof id !== "string" || !state.environs[id] || state.resolvedCombatEnvironIds?.includes(id)) {
        return { state, events, terminal: false, outcome: null };
      }
      events.push({ kind: "combat.ordered", data: { environId: id } });
      return {
        state: {
          ...state, obsSeq: state.obsSeq + 1, orderedCombatEnvironId: id,
          hasActiveDecision: true, activeDecisionOwnerRole: state.activeTurnRole,
          activeDecisionKind: "combat.declare", activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1,
        } as S,
        events, terminal: false, outcome: null,
      };
    }

    case "rebellion.purchase": {
      const spawn = state.rebellion;
      const placement = spawn?.placements[0];
      const env = placement && state.environs[placement.environId];
      const ids = data["unitTemplateIds"];
      if (!spawn || !placement || !env || !Array.isArray(ids) ||
          (data["environId"] !== undefined && data["environId"] !== env.id)) {
        return { state, events, terminal: false, outcome: null };
      }
      const units = { ...state.units };
      const unitIds = [...env.unitIds];
      const withheld = [...(state.withheldRebels ?? [])];
      let fp = placement.availableFp;
      let count = unitIds.filter(id => units[id]?.role === "insurgent").length;
      for (const templateId of ids) {
        const tpl = state.unitTemplates?.find(t => t.id === templateId && t.role === "insurgent" &&
          (!t.environAffinity || t.environAffinity === env.environType));
        if (!tpl || tpl.forcePointCost > fp) return { state, events, terminal: false, outcome: null };
        fp -= tpl.forcePointCost;
        const id = "reb_" + state.obsSeq + "_" + (unitIds.length + withheld.length);
        const unit: RulesUnitState = { id, templateId: tpl.id, role: "insurgent", environId: env.id,
          environCombat: tpl.environCombat, mobile: tpl.mobile, revealed: true,
          ...(tpl.environAffinity && { environAffinity: tpl.environAffinity }) };
        if (count++ >= (env.size ?? Infinity)) withheld.push(unit);
        else { units[id] = unit; unitIds.push(id); }
      }
      const contested = unitIds.length > env.unitIds.length && env.unitIds.some(id => units[id]?.role === "hegemony");
      events.push({ kind: "rebellion.purchased", data: { environId: env.id, spentFp: placement.availableFp - fp } });
      return continueRebellion<S>({ ...state, units, withheldRebels: withheld,
        environs: { ...state.environs, [env.id]: { ...env, unitIds } },
        rebellion: { ...spawn, placements: spawn.placements.slice(1),
          battles: contested ? [...spawn.battles, env.id] : spawn.battles } }, chance, events);
    }
    case "rebellion.attack": {
      const spawn = state.rebellion;
      const id = spawn?.battles[0];
      if (!spawn || !id) return { state, events, terminal: false, outcome: null };
      const attack = data["attack"] === true;
      const next: S = { ...state, rebellion: { ...spawn, battles: spawn.battles.slice(1), inCombat: attack } };
      if (!attack) return continueRebellion(next, chance, events);
      const leader: S = { ...next, activeDecisionOwnerRole: "insurgent", activeDecisionKind: "combat.nameLeader",
        leaderContext: { environId: id, side: "attacker" }, obsSeq: state.obsSeq + 1,
        activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1 };
      if (state.environs[id]?.operatives.some(op => op.role === "insurgent" && !op.disabledThisPhase &&
          (op.lane === "mission_stack" || op.lane === "military_stack") &&
          (state.operativeStatsById?.[op.id]?.leadership ?? 0) > 0)) {
        return { state: leader, events, terminal: false, outcome: null };
      }
      return step(leader, { type: "combat.nameLeader", data: { leaderId: null } }, chance);
    }
    case "combat.nameLeader": {
      const ctx = state.leaderContext;
      const id = ctx?.["environId"] ?? state.orderedCombatEnvironId;
      const env = typeof id === "string" ? state.environs[id] : undefined;
      if (!env) return { state, events, terminal: false, outcome: null };
      const role = state.activeDecisionOwnerRole ?? state.viewerRole;
      const opponent = role === "insurgent" ? "hegemony" : "insurgent";
      const defending = ctx?.["side"] === "defender";
      const attackerRole = defending ? opponent : role;
      const eligible = env.operatives.filter(op => !op.disabledThisPhase &&
        (op.lane === "mission_stack" || op.lane === "military_stack") &&
        (state.operativeStatsById?.[op.id]?.leadership ?? 0) >= 1);
      const leader = eligible.find(op => op.role === role && op.id === data["leaderId"]);
      const updated: RulesEnvironState = !leader ? env : { ...env,
        operatives: env.operatives.map(op => op !== leader ? op : { ...op, lane: "military_stack", actedThisTurn: true }),
        missionGroups: env.missionGroups.map(g => {
          if (g.aborted || !g.memberIds.includes(leader.id)) return g;
          const memberIds = g.memberIds.filter(mid => mid !== leader.id);
          return { ...g, memberIds, aborted: !memberIds.length };
        }),
      };
      const battle = { environId: env.id, planetId: env.planetId, attackerRole,
        attackerLeaderId: defending ? ctx?.["attackerLeaderId"] ?? null : leader?.id ?? null,
        defenderLeaderId: defending ? leader?.id ?? null : null };
      const next: S = { ...state, ...clearDecisionMetadata(state), leaderContext: null,
        environs: { ...state.environs, [env.id]: updated } };
      const decision = { obsSeq: state.obsSeq + 1, hasActiveDecision: true,
        activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1 };
      if (!defending && eligible.some(op => op.role === opponent)) {
        return { state: { ...next, ...decision, activeDecisionKind: "combat.nameLeader",
          activeDecisionOwnerRole: opponent, leaderContext: { ...battle, side: "defender" } },
          events, terminal: false, outcome: null };
      }
      if ((battle.attackerLeaderId || battle.defenderLeaderId) &&
          Object.values(next.environs).some(e => e.planetId === env.planetId && e.operatives.some(op =>
            op.role === "insurgent" && !op.disabledThisPhase && (op.lane === "mission_stack" || op.lane === "military_stack")))) {
        return { state: { ...next, ...decision, activeDecisionKind: "item.respond", activeDecisionOwnerRole: "insurgent",
          itemResponseContext: { ...battle, trigger: "on_activated_use", triggerKey: "military:leaders_named" } },
          events, terminal: false, outcome: null };
      }
      return step(next, { type: "combat.declare", data: { ...battle, attack: true } }, chance);
    }
    case "combat.declare":
    case "military_combat": {
      if (data["pass"] === true) {
        return advancePhaseStep(state, chance, events);
      }
      const opposingRole: Role = state.activeTurnRole === "insurgent" ? "hegemony" : "insurgent";
      const declarer = state.activeDecisionKind === "combat.declare" ? state.activeDecisionOwnerRole : undefined;
      if (data["attack"] === false) {
        const declEnvId = state.orderedCombatEnvironId ?? data["environId"] as EnvironId | undefined;
        if (declEnvId === undefined) {
          return advancePhaseStep(state, chance, events);
        }
        if (state.resolvedCombatEnvironIds?.includes(declEnvId)) {
          return { state, events, terminal: false, outcome: null };
        }
        const alreadyPhasingDeclined =
          declarer === opposingRole || state.phasingDeclinedCombatEnvironIds?.includes(declEnvId) === true;
        if (!alreadyPhasingDeclined) {
          // Phasing side declined -> offer the non-phasing side an opportunity to attack (5068790368)
          const nextPhasingDeclined = [
            ...(state.phasingDeclinedCombatEnvironIds ?? []),
            declEnvId,
          ];
          events.push({
            kind: "combat.declined",
            data: { environId: declEnvId, role: state.activeTurnRole, opponentOffered: true },
          });
          return {
            state: {
              ...state,
              ...clearDecisionMetadata(state),
              obsSeq: state.obsSeq + 1,
              phasingDeclinedCombatEnvironIds: nextPhasingDeclined,
            } as S,
            events,
            terminal: false,
            outcome: null,
          };
        }
        // Non-phasing side also declined -> mark environ resolved
        const nextPhasingDeclined = (state.phasingDeclinedCombatEnvironIds ?? []).filter(
          (id) => id !== declEnvId,
        );
        const nextResolved = [...(state.resolvedCombatEnvironIds ?? []), declEnvId];
        events.push({
          kind: "combat.declined",
          data: { environId: declEnvId, role: opposingRole, opponentOffered: false },
        });
        return {
          state: {
            ...state,
            ...clearDecisionMetadata(state),
            obsSeq: state.obsSeq + 1,
            phasingDeclinedCombatEnvironIds: nextPhasingDeclined,
            resolvedCombatEnvironIds: nextResolved,
          } as S,
          events,
          terminal: false,
          outcome: null,
        };
      }
      const environId = state.orderedCombatEnvironId ?? data["environId"] as EnvironId | undefined;
      if (environId === undefined) {
        return { state, events, terminal: false, outcome: null };
      }
      if (!state.rebellion?.inCombat && state.resolvedCombatEnvironIds?.includes(environId)) {
        return { state, events, terminal: false, outcome: null };
      }
      const env = state.environs[environId];
      if (env === undefined) {
        return { state, events, terminal: false, outcome: null };
      }

      const insUnits: RulesUnitState[] = [];
      const hegUnits: RulesUnitState[] = [];
      for (const uid of env.unitIds) {
        const u = state.units[uid];
        if (u === undefined) continue;
        if (u.role === "insurgent") insUnits.push(u);
        else hegUnits.push(u);
      }

      if (insUnits.length === 0 || hegUnits.length === 0) {
        return { state, events, terminal: false, outcome: null };
      }

      const wasPhasingDeclined =
        state.phasingDeclinedCombatEnvironIds?.includes(environId) === true;
      const explicitAttacker =
        data["attackerRole"] === "insurgent" || data["attackerRole"] === "hegemony"
          ? (data["attackerRole"] as Role)
          : undefined;
      const attackerRole: Role =
        declarer ?? explicitAttacker ?? (wasPhasingDeclined ? opposingRole : state.activeTurnRole);
      if (action.type === "combat.declare" && !("attackerLeaderId" in data) && !("defenderLeaderId" in data)) {
        const eligible = env.operatives.filter(op => !op.disabledThisPhase &&
          (op.lane === "mission_stack" || op.lane === "military_stack") &&
          (state.operativeStatsById?.[op.id]?.leadership ?? 0) >= 1);
        const first = eligible.find(op => op.role === attackerRole) ?? eligible[0];
        if (first) return { state: { ...state, ...clearDecisionMetadata(state),
          obsSeq: state.obsSeq + 1, hasActiveDecision: true, activeDecisionKind: "combat.nameLeader",
          activeDecisionOwnerRole: first.role, activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1,
          leaderContext: { environId, side: first.role === attackerRole ? "attacker" : "defender" } },
          events, terminal: false, outcome: null };
      }
      const attackerUnits = attackerRole === "insurgent" ? insUnits : hegUnits;
      const defenderUnits = attackerRole === "insurgent" ? hegUnits : insUnits;

      const attackerStrength = Math.max(
        1,
        attackerUnits.reduce((sum, u) => sum + Math.max(0, u.environCombat), 0),
      );
      const defenderStrength = Math.max(
        1,
        defenderUnits.reduce((sum, u) => sum + Math.max(0, u.environCombat), 0),
      );

      // Compute best military-stack leader rating per role for CRT leadership & terrain checks (5068790372)
      const leaders: Partial<Record<Role, string>> = {};
      let insLeaderRating = 0;
      let hegLeaderRating = 0;
      for (const op of env.operatives) {
        if (op.lane !== "military_stack" || op.disabledThisPhase) continue;
        const named = data[op.role === attackerRole ? "attackerLeaderId" : "defenderLeaderId"];
        if (named !== undefined && named !== op.id) continue;
        const rating = state.operativeStatsById?.[op.id]?.leadership ?? 0;
        if (rating <= 0) continue;
        if (rating <= (op.role === "insurgent" ? insLeaderRating : hegLeaderRating)) continue;
        leaders[op.role] = op.id;
        if (op.role === "insurgent") insLeaderRating = rating;
        else hegLeaderRating = rating;
      }

      const profile = buildMilitaryCombatProfile({
        attackerRole,
        attackerStrength,
        defenderStrength,
        attackerLeaderRating: attackerRole === "insurgent" ? insLeaderRating : hegLeaderRating,
        defenderLeaderRating: attackerRole === "insurgent" ? hegLeaderRating : insLeaderRating,
        insurgentMatchesEnvironType: env.environType !== undefined &&
          insUnits.some(unit => unit.environAffinity === env.environType),
        environActionSection: env.actionSection ?? "urban",
        hegemonyHasLeader: hegLeaderRating > 0,
        isRebellionCombat: state.rebellion?.inCombat === true,
        insurgentHasLeader: insLeaderRating > 0,
      });

      // Resolve BOTH attacker and defender losses from a SINGLE CRT roll (5068510482, 6 branches).
      const combatRoll = chance.resolve(makeDieRollNode(`combat_${environId}`, 6));
      const crtCell = lookupMilitaryCrtCell(
        profile.finalColumnIndex,
        combatRoll,
        state.tableOverrides,
      );
      const defenderLossPoints = crtCell.defenderLoss;
      const attackerLossPoints = crtCell.attackerLoss;

      const nextUnits: Record<UnitId, RulesUnitState> = { ...state.units };
      const allocations = (["insurgent", "hegemony"] as const).flatMap(role => {
        const units = role === "insurgent" ? insUnits : hegUnits;
        const lossCeiling = role === attackerRole ? attackerLossPoints : defenderLossPoints;
        const eligibleUnitStrengths = Object.fromEntries(units.map(u => [u.id, u.environCombat]));
        const maxFeasibleRemoval = computeMaxFeasibleLossRemoval(Object.values(eligibleUnitStrengths), lossCeiling);
        return maxFeasibleRemoval ? [{ role, context: { context: "military_combat", environId,
          eligibleUnitIds: units.map(u => u.id), eligibleUnitStrengths, lossCeiling, maxFeasibleRemoval } }] : [];
      });

      // Expire temporary combat disclosure on surviving originally-concealed units (5068849386):
      // reconceal with a rotated handle unless `persistInspectedMobileVisibility && unit.mobile`.
      const nextSeq = state.obsSeq + 1;
      for (const u of [...insUnits, ...hegUnits]) {
        if (!u.revealed) {
          if (state.persistInspectedMobileVisibility === true && u.mobile) {
            nextUnits[u.id] = { ...u, revealed: true };
          } else {
            nextUnits[u.id] = {
              ...u,
              revealed: false,
              concealedHandle: `${u.concealedHandle ?? "c"}_r${nextSeq}`,
              concealedFirstObservedSeq: nextSeq,
            };
          }
        }
      }

      const nextEnvOps = env.operatives.map(op =>
        leaders[op.role] === op.id ? { ...op, actedThisTurn: true } : op);
      const nextEnv: RulesEnvironState = {
        ...env,
        operatives: nextEnvOps,
      };

      const nextEnvirons: RulesState["environs"] = {
        ...state.environs,
        [environId]: nextEnv,
      };
      const nextState = {
        ...state,
        ...clearDecisionMetadata(state),
        obsSeq: state.obsSeq + 1,
        units: nextUnits,
        environs: nextEnvirons,
        resolvedCombatEnvironIds: state.rebellion?.inCombat ? state.resolvedCombatEnvironIds ?? [] : [...(state.resolvedCombatEnvironIds ?? []), environId],
        ...(wasPhasingDeclined
          ? {
              phasingDeclinedCombatEnvironIds: (
                state.phasingDeclinedCombatEnvironIds ?? []
              ).filter((id) => id !== environId),
            }
          : {}),
      } as S;

      events.push({
        kind: "combat.resolved",
        data: {
          environId,
          attackerRole,
          columnKey: profile.finalColumnKey,
          combatRoll,
          attackerLossPoints,
          defenderLossPoints,
          pendingLossRoles: allocations.map(a => a.role),
        },
      });
      const [first, ...remaining] = allocations;
      if (first) return { state: { ...nextState, hasActiveDecision: true, activeDecisionKind: "loss.allocate",
        activeDecisionOwnerRole: first.role, activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1,
        lossContext: first.context, pendingCombatLosses: { remaining, selected: [] } },
        events, terminal: false, outcome: null };
      return resumeBattle(nextState, nextEnv, state.activeDecisionOrdinal, chance, events);
    }

    case "turn.heal": {
      if (data["pass"] === true) {
        return advancePhaseStep(state, chance, events);
      }
      const medicId =
        typeof data["medicOperativeId"] === "string" ? data["medicOperativeId"] : undefined;
      const possessionId =
        typeof data["possessionId"] === "string" ? data["possessionId"] : undefined;

      let healerEnvId: EnvironId | null = null;
      let healerRole: Role | null = null;
      let healerLane: "mission_stack" | "military_stack" | null = null;
      let healerId: string | null = null;

      for (const [eid, env] of Object.entries(state.environs)) {
        for (const op of env.operatives) {
          if (
            op.role !== state.activeTurnRole ||
            (op.lane !== "mission_stack" && op.lane !== "military_stack")
          ) {
            continue;
          }
          if (
            (medicId !== undefined && op.id === medicId) ||
            (possessionId !== undefined && op.ownedPossessionIds?.includes(possessionId))
          ) {
            healerEnvId = eid;
            healerRole = op.role;
            healerLane = op.lane;
            healerId = op.id;
            break;
          }
        }
        if (healerEnvId !== null) break;
      }

      let workingState: S = state;
      if (healerEnvId !== null && healerRole !== null && healerLane !== null && healerId !== null) {
        const env = state.environs[healerEnvId]!;
        const durability = possessionId === undefined ? undefined :
          state.possessions?.find(p => p.id === possessionId)?.modes.find(m => m.id === data["modeId"])?.durability;
        let spent = durability?.kind === "single_use";
        if (durability?.kind === "breakdown" && durability.rollCadence === "per_use") {
          const roll = chance.resolve(makeDieRollNode("healing_breakdown_" + possessionId, 6));
          const brokeDown = durability.failOn.includes(roll);
          spent = brokeDown && durability.returnToDeck;
          events.push({ kind: "possession.breakdown_roll", data: {
            possessionId, modeId: data["modeId"], roll, brokeDown,
          } });
        }
        const healedIds: string[] = [];
        const nextOps = env.operatives.map((op) => {
          const heals = op.role === healerRole && op.lane === healerLane && op.wounds > 0;
          if (heals) healedIds.push(op.id);
          const healed = heals ? { ...op, wounds: 0 } : op;
          if (!spent || op.id !== healerId || !op.ownedPossessionIds) return healed;
          const ownedPossessionIds = op.ownedPossessionIds.filter(id => id !== possessionId);
          return { ...healed, ownedPossessionIds,
            possessionCount: op.possessionCount === null ? null : ownedPossessionIds.length };
        });
        if (spent || healedIds.length > 0) {
          workingState = {
            ...state,
            environs: {
              ...state.environs,
              [healerEnvId]: { ...env, operatives: nextOps },
            },
          } as S;
          events.push({
            kind: "turn.active_healing",
            data: { healerId, environId: healerEnvId, healedIds },
          });
        }
      }
      return advancePhaseStep(workingState, chance, events);
    }

    case "search.respond":
    case "search.declare":
    case "hq.sweep": {
      const responding = action.type === "search.respond";
      const declaration = action.type === "search.declare" && state.activeDecisionKind === "search.declare"
        ? state.searchResponseContext : null;
      let data: Readonly<Record<string, unknown>> = responding ? state.searchResponseContext ?? {} : action.data ?? {};
      if (declaration && typeof declaration["targetGroupId"] === "string" && Array.isArray(declaration["remainingSearchTypes"])) {
        if (data["pass"]) return finishMissionSearch({ ...state, obsSeq: state.obsSeq + 1 }, events);
        const types = declaration["remainingSearchTypes"];
        const searchType = data["searchType"];
        if (!types.includes(searchType)) return { state, events, terminal: false, outcome: null };
        const environId = String(declaration["environId"]);
        const targetGroupId = declaration["targetGroupId"];
        state = { ...state, searchResponseContext: null,
          pendingMissionSearch: { environId, targetGroupId, remainingSearchTypes: types.filter(t => t !== searchType) } };
        data = { ...data, environId, targetGroupId, searchingRole: state.activeDecisionOwnerRole };
      }
      if (data["pass"] === true) {
        const passEnvId = data["environId"] as EnvironId | undefined;
        if (passEnvId === undefined) {
          return advancePhaseStep(state, chance, events);
        }
        // Limit pass to the selected environ; advance out of search only if no other searchable environ remains (5068952585)
        const existingKeys = new Set<string>(state.resolvedSearchKeys ?? []);
        existingKeys.add(`${passEnvId}::operative`);
        existingKeys.add(`${passEnvId}::military`);
        if (action.type === "hq.sweep") {
          existingKeys.add(`${passEnvId}::hq_sweep::character`);
          existingKeys.add(`${passEnvId}::hq_sweep::military`);
        }
        const nextResolvedSearchKeys = [...existingKeys];

        const searchRole: Role =
          action.type === "hq.sweep"
            ? "hegemony"
            : ((data["searchingRole"] as Role | undefined) ??
                (state.activeTurnRole === "insurgent" ? "hegemony" : "insurgent"));

        let hasOtherSearchableEnviron = false;
        for (const [eid, e] of Object.entries(state.environs)) {
          if (eid === passEnvId) continue;
          const hasOwnMil = e.unitIds.some((uid) => state.units[uid]?.role === searchRole);
          const hasOwnOp = e.operatives.some(
            (o) =>
              o.role === searchRole &&
              (o.lane === "mission_stack" || o.lane === "military_stack") &&
              !o.disabledThisPhase,
          );
          if (!hasOwnMil && !hasOwnOp) continue;
          if (action.type === "hq.sweep") {
            if (
              (hasOwnOp && !existingKeys.has(`${eid}::hq_sweep::character`)) ||
              (hasOwnMil && !existingKeys.has(`${eid}::hq_sweep::military`))
            ) {
              hasOtherSearchableEnviron = true;
              break;
            }
          } else {
            const hasDetectedEnemy = e.operatives.some(
              (o) => o.role !== searchRole && o.detected && o.lane === "mission_stack",
            );
            if (
              hasDetectedEnemy &&
              ((hasOwnOp && !existingKeys.has(`${eid}::operative`)) ||
                (hasOwnMil && !existingKeys.has(`${eid}::military`)))
            ) {
              hasOtherSearchableEnviron = true;
              break;
            }
          }
        }

        events.push({ kind: "search.passed", data: { environId: passEnvId } });
        if (hasOtherSearchableEnviron) {
          return {
            state: {
              ...state,
              ...clearDecisionMetadata(state),
              obsSeq: state.obsSeq + 1,
              resolvedSearchKeys: nextResolvedSearchKeys,
            } as S,
            events,
            terminal: false,
            outcome: null,
          };
        }
        return advancePhaseStep(
          { ...state, resolvedSearchKeys: nextResolvedSearchKeys } as S,
          chance,
          events,
        );
      }
      const environId = data["environId"] as EnvironId | undefined;
      if (environId === undefined) {
        return { state, events, terminal: false, outcome: null };
      }
      const searchType =
        action.type === "hq.sweep"
          ? ((data["mode"] as string | undefined) ?? "military")
          : ((data["searchType"] as string | undefined) ?? "operative");
      const searchKey =
        action.type === "hq.sweep"
          ? `${environId}::hq_sweep::${searchType}`
          : typeof data["targetGroupId"] === "string" ? `${environId}::${searchType}::${data["targetGroupId"]}`
          : `${environId}::${searchType}`;
      if (state.resolvedSearchKeys?.includes(searchKey)) {
        return { state, events, terminal: false, outcome: null };
      }

      const env = state.environs[environId];
      const opposingRole: Role = state.activeTurnRole === "insurgent" ? "hegemony" : "insurgent";
      const explicitSearcherRole = responding
        ? ((state.activeDecisionOwnerRole ?? state.viewerRole) === "insurgent" ? "hegemony" : "insurgent")
        : data["searchingRole"] as Role | undefined;
      const hasDetectedOfActive =
        env !== undefined &&
        env.operatives.some(
          (o) => o.role === state.activeTurnRole && o.detected && o.lane === "mission_stack",
        );
      const searchingRole: Role =
        action.type === "hq.sweep"
          ? "hegemony"
          : (explicitSearcherRole ?? (hasDetectedOfActive ? opposingRole : state.activeTurnRole));

      if (action.type === "search.declare" && env) {
        if (searchType === "operative") {
          const detach = new Set(Array.isArray(data["detachOperativeIds"]) ? data["detachOperativeIds"] : []);
          const party = new Set(Array.isArray(data["searcherIds"]) ? data["searcherIds"] : []);
          const ops = env.operatives.map(op => {
            if (op.role !== searchingRole || state.consumedSearcherIds?.includes(op.id)) return op;
            if (detach.has(op.id) && op.lane === "military_stack") {
              return { ...op, lane: "mission_stack" as const, detected: true };
            }
            return party.has(op.id) && !op.disabledThisPhase ? { ...op, detected: true } : op;
          });
          state = { ...state, environs: { ...state.environs, [env.id]: { ...env,
            operatives: applyMissionStackContagion(ops, searchingRole) } } };
        }
        return { state: { ...state, obsSeq: state.obsSeq + 1, hasActiveDecision: true,
          activeDecisionOwnerRole: searchingRole === "insurgent" ? "hegemony" : "insurgent",
          activeDecisionKind: "search.respond", activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1,
          searchResponseContext: { ...data, environId, searchType } }, events, terminal: false, outcome: null };
      }

      // Compute searchValue & hidingValue via shared Search Table (5068566663)
      // Restrict operative search strength, auto-detection, and combat strictly to selected searcherIds (5068790370)
      const isMilitarySearch = searchType === "military";
      const selectedSearcherIds =
        !isMilitarySearch && Array.isArray(data["searcherIds"])
          ? new Set<string>(
              data["searcherIds"].filter((id): id is string => typeof id === "string"),
            )
          : null;
      let computedSearchValue: number;
      if (typeof data["searchValue"] === "number") {
        computedSearchValue = data["searchValue"];
      } else if (env === undefined) {
        computedSearchValue = 1;
      } else if (isMilitarySearch) {
        let milSum = 0;
        for (const uid of env.unitIds) {
          const u = state.units[uid];
          if (u !== undefined && u.role === searchingRole) {
            milSum += Math.max(0, u.environCombat);
          }
        }
        // 5069412722: Include selected leader's leadership rating in military search strength
        const leaderId = typeof data["leaderId"] === "string" ? data["leaderId"] : null;
        if (leaderId !== null) {
          const leaderOp = env.operatives.find(
            (o) =>
              o.id === leaderId &&
              o.role === searchingRole &&
              (o.lane === "mission_stack" || o.lane === "military_stack") &&
              !o.disabledThisPhase,
          );
          if (leaderOp !== undefined) {
            const leadership = state.operativeStatsById?.[leaderOp.id]?.leadership ?? 0;
            if (leadership >= 1) {
              milSum += leadership;
            }
          }
        }
        computedSearchValue = milSum + (action.type === "hq.sweep" ? env.searchModifier ?? 0 : 0);
      } else {
        let opSum = 0;
        for (const op of env.operatives) {
          if (
            op.role === searchingRole &&
            (op.lane === "mission_stack" || op.lane === "military_stack") &&
            !op.disabledThisPhase &&
            (selectedSearcherIds === null || selectedSearcherIds.has(op.id))
          ) {
            opSum += state.operativeIntelligenceById?.[op.id] ?? 1;
          }
        }
        computedSearchValue = opSum + (action.type === "hq.sweep" ? env.searchModifier ?? 0 : 0);
      }

      const group = env?.missionGroups.find(g => g.id === data["targetGroupId"]);
      const hidingOps = env?.operatives.filter(op => op.role !== searchingRole && op.lane === "mission_stack" &&
        (!group?.memberIds || group.memberIds.includes(op.id))) ?? [];
      let hidingBonus = 0;
      let forceIntelligence = 0;
      const ownerIntelligence = new Map<string, number>();
      const spentItems = new Set<string>();
      const declared = responding ? action.data?.["declaredItemIds"] : undefined;
      const declaredItemIds = Array.isArray(declared) ? [...new Set(declared.filter((id): id is string =>
        typeof id === "string" && hidingOps.some(op => !op.disabledThisPhase && op.ownedPossessionIds?.includes(id))))] : [];
      for (const id of declaredItemIds) {
        const def = state.possessions?.find(p => p.id === id);
        for (const mode of def?.modes ?? []) {
          if (mode.trigger !== "on_search_attempt" && mode.trigger !== "passive") continue;
          for (const effect of mode.effects) {
            if (effect.kind === "modify_stat" && (effect.stat === "intelligence" || effect.stat === "hiding") &&
                (!effect.searcherKinds || effect.searcherKinds.includes(isMilitarySearch ? "military" : "operative"))) {
              if (effect.stat === "hiding") hidingBonus += effect.delta;
              else if (effect.appliesTo === "owner_force") forceIntelligence += effect.delta;
              else {
                const owner = hidingOps.find(op => op.ownedPossessionIds?.includes(id))!;
                ownerIntelligence.set(owner.id, (ownerIntelligence.get(owner.id) ?? 0) + effect.delta);
              }
            }
          }
        }
        const mode = def?.modes.find(m => m.trigger === "on_search_attempt");
        const durability = mode?.durability;
        if (durability?.kind === "single_use") spentItems.add(id);
        if (mode && durability?.kind === "breakdown" && durability.rollCadence === "per_use") {
          const roll = chance.resolve(makeDieRollNode("search_breakdown_" + id, 6));
          const brokeDown = durability.failOn.includes(roll);
          if (brokeDown && durability.returnToDeck) spentItems.add(id);
          events.push({ kind: "possession.breakdown_roll", data: { possessionId: id, modeId: mode.id, roll, brokeDown } });
        }
      }
      let computedHidingValue: number;
      if (typeof data["hidingValue"] === "number") {
        computedHidingValue = data["hidingValue"];
      } else if (action.type === "hq.sweep") {
        computedHidingValue = (env?.hidingCapacity ?? 2) + 2;
      } else if (env !== undefined) {
        // 5069363208: Match buildSearchProfile() exact formula:
        // max(hider.intelligence) + environ.size - hidingOperativeCount
        let maxIntelligence = 0;
        for (const op of hidingOps) {
          const base = state.operativeStatsById?.[op.id]?.intelligence ?? state.operativeIntelligenceById?.[op.id] ?? 1;
          const effInt = getEffectiveOperativeStat({ wounds: op.wounds, activeModifiers: op.statModifiers ?? [] },
            base, "intelligence", { searcherKind: isMilitarySearch ? "military" : "operative" }) +
            (ownerIntelligence.get(op.id) ?? 0) + forceIntelligence;
          if (effInt > maxIntelligence) {
            maxIntelligence = effInt;
          }
        }
        const environSize = env.size ?? env.hidingCapacity ?? 1;
        computedHidingValue = maxIntelligence + environSize - hidingOps.length;
      } else {
        computedHidingValue = 1;
      }

      computedHidingValue += hidingBonus;
      const searchCell = lookupSearchCell(
        computedSearchValue,
        computedHidingValue,
        state.tableOverrides,
      );
      const die = searchCell.consumesRng
        ? chance.resolve(makeDieRollNode(`search_${environId}`, 6))
        : undefined;
      const { found } = resolveSearchCheck(searchCell, die);
      const nextResolvedSearchKeys = [...(state.resolvedSearchKeys ?? []), searchKey];

      if (action.type === "hq.sweep") {
        if (
          found &&
          state.hq.mode === "relocatable_extension" &&
          state.hq.locationEnvironId === environId
        ) {
          const nextFacts = appendHqConfirmedFact(state, environId, state.hq.locationPlanetId);
          const nextState = {
            ...state,
            ...clearDecisionMetadata(state),
            obsSeq: state.obsSeq + 1,
            hq: {
              ...state.hq,
              hqRevealed: true,
              immutableFacts: nextFacts,
            },
            resolvedSearchKeys: nextResolvedSearchKeys,
          } as S;
          events.push({
            kind: "hq.swept",
            data: { environId, searchValue: computedSearchValue, hidingValue: computedHidingValue, ...(die !== undefined ? { die } : {}), found: true },
          });
          return { state: nextState, events, terminal: false, outcome: null };
        }
        const nextState = {
          ...state,
          ...clearDecisionMetadata(state),
          obsSeq: state.obsSeq + 1,
          resolvedSearchKeys: nextResolvedSearchKeys,
        } as S;
        events.push({
          kind: "search.resolved",
          data: { environId, searchValue: computedSearchValue, hidingValue: computedHidingValue, ...(die !== undefined ? { die } : {}), found },
        });
        return { state: nextState, events, terminal: false, outcome: null };
      }

      // Ordinary search (`search.declare`): apply searcher visibility costs and resolve
      // operative-combat consequences on success (wound / capture / elimination).
      if (env === undefined) {
        const nextState = {
          ...state,
          ...clearDecisionMetadata(state),
          obsSeq: state.obsSeq + 1,
          resolvedSearchKeys: nextResolvedSearchKeys,
        } as S;
        events.push({
          kind: "search.resolved",
          data: { environId, searchValue: computedSearchValue, hidingValue: computedHidingValue, ...(die !== undefined ? { die } : {}), found },
        });
        return { state: nextState, events, terminal: false, outcome: null };
      }

      let nextUnits = state.units;
      let nextOps = env.operatives;
      if (spentItems.size) nextOps = nextOps.map(op => {
        if (!op.ownedPossessionIds?.some(id => spentItems.has(id))) return op;
        const ownedPossessionIds = op.ownedPossessionIds.filter(id => !spentItems.has(id));
        return { ...op, ownedPossessionIds, possessionCount: op.possessionCount === null ? null : ownedPossessionIds.length };
      });


      // Apply searcher visibility costs
      if (isMilitarySearch) {
        let unitsChanged = false;
        const unitCopy: Record<UnitId, RulesUnitState> = { ...state.units };
        for (const uid of env.unitIds) {
          const u = unitCopy[uid];
          if (u !== undefined && u.role === searchingRole && !u.revealed) {
            // End-of-search grants expire before the next decision.
            unitCopy[uid] = u.mobile && (state.persistInspectedMobileVisibility || state.variantFlags.keepMobileRevealed)
              ? { ...u, revealed: true }
              : { ...u, concealedHandle: (u.concealedHandle ?? "c") + "_r" + (state.obsSeq + 1),
                  concealedFirstObservedSeq: state.obsSeq + 1 };
            unitsChanged = true;
          }
        }
        if (unitsChanged) nextUnits = unitCopy;
      } else {
        let opsChanged = false;
        const detectedOps = nextOps.map((op) => {
          if (
            op.role === searchingRole &&
            !op.detected &&
            (op.lane === "mission_stack" || op.lane === "military_stack") &&
            (selectedSearcherIds === null || selectedSearcherIds.has(op.id))
          ) {
            opsChanged = true;
            return { ...op, detected: true };
          }
          return op;
        });
        if (opsChanged) nextOps = detectedOps;
      }

      const defenderIds = hidingOps.filter(op => group || op.detected).map(op => op.id);
      const nextEnvirons =
        nextOps !== env.operatives
          ? { ...state.environs, [environId]: { ...env, operatives: nextOps } }
          : state.environs;

      const nextState = {
        ...state,
        ...clearDecisionMetadata(state),
        obsSeq: state.obsSeq + 1,
        units: nextUnits,
        environs: nextEnvirons,
        resolvedSearchKeys: nextResolvedSearchKeys,
        ...(responding && { searchResponseContext: null, consumedSearcherIds: [
          ...(state.consumedSearcherIds ?? []),
          ...env.operatives.filter(op => op.role === searchingRole && !op.disabledThisPhase &&
            (op.lane === "mission_stack" || op.lane === "military_stack") &&
            (isMilitarySearch ? op.id === data["leaderId"] : !selectedSearcherIds || selectedSearcherIds.has(op.id))
          ).map(op => op.id),
        ] }),
        ...(found && defenderIds.length > 0 && {
          hasActiveDecision: true, activeDecisionKind: "opcombat.engage", activeDecisionOwnerRole: searchingRole,
          activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1,
          operativeCombatContext: {
            ...(group && { groupId: group.id }), environId, source: isMilitarySearch ? "squad" : "operatives", round: 1, passAllowed: true,
            allowedModes: isMilitarySearch ? ["firefight"] : ["hand_to_hand", "firefight"],
            attackerIds: isMilitarySearch ? env.unitIds.filter(id => state.units[id]?.role === searchingRole) :
              nextOps.filter(op => op.role === searchingRole && !op.disabledThisPhase &&
                (op.lane === "mission_stack" || op.lane === "military_stack") &&
                (!selectedSearcherIds || selectedSearcherIds.has(op.id))).map(op => op.id),
            defenderIds,
            declaredDefenderItemIds: declaredItemIds,
          },
        }),
      } as S;
      events.push({
        kind: "search.resolved",
        data: {
          environId,
          searchValue: computedSearchValue,
          hidingValue: computedHidingValue,
          ...(die !== undefined ? { die } : {}),
          found,
        },
      });
      if (responding && (state.pendingMissionSearch || (group && state.pendingMissionCard)) && !nextState.hasActiveDecision) {
        return finishMissionSearch(nextState, events);
      }
      return { state: nextState, events, terminal: false, outcome: null };
    }

    case "hq.initiateRelocation": {
      if (data["pass"] === true) {
        return advancePhaseStep(state, chance, events);
      }
      const dstEnvId = data["destinationEnvironId"] as EnvironId | undefined;
      const dstPlanetId =
        (data["destinationPlanetId"] as PlanetId | undefined) ??
        (dstEnvId !== undefined ? state.environs[dstEnvId]?.planetId : undefined);
      if (
        dstEnvId === undefined ||
        dstPlanetId === undefined ||
        state.environs[dstEnvId]?.isHqEligible === false ||
        state.hq.mode !== "relocatable_extension" ||
        state.hq.destroyed
      ) {
        return { state, events, terminal: false, outcome: null };
      }

      const cost = state.tier === "galactic" ? 4 : 2;
      const cooldown = state.tier === "galactic" ? 8 : 4;
      const departureDetected = chance.resolve(makeBernoulliNode(`hq_dep_${dstEnvId}`, 0.25));
      const nextFacts = departureDetected
        ? appendHqTransportFact(
            state.hq.immutableFacts,
            state,
            "detected_transport_departure",
            state.hq.locationPlanetId,
          )
        : state.hq.immutableFacts;

      const nextState = {
        ...state,
        obsSeq: state.obsSeq + 1,
        hq: {
          ...state.hq,
          inTransitDestinationEnvironId: dstEnvId,
          inTransitDestinationPlanetId: dstPlanetId,
          departureDetected,
          cooldownRemainingPlayerTurns: cooldown,
          insurgentPrivateBalance: Math.max(0, state.hq.insurgentPrivateBalance - cost),
          immutableFacts: nextFacts,
        },
      } as S;

      events.push({
        kind: "hq.relocation_initiated",
        data: { departureDetected },
      });
      return { state: nextState, events, terminal: false, outcome: null };
    }

    case "galactic.declareTaxation": {
      if (state.turn <= 1 || state.taxationResolvedThisTurn === true) {
        return { state, events, terminal: false, outcome: null };
      }

      const defaultRate = (data["taxRate"] as TaxRateChoice | undefined) ?? "reduced";
      const ratesByPlanetId =
        data["ratesByPlanetId"] !== null && typeof data["ratesByPlanetId"] === "object"
          ? (data["ratesByPlanetId"] as Readonly<Record<string, TaxRateChoice>>)
          : undefined;
      const requestedProvinceId =
        typeof data["provinceId"] === "string" ? data["provinceId"] : undefined;

      // Check Central Government Seat loss across all planets
      const allPlanets = state.planetOrder
        .map((pid) => state.planets[pid])
        .filter((p): p is NonNullable<typeof p> => p !== undefined);
      const centralSeats = allPlanets.filter((p) => p.isCentralGovernmentSeat === true);
      const centralSeatLost =
        centralSeats.length > 0 &&
        centralSeats.some(
          (p) => p.controlState === "destroyed" || p.actualController !== "hegemony",
        );

      // Select target planets (matching requested province, or all active planets if ungrouped)
      const targetPlanets =
        requestedProvinceId !== undefined
          ? allPlanets.filter((p) => p.provinceId === requestedProvinceId)
          : allPlanets;

      // Check Provincial Capital loss in target province
      const provCapitals = targetPlanets.filter((p) => p.isProvincialCapital === true);
      const provincialCapitalLost =
        provCapitals.length > 0 &&
        provCapitals.some(
          (p) => p.controlState === "destroyed" || p.actualController !== "hegemony",
        );

      let totalCollected = 0;
      let taxedEnvirons: Record<EnvironId, RulesEnvironState> | undefined;
      let nextPlanets: Record<PlanetId, RulesState["planets"][PlanetId]> | null = null;

      if (!provincialCapitalLost) {
        for (const planet of targetPlanets) {
          const rate = ratesByPlanetId?.[planet.id] ?? defaultRate;
          const breakdown = computePlanetTaxation(
            {
              planetId: planet.id,
              taxValue: planet.taxValue ?? 2,
              loyalty: (planet.loyalty ?? 0) as LoyaltyLevel,
              controlState: normalizePlanetControlState(planet.controlState),
              isDestroyed: planet.controlState === "destroyed",
            },
            rate,
            centralSeatLost,
          );
          totalCollected += breakdown.collectedTax;
          if (planet.loyalty !== null && breakdown.loyaltyAfter !== planet.loyalty) {
            if (nextPlanets === null) {
              nextPlanets = { ...state.planets };
            }
            nextPlanets[planet.id] = {
              ...planet,
              loyalty: breakdown.loyaltyAfter,
            };
            if (breakdown.loyaltyAfter <= -1 || isLoyaltyLocked(normalizePlanetControlState(planet.controlState)) ||
                planet.controlState === "destroyed") {
              for (const eid of planet.environIds) {
                const env = state.environs[eid];
                if (!env?.hasInsurgentCamp) continue;
                taxedEnvirons ??= { ...state.environs };
                taxedEnvirons[eid] = { ...env, hasInsurgentCamp: false };
              }
            }
          }
        }
      }

      const nextHegResources = Math.min(
        HEGEMONY_DEFAULT_RESOURCE_CAP,
        state.economy.resourcesByRole.hegemony + totalCollected,
      );
      const nextState = {
        ...state,
        ...clearDecisionMetadata(state),
        obsSeq: state.obsSeq + 1,
        planets: nextPlanets ?? state.planets,
        economy: {
          ...state.economy,
          resourcesByRole: {
            ...state.economy.resourcesByRole,
            hegemony: nextHegResources,
          },
        },
        environs: taxedEnvirons ?? state.environs,
        taxationResolvedThisTurn: true,
      } as S;
      events.push({
        kind: "galactic.taxation",
        data: { taxRate: defaultRate, gain: totalCollected, provincialCapitalLost, centralSeatLost },
      });
      return { state: nextState, events, terminal: false, outcome: null };
    }

    case "missions.rearrange": {
      const items = new Map(Object.entries(data["possessionAssignments"] ?? {}));
      const ships = new Map(Object.entries(data["transportAssignments"] ?? {}));
      const environs = { ...state.environs };
      const role = state.activeTurnRole;
      const profile = state.possessionClassification ?? "faq";
      let valid = role !== "hegemony" || items.size === 0;
      // Resolve the complete map before checking limits so swaps remain legal.
      for (const env of Object.values(environs)) {
        const party = env.operatives.filter(op => op.role === role &&
          (op.lane === "mission_stack" || op.lane === "military_stack"));
        const owned = party.flatMap(op => (op.ownedPossessionIds ?? []).map(id => ({ id, owner: items.get(id) ?? op.id })));
        const fleet = party.flatMap(op => op.transportId ? [{ id: op.transportId,
          owner: ships.get(op.transportId) ?? op.id, damaged: !!op.transportDamaged }] : []);
        if (!owned.some(p => items.has(p.id)) && !fleet.some(t => ships.has(t.id))) continue;
        for (const asset of [...owned, ...fleet]) {
          if (!party.some(op => op.id === asset.owner)) valid = false;
        }
        for (const ship of fleet) {
          const pilot = state.transports?.find(t => t.id === ship.id)?.exclusivePilotId;
          if (pilot && pilot !== ship.owner) valid = false;
          ships.delete(ship.id);
        }
        for (const item of owned) items.delete(item.id);
        const operatives = env.operatives.map(op => {
          if (!party.includes(op)) return op;
          const ids = owned.filter(p => p.owner === op.id).map(p => p.id);
          const classes = ids.map(id => state.possessions?.find(p => p.id === id)?.classificationByProfile[profile]);
          if (classes.some(c => c && c.maxPerOperative !== null &&
              classes.filter(other => other?.kind === c.kind).length > c.maxPerOperative)) valid = false;
          const assigned = fleet.filter(t => t.owner === op.id);
          if (assigned.length > 1) valid = false;
          return { ...op, ownedPossessionIds: ids, possessionCount: ids.length,
            transportId: assigned[0]?.id ?? null, transportDamaged: !!assigned[0]?.damaged };
        });
        environs[env.id] = { ...env, operatives };
      }
      if (valid && !items.size && !ships.size) state = { ...state, environs };
      const areas = Object.values(state.environs);
      const eligibleEnvironIds = role === "insurgent" ? areas.filter(e => e.hasInsurgentCamp &&
        e.unitIds.some(id => state.units[id]?.role === "hegemony")).map(e => e.id).sort() : [];
      const sweep = eligibleEnvironIds.length > 0;
      if (!sweep && !areas.some(e => (role === "insurgent" && e.hasInsurgentCamp && state.turn >= (e.campUsableTurn ?? 0)) ||
          e.operatives.some(o => o.role === role && o.lane === "mission_stack" && !o.disabledThisPhase))) {
        return advancePhaseStep(state, chance, events);
      }
      return { state: { ...state, obsSeq: state.obsSeq + 1, hasActiveDecision: true,
        activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1,
        activeDecisionKind: sweep ? "camp.sweep" : "missions.assign",
        activeDecisionOwnerRole: sweep ? "hegemony" : role,
        campSweepContext: sweep ? { eligibleEnvironIds } : null }, events, terminal: false, outcome: null };
    }
    case "camp.sweep": {
      const offered = state.campSweepContext?.["eligibleEnvironIds"];
      const eligible = Array.isArray(offered) ? offered.filter((id): id is string => typeof id === "string")
        : Object.values(state.environs).filter(e => e.hasInsurgentCamp &&
          e.unitIds.some(id => state.units[id]?.role === "hegemony")).map(e => e.id);
      const id = data["environId"];
      const pass = data["pass"] === true || id === undefined;
      const units = { ...state.units };
      const environs = { ...state.environs };
      if (!pass) {
        const env = typeof id === "string" && eligible.includes(id) ? environs[id] : undefined;
        if (!env?.hasInsurgentCamp) return { state, events, terminal: false, outcome: null };
        const selected = new Set(Array.isArray(data["revealedUnitIds"]) ? data["revealedUnitIds"] : []);
        let revealedStrength = 0;
        for (const uid of env.unitIds) {
          const unit = units[uid];
          if (unit?.role !== "hegemony" || !selected.has(uid)) continue;
          revealedStrength += unit.environCombat;
          units[uid] = { ...unit, revealedThroughTurn: state.turn };
        }
        const threshold = (env.size ?? 1) + 3;
        const campRemoved = revealedStrength >= threshold;
        if (campRemoved) environs[env.id] = { ...env, hasInsurgentCamp: false };
        events.push({ kind: "camp.sweep_resolved", data: { environId: env.id, revealedStrength, threshold, campRemoved } });
      }
      const remaining = pass ? [] : eligible.filter(eid => eid !== id);
      return { state: { ...state, units, environs, obsSeq: state.obsSeq + 1, hasActiveDecision: true,
        activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1,
        activeDecisionOwnerRole: remaining.length ? "hegemony" : state.activeTurnRole,
        activeDecisionKind: remaining.length ? "camp.sweep" : "missions.assign",
        campSweepContext: remaining.length ? { eligibleEnvironIds: remaining } : null },
        events, terminal: false, outcome: null };
    }

    case "missions.assign": {
      const environs = { ...state.environs };
      const role = state.activeTurnRole;
      const assignments = Array.isArray(data["assignments"]) ? data["assignments"] : [data];
      for (const assignment of assignments) {
        const env = environs[assignment?.environId];
        if (!env || typeof assignment.missionCode !== "string") continue;
        const { missionCode } = assignment;
        if (state.missionDefsByKey && !state.missionDefsByKey[role + ":" + missionCode]) continue;
        const active = env.missionGroups.filter(g => g.role === role && !g.aborted);
        if (active.some(g => g.missionCode === missionCode)) continue;
        const isCamp = assignment.isCamp === true;
        if (isCamp && (role !== "insurgent" || !env.hasInsurgentCamp || state.turn < (env.campUsableTurn ?? 0) || active.some(g => g.isCamp))) continue;
        const memberIds = isCamp ? [] : env.operatives.filter(op =>
          op.role === role && op.lane === "mission_stack" && !op.disabledThisPhase &&
          (assignment.memberIds === undefined || assignment.memberIds.includes(op.id)) &&
          !active.some(g => g.memberIds.includes(op.id))).map(op => op.id);
        if (!isCamp && !memberIds.length) continue;
        const target = missionCode === "A" ? env.operatives.find(op =>
          op.role !== role && (op.lane === "military_stack" || (op.lane === "mission_stack" && op.detected)) &&
          (assignment.targetOperativeId == null || assignment.targetOperativeId === op.id)) : undefined;
        if (missionCode === "A" && !target) continue;
        const declared = assignment.declaredPossessionIds ?? assignment.declaredItemIds;
        const declaredPossessionIds = Array.isArray(declared) ? [...new Set(declared.filter(id =>
          env.operatives.some(op => memberIds.includes(op.id) && op.ownedPossessionIds?.includes(id))))] : [];
        const group = {
          ...(declaredPossessionIds.length && { declaredPossessionIds }),
          ...(target && { targetOperativeId: target.id }),
          id: ["sim", state.obsSeq, role, env.id, missionCode].join("_"),
          role, environId: env.id, missionCode, memberIds, isCamp,
          accumulatedLetters: 0, aborted: false,
        };
        environs[env.id] = { ...env, missionGroups: [...env.missionGroups, group] };
        events.push({ kind: "missions.assigned", data: { groupId: group.id, environId: env.id } });
      }
      const assigned = { ...state, environs } as S;
      if (!Object.values(environs).some(env => env.missionGroups.some(g => g.role === role && !g.aborted))) {
        return advancePhaseStep(assigned, chance, events);
      }
      return {
        state: { ...assigned, ...clearDecisionMetadata(state), obsSeq: state.obsSeq + 1 },
        events, terminal: false, outcome: null,
      };
    }

    case "missions.chooseEnviron": {
      const id = data["environId"];
      const env = typeof id === "string" ? state.environs[id] : undefined;
      if (state.missionDraw || !env?.missionGroups.some(g => g.role === state.activeTurnRole && !g.aborted)) {
        return { state, events, terminal: false, outcome: null };
      }
      const missionDraw = { environId: env.id, drawCount: 0, drawLimit: env.size ?? 1 };
      events.push({ kind: "missions.environChosen", data: missionDraw });
      return {
        state: {
          ...state, obsSeq: state.obsSeq + 1, missionDraw,
          hasActiveDecision: true, activeDecisionOwnerRole: state.activeTurnRole,
          activeDecisionKind: "missions.drawOrStop", activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1,
        } as S,
        events, terminal: false, outcome: null,
      };
    }

    case "missions.chooseTarget": {
      const context = state.optionContext;
      const id = data["targetId"];
      const eligible = context?.["eligibleTargetIds"];
      const env = state.environs[String(context?.["environId"])];
      if (env && Array.isArray(eligible) && context?.["targetKind"] === "operative" && state.pendingEffectChoice) {
        const ids = Array.isArray(data["operativeIds"]) ? data["operativeIds"] : [id];
        if (ids.length !== (context["requiredCount"] ?? 1) || new Set(ids).size !== ids.length ||
            !ids.every(uid => typeof uid === "string" && eligible.includes(uid))) {
          return { state, events, terminal: false, outcome: null };
        }
        return resumeEffects(state, env.id, state.pendingEffectChoice, state.pendingEffectChoice.remaining, ids);
      }
      if (env && Array.isArray(eligible) && context?.["targetKind"] === "prisoner") {
        const ids = Array.isArray(data["operativeIds"]) ? data["operativeIds"] : [id];
        if (ids.length !== context["requiredCount"] || new Set(ids).size !== ids.length ||
            !ids.every(uid => eligible.includes(uid) && env.operatives.some(op =>
              op.id === uid && op.role === state.activeTurnRole && op.lane === "prisoner"))) {
          return { state, events, terminal: false, outcome: null };
        }
        const detected = env.operatives.some(op => op.role === state.activeTurnRole && op.lane === "mission_stack" && op.detected);
        const continuation = state.pendingEffectChoice?.stage === "outcome" ? state.pendingEffectChoice : null;
        const area = { ...env, missionGroups: continuation ? env.missionGroups :
          env.missionGroups.filter(g => g.id !== context["groupId"]),
          operatives: env.operatives.map(op => ids.includes(op.id)
            ? { ...op, lane: "mission_stack" as const, guardedById: null, detected } : op) };
        events.push({ kind: "prisoners.freed", data: { environId: env.id, operativeIds: ids } });
        const resumed = step<S>({ ...state, ...clearDecisionMetadata(state), optionContext: continuation ? context : null,
          environs: { ...state.environs, [env.id]: area } }, { type: "missions.drawOrStop",
          data: { decision: "letters", environId: env.id, remainingGroupIds: context["remainingGroupIds"] ?? [] } }, chance);
        return { ...resumed, events: [...events, ...resumed.events] };
      }
      if (!env || typeof id !== "string" || !Array.isArray(eligible) || !eligible.includes(id) ||
          !state.units[id] || state.units[id]?.role === state.activeTurnRole) {
        return { state, events, terminal: false, outcome: null };
      }
      const groupId = context?.["groupId"];
      const removed = step<S>({ ...state, optionContext: null, environs: { ...state.environs,
        [env.id]: { ...env, missionGroups: env.missionGroups.filter(g => g.id !== groupId) } } },
        { type: "loss.allocate", data: { unitIds: [id] } }, chance);
      if (removed.terminal) return removed;
      const continuation = state.pendingEffectChoice;
      if (continuation && continuation.stage !== "outcome") {
        events.push(...removed.events);
        return resumeEffects(removed.state, env.id, continuation, continuation.remaining);
      }
      const resumed = step<S>(removed.state, { type: "missions.drawOrStop", data: {
        environId: env.id, decision: "letters",
        remainingGroupIds: context?.["remainingGroupIds"] ?? (groupId ? [] : undefined),
      } }, chance);
      return { ...resumed, events: [...removed.events, ...resumed.events] };
    }
    case "event.chooseOption":
    case "missions.bonusOrder":
    case "missions.bankOrContinue":
    case "missions.drawOrStop": {
      const rescued = action.type === "missions.drawOrStop" && state.optionContext?.["targetKind"] === "prisoner" &&
        state.pendingEffectChoice?.stage === "outcome";
      const option = action.type === "event.chooseOption" || rescued ? state.optionContext : null;
      const selected = data["optionId"];
      if (action.type === "event.chooseOption" && (!option || typeof selected !== "string" ||
          !Array.isArray(option["options"]) || !option["options"].includes(selected))) {
        return { state, events, terminal: false, outcome: null };
      }
      const continuation = option && state.pendingEffectChoice;
      const picked = continuation?.choices.find(o => o.id === selected);
      if (continuation && picked && continuation.stage !== "outcome") {
        return resumeEffects(state, String(option?.["environId"]), continuation, [...picked.effects, ...continuation.remaining]);
      }
      const selectedGroup = option?.["groupId"];
      const remainingIds = option?.["remainingGroupIds"] ?? data["remainingGroupIds"];
      if (option) {
        const env = state.environs[String(option["environId"])];
        if (!env) return { state, events, terminal: false, outcome: null };
        // Completed groups are omitted from the live board projection.
        if (typeof selectedGroup === "string" && !env.missionGroups.some(g => g.id === selectedGroup) &&
            typeof option["missionCode"] === "string" && Array.isArray(option["memberIds"])) {
          const group = { id: selectedGroup, environId: env.id, missionCode: option["missionCode"],
            role: state.activeTurnRole, accumulatedLetters: Number(option["accumulatedLetters"]),
            memberIds: option["memberIds"], isCamp: !!option["isCamp"], aborted: false };
          state = { ...state, environs: { ...state.environs,
            [env.id]: { ...env, missionGroups: [group, ...env.missionGroups] } } };
        }
        if (!rescued) state = { ...state, optionContext: { ...option, selected } };
      }
      const bonus = action.type === "missions.bonusOrder";
      const banking = action.type === "missions.bankOrContinue";
      const groupId = banking ? state.pendingBankGroupIds?.[0] ?? data["groupId"] ??
        Object.values(state.environs).flatMap(env => env.missionGroups).find(group => {
          const def = state.missionDefsByKey?.[group.role + ":" + group.missionCode];
          return group.role === state.activeTurnRole && !group.aborted &&
            def?.multiLetterBehavior === "bank_or_continue" &&
            group.accumulatedLetters >= def.minLetters && group.accumulatedLetters < def.maxLetters;
        })?.id : undefined;
      if ((banking && !groupId) || (!banking && !option && state.pendingBankGroupIds?.length)) {
        return { state, events, terminal: false, outcome: null };
      }
      const pending = banking ? (state.pendingBankGroupIds ?? []).slice(1) : option ? [...(state.pendingBankGroupIds ?? [])] : [];
      const decision = option ? (selectedGroup ? "letters" : "event") : bonus ? "bonus" : typeof data["decision"] === "string" ? data["decision"] : "stop";
      const bonusEnv = bonus ? state.bonusOrderContext?.["environId"] : undefined;
      const targetEnvironId = typeof option?.["environId"] === "string" ? option["environId"] : typeof bonusEnv === "string" ? bonusEnv :
        typeof data["environId"] === "string" ? data["environId"] : state.missionDraw?.environId ??
        Object.values(state.environs).find(env =>
          env.missionGroups.some(g => g.role === state.activeTurnRole && !g.aborted &&
            (groupId === undefined || groupId === g.id)))?.id;
      const current = targetEnvironId ? state.environs[targetEnvironId] : undefined;
      const progress = state.missionDraw?.environId === targetEnvironId ? state.missionDraw : null;
      const drawLimit = progress?.drawLimit ?? current?.size ?? 1;
      const drawCount = progress?.drawCount ?? 0;
      if (decision === "draw" && (!current || drawCount >= drawLimit ||
          (state.missionDraw && !progress) ||
          !current.missionGroups.some(g => g.role === state.activeTurnRole && !g.aborted))) {
        return { state, events, terminal: false, outcome: null };
      }
      if (decision === "stop") {
        // Resolve earned results through the same completion path as end-of-limit
        // cleanup, without reserving any bonus cards.
        if (current?.missionGroups.some(g => {
          const def = state.missionDefsByKey?.[g.role + ":" + g.missionCode];
          return g.role === state.activeTurnRole && !g.aborted && def && g.accumulatedLetters >= def.minLetters;
        })) {
          return step(state, { type: "missions.bonusOrder", data: { environId: current.id, groupIds: [] } }, chance);
        }
        if (current) {
          for (const original of current.missionGroups) {
            const env = state.environs[current.id]!;
            const group = env.missionGroups.find(g => g.id === original.id);
            if (!group || group.aborted || group.role !== state.activeTurnRole) continue;
            const def = state.missionDefsByKey?.[group.role + ":" + group.missionCode];
            if (def?.onFailureEffects?.length && group.accumulatedLetters < def.minLetters) {
              state = applyMissionEffects(state, env, group, def.onFailureEffects, chance, events, step);
              const updated = state.environs[env.id]!;
              state = { ...state, environs: { ...state.environs, [env.id]: { ...updated,
                missionGroups: updated.missionGroups.map(g => g.id === group.id ? { ...g, aborted: true } : g) } } };
              if (state.pendingEffectChoice) return { state: { ...state, obsSeq: state.obsSeq + 1 },
                events, terminal: false, outcome: null };
            }
          }
        }
        const nextEnvirons = { ...state.environs };
        const env = targetEnvironId && nextEnvirons[targetEnvironId];
        if (env) {
          nextEnvirons[env.id] = {
            ...env, missionGroups: env.missionGroups.filter(g => g.role !== state.activeTurnRole),
          };
        }
        // Sample the shuffle lazily, one uniform choice per draw. Enumerating
        // a full permutation at cleanup would create factorially many branches.
        const nextDeck = state.deck === null ? null : {
          drawPile: [...state.deck.drawPile, ...state.deck.outsideDrawPile],
          outsideDrawPile: [],
          shuffled: true,
          discardPileCount: 0,
          resolvingCount: 0,
          reservedBonusCount: 0,
        };
        events.push({ kind: "missions.stopped", data: { role: state.activeTurnRole, environId: targetEnvironId } });
        if (Object.values(nextEnvirons).some(e =>
          e.missionGroups.some(g => g.role === state.activeTurnRole && !g.aborted))) {
          // Free or reassign prisoners whose guard was lost in this environ before the next one starts.
          const stabilized = reconcileCustody({ ...state, ...clearDecisionMetadata(state), missionDraw: null,
            missionEventHistory: [], deck: nextDeck, environs: nextEnvirons, obsSeq: state.obsSeq + 1 } as S, events);
          const outcome = evaluateForwardModelInstantVictory(stabilized, "active_turn");
          if (outcome) {
            events.push({ kind: "game.ended", data: { reason: outcome.reason, winner: outcome.winner } });
            return { state: { ...stabilized, ...clearDecisionMetadata(stabilized), prisonerContext: null,
              phase: "game_over", terminalOutcome: outcome, waitingOn: [] }, events, terminal: true, outcome };
          }
          return { state: stabilized, events, terminal: false, outcome: null };
        }
        const cleanedState = {
          ...state,
          missionDraw: null, missionEventHistory: [],
          environs: nextEnvirons ?? state.environs,
          deck: nextDeck,
        } as S;
        const advanced = advancePhaseStep(cleanedState, chance, events);
        return advanced.terminal || advanced.state.hasActiveDecision ? advanced
          : { ...advanced, state: reconcileCustody(advanced.state, events) };
      }

      let nextDeck = state.deck;
      if (decision === "resume" && nextDeck?.resolvingCount && nextDeck.outsideDrawPile[0] === state.pendingMissionCard) {
        nextDeck = { ...nextDeck, resolvingCount: nextDeck.resolvingCount - 1,
          discardPileCount: nextDeck.discardPileCount + 1,
          outsideDrawPile: [...nextDeck.outsideDrawPile.slice(1), ...nextDeck.outsideDrawPile.slice(0, 1)] };
      }
      const takeCard = (batch?: string[]): string | undefined => {
        if (!nextDeck) return "draw_" + chance.resolve(makeDieRollNode("mission_draw_card", 6));
        if (!nextDeck.drawPile.length && nextDeck.discardPileCount > 0) {
          const held = nextDeck.resolvingCount + nextDeck.reservedBonusCount;
          nextDeck = { ...nextDeck, shuffled: true, discardPileCount: 0,
            drawPile: nextDeck.outsideDrawPile.slice(held),
            outsideDrawPile: nextDeck.outsideDrawPile.slice(0, held) };
        }
        const pile = nextDeck.drawPile;
        if (!pile.length) return undefined;
        const index = nextDeck.shuffled && pile.length > 1
          ? chance.resolve(makeDieRollNode("mission_shuffled_card", pile.length)) - 1 : 0;
        const id = pile[index]!;
        nextDeck = {
          ...nextDeck, drawPile: [...pile.slice(0, index), ...pile.slice(index + 1)],
          outsideDrawPile: batch ? nextDeck.outsideDrawPile : [...nextDeck.outsideDrawPile, id],
          discardPileCount: nextDeck.discardPileCount + Number(!batch),
        };
        batch?.push(id);
        return id;
      };
      const drawnCardId = decision === "draw" ? takeCard() : state.pendingMissionCard ?? undefined;
      const drawnPlanetLoyalty = decision === "draw" && current
        ? state.planets[current.planetId]?.loyalty : progress?.drawnPlanetLoyalty;
      const missionDraw = targetEnvironId ? { environId: targetEnvironId, drawLimit,
        ...(drawnPlanetLoyalty !== undefined && { drawnPlanetLoyalty }),
        drawCount: decision === "draw" ? (drawnCardId === undefined ? drawLimit : drawCount + 1) : drawCount,
      } : null;
      if (decision === "event" || decision === "letters") state = { ...state, pendingMissionCard: null };
      if (drawnCardId && current && (decision === "draw" || decision === "event")) {
        const card = state.cardEvents?.find(c => c.id === drawnCardId);
        const event = card?.[current.actionSection ?? "urban"].event;
        if (event) {
          state = resolveCardEvent(state, current, drawnCardId, event, chance, events, step, decision === "draw");
          if (decision === "draw" && state.activeDecisionKind === "item.respond" && nextDeck &&
              state.itemResponseContext?.["trigger"] === "on_action_card_drawn") {
            // Keep the card out of the discard pile until the response resumes it.
            nextDeck = { ...nextDeck, resolvingCount: nextDeck.resolvingCount + 1,
              discardPileCount: nextDeck.discardPileCount - 1,
              outsideDrawPile: [drawnCardId, ...nextDeck.outsideDrawPile.slice(0, -1)] };
          }
          if (option && !state.pendingEffectChoice) state = { ...state, optionContext: null };
          if (state.pendingMissionCard) {
            return { state: { ...state, deck: nextDeck, missionDraw,
              obsSeq: state.obsSeq + 1 }, events, terminal: false, outcome: null };
          }
        }
      }
      if (decision === "resume" && current) {
        const groups = current.missionGroups.map(g => {
          if (g.isCamp || g.role !== state.activeTurnRole) return g;
          const memberIds = g.memberIds.filter(id => current.operatives.some(o => o.id === id && o.lane === "mission_stack"));
          return { ...g, memberIds, aborted: g.aborted || !memberIds.length };
        });
        state = { ...state, pendingMissionCard: null, environs: { ...state.environs,
          [current.id]: { ...current, missionGroups: groups } } };
      }
      let nextPlanets: Record<PlanetId, RulesState["planets"][PlanetId]> | null = null;
      const bonusCount = (group: RulesEnvironState["missionGroups"][number], activate = false) => {
        const formula = state.missionDefsByKey?.[group.role + ":" + group.missionCode]?.bonusDrawFormula;
        if (!current || !formula || group.isCamp || state.missionEventHistory?.includes("block_bonus_draws")) return 0;
        let extra = 0;
        const statsDelta: Record<string, number> = {};
        for (const id of new Set(group.declaredPossessionIds ?? [])) {
          const area = (nextEnvirons ?? state.environs)[current.id]!;
          const owner = area.operatives.find(op => group.memberIds.includes(op.id) && op.ownedPossessionIds?.includes(id));
          if (!owner) continue;
          const item = state.possessions?.find(p => p.id === id);
          for (const mode of item?.modes ?? []) {
            if (mode.trigger !== "on_declare_mission" && mode.trigger !== "passive") continue;
            if (mode.when?.kind === "mission_code_in" && !mode.when.codes.includes(group.missionCode)) continue;
            for (const effect of mode.effects) {
              if (effect.kind === "modify_bonus_draws") extra += effect.delta;
              if (effect.kind !== "modify_stat" || (effect.missionCodeFilter &&
                  !effect.missionCodeFilter.includes(group.missionCode))) continue;
              if (effect.stat === "mission_bonus_draws") extra += effect.delta;
              else statsDelta[effect.stat] = (statsDelta[effect.stat] ?? 0) + effect.delta;
            }
            if (!activate || mode.trigger !== "on_declare_mission") continue;
            const durability = mode.durability;
            let spent = durability.kind === "single_use";
            if (durability.kind === "breakdown" && durability.rollCadence === "per_use") {
              const roll = chance.resolve(makeDieRollNode("mission_breakdown_" + id, 6));
              const brokeDown = durability.failOn.includes(roll);
              spent = brokeDown && durability.returnToDeck;
              events.push({ kind: "possession.breakdown_roll", data: { possessionId: id, modeId: mode.id, roll, brokeDown } });
            }
            if (spent) {
              if (durability.kind === "single_use" && !durability.returnToDeck) state = { ...state,
                unavailablePossessionIds: [...(state.unavailablePossessionIds ?? []), id] };
              const ownedPossessionIds = owner.ownedPossessionIds!.filter(pid => pid !== id);
              nextEnvirons ??= { ...state.environs };
              nextEnvirons[current.id] = { ...area, operatives: area.operatives.map(op => op !== owner ? op :
                { ...op, ownedPossessionIds, possessionCount: ownedPossessionIds.length }) };
            }
          }
        }
        return evaluateBonusDrawFormula(formula, {
          extraBonusDraws: extra + (group.bonusDrawDelta ?? 0) +
            (state.missionEventHistory?.filter(flag => flag === "grant_extra_bonus_draw").length ?? 0),
          role: group.role, isCamp: false, groupSize: group.memberIds.length,
          loyalty: ((nextPlanets ?? state.planets)[current.planetId]?.loyalty ?? 0) as LoyaltyLevel,
          coupRating: current.coupRating ?? null,
          maxGroupStat: stat => Math.max(0, ...group.memberIds.map(id => {
            const stats = state.operativeStatsById?.[id];
            if (stat === "navigation") return state.pilotNavigationById[id] ?? 0;
            if (stat === "combat") return (stats?.combat ?? 0) - (current.operatives.find(o => o.id === id)?.wounds ?? 0);
            if (stat === "intelligence" || stat === "leadership" || stat === "endurance" || stat === "diplomacy") {
              return stats?.[stat] ?? 0;
            }
            return 0;
          }).map(value => value + (statsDelta[stat] ?? 0))),
        });
      };
      const ordered = new Map<string, number>();
      if (bonus && Array.isArray(data["groupIds"])) {
        for (const id of data["groupIds"]) if (typeof id === "string" && !ordered.has(id)) ordered.set(id, ordered.size);
      }
      let nextEnvirons: Record<EnvironId, RulesEnvironState> | null = null;
      let nextUnits: Record<UnitId, RulesUnitState> | null = null;
      let nextIntelObjective = state.intelObjective;
      let spawn: RulesState["rebellion"] = null;
      let reserves = state.reserveOperatives;
      const rewards: { environId: string; possessionId: string; eligibleOperativeIds: string[] }[] = [];
      let eliminated = state.eliminatedOperativesByRole;
      const completedGroupIds: string[] = [];
      let intelResponse = state.pendingIntelResponse;

      // 5069412719: Match mission progress strictly against the drawn card's section letters
      // and apply only the mission's configured outcome effects on completion.
      const cardSections = drawnCardId === undefined ? undefined : state.actionCardLettersById?.[drawnCardId];

      for (const [eid, env] of Object.entries(state.environs)) {
        if (targetEnvironId !== undefined && eid !== targetEnvironId) continue;
        if (!env.missionGroups.some((g) => g.role === state.activeTurnRole)) continue;

        const sectionKey = env.actionSection ?? "urban";
        const sectionLetters = cardSections?.[sectionKey];
        const hasCatalogCards = state.actionCardLettersById !== undefined;

        let envGroupsChanged = false;
        const remainingGroups: RulesEnvironState["missionGroups"][number][] = [];

        // Resolve each bonus batch before computing the next group's profile.
        const rank = (id: string) => ordered.get(id) ?? ordered.size;
        const groups = bonus ? [...env.missionGroups].sort((a, b) => rank(a.id) - rank(b.id)) : env.missionGroups;
        for (const grp of groups) {
          if (grp.role !== state.activeTurnRole || grp.aborted ||
            (banking && (decision !== "bank" || grp.id !== groupId))) {
            remainingGroups.push(grp);
            continue;
          }
          const choosing = grp.id === selectedGroup;
          const matchesCard = selectedGroup || Array.isArray(remainingIds) ? choosing || (Array.isArray(remainingIds) && remainingIds.includes(grp.id))
            : hasCatalogCards
            ? sectionLetters !== undefined && sectionLetters.includes(grp.missionCode)
            : true;
          if (!bonus && !banking && !matchesCard) {
            remainingGroups.push(grp);
            continue;
          }

          envGroupsChanged = true;
          let hits = bonus || banking || choosing ? 0 : 1;
          if (bonus && ordered.has(grp.id)) {
            const count = bonusCount(grp, true);
            const batch: string[] = [];
            for (let i = 0; i < count; i++) {
              const card = takeCard(batch);
              if (card === undefined) break;
              if (state.actionCardLettersById?.[card]?.[sectionKey]?.includes(grp.missionCode)) hits++;
            }
            if (nextDeck && batch.length) nextDeck = { ...nextDeck,
              outsideDrawPile: [...nextDeck.outsideDrawPile, ...batch],
              discardPileCount: nextDeck.discardPileCount + batch.length };
          }
          const loyalty = (nextPlanets ?? state.planets)[env.planetId]?.loyalty;
          // RUL-13 applies when letters are earned, including reserved bonus draws.
          const drawnLoyalty = bonus ? loyalty : drawnPlanetLoyalty ?? loyalty;
          const ignored = hits > 0 && grp.role === "insurgent" && grp.missionCode === "R" &&
            (loyalty !== -2 || (drawnLoyalty !== -2 && !allowsSameCardRebellion(state.ruleset ?? DEFAULT_STAR_SYSTEM_RULESET_CONFIG)));
          if (ignored) events.push({ kind: "mission.letter_ignored_loyalty",
            data: { groupId: grp.id, missionCode: grp.missionCode, loyalty: drawnLoyalty } });
          const nextLetters = grp.accumulatedLetters + (ignored ? 0 : hits);
          const mDef = state.missionDefsByKey?.[`${grp.role}:${grp.missionCode}`];
          const minLetters = mDef?.minLetters ?? 3;
          const maxLetters = mDef?.maxLetters ?? minLetters;
          const needsChoice = !choosing && !bonus && !banking && mDef?.multiLetterBehavior === "bank_or_continue" &&
            nextLetters >= minLetters && nextLetters < maxLetters;
          if (needsChoice) pending.push(grp.id);
          const completed = !needsChoice && nextLetters >= minLetters;

          if (!completed) {
            remainingGroups.push({ ...grp, accumulatedLetters: nextLetters });
            continue;
          }

          if (grp.role === "hegemony" && grp.missionCode === "I" && !choosing &&
              data["respondedGroupId"] !== grp.id && env.operatives.some(op => op.role === "insurgent" &&
                !op.disabledThisPhase && (op.lane === "mission_stack" || op.lane === "military_stack"))) {
            intelResponse = { environId: eid, groupId: grp.id, bonus };
            remainingGroups.push({ ...grp, accumulatedLetters: nextLetters });
            continue;
          }
          completedGroupIds.push(grp.id);
          const outcomeKey = String(Math.min(nextLetters, maxLetters));
          const configuredEffects =
            mDef?.outcomesByLetterCount[outcomeKey] ??
            mDef?.outcomesByLetterCount[String(minLetters)] ??
            [];

          const queue = choosing && continuation && (picked || rescued)
            ? [...(picked?.effects ?? []), ...continuation.remaining] : [...configuredEffects];
          while (queue.length) {
            const effect = queue.shift()!;
            const planet = (nextPlanets ?? state.planets)[env.planetId];
            const enemies = Object.values(nextUnits ?? state.units).filter(u => u.role !== grp.role &&
              u.environId === eid);
            if (effect.kind === "establish_camp") {
              nextEnvirons ??= { ...state.environs };
              const usableTurn = state.turn + 1;
              nextEnvirons[eid] = { ...nextEnvirons[eid]!, hasInsurgentCamp: true, campUsableTurn: usableTurn };
              events.push({ kind: "environ.camp_established", data: { environId: eid, usableTurn } });
            } else if (effect.kind === "choose_one" || effect.kind === "subvert_enemy_units") {
              const removals = effect.kind === "subvert_enemy_units"
                ? subversionChoices(effect, enemies, state.unitTemplates) : null;
              const feasible = effect.kind === "subvert_enemy_units"
                ? [...removals!.keys()].map(id => ({ id, effects: [effect] }))
                : effect.options.filter(o => {
                  const condition = o.feasibleWhen;
                  if (!condition) return true;
                  if (condition.kind === "base_state") {
                    return planet?.actualController === (condition.owner === "actor" ? grp.role :
                      grp.role === "insurgent" ? "hegemony" : "insurgent") &&
                      planet.pdbStatus === condition.status && planet.pdbLevel >= (condition.minLevel ?? 0);
                  }
                  if (condition.kind === "enemy_present_in_environ") {
                    return enemies.some(u => o.effects.every(e => e.kind !== "eliminate_enemy_units" ||
                      !e.staticMilitiaOnly || (!u.mobile && u.environCombat === 1)));
                  }
                  return false;
                });
              if (effect.chooser !== "random" && feasible.length > 1 &&
                  !(choosing && (!continuation || effect.kind === "subvert_enemy_units") && feasible.some(o => o.id === selected))) {
                const rest = groups.slice(groups.indexOf(grp) + 1);
                const area = (nextEnvirons ?? state.environs)[eid]!;
                const owner = effect.chooser === "non_phasing"
                  ? (grp.role === "insurgent" ? "hegemony" : "insurgent") : grp.role;
                return { state: { ...state, deck: nextDeck, missionDraw, obsSeq: state.obsSeq + 1,
                  planets: nextPlanets ?? state.planets, units: nextUnits ?? state.units,
                  environs: { ...(nextEnvirons ?? state.environs), [eid]: { ...area,
                    missionGroups: [...remainingGroups, { ...grp, accumulatedLetters: nextLetters }, ...rest] } },
                  hasActiveDecision: true, activeDecisionKind: "event.chooseOption", activeDecisionOwnerRole: owner,
                  activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1,
                  pendingBankGroupIds: pending, pendingIntelResponse: intelResponse,
                  pendingEffectChoice: { stage: "outcome", groupId: grp.id, choices: feasible, remaining: queue },
                  optionContext: { environId: eid, groupId: grp.id, options: feasible.map(o => o.id),
                    remainingGroupIds: rest.filter(g => !banking && !bonus && (Array.isArray(remainingIds)
                      ? remainingIds.includes(g.id) : !hasCatalogCards || sectionLetters?.includes(g.missionCode))).map(g => g.id) },
                }, events, terminal: false, outcome: null };
              }
              const option = effect.chooser === "random" && feasible.length > 1
                ? feasible[chance.resolve(makeDieRollNode("mission_choice_" + grp.id, feasible.length)) - 1]
                : (choosing ? feasible.find(o => o.id === selected) : undefined) ?? feasible[0];
              if (!option) continue;
              if (effect.kind === "choose_one") {
                queue.unshift(...option.effects);
                continue;
              }
              const victims = removals!.get(option.id)!;
              nextUnits ??= { ...state.units };
              nextEnvirons ??= { ...state.environs };
              const area = nextEnvirons[eid]!;
              for (const victim of victims) delete nextUnits[victim.id];
              const unitIds = area.unitIds.filter(id => !victims.some(u => u.id === id));
              const tpl = state.unitTemplates?.find(t => t.role === grp.role && t.category === effect.spawnUnitCategory &&
                (!t.environAffinity || t.environAffinity === area.environType));
              let spawnedUnitId: UnitId | null = null;
              let spawnedStatus = "on_map";
              if (tpl) {
                spawnedUnitId = "subvert_" + state.obsSeq + "_" + events.length;
                const unit: RulesUnitState = { id: spawnedUnitId, role: grp.role, templateId: tpl.id,
                  environId: eid, environCombat: tpl.environCombat, mobile: tpl.mobile, revealed: true,
                  ...(tpl.environAffinity && { environAffinity: tpl.environAffinity }) };
                if (unitIds.filter(id => nextUnits![id]?.role === grp.role).length >= (area.size ?? Infinity)) {
                  spawnedStatus = "withheld";
                  state = { ...state, withheldRebels: [...(state.withheldRebels ?? []), unit] };
                } else {
                  nextUnits[unit.id] = unit;
                  unitIds.push(unit.id);
                }
              }
              nextEnvirons[eid] = { ...area, unitIds };
              events.push({ kind: "units.subverted", data: { environId: eid, spawnedUnitId, spawnedStatus,
                removedUnits: victims.map(u => ({ unitId: u.id, templateId: u.templateId })) } });
            } else if (effect.kind === "acquire_possession") {
              const defs = state.possessions ?? [];
              const profile = state.possessionClassification ?? "faq";
              const used = new Set([...(state.unavailablePossessionIds ?? []), ...rewards.map(r => r.possessionId),
                ...Object.values(nextEnvirons ?? state.environs).flatMap(e =>
                  e.operatives.flatMap(o => o.ownedPossessionIds ?? []))]);
              const pool = defs.filter(p => !used.has(p.id)).sort((a,b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
              for (let i = 0; i < effect.count && pool.length; i++) {
                const index = pool.length === 1 ? 0 : chance.resolve(makeDieRollNode("possession_" + grp.id + "_" + i, pool.length)) - 1;
                const picked = pool.splice(index, 1)[0]!;
                const cls = picked.classificationByProfile[profile];
                const area = (nextEnvirons ?? state.environs)[eid]!;
                const eligible = grp.memberIds.filter(id => {
                  const op = area.operatives.find(o => o.id === id);
                  if (!op || (op.lane !== "mission_stack" && op.lane !== "military_stack")) return false;
                  return cls.maxPerOperative === null || (op.ownedPossessionIds ?? []).filter(pid =>
                    defs.find(d => d.id === pid)?.classificationByProfile[profile].kind === cls.kind
                  ).length < cls.maxPerOperative;
                });
                if (!eligible.length) continue;
                if (eligible.length > 1 && effect.count === 1) {
                  rewards.push({ environId: eid, possessionId: picked.id, eligibleOperativeIds: eligible.sort() });
                  continue;
                }
                nextEnvirons ??= { ...state.environs };
                nextEnvirons[eid] = grantPossession(area, eligible[0]!, picked.id);
                events.push({ kind: "possession.acquired", data: { operativeId: eligible[0], possessionId: picked.id } });
              }
            } else if (effect.kind === "free_prisoners") {
              const area = (nextEnvirons ?? state.environs)[eid]!;
              const operativeIds = area.operatives.filter(op => op.role === grp.role && op.lane === "prisoner")
                .map(op => op.id).sort();
              if (effect.maxCount <= 0) continue;
              if (operativeIds.length > effect.maxCount) {
                const rest = groups.slice(groups.indexOf(grp) + 1);
                return { state: { ...state, deck: nextDeck, missionDraw, obsSeq: state.obsSeq + 1,
                  planets: nextPlanets ?? state.planets, units: nextUnits ?? state.units,
                  environs: { ...(nextEnvirons ?? state.environs), [eid]: { ...area,
                    missionGroups: [...remainingGroups, { ...grp, accumulatedLetters: nextLetters }, ...rest] } },
                  hasActiveDecision: true, activeDecisionKind: "missions.chooseTarget", activeDecisionOwnerRole: grp.role,
                  activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1,
                  pendingBankGroupIds: pending, pendingIntelResponse: intelResponse,
                  pendingEffectChoice: { stage: "outcome", groupId: grp.id, choices: [], remaining: queue },
                  optionContext: { environId: eid, groupId: grp.id, targetKind: "prisoner",
                    requiredCount: effect.maxCount, eligibleTargetIds: operativeIds,
                    remainingGroupIds: rest.filter(g => !banking && !bonus && (Array.isArray(remainingIds)
                      ? remainingIds.includes(g.id) : !hasCatalogCards || sectionLetters?.includes(g.missionCode))).map(g => g.id) },
                }, events, terminal: false, outcome: null };
              }
              if (!operativeIds.length) continue;
              const detected = area.operatives.some(op => op.role === grp.role && op.lane === "mission_stack" && op.detected);
              nextEnvirons ??= { ...state.environs };
              nextEnvirons[eid] = { ...area, operatives: area.operatives.map(op => operativeIds.includes(op.id)
                ? { ...op, lane: "mission_stack", guardedById: null, detected } : op) };
              events.push({ kind: "prisoners.freed", data: { environId: eid, operativeIds } });
            } else if (effect.kind === "recruit_operative") {
              const pool = (reserves ?? []).filter(op => op.role === grp.role);
              for (let i = 0; i < effect.count && pool.length; i++) {
                const index = pool.length === 1 ? 0 : chance.resolve(makeDieRollNode("recruit_" + grp.id + "_" + i, pool.length)) - 1;
                const picked = pool.splice(index, 1)[0]!;
                reserves = reserves!.filter(op => op.id !== picked.id);
                nextEnvirons ??= { ...state.environs };
                const origin = nextEnvirons[eid]!;
                const signature = picked.signatureTransportId;
                const transportId = signature && state.transports?.some(t => t.id === signature) &&
                  !Object.values(nextEnvirons).some(e => e.operatives.some(op => op.transportId === signature))
                  ? signature : null;
                const detected = origin.operatives.some(op => op.role === grp.role && op.lane === "mission_stack" && op.detected);
                nextEnvirons[eid] = { ...origin, operatives: [...origin.operatives, {
                  id: picked.id, role: grp.role, environId: eid, lane: "mission_stack", wounds: 0, detected,
                  actedThisTurn: false, disabledThisPhase: false, ownedPossessionIds: [], possessionCount: 0,
                  transportId, guardedById: null,
                }] };
                events.push({ kind: "operative.recruited", data: { operativeId: picked.id, environId: eid, signatureTransportId: transportId } });
              }
            } else if (effect.kind === "kill_operatives") {
              const origin = (nextEnvirons ?? state.environs)[eid]!;
              const targets = effect.scope === "designated_target" ? [grp.targetOperativeId] : grp.memberIds;
              const victims = origin.operatives.filter(op => targets.includes(op.id))
                .slice(0, effect.count === "all" ? undefined : effect.count);
              if (!victims.length) continue;
              const counts = { ...(eliminated ?? { insurgent: 0, hegemony: 0 }) };
              for (const victim of victims) counts[victim.role]++;
              eliminated = counts;
              nextEnvirons ??= { ...state.environs };
              const result = removeMissionFatalities({ ...state, units: nextUnits ?? state.units },
                origin, new Set(victims.map(op => op.id)));
              state = result.state;
              nextEnvirons[eid] = { ...origin, operatives: result.operatives };
            } else if (effect.kind === "eliminate_enemy_units") {
              const candidates = effect.targetScope === "environ" ? enemies :
                Object.values(nextUnits ?? state.units).filter(u => u.role !== grp.role &&
                  state.environs[u.environId]?.planetId === env.planetId);
              for (const unit of candidates.filter(u => !effect.staticMilitiaOnly ||
                (!u.mobile && u.environCombat === 1)).slice(0, effect.maxUnits)) {
                nextUnits ??= { ...state.units };
                delete nextUnits[unit.id];
                nextEnvirons ??= { ...state.environs };
                const origin = nextEnvirons[unit.environId]!;
                nextEnvirons[unit.environId] = { ...origin, unitIds: origin.unitIds.filter(id => id !== unit.id) };
              }
            } else if (effect.kind === "shift_loyalty" || effect.kind === "set_loyalty") {
              const curPlanets = nextPlanets ?? state.planets;
              const planet = curPlanets[env.planetId];
              if (planet !== undefined && planet.loyalty !== null) {
                if (isLoyaltyLocked(normalizePlanetControlState(planet.controlState))) continue;
                const nextLoyalty = effect.kind === "set_loyalty" ? effect.level :
                  shiftLoyaltyValue(planet.loyalty as LoyaltyLevel, effect.delta, effect.direction, grp.role);
                const coupMarker = planet.coupMarker || (effect.kind === "shift_loyalty" && effect.placeCoupMarker === true);
                if (nextLoyalty <= -1) {
                  nextEnvirons ??= { ...state.environs };
                  removePlanetCamps(nextEnvirons, planet.environIds);
                }
                if (nextLoyalty !== planet.loyalty || coupMarker !== planet.coupMarker) {
                  if (nextPlanets === null) nextPlanets = { ...state.planets };
                  nextPlanets[env.planetId] = { ...planet, loyalty: nextLoyalty, coupMarker };
                }
              }
            } else if (effect.kind === "start_rebellion") {
              const curPlanets = nextPlanets ?? state.planets;
              const planet = curPlanets[env.planetId];
              if (planet && (planet.controlState === "hegemony_controlled" || planet.controlState === "rebellion_stopped")) {
                const defs = state.encounterSystems?.flatMap(sys => sys.planets).find(p => p.id === planet.id)?.environs;
                nextEnvirons ??= { ...state.environs };
                const placements = [];
                for (const id of [...planet.environIds].sort()) {
                  const area = nextEnvirons[id];
                  if (!area) continue;
                  nextEnvirons[id] = { ...area, hasInsurgentCamp: false };
                  const rating = defs?.find(e => e.id === id)?.resourceRating ?? 0;
                  const multiplier = planet.controlState === "rebellion_stopped" ? Number(planet.popularSurgeEnvironId !== null)
                    : planet.popularSurgeEnvironId === id ? 2 : 1;
                  if (rating * multiplier > 0) placements.push({ environId: id, availableFp: rating * multiplier });
                }
                if (placements.length) spawn = { planetId: planet.id, placements, battles: [] };
                events.push({ kind: "rebellion.started", data: { planetId: planet.id, placements } });
                if (nextPlanets === null) nextPlanets = { ...state.planets };
                nextPlanets[env.planetId] = { ...planet, controlState: "rebellion" };
              }
            } else if (effect.kind === "stop_rebellion") {
              const curPlanets = nextPlanets ?? state.planets;
              const planet = curPlanets[env.planetId];
              if (planet && ["rebellion", "insurgent_controlled"].includes(normalizePlanetControlState(planet.controlState))) {
                if (nextPlanets === null) nextPlanets = { ...state.planets };
                nextPlanets[env.planetId] = { ...planet, controlState: "rebellion_stopped", loyalty: -2 };
              }
            } else if (effect.kind === "reveal_enemy_military") {
              const areas = effect.scope === "planet" ? planet?.environIds ?? [] : [eid];
              let unitCount = 0;
              for (const id of areas) {
                for (const uid of (nextEnvirons ?? state.environs)[id]?.unitIds ?? []) {
                  const unit = (nextUnits ?? state.units)[uid];
                  if (!unit || unit.role === grp.role) continue;
                  nextUnits ??= { ...state.units };
                  nextUnits[uid] = { ...unit, revealedThroughTurn: state.turn };
                  unitCount++;
                }
              }
              events.push({ kind: "military.revealed", data: { scope: effect.scope, planetId: env.planetId, unitCount } });
            } else if (effect.kind === "detect_operatives") {
              const areas = effect.scope === "enemy_on_planet" ? planet?.environIds ?? [] : [eid];
              const role = effect.scope === "mission_group" || effect.scope === "phasing_in_environ"
                ? grp.role : grp.role === "insurgent" ? "hegemony" : "insurgent";
              for (const id of areas) {
                const area = (nextEnvirons ?? state.environs)[id];
                if (!area) continue;
                const ops = area.operatives.map(op => op.role === role && op.lane === "mission_stack" &&
                  (effect.scope !== "mission_group" || grp.memberIds.includes(op.id)) ? { ...op, detected: true } : op);
                nextEnvirons ??= { ...state.environs };
                nextEnvirons[id] = { ...area, operatives: applyMissionStackContagion(ops, role) };
              }
            } else if (effect.kind === "set_intel_objective") {
              if (!nextIntelObjective[grp.role]) {
                nextIntelObjective = { ...nextIntelObjective, [grp.role]: true };
              }
            } else if (effect.kind === "set_pdb_status") {
              const curPlanets = nextPlanets ?? state.planets;
              const planet = curPlanets[env.planetId];
              if (planet !== undefined && planet.pdbStatus !== effect.status) {
                if (nextPlanets === null) nextPlanets = { ...state.planets };
                nextPlanets[env.planetId] = { ...planet, pdbStatus: effect.status };
              }
            } else if (effect.kind === "modify_pdb_level") {
              const curPlanets = nextPlanets ?? state.planets;
              const planet = curPlanets[env.planetId];
              if (planet !== undefined) {
                const nextLvl = Math.max(0, Math.min(2, planet.pdbLevel + effect.delta));
                if (nextLvl !== planet.pdbLevel) {
                  if (nextPlanets === null) nextPlanets = { ...state.planets };
                  nextPlanets[env.planetId] = { ...planet, pdbLevel: nextLvl };
                }
              }
            }
          }
        }

        if (envGroupsChanged) {
          if (nextEnvirons === null) nextEnvirons = { ...state.environs };
          nextEnvirons[eid] = { ...nextEnvirons[eid]!, missionGroups: remainingGroups };
        }
        break;
      }

      const nextState = {
        ...state,
        ...clearDecisionMetadata(state),
        obsSeq: state.obsSeq + 1,
        deck: nextDeck,
        environs: nextEnvirons ?? state.environs,
        planets: !spawn && (nextPlanets || nextUnits) && current
          ? recomputePlanetsControl(state, nextPlanets ?? state.planets, nextEnvirons ?? state.environs,
            nextUnits ?? state.units, [current.planetId])
          : nextPlanets ?? state.planets,
        units: nextUnits ?? state.units,
        intelObjective: nextIntelObjective,
        ...(reserves && { reserveOperatives: reserves }),
        ...(eliminated && { eliminatedOperativesByRole: eliminated }),
        missionDraw,
        ...(option && { optionContext: null, pendingEffectChoice: null }),
        ...(bonus && { bonusOrderContext: null }),
        pendingBankGroupIds: pending,
        ...(pending.length ? {
          hasActiveDecision: true, activeDecisionOwnerRole: state.activeTurnRole,
          activeDecisionKind: "missions.bankOrContinue", activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1,
        } : {}),
      } as S;
      if (banking) {
        events.push({ kind: "missions.bankOrContinue", data: { decision, groupId, completedGroupIds } });
      } else events.push({
        kind: bonus ? "missions.bonusResolved" : "missions.drawn",
        data: {
          cardId: drawnCardId,
          remainingDrawPile: nextDeck?.drawPile.length ?? 0,
          completedGroupIds,
        },
      });
      if (intelResponse && !rewards.length) {
        return { state: { ...nextState, hasActiveDecision: true, activeDecisionOwnerRole: "insurgent",
          activeDecisionKind: "item.respond", activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1,
          pendingIntelResponse: null, itemResponseContext: { ...intelResponse, trigger: "on_opponent_mission_success",
            triggerKey: "mission:hegemony_I", missionCode: "I" } }, events, terminal: false, outcome: null };
      }
      const remaining = missionDraw ? nextState.environs[missionDraw.environId]?.missionGroups
        .filter(g => g.role === state.activeTurnRole && !g.aborted) ?? [] : [];
      const finishedBonus = bonus || (banking && data["bonusResolved"] === true);
      const shouldCleanUp = missionDraw && (finishedBonus || !remaining.length || missionDraw.drawCount >= drawLimit);
      const bonusPending = !!shouldCleanUp && !finishedBonus && remaining.some(g => bonusCount(g) > 0);
      if (rewards.length) {
        return { state: { ...nextState, hasActiveDecision: true, activeDecisionOwnerRole: state.activeTurnRole,
          activeDecisionKind: "reward.assign", activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1,
          pendingIntelResponse: intelResponse, rewardContext: { ...rewards[0], remaining: rewards.slice(1), bonusPending,
            cleanup: !!shouldCleanUp, spawn } }, events, terminal: false, outcome: null };
      }
      if (spawn) {
        return continueRebellion<S>({ ...nextState, rebellion: { ...spawn,
          ...(shouldCleanUp && missionDraw && { cleanupEnvironId: missionDraw.environId, bonusPending }) } }, chance, events);
      }
      if (!pending.length && missionDraw && shouldCleanUp) {
        if (bonusPending) {
          return { state: { ...nextState, hasActiveDecision: true, activeDecisionOwnerRole: state.activeTurnRole,
            activeDecisionKind: "missions.bonusOrder", activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1,
          } as S, events, terminal: false, outcome: null };
        }
        // Continuing at the limit still earns the deferred result at the accumulated letter count.
        if (!bonus && remaining.some(g => {
          const def = state.missionDefsByKey?.[g.role + ":" + g.missionCode];
          return def && g.accumulatedLetters >= def.minLetters;
        })) {
          const deferred = step(nextState, { type: "missions.bonusOrder", data: { groupIds: [] } }, chance);
          return { ...deferred, events: [...events, ...deferred.events] };
        }
        const cleanup = step(nextState, { type: "missions.drawOrStop",
          data: { decision: "stop", environId: missionDraw.environId } }, chance);
        return { ...cleanup, events: [...events, ...cleanup.events] };
      }
      return { state: nextState, events, terminal: false, outcome: null };
    }

    case "loss.allocate":
    case "stack.overflow": {
      let requestedIds = Array.isArray(data["unitIds"])
        ? (data["unitIds"] as readonly UnitId[])
        : [];
      if (action.type === "stack.overflow" && state.lossContext) {
        const eligible = state.lossContext["eligibleUnitIds"];
        if (!Array.isArray(eligible) || requestedIds.length !== state.lossContext["maxFeasibleRemoval"] ||
            new Set(requestedIds).size !== requestedIds.length || requestedIds.some(id => !eligible.includes(id))) {
          return { state, events, terminal: false, outcome: null };
        }
      }
      if (action.type === "loss.allocate" && state.pendingCombatLosses) {
        const { selected, remaining } = state.pendingCombatLosses;
        const eligible = state.lossContext?.["eligibleUnitIds"];
        const strength = requestedIds.reduce((sum, id) => sum + (state.units[id]?.environCombat ?? 0), 0);
        if (!Array.isArray(eligible) || requestedIds.some(id => !eligible.includes(id)) ||
            new Set(requestedIds).size !== requestedIds.length || strength !== state.lossContext?.["maxFeasibleRemoval"]) {
          return { state, events, terminal: false, outcome: null };
        }
        requestedIds = [...selected, ...requestedIds];
        const [next, ...rest] = remaining;
        if (next) return { state: { ...state, obsSeq: state.obsSeq + 1,
          activeDecisionOrdinal: (state.activeDecisionOrdinal ?? 0) + 1, activeDecisionOwnerRole: next.role,
          lossContext: next.context, pendingCombatLosses: { selected: requestedIds, remaining: rest } },
          events, terminal: false, outcome: null };
        state = { ...state, pendingCombatLosses: null };
      }
      const removedIds: UnitId[] = [];
      const affectedPlanetIds: PlanetId[] = [];
      let nextUnits: Record<UnitId, RulesUnitState> | null = null;
      let nextEnvirons: Record<EnvironId, RulesEnvironState> | null = null;

      for (const uid of requestedIds) {
        const curUnits = nextUnits ?? state.units;
        const unit = curUnits[uid];
        if (unit === undefined) continue;
        if (nextUnits === null) nextUnits = { ...state.units };
        delete nextUnits[uid];
        removedIds.push(uid);

        const curEnvs = nextEnvirons ?? state.environs;
        const env = curEnvs[unit.environId];
        if (env !== undefined) {
          if (nextEnvirons === null) nextEnvirons = { ...state.environs };
          nextEnvirons[env.id] = {
            ...env,
            unitIds: env.unitIds.filter((id) => id !== uid),
          };
          affectedPlanetIds.push(env.planetId);
        }
      }

      const finalUnits = nextUnits ?? state.units;
      const finalEnvirons = nextEnvirons ?? state.environs;
      const finalPlanets =
        affectedPlanetIds.length > 0
          ? recomputePlanetsControl(state, state.planets, finalEnvirons, finalUnits, affectedPlanetIds)
          : state.planets;

      const nextState = {
        ...state,
        ...clearDecisionMetadata(state),
        obsSeq: state.obsSeq + 1,
        units: finalUnits,
        environs: finalEnvirons,
        planets: finalPlanets,
      } as S;
      events.push({
        kind: "losses.allocated",
        data: { kind: action.type, removedUnitIds: removedIds },
      });
      if (action.type === "stack.overflow" && state.lossContext?.["context"] === "stack_overflow" &&
          ["movement", "surface_movement_and_landings", "interplanetary_movement"].includes(state.phase)) {
        return advancePhaseStep<S>({ ...nextState, lossContext: null }, chance, events);
      }
      if (action.type === "loss.allocate" && (state.lossContext?.["context"] === "military_combat" ||
          state.phase === "military_combat" || state.phase === "environ_military_combat")) {
        const id = state.lossContext?.["environId"] ?? data["environId"] ?? state.units[removedIds[0]!]?.environId;
        const area = typeof id === "string" ? finalEnvirons[id] : undefined;
        if (area) {
          const next: S = { ...nextState, lossContext: null,
            resolvedCombatEnvironIds: state.rebellion?.inCombat ? state.resolvedCombatEnvironIds ?? []
              : [...new Set([...(state.resolvedCombatEnvironIds ?? []), area.id])] };
          return resumeBattle(next, area, state.activeDecisionOrdinal, chance, events);
        }
      }
      return { state: nextState, events, terminal: false, outcome: null };
    }

    case "concede": {
      const concedingRole = (data["role"] as Role | undefined) ?? state.activeTurnRole;
      const winner: Role = concedingRole === "insurgent" ? "hegemony" : "insurgent";
      const outcome: ObservedTerminalOutcome = {
        winner,
        reason: "concession",
        finalVp: { insurgent: 0, hegemony: 0 },
      };
      const nextState = {
        ...state,
        obsSeq: state.obsSeq + 1,
        phase: "game_over",
        waitingOn: [],
        hasActiveDecision: false,
        terminalOutcome: outcome,
      } as S;
      events.push({ kind: "game.conceded", data: { concedingRole, winner } });
      return { state: nextState, events, terminal: true, outcome };
    }

    case "advance_phase":
    case "pass":
    default: {
      return advancePhaseStep(state, chance, events);
    }
  }
}
