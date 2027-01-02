import type { OperativeId, PossessionId } from "../../core/ids.js";
import { rollDieRouted } from "../../core/rng-adapter.js";
import type { GameState, OperativeState, PossessionState } from "../../core/state.js";
import type { FrameHandler } from "../contracts.js";
import { clearDanglingPrisonerGuards, pruneMissionGroupsToActiveMembers } from "../effects/helpers.js";
import { isDetectionOptional } from "../policies/index.js";
import {
  appendDomainEvent,
  findCharacterDef,
  findTransportDef,
  getActualController,
  makePrompt,
  opponentOf,
  requireBoard,
} from "../politics/state-helpers.js";
import {
  buildDetectionProfile,
  resolveDetectionRoll,
} from "../tables/detection.js";

/**
 * Handles `DetectionFrame` for departure, arrival, and intra-planet transport legs.
 * - Evaluates registered `"detection"` ModifierProviders (e.g., `sensor_scanner`).
 * - Honors `scannerVsLevel0Mode` (ERR-16 / RUL-01) and `detectionDeclineMode` (RUL-11).
 * - Upgrades second `Dd` (accumulatedDamage >= 2) to `E` (permanent removal of transport + all aboard).
 * - Preserves `ERR-02` `D*` special-attack metadata on Detection Table cell (Evasion 1, Die 1).
 */
export const detectionFrameHandler: FrameHandler<"detection"> = (
  state,
  frame,
  services,
  input,
) => {
  const board = requireBoard(state);
  const config = services.context.ruleset.config;
  const transport = board.transports[frame.transportId];
  const transportDef = findTransportDef(services.context.campaign, frame.transportId);
  const pilot = board.operatives[frame.pilotId];
  const pilotDef = findCharacterDef(services.context.campaign, frame.pilotId);

  if (
    transport === undefined ||
    transportDef === undefined ||
    pilot === undefined ||
    pilotDef === undefined
  ) {
    return {
      state,
      step: {
        kind: "complete",
        result: {
          frameId: frame.frameId,
          kind: "detection",
          status: "cancelled",
          payload: { reason: "missing_entity" },
        },
      },
    };
  }

  // Evaluate detection modifier hooks (e.g., sensor_scanner from WS-3B)
  let effectivePdbDelta = 0;
  let extraColumnShift = 0;
  for (const mod of services.modifiers.forHook("detection")) {
    const res = mod.evaluate(
      state,
      {
        planetId: frame.planetId,
        transportId: frame.transportId,
        pilotId: frame.pilotId,
        declaredItemIds: frame.declaredItemIds,
        role: frame.role,
      },
      services.context,
    );
    if (typeof res["effectivePdbDelta"] === "number") {
      effectivePdbDelta += res["effectivePdbDelta"];
    }
    if (typeof res["columnShift"] === "number") {
      extraColumnShift += res["columnShift"];
    }
    if (typeof res["shift"] === "number") {
      extraColumnShift += res["shift"];
    }
  }

  const alreadyDetected =
    pilot.detected ||
    frame.survivorIds.some((id) => board.operatives[id]?.detected === true);

  const profile = buildDetectionProfile({
    maneuver: transportDef.maneuver,
    pilotNavigation: pilotDef.navigation,
    ignorePilotNavCap: transportDef.ignorePilotNavCap ?? false,
    baseLevel: frame.baseLevel,
    alreadyDetected,
    effectivePdbDelta,
    extraColumnShift,
    config,
  });

  // ERR-16 / RUL-01: Level 0 Up neutralized by sensor_scanner under "faq_down" -> 0 RNG draws,
  // and on departure leg clears `detected = false` per ERR-01.
  if (profile.skipped) {
    let nextState = state;
    if (frame.leg === "departure") {
      const nextOps: Record<OperativeId, OperativeState> = { ...board.operatives };
      for (const opId of frame.survivorIds) {
        const op = nextOps[opId];
        if (op !== undefined && op.detected) {
          nextOps[opId] = { ...op, detected: false };
        }
      }
      nextState = {
        ...nextState,
        board: { ...board, operatives: nextOps },
      };
    }
    nextState = appendDomainEvent(nextState, {
      kind: "detection.skipped",
      actorRole: frame.role,
      visibility: "public",
      payload: {
        planetId: frame.planetId,
        leg: frame.leg,
        transportId: frame.transportId,
        reason: profile.skipReason,
      },
    });
    return {
      state: nextState,
      step: {
        kind: "complete",
        result: {
          frameId: frame.frameId,
          kind: "detection",
          status: "completed",
          payload: {
            outcome: "U",
            accumulatedDamage: frame.accumulatedDamage,
            survivorIds: frame.survivorIds,
            skipped: true,
          },
        },
      },
    };
  }

  // RUL-11: optional detection decline mode
  const baseController = getActualController(board, frame.planetId, config);
  const detectorRole =
    baseController === "neither" ? opponentOf(frame.role) : baseController;

  if (input.kind === "enter" && isDetectionOptional(config)) {
    const prompted = makePrompt(state, detectorRole, "base.detect", {
      planetId: frame.planetId,
      leg: frame.leg,
      transportId: frame.transportId,
      pilotId: frame.pilotId,
      finalColumnKey: profile.finalColumnKey,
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

  if (input.kind === "action") {
    const attempt =
      input.action.payload["attempt"] !== false &&
      input.action.payload["conduct"] !== false;
    if (!attempt) {
      // RUL-11: declined departure clears `detected = false` identically to ERR-01
      let nextState = state;
      if (frame.leg === "departure") {
        const nextOps: Record<OperativeId, OperativeState> = { ...board.operatives };
        for (const opId of frame.survivorIds) {
          const op = nextOps[opId];
          if (op !== undefined && op.detected) {
            nextOps[opId] = { ...op, detected: false };
          }
        }
        nextState = {
          ...nextState,
          board: { ...board, operatives: nextOps },
        };
      }
      nextState = appendDomainEvent(nextState, {
        kind: "detection.declined",
        actorRole: detectorRole,
        visibility: "public",
        payload: {
          planetId: frame.planetId,
          leg: frame.leg,
          transportId: frame.transportId,
        },
      });
      return {
        state: nextState,
        step: {
          kind: "complete",
          result: {
            frameId: frame.frameId,
            kind: "detection",
            status: "completed",
            payload: {
              outcome: "U",
              accumulatedDamage: frame.accumulatedDamage,
              survivorIds: frame.survivorIds,
              declined: true,
            },
          },
        },
      };
    }
  }

  // Roll 1d6 on "dice" stream
  const roll = rollDieRouted(state.rng, 6, { legacyStream: "dice", v3Domain: "detection" });
  const resolution = resolveDetectionRoll(profile, roll.value, config.tableOverrides);

  let nextDamage = frame.accumulatedDamage;
  let finalOutcome = resolution.outcome;
  if (finalOutcome === "Dd") {
    nextDamage += 1;
    if (nextDamage >= 2) {
      finalOutcome = "E";
    }
  }

  let nextState: GameState = { ...state, rng: roll.next };
  const currentBoard = requireBoard(nextState);
  const nextOps: Record<OperativeId, OperativeState> = { ...currentBoard.operatives };
  const nextPossessions: Record<PossessionId, PossessionState> = { ...currentBoard.possessions };
  const nextTransports = { ...currentBoard.transports };
  let survivorIds: readonly OperativeId[] = frame.survivorIds;

  if (finalOutcome === "E") {
    // Appendix B.1 #2: Detection E permanently removes transport + all aboard + all their possessions
    nextTransports[frame.transportId] = {
      ...transport,
      zone: "removed",
      environId: null,
      ownerOperativeId: null,
      damaged: false,
    };
    const aboardSet = new Set<OperativeId>(frame.survivorIds);
    for (const opId of aboardSet) {
      const op = nextOps[opId];
      if (op !== undefined) {
        nextOps[opId] = {
          ...op,
          lane: "eliminated",
          environId: null,
          detected: true,
          transportId: null,
          guardedById: null,
        };
      }
    }
    for (const [posId, pos] of Object.entries(nextPossessions)) {
      if (pos.ownerOperativeId !== null && aboardSet.has(pos.ownerOperativeId)) {
        nextPossessions[posId] = {
          ...pos,
          zone: "removed",
          ownerOperativeId: null,
          declaredInContext: null,
        };
      }
    }
    survivorIds = [];
  } else if (finalOutcome === "Dd") {
    nextTransports[frame.transportId] = {
      ...transport,
      damaged: true,
    };
    for (const opId of frame.survivorIds) {
      const op = nextOps[opId];
      if (op !== undefined) {
        nextOps[opId] = { ...op, detected: true };
      }
    }
  } else if (finalOutcome === "D") {
    for (const opId of frame.survivorIds) {
      const op = nextOps[opId];
      if (op !== undefined) {
        nextOps[opId] = { ...op, detected: true };
      }
    }
  } else {
    // Outcome "U": clears detected (subject to destination contagion when landing)
    for (const opId of frame.survivorIds) {
      const op = nextOps[opId];
      if (op !== undefined) {
        nextOps[opId] = { ...op, detected: false };
      }
    }
  }

  nextState = clearDanglingPrisonerGuards(
    pruneMissionGroupsToActiveMembers({
      ...nextState,
      board: {
        ...currentBoard,
        operatives: nextOps,
        possessions: nextPossessions,
        transports: nextTransports,
      },
    }),
  );

  nextState = appendDomainEvent(nextState, {
    kind: "detection.resolved",
    actorRole: detectorRole,
    visibility: "public",
    payload: {
      planetId: frame.planetId,
      leg: frame.leg,
      transportId: frame.transportId,
      die: roll.value,
      column: profile.finalColumnKey,
      outcome: finalOutcome,
      specialAttack: resolution.specialAttack,
      accumulatedDamage: nextDamage,
    },
  });

  return {
    state: nextState,
    step: {
      kind: "complete",
      result: {
        frameId: frame.frameId,
        kind: "detection",
        status: "completed",
        payload: {
          outcome: finalOutcome,
          specialAttack: resolution.specialAttack,
          accumulatedDamage: nextDamage,
          survivorIds,
        },
      },
    },
  };
};
