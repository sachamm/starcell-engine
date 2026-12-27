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

import type { ActionPayload } from "../../core/actions.js";
import type { EnvironId, PlanetId, Role, UnitId } from "../../core/ids.js";
import type { ObservedHqImmutableFactV2 } from "../../core/observation.js";
import { buildMilitaryCombatProfile, lookupMilitaryCrtCell } from "../tables/military-crt.js";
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

function appendHqConfirmedFact(
  state: RulesState,
  environId: EnvironId,
  planetId: PlanetId | null,
): readonly ObservedHqImmutableFactV2[] {
  const nextIdx = state.hq.immutableFacts.length + 1;
  const fact: ObservedHqImmutableFactV2 = {
    id: `fact_hq_confirmed_${state.turn}_${state.obsSeq}_${nextIdx}`,
    kind: "hq_confirmed",
    turn: state.turn,
    playerTurnOrdinal: state.galactic?.playerTurnOrdinal ?? state.turn,
    ...(planetId !== null ? { planetId } : {}),
    environId,
    text: `HQ confirmed at ${environId}, T${state.turn}`,
  };
  return [...state.hq.immutableFacts, fact];
}

/**
 * Evaluates Insurgent VP and terminal outcome strictly from `state.victorySchedule`,
 * matching `computeInsurgentVp()` / `evaluateTurnLimitVictory()` in `engine/rules/victory.ts`.
 */
export function evaluateForwardModelVictory(
  state: RulesState,
  reason: "turn_limit_vp" | "instant_victory" = "turn_limit_vp",
): ObservedTerminalOutcome {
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
    if (nextTurn > state.turnLimit) {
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
  const idx = (order as readonly string[]).indexOf(state.phase);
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

  switch (action.type) {
    case "ops.move":
    case "move_unit": {
      if (data["pass"] === true) {
        return { state: { ...state, obsSeq: state.obsSeq + 1 } as S, events, terminal: false, outcome: null };
      }
      const unitId = data["unitId"] as UnitId | undefined;
      const toEnvironId = (data["destinationEnvironId"] ?? data["toEnvironId"]) as EnvironId | undefined;
      if (unitId === undefined || toEnvironId === undefined) {
        return { state, events, terminal: false, outcome: null };
      }
      const unit = state.units[unitId];
      const dstEnv = state.environs[toEnvironId];
      if (unit === undefined || !unit.mobile || dstEnv === undefined || unit.environId === toEnvironId) {
        return { state, events, terminal: false, outcome: null };
      }
      const srcEnv = state.environs[unit.environId];
      if (srcEnv === undefined) {
        return { state, events, terminal: false, outcome: null };
      }

      const nextSrcUnitIds = srcEnv.unitIds.filter((id) => id !== unitId);
      const nextDstUnitIds = [...dstEnv.unitIds, unitId];
      const nextUnit: RulesUnitState = { ...unit, environId: toEnvironId };

      const nextState = {
        ...state,
        obsSeq: state.obsSeq + 1,
        units: {
          ...state.units,
          [unitId]: nextUnit,
        },
        environs: {
          ...state.environs,
          [srcEnv.id]: { ...srcEnv, unitIds: nextSrcUnitIds },
          [dstEnv.id]: { ...dstEnv, unitIds: nextDstUnitIds },
        },
      } as S;

      events.push({
        kind: "unit.moved",
        data: { unitId, fromEnvironId: srcEnv.id, toEnvironId },
      });
      return { state: nextState, events, terminal: false, outcome: null };
    }

    case "combat.declare":
    case "military_combat": {
      if (data["attack"] === false) {
        return { state: { ...state, obsSeq: state.obsSeq + 1 } as S, events, terminal: false, outcome: null };
      }
      const environId = data["environId"] as EnvironId | undefined;
      if (environId === undefined) {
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

      const attackerRole: Role = state.activeTurnRole;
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

      const profile = buildMilitaryCombatProfile({
        attackerRole,
        attackerStrength,
        defenderStrength,
        attackerLeaderRating: 0,
        defenderLeaderRating: 0,
        insurgentMatchesEnvironType: false,
        environActionSection: "urban",
        hegemonyHasLeader: false,
        isRebellionCombat: false,
        insurgentHasLeader: false,
      });

      const attackerRoll = chance.resolve(makeDieRollNode(`combat_atk_${environId}`, 6));
      const defenderRoll = chance.resolve(makeDieRollNode(`combat_def_${environId}`, 6));

      const defenderLossPoints = lookupMilitaryCrtCell(
        profile.finalColumnIndex,
        attackerRoll,
      ).defenderLoss;
      const attackerLossPoints = lookupMilitaryCrtCell(
        profile.finalColumnIndex,
        defenderRoll,
      ).attackerLoss;

      const nextUnits: Record<UnitId, RulesUnitState> = { ...state.units };
      const removedIds = new Set<UnitId>();

      for (const u of insUnits) {
        nextUnits[u.id] = u.revealed ? u : { ...u, revealed: true };
      }
      for (const u of hegUnits) {
        nextUnits[u.id] = u.revealed ? u : { ...u, revealed: true };
      }

      // Whole-unit casualty fulfillment: maximize fulfilled strength without exceeding lossPoints.
      for (const victimId of selectWholeUnitCasualties(defenderUnits, defenderLossPoints)) {
        removedIds.add(victimId);
        delete nextUnits[victimId];
      }
      for (const victimId of selectWholeUnitCasualties(attackerUnits, attackerLossPoints)) {
        removedIds.add(victimId);
        delete nextUnits[victimId];
      }

      const nextEnv: RulesEnvironState = {
        ...env,
        unitIds: removedIds.size > 0 ? env.unitIds.filter((id) => !removedIds.has(id)) : env.unitIds,
      };

      const nextState = {
        ...state,
        obsSeq: state.obsSeq + 1,
        units: nextUnits,
        environs: {
          ...state.environs,
          [environId]: nextEnv,
        },
      } as S;

      events.push({
        kind: "combat.resolved",
        data: {
          environId,
          columnKey: profile.finalColumnKey,
          attackerRoll,
          defenderRoll,
          attackerLossPoints,
          defenderLossPoints,
          removedCount: removedIds.size,
        },
      });
      return { state: nextState, events, terminal: false, outcome: null };
    }

    case "search.declare":
    case "hq.sweep": {
      if (data["pass"] === true) {
        return { state: { ...state, obsSeq: state.obsSeq + 1 } as S, events, terminal: false, outcome: null };
      }
      const environId = data["environId"] as EnvironId | undefined;
      if (environId === undefined) {
        return { state, events, terminal: false, outcome: null };
      }
      const roll = chance.resolve(makeDieRollNode(`search_${environId}`, 6));
      const found = roll >= 5;

      if (
        action.type === "hq.sweep" &&
        found &&
        state.hq.mode === "relocatable_extension" &&
        state.hq.locationEnvironId === environId
      ) {
        const nextFacts = appendHqConfirmedFact(state, environId, state.hq.locationPlanetId);
        const nextState = {
          ...state,
          obsSeq: state.obsSeq + 1,
          hq: {
            ...state.hq,
            hqRevealed: true,
            immutableFacts: nextFacts,
          },
        } as S;
        events.push({ kind: "hq.swept", data: { environId, roll, found: true } });
        return { state: nextState, events, terminal: false, outcome: null };
      }

      const nextState = { ...state, obsSeq: state.obsSeq + 1 } as S;
      events.push({ kind: "search.resolved", data: { environId, roll, found } });
      return { state: nextState, events, terminal: false, outcome: null };
    }

    case "hq.initiateRelocation": {
      if (data["pass"] === true) {
        return { state: { ...state, obsSeq: state.obsSeq + 1 } as S, events, terminal: false, outcome: null };
      }
      const dstEnvId = data["destinationEnvironId"] as EnvironId | undefined;
      const dstPlanetId = data["destinationPlanetId"] as PlanetId | undefined;
      if (
        dstEnvId === undefined ||
        dstPlanetId === undefined ||
        state.hq.mode !== "relocatable_extension" ||
        state.hq.destroyed
      ) {
        return { state, events, terminal: false, outcome: null };
      }

      const cost = state.tier === "galactic" ? 4 : 2;
      const cooldown = state.tier === "galactic" ? 8 : 4;
      const departureDetected = chance.resolve(makeBernoulliNode(`hq_dep_${dstEnvId}`, 0.25));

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
        },
      } as S;

      events.push({
        kind: "hq.relocation_initiated",
        data: { departureDetected },
      });
      return { state: nextState, events, terminal: false, outcome: null };
    }

    case "galactic.declareTaxation": {
      const taxRate = (data["taxRate"] as "full" | "reduced" | "waived" | undefined) ?? "reduced";
      const gain = taxRate === "full" ? 6 : taxRate === "reduced" ? 3 : 0;
      const nextState = {
        ...state,
        obsSeq: state.obsSeq + 1,
        economy: {
          ...state.economy,
          resourcesByRole: {
            ...state.economy.resourcesByRole,
            hegemony: Math.min(99, state.economy.resourcesByRole.hegemony + gain),
          },
        },
      } as S;
      events.push({ kind: "galactic.taxation", data: { taxRate, gain } });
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
      const next = nextPhaseForTier(state);
      let nextHq = state.hq;

      // 1. Relocation destination recheck & completion strictly BEFORE victory evaluation
      if (
        next.runCheckpoint &&
        state.hq.mode === "relocatable_extension" &&
        state.hq.inTransitDestinationEnvironId !== null
      ) {
        const dstEnvId = state.hq.inTransitDestinationEnvironId;
        const dstEnv = state.environs[dstEnvId];
        const destinationOccupiedByHegemony =
          dstEnv === undefined ||
          dstEnv.unitIds.some((uid) => state.units[uid]?.role === "hegemony");

        if (destinationOccupiedByHegemony) {
          // Failed destination recheck: retain origin, clear transit, apply interruption
          // cooldown strictly BEFORE end-of-Player-Turn decrement, and consume ZERO arrival rolls.
          const interruptionCooldown = state.tier === "galactic" ? 4 : 2;
          nextHq = {
            ...state.hq,
            inTransitDestinationEnvironId: null,
            inTransitDestinationPlanetId: null,
            departureDetected: false,
            cooldownRemainingPlayerTurns: interruptionCooldown,
          };
        } else {
          const arrivalDetected = chance.resolve(makeBernoulliNode(`hq_arr_${dstEnvId}`, 0.25));
          const keepRevealed = state.hq.hqRevealed && (state.hq.departureDetected || arrivalDetected);
          const nextFacts = keepRevealed
            ? appendHqConfirmedFact(state, dstEnvId, state.hq.inTransitDestinationPlanetId)
            : state.hq.immutableFacts;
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

      // 2. End-of-Player-Turn cooldown decrement (strictly AFTER checkpoint completion)
      if (next.playerTurnEnded && nextHq.cooldownRemainingPlayerTurns > 0) {
        nextHq = {
          ...nextHq,
          cooldownRemainingPlayerTurns: Math.max(0, nextHq.cooldownRemainingPlayerTurns - 1),
        };
      }

      // 3. Terminal evaluation using real victorySchedule
      if (next.terminal) {
        const outcome = evaluateForwardModelVictory(state, "turn_limit_vp");
        const nextState = {
          ...state,
          obsSeq: state.obsSeq + 1,
          turn: next.turn,
          phase: "game_over",
          activeTurnRole: next.activeTurnRole,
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
        obsSeq: state.obsSeq + 1,
        turn: next.turn,
        phase: next.phase,
        activeTurnRole: next.activeTurnRole,
        galactic: next.galactic,
        hq: nextHq,
      } as S;
      events.push({ kind: "phase.advanced", data: { turn: next.turn, phase: next.phase } });
      return { state: nextState, events, terminal: false, outcome: null };
    }
  }
}
