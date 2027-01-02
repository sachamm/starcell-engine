import type {
  DefenseFireFrame,
  DetectionFrame,
  MovementFrame,
} from "../../core/frames.js";
import type { OperativeId, UnitId } from "../../core/ids.js";
import type { GameState, OperativeState, TransportState, UnitState } from "../../core/state.js";
import type { FrameHandler } from "../contracts.js";
import { clearDanglingPrisonerGuards } from "../effects/helpers.js";
import {
  allocateFrameId,
  appendDomainEvent,
  applyMissionStackContagion,
  findCharacterDef,
  findTransportDef,
  findUnitTemplate,
  getActualController,
  opponentOf,
  requireBoard,
} from "../politics/state-helpers.js";
import { getDefenseFireColumnIndex } from "../tables/military-crt.js";

/**
 * Handles `MovementFrame` across all 3 movement modes:
 * - `"foot"`: same-planet move clearing `detected = false`, then applying destination contagion.
 * - `"transport"`: owner must pilot with `navigation >= 1` (ERR-13); intra-planet single Detection,
 *   inter-planet departure then arrival Detection (`ERR-01` ineligible departure clear;
 *   `Dd` departure + `U` arrival clears `detected` while still losing damaged transport).
 * - `"military_escort"`: immune to Detection (`SS-DET-05`); triggers optional `DefenseFireFrame`
 *   on Level 1/2 `up` enemy-controlled bases; handles `RUL-05` escort destruction cleanly.
 */
export const movementFrameHandler: FrameHandler<"movement"> = (
  state,
  frame,
  services,
  input,
) => {
  const board = requireBoard(state);
  const config = services.context.ruleset.config;
  const enemyRole = opponentOf(frame.role);

  const originEnv =
    frame.originEnvironId !== null ? board.environs[frame.originEnvironId] : undefined;
  const destEnv = board.environs[frame.destinationEnvironId];
  if (destEnv === undefined) {
    return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
  }
  const originPlanetId = originEnv?.planetId ?? null;
  const destPlanetId = destEnv.planetId;
  const isIntraPlanet = originPlanetId !== null && originPlanetId === destPlanetId;

  // --- FOOT MOVEMENT ---
  if (frame.mode === "foot") {
    // Re-check same-planet adjacency (except Turn-1 from-space entry where originEnvironId === null)
    if (frame.originEnvironId !== null && !isIntraPlanet) {
      return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
    }
    if (frame.passengerIds.length === 0) {
      return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
    }
    const nextOps: Record<OperativeId, OperativeState> = { ...board.operatives };
    for (const opId of frame.passengerIds) {
      const op = nextOps[opId];
      if (op === undefined) {
        return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
      }
      // Re-check ownership, lane, disabled/moved status, and origin
      const validLane =
        frame.originEnvironId === null
          ? op.lane === "in_transit"
          : op.lane === "mission_stack" && op.environId === frame.originEnvironId;
      if (
        op.role !== frame.role ||
        !validLane ||
        op.disabledThisPhase ||
        op.movedThisSegment
      ) {
        return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
      }
      nextOps[opId] = {
        ...op,
        environId: frame.destinationEnvironId,
        lane: "mission_stack",
        detected: false, // Surface foot clear
        movedThisSegment: true,
        actedThisTurn: true,
      };
    }
    let nextBoard = { ...board, operatives: nextOps };
    nextBoard = applyMissionStackContagion(
      nextBoard,
      frame.destinationEnvironId,
      frame.role,
    );
    let nextState: GameState = clearDanglingPrisonerGuards({ ...state, board: nextBoard });
    nextState = appendDomainEvent(nextState, {
      kind: "movement.foot_completed",
      actorRole: frame.role,
      visibility: "public",
      payload: {
        originEnvironId: frame.originEnvironId,
        destinationEnvironId: frame.destinationEnvironId,
        operativeIds: frame.passengerIds,
      },
    });
    return {
      state: nextState,
      step: {
        kind: "complete",
        result: {
          frameId: frame.frameId,
          kind: "movement",
          status: "completed",
          payload: { mode: "foot", destinationEnvironId: frame.destinationEnvironId },
        },
      },
    };
  }

  // --- TRANSPORT MOVEMENT ---
  if (frame.mode === "transport") {
    // Handle Detection "E" (or zero survivors) before validating ownerOperativeId,
    // since Detection "E" removes the transport and clears ownerOperativeId = null.
    if (input.kind === "child_complete" && input.result.kind === "detection") {
      const outcome = input.result.payload["outcome"] as "U" | "D" | "Dd" | "E" | undefined;
      const survivorIds =
        (input.result.payload["survivorIds"] as readonly OperativeId[] | undefined) ?? [];
      if (outcome === "E" || survivorIds.length === 0) {
        return {
          state,
          step: {
            kind: "complete",
            result: {
              frameId: frame.frameId,
              kind: "movement",
              status: "completed",
              payload: { mode: "transport", destroyed: true },
            },
          },
        };
      }
    }

    if (frame.transportId === null) {
      return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
    }
    const transport = board.transports[frame.transportId];
    const transportDef = findTransportDef(services.context.campaign, frame.transportId);
    if (transport === undefined || transportDef === undefined) {
      return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
    }
    const pilotId = transport.ownerOperativeId;
    if (pilotId === null) {
      return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
    }
    const pilotDef = findCharacterDef(services.context.campaign, pilotId);
    if (pilotDef === undefined || pilotDef.navigation < 1) {
      // ERR-13: only owner may pilot and navigation >= 1 is required
      return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
    }

    const aboardIds: readonly OperativeId[] = frame.passengerIds.includes(pilotId)
      ? frame.passengerIds
      : [pilotId, ...frame.passengerIds];
    const uniqueAboardIds = [...new Set(aboardIds)];
    if (uniqueAboardIds.length !== aboardIds.length) {
      return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
    }
    // RC2-P2-5: Enforce transport passenger capacity (total party size <= transport.passengers)
    if (uniqueAboardIds.length > transportDef.passengers) {
      return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
    }

    // Enter -> place cohort in_transit and run departure (or intra-planet) check
    if (input.kind === "enter") {
      // Re-check transport ownership and zone
      if (transport.role !== frame.role || transport.movedThisSegment) {
        return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
      }
      if (frame.originEnvironId === null) {
        if (transport.zone !== "in_transit") {
          return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
        }
      } else if (transport.zone !== "on_map") {
        return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
      }
      // Re-check ownership, lane, and origin for all aboard operatives
      for (const opId of uniqueAboardIds) {
        const op = board.operatives[opId];
        if (op === undefined || op.role !== frame.role || op.disabledThisPhase || op.movedThisSegment) {
          return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
        }
        if (frame.originEnvironId === null) {
          if (op.lane !== "in_transit") {
            return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
          }
        } else if (op.lane !== "mission_stack" || op.environId !== frame.originEnvironId) {
          return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
        }
      }
      // RC2-P2-6: Validate declaredItemIds (no duplicates, owner must be aboard)
      const declaredItemIds = frame.declaredItemIds ?? [];
      const seenItems = new Set<string>();
      const aboardSet = new Set<string>(uniqueAboardIds);
      for (const itemId of declaredItemIds) {
        if (seenItems.has(itemId)) {
          return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
        }
        seenItems.add(itemId);
        const pos = board.possessions[itemId];
        if (
          pos === undefined ||
          pos.zone !== "owned" ||
          pos.ownerOperativeId === null ||
          !aboardSet.has(pos.ownerOperativeId)
        ) {
          return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
        }
      }
      const nextOps: Record<OperativeId, OperativeState> = { ...board.operatives };
      for (const opId of aboardIds) {
        const op = nextOps[opId];
        if (op !== undefined) {
          nextOps[opId] = {
            ...op,
            lane: "in_transit",
            environId: null,
            movedThisSegment: true,
            actedThisTurn: op.id === pilotId ? true : op.actedThisTurn,
          };
        }
      }
      const nextTransports: Record<string, TransportState> = {
        ...board.transports,
        [transport.id]: {
          ...transport,
          zone: "in_transit",
          environId: null,
          movedThisSegment: true,
        },
      };
      let nextState: GameState = {
        ...state,
        board: { ...board, operatives: nextOps, transports: nextTransports },
      };

      if (isIntraPlanet) {
        const planet = requireBoard(nextState).planets[destPlanetId]!;
        const enemyControlsUpBase =
          planet.pdbStatus === "up" &&
          getActualController(requireBoard(nextState), destPlanetId, config) === enemyRole;
        if (enemyControlsUpBase) {
          const b2 = requireBoard(nextState);
          const { frameId: childId, allocators } = allocateFrameId(b2, "detect");
          const detectFrame: DetectionFrame = {
            kind: "detection",
            frameId: childId,
            role: frame.role,
            leg: "intra_planet",
            planetId: destPlanetId,
            baseLevel: planet.pdbLevel,
            transportId: transport.id,
            pilotId,
            declaredItemIds,
            outcome: null,
            accumulatedDamage: transport.damaged ? 1 : 0,
            survivorIds: aboardIds,
          };
          const parentFrame: MovementFrame = { ...frame, stage: "landing" };
          return {
            state: { ...nextState, board: { ...b2, allocators } },
            step: { kind: "push", parent: parentFrame, child: detectFrame },
          };
        }
        return finishTransportLanding(nextState, frame, aboardIds, false);
      }

      // Inter-planet (or "from space" if originPlanetId === null)
      if (originPlanetId !== null) {
        const originPlanet = requireBoard(nextState).planets[originPlanetId]!;
        const enemyControlsOriginUpBase =
          originPlanet.pdbStatus === "up" &&
          getActualController(requireBoard(nextState), originPlanetId, config) === enemyRole;
        if (enemyControlsOriginUpBase) {
          const b2 = requireBoard(nextState);
          const { frameId: childId, allocators } = allocateFrameId(b2, "detect_dep");
          const detectFrame: DetectionFrame = {
            kind: "detection",
            frameId: childId,
            role: frame.role,
            leg: "departure",
            planetId: originPlanetId,
            baseLevel: originPlanet.pdbLevel,
            transportId: transport.id,
            pilotId,
            declaredItemIds,
            outcome: null,
            accumulatedDamage: transport.damaged ? 1 : 0,
            survivorIds: aboardIds,
          };
          const parentFrame: MovementFrame = { ...frame, stage: "arrival_check" };
          return {
            state: { ...nextState, board: { ...b2, allocators } },
            step: { kind: "push", parent: parentFrame, child: detectFrame },
          };
        }

        // ERR-01: Ineligible departure clears detected = false before arrival check
        const b2 = requireBoard(nextState);
        const clearedOps: Record<OperativeId, OperativeState> = { ...b2.operatives };
        for (const opId of aboardIds) {
          const op = clearedOps[opId];
          if (op !== undefined && op.detected) {
            clearedOps[opId] = { ...op, detected: false };
          }
        }
        nextState = { ...nextState, board: { ...b2, operatives: clearedOps } };
      }

      // Proceed directly to arrival check
      return runTransportArrivalCheck(nextState, frame, destPlanetId, transport.id, pilotId, aboardIds, 0, config, enemyRole);
    }

    // Returning from departure or arrival DetectionFrame
    if (input.kind === "child_complete") {
      const outcome = input.result.payload["outcome"] as "U" | "D" | "Dd" | "E" | undefined;
      const accumulatedDamage = Number(input.result.payload["accumulatedDamage"] ?? 0);
      const survivorIds = (input.result.payload["survivorIds"] as readonly OperativeId[] | undefined) ?? [];

      if (outcome === "E" || survivorIds.length === 0) {
        return {
          state,
          step: {
            kind: "complete",
            result: {
              frameId: frame.frameId,
              kind: "movement",
              status: "completed",
              payload: { mode: "transport", destroyed: true },
            },
          },
        };
      }

      if (frame.stage === "arrival_check") {
        return runTransportArrivalCheck(
          state,
          frame,
          destPlanetId,
          transport.id,
          pilotId,
          survivorIds,
          accumulatedDamage,
          config,
          enemyRole,
        );
      }

      // stage === "landing"
      const transportDamaged = accumulatedDamage > 0 || requireBoard(state).transports[transport.id]?.damaged === true;
      return finishTransportLanding(state, frame, survivorIds, transportDamaged);
    }
  }

  // --- MILITARY ESCORT MOVEMENT ---
  if (frame.mode === "military_escort") {
    if (input.kind === "enter") {
      // RC2-P1-3: Require valid non-null originEnvironId so departure defense fire can never be skipped.
      if (
        frame.escortUnitIds.length === 0 ||
        frame.originEnvironId === null ||
        originEnv === undefined
      ) {
        return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
      }
      const nextUnits: Record<UnitId, UnitState> = { ...board.units };
      for (const uId of frame.escortUnitIds) {
        const u = nextUnits[uId];
        if (
          u === undefined ||
          u.role !== frame.role ||
          u.status !== "on_map" ||
          u.movedThisSegment ||
          u.environId !== frame.originEnvironId
        ) {
          return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
        }
        // R2-P2-10: Enforce template mobile flag in movement
        const tpl = findUnitTemplate(services.context.campaign, u.templateId);
        if (tpl === undefined || !tpl.mobile) {
          return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
        }
        nextUnits[uId] = {
          ...u,
          status: "in_transit",
          environId: null,
          movedThisSegment: true,
        };
      }
      const nextOps: Record<OperativeId, OperativeState> = { ...board.operatives };
      for (const opId of frame.passengerIds) {
        const op = nextOps[opId];
        // RC2-P1-3: Reject prisoners/eliminated/reserve/in_transit passengers!
        if (
          op === undefined ||
          op.role !== frame.role ||
          (op.lane !== "mission_stack" && op.lane !== "military_stack") ||
          op.disabledThisPhase ||
          op.movedThisSegment ||
          op.environId !== frame.originEnvironId
        ) {
          return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
        }
        nextOps[opId] = {
          ...op,
          lane: "in_transit",
          environId: null,
          movedThisSegment: true,
        };
      }
      const nextTransports: Record<string, TransportState> = { ...board.transports };
      if (frame.transportId !== null) {
        const tr = nextTransports[frame.transportId];
        // RC2-P1-3: Validate transport ownership, zone, and origin (reject enemy transports)
        if (
          tr === undefined ||
          tr.role !== frame.role ||
          tr.zone !== "on_map" ||
          tr.movedThisSegment ||
          tr.environId !== frame.originEnvironId
        ) {
          return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
        }
        nextTransports[frame.transportId] = {
          ...tr,
          zone: "in_transit",
          environId: null,
          movedThisSegment: true,
        };
      }

      let nextState: GameState = {
        ...state,
        board: {
          ...board,
          units: nextUnits,
          operatives: nextOps,
          transports: nextTransports,
        },
      };

      if (board.province && frame.frozenEscortedPrisonerIds === undefined) {
        const guards = new Set([...frame.escortUnitIds, ...frame.passengerIds]);
        const prisoners = Object.values(board.operatives).filter(op => op.lane === "prisoner" &&
          op.guardedById !== null && guards.has(op.guardedById)).map(op => op.id);
        if (prisoners.length) frame = { ...frame, frozenEscortedPrisonerIds: prisoners };
      }

      // Departure defense base fire (if inter-planet and origin has enemy-controlled Level 1/2 up base)
      if (!isIntraPlanet && originPlanetId !== null) {
        const originPlanet = requireBoard(nextState).planets[originPlanetId]!;
        const canFireOrigin =
          originPlanet.pdbStatus === "up" &&
          getDefenseFireColumnIndex(originPlanet.pdbLevel) !== null &&
          getActualController(requireBoard(nextState), originPlanetId, config) === enemyRole;
        if (canFireOrigin) {
          const b2 = requireBoard(nextState);
          const { frameId: childId, allocators } = allocateFrameId(b2, "def_fire_dep");
          const fireFrame: DefenseFireFrame = {
            kind: "defense_fire",
            frameId: childId,
            attackerRole: enemyRole,
            targetRole: frame.role,
            planetId: originPlanetId,
            destinationEnvironId: frame.destinationEnvironId,
            frozenCohortUnitIds: frame.escortUnitIds,
            frozenProfile: { pdbLevel: originPlanet.pdbLevel },
            rolledUnitLosses: null,
            returnBaseDamage: null,
            destinationSurvivorsHandled: false,
          };
          const parentFrame: MovementFrame = { ...frame, stage: "arrival_check" };
          return {
            state: { ...nextState, board: { ...b2, allocators } },
            step: { kind: "push", parent: parentFrame, child: fireFrame },
          };
        }
      }

      return runEscortArrivalFireOrLand(
        nextState,
        frame,
        destPlanetId,
        frame.escortUnitIds,
        isIntraPlanet,
        config,
        enemyRole,
      );
    }

    if (input.kind === "child_complete") {
      const escortDestroyed = input.result.payload["escortDestroyed"] === true;
      const survivingUnitIds =
        (input.result.payload["survivingUnitIds"] as readonly UnitId[] | undefined) ?? [];
      if (board.province && frame.frozenEscortedPrisonerIds?.length) {
        const operatives = { ...board.operatives };
        const host = escortDestroyed ? undefined : [...survivingUnitIds].sort((a, b) =>
          (board.units[a]?.creationOrdinal ?? Infinity) - (board.units[b]?.creationOrdinal ?? Infinity))[0];
        for (const id of frame.frozenEscortedPrisonerIds) {
          const op = operatives[id];
          if (op?.lane !== "prisoner") continue;
          if (!host) {
            operatives[id] = { ...op, lane: "mission_stack", guardedById: null, currentMilitaryUnitId: null,
              environId: frame.destinationEnvironId };
          } else if (!op.guardedById || (frame.escortUnitIds.includes(op.guardedById) && !survivingUnitIds.includes(op.guardedById))) {
            operatives[id] = { ...op, guardedById: host };
          }
        }
        state = { ...state, board: { ...board, operatives } };
      }
      if (escortDestroyed || survivingUnitIds.length === 0) {
        return {
          state,
          step: {
            kind: "complete",
            result: {
              frameId: frame.frameId,
              kind: "movement",
              status: "completed",
              payload: { mode: "military_escort", escortDestroyed: true },
            },
          },
        };
      }

      if (frame.stage === "arrival_check") {
        return runEscortArrivalFireOrLand(
          state,
          frame,
          destPlanetId,
          survivingUnitIds,
          isIntraPlanet,
          config,
          enemyRole,
        );
      }

      return finishEscortLanding(state, frame, survivingUnitIds);
    }
  }

  return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
};

function runTransportArrivalCheck(
  state: GameState,
  frame: MovementFrame,
  destPlanetId: string,
  transportId: string,
  pilotId: OperativeId,
  survivorIds: readonly OperativeId[],
  accumulatedDamage: number,
  config: Parameters<typeof getActualController>[2],
  enemyRole: "insurgent" | "hegemony",
): { readonly state: GameState; readonly step: ReturnType<FrameHandler<"movement">>["step"] } {
  const board = requireBoard(state);
  const destPlanet = board.planets[destPlanetId]!;
  const enemyControlsDestUpBase =
    destPlanet.pdbStatus === "up" &&
    getActualController(board, destPlanetId, config) === enemyRole;

  if (enemyControlsDestUpBase) {
    const { frameId: childId, allocators } = allocateFrameId(board, "detect_arr");
    const declaredItemIds = frame.declaredItemIds ?? [];
    const detectFrame: DetectionFrame = {
      kind: "detection",
      frameId: childId,
      role: frame.role,
      leg: "arrival",
      planetId: destPlanetId,
      baseLevel: destPlanet.pdbLevel,
      transportId,
      pilotId,
      declaredItemIds,
      outcome: null,
      accumulatedDamage,
      survivorIds,
    };
    const parentFrame: MovementFrame = { ...frame, stage: "landing" };
    return {
      state: { ...state, board: { ...board, allocators } },
      step: { kind: "push", parent: parentFrame, child: detectFrame },
    };
  }

  const damaged = accumulatedDamage > 0 || board.transports[transportId]?.damaged === true;
  return finishTransportLanding(state, frame, survivorIds, damaged);
}

function finishTransportLanding(
  state: GameState,
  frame: MovementFrame,
  survivorIds: readonly OperativeId[],
  transportDamaged: boolean,
): { readonly state: GameState; readonly step: ReturnType<FrameHandler<"movement">>["step"] } {
  const board = requireBoard(state);
  const nextOps: Record<OperativeId, OperativeState> = { ...board.operatives };
  for (const opId of survivorIds) {
    const op = nextOps[opId];
    if (op !== undefined) {
      nextOps[opId] = {
        ...op,
        lane: "mission_stack",
        environId: frame.destinationEnvironId,
        transportId:
          transportDamaged && op.transportId === frame.transportId
            ? null
            : op.transportId,
      };
    }
  }

  const nextTransports: Record<string, TransportState> = { ...board.transports };
  if (frame.transportId !== null && nextTransports[frame.transportId] !== undefined) {
    const t = nextTransports[frame.transportId]!;
    if (transportDamaged) {
      // Dd transport lost upon arrival (returned to Possession Deck)
      nextTransports[frame.transportId] = {
        ...t,
        zone: "deck",
        environId: null,
        ownerOperativeId: null,
        damaged: false,
      };
    } else {
      nextTransports[frame.transportId] = {
        ...t,
        zone: "on_map",
        environId: frame.destinationEnvironId,
        damaged: false,
      };
    }
  }

  let nextBoard = { ...board, operatives: nextOps, transports: nextTransports };
  nextBoard = applyMissionStackContagion(
    nextBoard,
    frame.destinationEnvironId,
    frame.role,
  );
  let nextState: GameState = clearDanglingPrisonerGuards({ ...state, board: nextBoard });
  nextState = appendDomainEvent(nextState, {
    kind: "movement.transport_landed",
    actorRole: frame.role,
    visibility: "public",
    payload: {
      destinationEnvironId: frame.destinationEnvironId,
      transportId: frame.transportId,
      transportLostToDamage: transportDamaged,
      survivorIds,
    },
  });

  return {
    state: nextState,
    step: {
      kind: "complete",
      result: {
        frameId: frame.frameId,
        kind: "movement",
        status: "completed",
        payload: {
          mode: "transport",
          destinationEnvironId: frame.destinationEnvironId,
          transportLostToDamage: transportDamaged,
          survivorIds,
        },
      },
    },
  };
}

function runEscortArrivalFireOrLand(
  state: GameState,
  frame: MovementFrame,
  destPlanetId: string,
  survivingUnitIds: readonly UnitId[],
  isIntraPlanet: boolean,
  config: Parameters<typeof getActualController>[2],
  enemyRole: "insurgent" | "hegemony",
): { readonly state: GameState; readonly step: ReturnType<FrameHandler<"movement">>["step"] } {
  const board = requireBoard(state);
  const destPlanet = board.planets[destPlanetId]!;
  const canFireDest =
    !isIntraPlanet &&
    destPlanet.pdbStatus === "up" &&
    getDefenseFireColumnIndex(destPlanet.pdbLevel) !== null &&
    getActualController(board, destPlanetId, config) === enemyRole;

  if (canFireDest) {
    const { frameId: childId, allocators } = allocateFrameId(board, "def_fire_arr");
    const fireFrame: DefenseFireFrame = {
      kind: "defense_fire",
      frameId: childId,
      attackerRole: enemyRole,
      targetRole: frame.role,
      planetId: destPlanetId,
      destinationEnvironId: frame.destinationEnvironId,
      frozenCohortUnitIds: survivingUnitIds,
      frozenProfile: { pdbLevel: destPlanet.pdbLevel },
      rolledUnitLosses: null,
      returnBaseDamage: null,
      destinationSurvivorsHandled: false,
    };
    const parentFrame: MovementFrame = {
      ...frame,
      escortUnitIds: survivingUnitIds,
      stage: "landing",
    };
    return {
      state: { ...state, board: { ...board, allocators } },
      step: { kind: "push", parent: parentFrame, child: fireFrame },
    };
  }

  return finishEscortLanding(state, frame, survivingUnitIds);
}

function finishEscortLanding(
  state: GameState,
  frame: MovementFrame,
  survivingUnitIds: readonly UnitId[],
): { readonly state: GameState; readonly step: ReturnType<FrameHandler<"movement">>["step"] } {
  const board = requireBoard(state);
  const nextUnits: Record<UnitId, UnitState> = { ...board.units };
  for (const uId of survivingUnitIds) {
    const u = nextUnits[uId];
    if (u !== undefined) {
      nextUnits[uId] = {
        ...u,
        status: "on_map",
        environId: frame.destinationEnvironId,
      };
    }
  }
  const nextOps: Record<OperativeId, OperativeState> = { ...board.operatives };
  if (board.province) {
    for (const id of frame.frozenEscortedPrisonerIds ?? []) {
      const op = nextOps[id];
      if (op?.lane === "prisoner") nextOps[id] = { ...op, environId: frame.destinationEnvironId };
    }
  }
  for (const opId of frame.passengerIds) {
    const op = nextOps[opId];
    if (op !== undefined && op.lane === "in_transit") {
      nextOps[opId] = {
        ...op,
        lane: "military_stack",
        environId: frame.destinationEnvironId,
      };
    }
  }
  const nextTransports: Record<string, TransportState> = { ...board.transports };
  if (frame.transportId !== null && nextTransports[frame.transportId] !== undefined) {
    const t = nextTransports[frame.transportId]!;
    if (t.zone === "in_transit") {
      nextTransports[frame.transportId] = {
        ...t,
        zone: "on_map",
        environId: frame.destinationEnvironId,
      };
    }
  }

  let nextState: GameState = clearDanglingPrisonerGuards({
    ...state,
    board: {
      ...board,
      units: nextUnits,
      operatives: nextOps,
      transports: nextTransports,
    },
  });
  nextState = appendDomainEvent(nextState, {
    kind: "movement.escort_landed",
    actorRole: frame.role,
    visibility: "public",
    payload: {
      destinationEnvironId: frame.destinationEnvironId,
      survivingUnitIds,
    },
  });

  return {
    state: nextState,
    step: {
      kind: "complete",
      result: {
        frameId: frame.frameId,
        kind: "movement",
        status: "completed",
        payload: {
          mode: "military_escort",
          destinationEnvironId: frame.destinationEnvironId,
          survivingUnitIds,
        },
      },
    },
  };
}
