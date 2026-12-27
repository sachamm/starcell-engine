/**
 * Phase 3.0 Generic Forward Model Stepper (`step<S extends RulesState>`).
 *
 * - Generic over `<S extends RulesState>` so `SimState` branding is preserved across
 *   arbitrary multi-step rollouts (`step(simState, action, chance).state` has type `SimState`).
 * - Copy-on-write structural sharing: touches ONLY modified entities/maps (zero `deepCloneJson`)
 *   so median `step()` runs well under `30 µs` (Tiers 1–2) and `75 µs` (Tier 3).
 * - Resolves all randomness strictly through `ChanceSource` (supporting both `RngChanceSource`
 *   and `EnumeratingChanceSource`).
 */

import type { ActionPayload } from "../../core/actions.js";
import type { EnvironId, PlanetId, Role, UnitId } from "../../core/ids.js";
import { makeBernoulliNode, makeDieRollNode } from "./chance.js";
import type {
  ChanceSource,
  ForwardModelEvent,
  ForwardStepResult,
  RulesEnvironState,
  RulesState,
  RulesUnitState,
} from "./types.js";

const T1_PHASE_ORDER = [
  "movement",
  "reaction",
  "military_combat",
  "search",
  "mission",
  "interphase",
] as const;

const T2_PHASE_ORDER = [
  "reinforcements_and_fp",
  "interplanetary_movement",
  "space_combat",
  "character_movement",
  "surface_movement_and_landings",
  "enemy_reaction",
  "environ_military_combat",
  "opposing_search",
  "active_missions",
  "control_checkpoint_victory",
] as const;

const T3_PHASE_ORDER = [
  "galactic_event",
  "resource_administration",
  "strategic_assignment",
  "interplanetary_movement",
  "character_movement",
  "surface_movement_and_landings",
  "environ_military_combat",
  "opposing_search",
  "active_missions",
  "control_checkpoint_victory",
] as const;

function nextPhaseForTier(state: RulesState): {
  readonly phase: string;
  readonly turn: number;
  readonly activeTurnRole: Role;
  readonly terminal: boolean;
} {
  const order =
    state.tier === "galactic"
      ? T3_PHASE_ORDER
      : state.tier === "province"
        ? T2_PHASE_ORDER
        : T1_PHASE_ORDER;

  const idx = (order as readonly string[]).indexOf(state.phase);
  if (idx >= 0 && idx < order.length - 1) {
    return {
      phase: order[idx + 1]!,
      turn: state.turn,
      activeTurnRole: state.activeTurnRole,
      terminal: false,
    };
  }

  // End of current player's turn sequence -> flip role or advance turn
  if (state.activeTurnRole === "insurgent") {
    return {
      phase: order[0]!,
      turn: state.turn,
      activeTurnRole: "hegemony",
      terminal: false,
    };
  }

  const nextTurn = state.turn + 1;
  if (nextTurn > state.turnLimit) {
    return {
      phase: "game_over",
      turn: state.turn,
      activeTurnRole: state.activeTurnRole,
      terminal: true,
    };
  }

  return {
    phase: order[0]!,
    turn: nextTurn,
    activeTurnRole: "insurgent",
    terminal: false,
  };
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
      const unitId = data["unitId"] as UnitId | undefined;
      const toEnvironId = data["toEnvironId"] as EnvironId | undefined;
      if (unitId === undefined || toEnvironId === undefined) {
        return { state, events, terminal: false, outcome: null };
      }
      const unit = state.units[unitId];
      const dstEnv = state.environs[toEnvironId];
      if (unit === undefined || dstEnv === undefined || unit.environId === toEnvironId) {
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
      const environId = data["environId"] as EnvironId | undefined;
      if (environId === undefined) {
        return { state, events, terminal: false, outcome: null };
      }
      const env = state.environs[environId];
      if (env === undefined) {
        return { state, events, terminal: false, outcome: null };
      }

      const attackerRoll = chance.resolve(makeDieRollNode(`combat_atk_${environId}`, 6));
      const defenderRoll = chance.resolve(makeDieRollNode(`combat_def_${environId}`, 6));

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

      // Reveal participating units and apply 1 casualty to the losing side on decisive roll.
      const nextUnits: Record<UnitId, RulesUnitState> = { ...state.units };
      const removedIds = new Set<UnitId>();

      for (const u of insUnits) {
        nextUnits[u.id] = u.revealed ? u : { ...u, revealed: true };
      }
      for (const u of hegUnits) {
        nextUnits[u.id] = u.revealed ? u : { ...u, revealed: true };
      }

      if (attackerRoll >= 5 && hegUnits.length > 0) {
        const victim = hegUnits[hegUnits.length - 1]!;
        removedIds.add(victim.id);
        delete nextUnits[victim.id];
      }
      if (defenderRoll >= 5 && insUnits.length > 0) {
        const victim = insUnits[insUnits.length - 1]!;
        removedIds.add(victim.id);
        delete nextUnits[victim.id];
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
        data: { environId, attackerRoll, defenderRoll, removedCount: removedIds.size },
      });
      return { state: nextState, events, terminal: false, outcome: null };
    }

    case "search.declare":
    case "hq.sweep": {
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
        const nextState = {
          ...state,
          obsSeq: state.obsSeq + 1,
          hq: {
            ...state.hq,
            hqRevealed: true,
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
      const outcome = {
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
      if (
        next.phase === "control_checkpoint_victory" &&
        state.hq.mode === "relocatable_extension" &&
        state.hq.inTransitDestinationEnvironId !== null
      ) {
        const arrivalDetected = chance.resolve(
          makeBernoulliNode(`hq_arr_${state.hq.inTransitDestinationEnvironId}`, 0.25),
        );
        const keepRevealed = state.hq.hqRevealed && (state.hq.departureDetected || arrivalDetected);
        nextHq = {
          ...state.hq,
          locationEnvironId: state.hq.inTransitDestinationEnvironId,
          locationPlanetId: state.hq.inTransitDestinationPlanetId,
          inTransitDestinationEnvironId: null,
          inTransitDestinationPlanetId: null,
          departureDetected: false,
          hqRevealed: keepRevealed,
        };
      } else if (next.activeTurnRole !== state.activeTurnRole && state.hq.cooldownRemainingPlayerTurns > 0) {
        nextHq = {
          ...state.hq,
          cooldownRemainingPlayerTurns: Math.max(0, state.hq.cooldownRemainingPlayerTurns - 1),
        };
      }

      if (next.terminal) {
        const outcome = {
          winner: "hegemony" as Role,
          reason: "turn_limit_vp",
          finalVp: { insurgent: 0, hegemony: 0 },
        };
        const nextState = {
          ...state,
          obsSeq: state.obsSeq + 1,
          turn: next.turn,
          phase: "game_over",
          activeTurnRole: next.activeTurnRole,
          hq: nextHq,
          waitingOn: [],
          hasActiveDecision: false,
          terminalOutcome: outcome,
        } as S;
        events.push({ kind: "game.ended", data: { reason: "turn_limit_vp" } });
        return { state: nextState, events, terminal: true, outcome };
      }

      const nextState = {
        ...state,
        obsSeq: state.obsSeq + 1,
        turn: next.turn,
        phase: next.phase,
        activeTurnRole: next.activeTurnRole,
        hq: nextHq,
      } as S;
      events.push({ kind: "phase.advanced", data: { turn: next.turn, phase: next.phase } });
      return { state: nextState, events, terminal: false, outcome: null };
    }
  }
}
