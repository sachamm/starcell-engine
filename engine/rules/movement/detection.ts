import type { OperativeId, PossessionId } from "../../core/ids.js";
import { rollDieRouted } from "../../core/rng-adapter.js";
import type { GameState, OperativeState, PossessionState } from "../../core/state.js";
import type { DetectionFrame } from "../../core/frames.js";
import type { FrameHandler, HandlerServices } from "../contracts.js";
import { activatePossessionMode, canActivatePossessionMode, type ActivationCheckContext } from "../possessions/activation.js";
import { isOperableOwnedPossession, resolveProvincePossessionDurability } from "../queries/possessions.js";
import { clearDanglingPrisonerGuards, findPossessionDef, pruneMissionGroupsToActiveMembers } from "../effects/helpers.js";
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

type Flight = Pick<DetectionFrame, "role" | "pilotId" | "survivorIds" | "declaredItemIds" | "planetId" | "transportId">;

function flightItems(state: GameState, frame: Flight) {
  const board = requireBoard(state);
  return [...new Set(frame.declaredItemIds)].filter(id => {
    const pos = board.possessions[id];
    const owner = pos?.ownerOperativeId;
    return pos && isOperableOwnedPossession(pos) && owner != null &&
      (owner === frame.pilotId || frame.survivorIds.includes(owner)) &&
      board.operatives[owner]?.role === frame.role && !board.operatives[owner]?.disabledThisPhase;
  });
}

// The legacy activation API only accepts stack owners. Limit this temporary
// stack view to a validated member of the moving cohort.
function activationView(state: GameState, owner: OperativeState): GameState {
  const board = requireBoard(state);
  return owner.lane !== "in_transit" ? state : { ...state, board: { ...board, operatives: {
    ...board.operatives, [owner.id]: { ...owner, lane: "mission_stack" },
  } } };
}

function legCheck(state: GameState, frame: Flight, ruleContext: HandlerServices["context"]): ActivationCheckContext {
  return {
    trigger: "on_detection_check", activeTurnRole: state.board?.province?.clock.activeRole ?? state.activeTurnRole ?? frame.role,
    currentPhase: "movement", evalContext: {
      ruleContext, actorRole: frame.role, planetId: frame.planetId, memberIds: frame.survivorIds,
    },
  };
}

export function detectionModifiers(state: GameState, frame: Flight, services: HandlerServices) {
  const board = requireBoard(state);
  let context = services.context;
  let declaredItemIds = frame.declaredItemIds;
  if (board.province && declaredItemIds.length) {
    declaredItemIds = flightItems(state, frame);
    const { campaign } = context;
    const catalog = campaign.possessions;
    const check = legCheck(state, frame, context);
    // Providers read all modes on a declared item. Exclude exhausted and
    // out-of-window modes before calculating the column, without spending a use.
    const possessions = catalog.possessions.map(def => {
      if (!declaredItemIds.includes(def.id)) return def;
      const owner = board.operatives[board.possessions[def.id]!.ownerOperativeId!]!;
      const view = activationView(state, owner);
      const modes = def.modes.filter(m => canActivatePossessionMode(view, def.id, m.id, check).ok);
      return { ...def, modes };
    });
    context = { ...context, campaign: { ...campaign, possessions: { ...catalog, possessions } } };
  }
  let effectivePdbDelta = 0, extraColumnShift = 0, ignorePilotNavCap = false;
  for (const mod of services.modifiers.forHook("detection")) {
    const res = mod.evaluate(state, {
      planetId: frame.planetId, transportId: frame.transportId, pilotId: frame.pilotId,
      declaredItemIds, role: frame.role,
    }, context);
    if (typeof res["effectivePdbDelta"] === "number") effectivePdbDelta += res["effectivePdbDelta"];
    if (typeof res["columnShift"] === "number") extraColumnShift += res["columnShift"];
    if (typeof res["shift"] === "number") extraColumnShift += res["shift"];
    if (board.province && res["ignorePilotNavCap"] === true) ignorePilotNavCap = true;
  }
  return { effectivePdbDelta, extraColumnShift, ignorePilotNavCap };
}

/** Commit declarations only after the leg is accepted, using the pre-breakdown profile. */
export function activateDetectionLeg(state: GameState, frame: Flight, services: HandlerServices) {
  if (state.board?.province === undefined) return state;
  const { campaign } = services.context;
  for (const id of flightItems(state, frame)) {
    const def = findPossessionDef(campaign, id);
    if (!def) continue;
    for (const mode of def.modes) {
      if (mode.trigger !== "on_detection_check" && !(mode.trigger === "passive" &&
        mode.durability.kind === "breakdown" && mode.durability.rollCadence === "per_use")) continue;
      const board = requireBoard(state);
      const pos = board.possessions[id];
      if (!pos || !isOperableOwnedPossession(pos)) break;
      const owner = board.operatives[pos.ownerOperativeId!]!;
      const activationState = activationView(state, owner);
      const durability = mode.durability.kind === "breakdown" && !def.nonRepairable
        ? { ...mode.durability, returnToDeck: false } : mode.durability;
      const activationMode = { ...mode, durability, effects: mode.effects.filter(e => e.kind !== "modify_stat") };
      const catalog = campaign.possessions;
      const possessions = catalog.possessions.map(p => p === def
        ? { ...def, modes: def.modes.map(m => m === mode ? activationMode : m) } : p);
      const options = { contextTag: "on_detection_check", skipPersistingStatModifiers: true };
      const check = legCheck(state, frame, {
        ...services.context, campaign: { ...campaign, possessions: { ...catalog, possessions } },
      });
      const result = activatePossessionMode(activationState, id, mode.id, check, options);
      if (result.state === activationState) continue;
      const next = requireBoard(result.state);
      const after = next.possessions[id]!;
      const disposition = resolveProvincePossessionDurability(def, mode.durability, result.brokeDown);
      const item = { ...after, ...disposition, ...(disposition.zone === "owned" ? {} :
        { ownerOperativeId: null, declaredInContext: null }) };
      const op = next.operatives[owner.id];
      state = { ...result.state, board: { ...next,
        operatives: owner.lane === "in_transit" && op?.lane === "mission_stack"
          ? { ...next.operatives, [owner.id]: { ...op, lane: "in_transit" } } : next.operatives,
        possessions: { ...next.possessions, [id]: item },
      } };
    }
  }
  return state;
}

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

  const { effectivePdbDelta, extraColumnShift, ignorePilotNavCap } = detectionModifiers(state, frame, services);

  const alreadyDetected =
    pilot.detected ||
    frame.survivorIds.some((id) => board.operatives[id]?.detected === true);

  const profile = buildDetectionProfile({
    maneuver: transportDef.maneuver,
    pilotNavigation: pilotDef.navigation,
    ignorePilotNavCap: transportDef.ignorePilotNavCap || ignorePilotNavCap,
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

  state = activateDetectionLeg(state, frame, services);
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

  let { nextState, survivorIds } = applyDetectionOutcome({ ...state, rng: roll.next }, frame, finalOutcome);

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

export function applyDetectionOutcome(
  nextState: GameState, frame: Pick<DetectionFrame, "transportId" | "survivorIds">,
  finalOutcome: NonNullable<DetectionFrame["outcome"]>,
) {
  const currentBoard = requireBoard(nextState);
  const transport = currentBoard.transports[frame.transportId]!;
  const nextOps: Record<OperativeId, OperativeState> = { ...currentBoard.operatives };
  const nextPossessions: Record<PossessionId, PossessionState> = { ...currentBoard.possessions };
  const nextTransports = { ...currentBoard.transports };
  let survivorIds: readonly OperativeId[] = frame.survivorIds;

  if (finalOutcome === "E") {
    // Appendix B.1 #2: Detection E permanently removes transport + all aboard + all their possessions
    nextTransports[frame.transportId] = {
      ...transport,
      zone: "removed",
      ...(currentBoard.province && { planetId: null, driftSystemId: null, orbitalStackKind: null, currentMilitaryUnitId: null }),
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
          ...(currentBoard.province && { planetId: null, driftSystemId: null, orbitalStackKind: null, currentMilitaryUnitId: null }),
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

  return { nextState, survivorIds };
}
