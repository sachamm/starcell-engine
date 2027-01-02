import type { LossAllocationFrame } from "../../core/frames.js";
import type { OperativeId, TransportId, UnitId } from "../../core/ids.js";
import { rollDieRouted } from "../../core/rng-adapter.js";
import type { GameState, OperativeState, TransportState } from "../../core/state.js";
import type { FrameHandler } from "../contracts.js";
import {
  allocateFrameId,
  appendDomainEvent,
  applyMissionStackContagion,
  computeMaxFeasibleLossRemoval,
  getUnitEnvironStrength,
  makePrompt,
  opponentOf,
  requireBoard,
} from "../politics/state-helpers.js";
import {
  getDefenseFireColumnIndex,
  resolveDefenseFireRoll,
} from "../tables/military-crt.js";

/**
 * Handles `DefenseFireFrame` (optional Defense Base Two-Way Fire against moving mobile military).
 * - Level 1 = 1-1, Level 2 = 3-1 (no odds/shifts).
 * - Applies return fire damage to the base (1=none, 2=down, 3+=down & level-1).
 * - Pushes `LossAllocationFrame` (`context: "defense_fire"`) for transit unit losses (`loss.allocateTransit`).
 * - Enforces `RUL-05` if all escort military units are eliminated in transit.
 */
export const defenseFireFrameHandler: FrameHandler<"defense_fire"> = (
  state,
  frame,
  services,
  input,
) => {
  const board = requireBoard(state);
  const planet = board.planets[frame.planetId];
  if (
    planet === undefined ||
    planet.pdbStatus !== "up" ||
    getDefenseFireColumnIndex(planet.pdbLevel) === null
  ) {
    return {
      state,
      step: {
        kind: "complete",
        result: {
          frameId: frame.frameId,
          kind: "defense_fire",
          status: "completed",
          payload: { fired: false, survivingUnitIds: frame.frozenCohortUnitIds },
        },
      },
    };
  }

  // Stage 1: Offer optional `base.fire` to base controller
  if (input.kind === "enter") {
    const prompted = makePrompt(state, frame.attackerRole, "base.fire", {
      planetId: frame.planetId,
      pdbLevel: planet.pdbLevel,
      targetRole: frame.targetRole,
      cohortUnitCount: frame.frozenCohortUnitIds.length,
      destinationEnvironId: frame.destinationEnvironId,
    });
    return {
      state: prompted.state,
      step: {
        kind: "await",
        frame,
        decision: { mode: "single", prompt: prompted.prompt },
      },
    };
  }

  // Stage 2: Base controller responded to `base.fire`
  if (input.kind === "action") {
    const fire = input.action.payload["fire"] === true;
    if (!fire) {
      const nextState = appendDomainEvent(state, {
        kind: "defense_fire.declined",
        actorRole: frame.attackerRole,
        visibility: "public",
        payload: { planetId: frame.planetId },
      });
      return {
        state: nextState,
        step: {
          kind: "complete",
          result: {
            frameId: frame.frameId,
            kind: "defense_fire",
            status: "completed",
            payload: { fired: false, survivingUnitIds: frame.frozenCohortUnitIds },
          },
        },
      };
    }

    const roll = rollDieRouted(state.rng, 6, { legacyStream: "dice", v3Domain: "combat" });
    const res = resolveDefenseFireRoll(
      planet.pdbLevel,
      roll.value,
      services.context.ruleset.config.tableOverrides,
    );

    let nextState: GameState = {
      ...state,
      rng: roll.next,
      board: {
        ...board,
        planets: {
          ...board.planets,
          [frame.planetId]: {
            ...planet,
            pdbStatus: res.resultingBaseStatus,
            pdbLevel: res.resultingBaseLevel,
          },
        },
      },
    };

    nextState = appendDomainEvent(nextState, {
      kind: "defense_fire.resolved",
      actorRole: frame.attackerRole,
      visibility: "public",
      payload: {
        planetId: frame.planetId,
        die: roll.value,
        column: res.columnKey,
        movingUnitLosses: res.movingUnitLosses,
        returnBaseDamage: res.returnBaseDamage,
        baseDamageEffect: res.baseDamageEffect,
        resultingBaseLevel: res.resultingBaseLevel,
        resultingBaseStatus: res.resultingBaseStatus,
      },
    });

    const survivingUnits = frame.frozenCohortUnitIds
      .map((id) => requireBoard(nextState).units[id])
      .filter((u): u is NonNullable<typeof u> => u !== undefined && u.status !== "eliminated");

    const strengths = survivingUnits.map((u) =>
      getUnitEnvironStrength(u, services.context.campaign),
    );
    const maxFeasible = computeMaxFeasibleLossRemoval(strengths, res.movingUnitLosses);

    const updatedFrame = {
      ...frame,
      rolledUnitLosses: res.movingUnitLosses,
      returnBaseDamage: res.returnBaseDamage,
    };

    if (maxFeasible > 0) {
      const b2 = requireBoard(nextState);
      const { frameId: childId, allocators } = allocateFrameId(b2, "loss_transit");
      const targetUnitIds = survivingUnits.map((u) => u.id);
      const lossFrame: LossAllocationFrame = {
        kind: "loss_allocation",
        frameId: childId,
        context: "defense_fire",
        environId: frame.destinationEnvironId,
        eligibleUnitSnapshot: {
          insurgent: frame.targetRole === "insurgent" ? targetUnitIds : [],
          hegemony: frame.targetRole === "hegemony" ? targetUnitIds : [],
        },
        lossCeiling: {
          insurgent: frame.targetRole === "insurgent" ? res.movingUnitLosses : 0,
          hegemony: frame.targetRole === "hegemony" ? res.movingUnitLosses : 0,
        },
        maxFeasibleRemoval: {
          insurgent: frame.targetRole === "insurgent" ? maxFeasible : 0,
          hegemony: frame.targetRole === "hegemony" ? maxFeasible : 0,
        },
        simultaneousSelections: {},
        applied: false,
      };
      nextState = {
        ...nextState,
        board: { ...b2, allocators },
      };
      return {
        state: nextState,
        step: {
          kind: "push",
          parent: updatedFrame,
          child: lossFrame,
        },
      };
    }

    return {
      state: nextState,
      step: {
        kind: "complete",
        result: {
          frameId: frame.frameId,
          kind: "defense_fire",
          status: "completed",
          payload: {
            fired: true,
            movingUnitLosses: res.movingUnitLosses,
            returnBaseDamage: res.returnBaseDamage,
            survivingUnitIds: survivingUnits.map((u) => u.id),
            escortDestroyed: false,
          },
        },
      },
    };
  }

  // Stage 3: Child LossAllocationFrame completed -> check RUL-05 escort destruction
  if (input.kind === "child_complete") {
    let nextState = state;
    const currentBoard = requireBoard(nextState);
    const survivingUnitIds = frame.frozenCohortUnitIds.filter((id) => {
      const u = currentBoard.units[id];
      return u !== undefined && u.status !== "eliminated";
    });
    const escortDestroyed = survivingUnitIds.length === 0;

    if (escortDestroyed && !frame.destinationSurvivorsHandled) {
      // RUL-05: All escort military units destroyed in transit:
      // - Surviving operatives in transit arrive at destination mission_stack detected = true
      // - Stacked transports in transit arrive with surviving operatives (or return to deck if 0 operatives survive)
      // - Escorted enemy prisoners are freed at destination's opposing mission_stack
      const nextOps: Record<OperativeId, OperativeState> = { ...currentBoard.operatives };
      const nextTransports: Record<TransportId, TransportState> = { ...currentBoard.transports };
      const cohortSet = new Set<string>(frame.frozenCohortUnitIds);

      const transitFriendlyOps: OperativeState[] = [];
      for (const op of Object.values(currentBoard.operatives)) {
        if (op.role === frame.targetRole && op.lane === "in_transit") {
          transitFriendlyOps.push(op);
          nextOps[op.id] = {
            ...op,
            lane: "mission_stack",
            environId: frame.destinationEnvironId,
            detected: true,
          };
        } else if (
          op.role === opponentOf(frame.targetRole) &&
          op.lane === "prisoner" &&
          (op.environId === null || (op.guardedById !== null && cohortSet.has(op.guardedById)))
        ) {
          // Freed at destination Environ's opposing mission_stack
          nextOps[op.id] = {
            ...op,
            lane: "mission_stack",
            environId: frame.destinationEnvironId,
            guardedById: null,
          };
        }
      }

      for (const t of Object.values(currentBoard.transports)) {
        if (t.role === frame.targetRole && t.zone === "in_transit") {
          if (transitFriendlyOps.length > 0) {
            nextTransports[t.id] = {
              ...t,
              zone: "on_map",
              environId: frame.destinationEnvironId,
            };
          } else {
            // Return to deck if 0 operatives survive
            nextTransports[t.id] = {
              ...t,
              zone: "deck",
              environId: null,
              ownerOperativeId: null,
              damaged: false,
            };
          }
        }
      }

      let updatedBoard = {
        ...currentBoard,
        operatives: nextOps,
        transports: nextTransports,
      };
      updatedBoard = applyMissionStackContagion(
        updatedBoard,
        frame.destinationEnvironId,
        frame.targetRole,
      );
      updatedBoard = applyMissionStackContagion(
        updatedBoard,
        frame.destinationEnvironId,
        opponentOf(frame.targetRole),
      );

      nextState = { ...nextState, board: updatedBoard };
      nextState = appendDomainEvent(nextState, {
        kind: "defense_fire.escort_destroyed",
        actorRole: frame.attackerRole,
        visibility: "public",
        payload: {
          destinationEnvironId: frame.destinationEnvironId,
          survivingOperativeIds: transitFriendlyOps.map((o) => o.id),
        },
      });
    }

    return {
      state: nextState,
      step: {
        kind: "complete",
        result: {
          frameId: frame.frameId,
          kind: "defense_fire",
          status: "completed",
          payload: {
            fired: true,
            movingUnitLosses: frame.rolledUnitLosses,
            returnBaseDamage: frame.returnBaseDamage,
            survivingUnitIds,
            escortDestroyed,
          },
        },
      },
    };
  }

  return {
    state,
    step: { kind: "fault", code: "INVARIANT_VIOLATION" },
  };
};
