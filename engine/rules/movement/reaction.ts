import { compareOrdinal } from "../../core/canonical.js";
import type { DetectionFrame, ReactionFrame } from "../../core/frames.js";
import type { EnvironId, OperativeId, Role, StackLane, TransportId, UnitId } from "../../core/ids.js";
import type { GameState, OperativeState, TransportState, UnitState } from "../../core/state.js";
import type { FrameHandler } from "../contracts.js";
import { clearDanglingPrisonerGuards } from "../effects/helpers.js";
import {
  allocateFrameId,
  appendDomainEvent,
  applyMissionStackContagion,
  findCharacterDef,
  findEnvironDef,
  findUnitTemplate,
  getActualController,
  getOnMapUnitsInEnviron,
  getOperativesInEnviron,
  makePrompt,
  opponentOf,
  requireBoard,
} from "../politics/state-helpers.js";

/**
 * Computes eligible reaction destination Environs frozen at entry to Reaction Segment (SS-RCT-01):
 * Environs containing >= 1 Phasing military unit OR >= 1 detected Phasing mission_stack operative.
 */
export function computeEligibleReactionDestinations(
  state: GameState,
  phasingRole: Role,
): readonly EnvironId[] {
  const board = requireBoard(state);
  const eligible: EnvironId[] = [];
  for (const envId of Object.keys(board.environs).sort(compareOrdinal)) {
    const phasingUnits = getOnMapUnitsInEnviron(board, envId, phasingRole);
    const detectedMissionOps = getOperativesInEnviron(
      board,
      envId,
      phasingRole,
      "mission_stack",
    ).filter((op) => op.detected);
    if (phasingUnits.length > 0 || detectedMissionOps.length > 0) {
      eligible.push(envId);
    }
  }
  return eligible;
}

/**
 * Handles `ReactionFrame` (SS-RCT-01..06):
 * - Freezes eligible destinations at segment entry, each consumed at most once & revalidated before use.
 * - `reactionAllowed: false` on all reaction moves.
 * - Allows moving 1 military unit, OR 1 military unit + 1 co-located leader, OR 1 operative
 *   (foot clearing `detected`, or piloting own transport with nav >= 1 and 0 passenger operatives).
 */
export const reactionFrameHandler: FrameHandler<"reaction"> = (
  state,
  frame,
  services,
  input,
) => {
  const board = requireBoard(state);
  const phasingRole = opponentOf(frame.reactingRole);
  const config = services.context.ruleset.config;

  // Revalidate remaining eligible destinations
  const remainingDestinations = frame.eligibleDestinationIds.filter((envId) => {
    if (frame.consumedDestinationIds.includes(envId)) {
      return false;
    }
    const phasingUnits = getOnMapUnitsInEnviron(board, envId, phasingRole);
    const detectedMissionOps = getOperativesInEnviron(
      board,
      envId,
      phasingRole,
      "mission_stack",
    ).filter((op) => op.detected);
    return phasingUnits.length > 0 || detectedMissionOps.length > 0;
  });

  if (input.kind === "child_complete") {
    // Returning from intra-planet transport DetectionFrame during reaction
    const outcome = input.result.payload["outcome"] as "U" | "D" | "Dd" | "E" | undefined;
    const survivorIds =
      (input.result.payload["survivorIds"] as readonly OperativeId[] | undefined) ?? [];
    const destId = frame.currentDestinationId;
    let nextState = state;
    if (outcome !== "E" && destId !== null && survivorIds.length > 0) {
      const b2 = requireBoard(nextState);
      const nextOps: Record<OperativeId, OperativeState> = { ...b2.operatives };
      const nextTransports: Record<TransportId, TransportState> = { ...b2.transports };
      for (const opId of survivorIds) {
        const op = nextOps[opId];
        if (op !== undefined) {
          const tId = op.transportId;
          const damaged = tId !== null && nextTransports[tId]?.damaged === true;
          nextOps[opId] = {
            ...op,
            environId: destId,
            lane: "mission_stack",
            transportId: damaged ? null : tId,
          };
          if (tId !== null && nextTransports[tId] !== undefined) {
            nextTransports[tId] = damaged
              ? {
                  ...nextTransports[tId]!,
                  zone: "deck",
                  environId: null,
                  ownerOperativeId: null,
                  damaged: false,
                }
              : {
                  ...nextTransports[tId]!,
                  zone: "on_map",
                  environId: destId,
                };
          }
        }
      }
      let updatedBoard = { ...b2, operatives: nextOps, transports: nextTransports };
      updatedBoard = applyMissionStackContagion(updatedBoard, destId, frame.reactingRole);
      nextState = clearDanglingPrisonerGuards({ ...nextState, board: updatedBoard });
    }

    const updatedFrame: ReactionFrame = {
      ...frame,
      currentDestinationId: null,
    };
    return promptNextReactionOrComplete(nextState, updatedFrame, remainingDestinations);
  }

  if (input.kind === "enter") {
    return promptNextReactionOrComplete(state, frame, remainingDestinations);
  }

  if (input.kind === "action") {
    const pass = input.action.payload["pass"] === true;
    if (pass) {
      return {
        state,
        step: {
          kind: "complete",
          result: {
            frameId: frame.frameId,
            kind: "reaction",
            status: "completed",
            payload: { consumedDestinationIds: frame.consumedDestinationIds },
          },
        },
      };
    }

    const destinationEnvironId = input.action.payload["destinationEnvironId"] as EnvironId;
    if (!remainingDestinations.includes(destinationEnvironId)) {
      return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
    }
    const destEnv = board.environs[destinationEnvironId];
    const destDef = findEnvironDef(services.context.campaign, destinationEnvironId);
    if (destEnv === undefined || destDef === undefined) {
      return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
    }

    const unitId = (input.action.payload["unitId"] as UnitId | undefined) ?? null;
    const operativeId = (input.action.payload["operativeId"] as OperativeId | undefined) ?? null;
    const transportId = (input.action.payload["transportId"] as TransportId | undefined) ?? null;
    const targetLane =
      (input.action.payload["targetLane"] as StackLane | undefined) ?? "mission_stack";

    const nextConsumed = [...frame.consumedDestinationIds, destinationEnvironId];
    const nextUsed = [...frame.usedMoverIds];
    const nextUnits: Record<UnitId, UnitState> = { ...board.units };
    const nextOps: Record<OperativeId, OperativeState> = { ...board.operatives };
    const nextTransports: Record<TransportId, TransportState> = { ...board.transports };

    // Case (a) or (b): Military unit (optionally + co-located leader)
    if (unitId !== null) {
      const unit = nextUnits[unitId];
      const unitTpl = unit !== undefined ? findUnitTemplate(services.context.campaign, unit.templateId) : undefined;
      if (
        unit === undefined ||
        unitTpl === undefined ||
        !unitTpl.mobile ||
        unit.role !== frame.reactingRole ||
        unit.status !== "on_map" ||
        unit.environId === null ||
        unit.environId === destinationEnvironId ||
        frame.usedMoverIds.includes(unitId)
      ) {
        return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
      }
      const originEnv = board.environs[unit.environId];
      if (originEnv === undefined || originEnv.planetId !== destEnv.planetId) {
        return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
      }
      // Stacking limit check
      const currentDestUnits = getOnMapUnitsInEnviron(
        board,
        destinationEnvironId,
        frame.reactingRole,
      );
      if (currentDestUnits.length >= destDef.size) {
        return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
      }

      nextUnits[unitId] = {
        ...unit,
        environId: destinationEnvironId,
        reactedThisSegment: true,
      };
      nextUsed.push(unitId);

      if (operativeId !== null) {
        const leader = nextOps[operativeId];
        const leaderDef = findCharacterDef(services.context.campaign, operativeId);
        if (
          leader === undefined ||
          leaderDef === undefined ||
          leader.role !== frame.reactingRole ||
          leader.environId !== unit.environId ||
          leaderDef.leadership < 1 ||
          frame.usedMoverIds.includes(operativeId)
        ) {
          return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
        }
        nextOps[operativeId] = {
          ...leader,
          environId: destinationEnvironId,
          lane: "military_stack",
        };
        nextUsed.push(operativeId);
      }

      let nextState: GameState = clearDanglingPrisonerGuards({
        ...state,
        board: { ...board, units: nextUnits, operatives: nextOps },
      });
      nextState = appendDomainEvent(nextState, {
        kind: "reaction.moved",
        actorRole: frame.reactingRole,
        visibility: "public",
        payload: {
          destinationEnvironId,
          unitId,
          leaderId: operativeId,
          reactionAllowed: false,
        },
      });
      const updatedFrame: ReactionFrame = {
        ...frame,
        consumedDestinationIds: nextConsumed,
        usedMoverIds: nextUsed,
      };
      return promptNextReactionOrComplete(
        nextState,
        updatedFrame,
        remainingDestinations.filter((id) => id !== destinationEnvironId),
      );
    }

    // Case (c): Single operative (on foot OR piloting own transport with 0 passenger operatives)
    if (operativeId !== null) {
      const op = nextOps[operativeId];
      const opDef = findCharacterDef(services.context.campaign, operativeId);
      if (
        op === undefined ||
        opDef === undefined ||
        op.role !== frame.reactingRole ||
        op.environId === null ||
        op.environId === destinationEnvironId ||
        frame.usedMoverIds.includes(operativeId)
      ) {
        return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
      }
      const originEnv = board.environs[op.environId];
      if (originEnv === undefined || originEnv.planetId !== destEnv.planetId) {
        return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
      }

      nextUsed.push(operativeId);

      if (transportId !== null) {
        const transport = nextTransports[transportId];
        if (
          transport === undefined ||
          transport.ownerOperativeId !== operativeId ||
          opDef.navigation < 1
        ) {
          return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
        }
        const planet = board.planets[destEnv.planetId]!;
        const phasingControlsUpBase =
          planet.pdbStatus === "up" &&
          getActualController(board, destEnv.planetId, config) === phasingRole;

        if (phasingControlsUpBase) {
          const { frameId: childId, allocators } = allocateFrameId(board, "react_detect");
          const declaredItemIds =
            (input.action.payload["declaredItemIds"] as readonly string[] | undefined) ?? [];
          const detectFrame: DetectionFrame = {
            kind: "detection",
            frameId: childId,
            role: frame.reactingRole,
            leg: "intra_planet",
            planetId: destEnv.planetId,
            baseLevel: planet.pdbLevel,
            transportId,
            pilotId: operativeId,
            declaredItemIds,
            outcome: null,
            accumulatedDamage: transport.damaged ? 1 : 0,
            survivorIds: [operativeId],
          };
          const parentFrame: ReactionFrame = {
            ...frame,
            consumedDestinationIds: nextConsumed,
            currentDestinationId: destinationEnvironId,
            usedMoverIds: nextUsed,
          };
          return {
            state: { ...state, board: { ...board, allocators } },
            step: { kind: "push", parent: parentFrame, child: detectFrame },
          };
        }

        nextOps[operativeId] = {
          ...op,
          environId: destinationEnvironId,
          lane: targetLane,
        };
        nextTransports[transportId] = {
          ...transport,
          environId: destinationEnvironId,
        };
      } else {
        // Walking on foot clears `detected = false` (subject to destination contagion)
        nextOps[operativeId] = {
          ...op,
          environId: destinationEnvironId,
          lane: targetLane,
          detected: false,
        };
      }

      let updatedBoard = {
        ...board,
        operatives: nextOps,
        transports: nextTransports,
      };
      if (targetLane === "mission_stack") {
        updatedBoard = applyMissionStackContagion(
          updatedBoard,
          destinationEnvironId,
          frame.reactingRole,
        );
      }
      let nextState: GameState = clearDanglingPrisonerGuards({ ...state, board: updatedBoard });
      nextState = appendDomainEvent(nextState, {
        kind: "reaction.moved",
        actorRole: frame.reactingRole,
        visibility: "public",
        payload: {
          destinationEnvironId,
          operativeId,
          transportId,
          targetLane,
          reactionAllowed: false,
        },
      });
      const updatedFrame: ReactionFrame = {
        ...frame,
        consumedDestinationIds: nextConsumed,
        usedMoverIds: nextUsed,
      };
      return promptNextReactionOrComplete(
        nextState,
        updatedFrame,
        remainingDestinations.filter((id) => id !== destinationEnvironId),
      );
    }
  }

  return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
};

function promptNextReactionOrComplete(
  state: GameState,
  frame: ReactionFrame,
  remainingDestinations: readonly EnvironId[],
): { readonly state: GameState; readonly step: ReturnType<FrameHandler<"reaction">>["step"] } {
  if (remainingDestinations.length === 0) {
    return {
      state,
      step: {
        kind: "complete",
        result: {
          frameId: frame.frameId,
          kind: "reaction",
          status: "completed",
          payload: { consumedDestinationIds: frame.consumedDestinationIds },
        },
      },
    };
  }
  const prompted = makePrompt(state, frame.reactingRole, "reaction.move", {
    eligibleDestinationIds: remainingDestinations,
    usedMoverIds: frame.usedMoverIds,
    reactionAllowed: false,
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
