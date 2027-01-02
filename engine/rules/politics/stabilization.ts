import { compareOrdinal } from "../../core/canonical.js";
import type { LossAllocationFrame, StabilizationFrame } from "../../core/frames.js";
import type { EntityId, EnvironId, OperativeId, PlanetId, Role, TransportId, UnitId } from "../../core/ids.js";
import type {
  EnvironState,
  GameState,
  OperativeState,
  PlanetState,
  StarSystemBoardState,
  TransportState,
} from "../../core/state.js";
import type { FrameHandler } from "../contracts.js";
import type { ProvinceState } from "../province/types.js";
import { evaluateInstantVictory, evaluateProvinceVictory } from "../victory.js";
import {
  allocateFrameId,
  appendDomainEvent,
  applyMissionStackContagion,
  evaluatePlanetControl,
  findEnvironDef,
  findTransportDef,
  getOnMapUnitsInEnviron,
  getOperativesInEnviron,
  makePrompt,
  opponentOf,
  requireBoard,
} from "./state-helpers.js";

export function provinceSpaceGuardIds(board: StarSystemBoardState, prisoner: OperativeState): EntityId[] {
  const captor = opponentOf(prisoner.role);
  const { driftSystemId, planetId } = prisoner;
  const stacks = (board.province as ProvinceState).driftStacks;
  const entry = driftSystemId && Object.values(stacks ?? {}).find(s =>
    s.driftSystemId === driftSystemId && s.operativeIds.includes(prisoner.id));
  if (driftSystemId ? !entry : !planetId) return [];
  const ops = Object.values(board.operatives).filter(o =>
    o.role === captor && o.environId === null && (o.lane === "mission_stack" || o.lane === "military_stack") &&
    (entry ? o.driftSystemId === driftSystemId && entry.operativeIds.includes(o.id)
      : !o.driftSystemId && o.planetId === planetId));
  const units = Object.values(board.units).filter(u =>
    u.role === captor && u.environId === null &&
    (entry ? u.status === "in_drift" && u.driftSystemId === driftSystemId && entry.memberUnitIds.includes(u.id)
      : u.status === "in_orbit" && u.planetId === planetId));
  return [...ops.map(o => o.id), ...units.map(u => u.id)];
}

/**
 * Resumable `StabilizationFrame` handler executing atomic boundary reconciliation:
 * 1. Custody assignment (`custody.assignGuard`) or automatic prisoner release if no guard exists.
 * 2. Transport reassignment (`custody.reassignTransport`), permanent removal of unstacked exclusive officer craft, or return to deck.
 * 3. Stacking overflow (`stack.overflow` via `LossAllocationFrame`).
 * 4. Control fixpoint (Control Matrix Note 3: `rebellion_stopped` + Hegemony-only -> instant `hegemony_controlled`; camp removal on dissent/unrest/rebellion).
 * 5. Instant Victory check (`RUL-08` / `RUL-09`).
 */
export const stabilizationFrameHandler: FrameHandler<"stabilization"> = (
  state,
  frame,
  services,
  input,
) => {
  let nextState = state;
  let currentFrame: StabilizationFrame = frame;

  // Handle pending action responses before resuming stabilization loop
  if (input.kind === "action") {
    const b = requireBoard(nextState);
    if (input.action.kind === "custody.assignGuard") {
      const prisonerId = input.action.payload["prisonerId"] as OperativeId;
      const guardId = input.action.payload["guardId"] as EntityId;
      const prisoner = b.operatives[prisonerId];
      if (prisoner === undefined || prisoner.lane !== "prisoner" ||
          (b.province && prisoner.environId === null && (input.role !== opponentOf(prisoner.role) ||
            prisonerId !== currentFrame.pendingCustodyIds[0] || !provinceSpaceGuardIds(b, prisoner).includes(guardId)))) {
        return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
      }
      nextState = {
        ...nextState,
        board: {
          ...b,
          operatives: {
            ...b.operatives,
            [prisonerId]: { ...prisoner, guardedById: guardId },
          },
        },
      };
      currentFrame = {
        ...currentFrame,
        pendingCustodyIds: currentFrame.pendingCustodyIds.filter((id) => id !== prisonerId),
      };
    } else if (input.action.kind === "custody.reassignTransport") {
      const transportId = input.action.payload["transportId"] as TransportId;
      const newOwnerId = (input.action.payload["ownerOperativeId"] as OperativeId | null | undefined) ?? null;
      const transport = b.transports[transportId];
      if (transport === undefined) {
        return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
      }
      const nextTransports: Record<TransportId, TransportState> = { ...b.transports };
      const nextOps: Record<OperativeId, OperativeState> = { ...b.operatives };
      if (newOwnerId === null) {
        if (transport.ownerOperativeId !== null && nextOps[transport.ownerOperativeId] !== undefined) {
          const prevOwner = nextOps[transport.ownerOperativeId]!;
          if (prevOwner.transportId === transportId) {
            nextOps[prevOwner.id] = { ...prevOwner, transportId: null };
          }
        }
        nextTransports[transportId] = {
          ...transport,
          zone: "deck",
          environId: null,
          ownerOperativeId: null,
          damaged: false,
        };
      } else {
        const ownerOp = nextOps[newOwnerId];
        if (ownerOp === undefined) {
          return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
        }
        if (
          transport.ownerOperativeId !== null &&
          transport.ownerOperativeId !== newOwnerId &&
          nextOps[transport.ownerOperativeId] !== undefined
        ) {
          const prevOwner = nextOps[transport.ownerOperativeId]!;
          if (prevOwner.transportId === transportId) {
            nextOps[prevOwner.id] = { ...prevOwner, transportId: null };
          }
        }
        nextTransports[transportId] = {
          ...transport,
          ownerOperativeId: newOwnerId,
        };
        nextOps[newOwnerId] = {
          ...ownerOp,
          transportId,
        };
      }
      nextState = {
        ...nextState,
        board: { ...b, transports: nextTransports, operatives: nextOps },
      };
      currentFrame = {
        ...currentFrame,
        pendingTransportReassignments: currentFrame.pendingTransportReassignments.filter(
          (id) => id !== transportId,
        ),
      };
    }
  }

  // 1. Custody reconciliation
  while (currentFrame.pendingCustodyIds.length > 0) {
    const prisonerId = currentFrame.pendingCustodyIds[0]!;
    const b = requireBoard(nextState);
    const prisoner = b.operatives[prisonerId];
    if (prisoner === undefined || prisoner.lane !== "prisoner" ||
        (prisoner.environId === null && (!b.province || !(prisoner.planetId || prisoner.driftSystemId)))) {
      currentFrame = {
        ...currentFrame,
        pendingCustodyIds: currentFrame.pendingCustodyIds.slice(1),
      };
      continue;
    }
    const captorRole = opponentOf(prisoner.role);
    const eligibleGuardIds = prisoner.environId === null ? provinceSpaceGuardIds(b, prisoner) : [
      ...getOperativesInEnviron(b, prisoner.environId, captorRole)
        .filter(o => o.lane === "mission_stack" || o.lane === "military_stack").map(o => o.id),
      ...getOnMapUnitsInEnviron(b, prisoner.environId, captorRole).map(u => u.id),
    ];

    if (eligibleGuardIds.length === 0) {
      // No friendly guard left -> prisoner is automatically freed into own mission_stack
      let updatedBoard = {
        ...b,
        operatives: {
          ...b.operatives,
          [prisonerId]: {
            ...prisoner,
            lane: "mission_stack" as const,
            guardedById: null,
            ...(prisoner.environId === null && { currentMilitaryUnitId: null }),
          },
        },
      };
      if (prisoner.environId !== null)
        updatedBoard = applyMissionStackContagion(updatedBoard, prisoner.environId, prisoner.role);
      nextState = { ...nextState, board: updatedBoard };
      nextState = appendDomainEvent(nextState, {
        kind: "custody.prisoner_freed",
        actorRole: null,
        visibility: "public",
        payload: { prisonerId, environId: prisoner.environId, reason: "no_guard_remaining" },
      });
      currentFrame = {
        ...currentFrame,
        pendingCustodyIds: currentFrame.pendingCustodyIds.slice(1),
      };
      continue;
    }

    const prompted = makePrompt(nextState, captorRole, "custody.assignGuard", {
      prisonerId,
      environId: prisoner.environId,
      eligibleGuardIds,
    });
    return {
      state: prompted.state,
      step: {
        kind: "await",
        frame: currentFrame,
        decision: { mode: "single", prompt: prompted.prompt },
      },
    };
  }

  // 2. Transport reassignment reconciliation
  while (currentFrame.pendingTransportReassignments.length > 0) {
    const transportId = currentFrame.pendingTransportReassignments[0]!;
    const b = requireBoard(nextState);
    const transport = b.transports[transportId];
    const tDef = findTransportDef(services.context.campaign, transportId);
    if (transport === undefined || transport.zone !== "on_map" || transport.environId === null) {
      currentFrame = {
        ...currentFrame,
        pendingTransportReassignments: currentFrame.pendingTransportReassignments.slice(1),
      };
      continue;
    }

    // Appendix B.1 #5: Exclusive Hegemony officer transport unstacked from its exclusive pilot is permanently removed
    if (tDef?.exclusivePilotId !== undefined) {
      const pilot = b.operatives[tDef.exclusivePilotId];
      const stillStacked =
        pilot !== undefined &&
        pilot.environId === transport.environId &&
        (pilot.lane === "mission_stack" || pilot.lane === "military_stack");
      if (!stillStacked) {
        const nextOps: Record<OperativeId, OperativeState> = { ...b.operatives };
        for (const op of Object.values(nextOps)) {
          if (op.transportId === transportId) {
            nextOps[op.id] = { ...op, transportId: null };
          }
        }
        nextState = {
          ...nextState,
          board: {
            ...b,
            operatives: nextOps,
            transports: {
              ...b.transports,
              [transportId]: {
                ...transport,
                zone: "removed",
                environId: null,
                ownerOperativeId: null,
              },
            },
          },
        };
        nextState = appendDomainEvent(nextState, {
          kind: "transport.exclusive_removed",
          actorRole: transport.role,
          visibility: "public",
          payload: { transportId, reason: "unstacked_from_exclusive_pilot" },
        });
        currentFrame = {
          ...currentFrame,
          pendingTransportReassignments: currentFrame.pendingTransportReassignments.slice(1),
        };
        continue;
      }
    }

    const coLocatedOps = getOperativesInEnviron(b, transport.environId, transport.role).filter(
      (o) =>
        (o.lane === "mission_stack" || o.lane === "military_stack") &&
        o.transportId === null,
    );
    const coLocatedUnits = getOnMapUnitsInEnviron(b, transport.environId, transport.role);

    if (coLocatedOps.length === 0 && coLocatedUnits.length === 0) {
      // Unstacked transport returns to Possession Deck (clear any dangling owner.transportId)
      const nextOps: Record<OperativeId, OperativeState> = { ...b.operatives };
      for (const op of Object.values(nextOps)) {
        if (op.transportId === transportId) {
          nextOps[op.id] = { ...op, transportId: null };
        }
      }
      nextState = {
        ...nextState,
        board: {
          ...b,
          operatives: nextOps,
          transports: {
            ...b.transports,
            [transportId]: {
              ...transport,
              zone: "deck",
              environId: null,
              ownerOperativeId: null,
              damaged: false,
            },
          },
        },
      };
      currentFrame = {
        ...currentFrame,
        pendingTransportReassignments: currentFrame.pendingTransportReassignments.slice(1),
      };
      continue;
    }

    if (coLocatedOps.length > 0) {
      const prompted = makePrompt(nextState, transport.role, "custody.reassignTransport", {
        transportId,
        environId: transport.environId,
        eligibleOwnerIds: coLocatedOps.map((o) => o.id),
      });
      return {
        state: prompted.state,
        step: {
          kind: "await",
          frame: currentFrame,
          decision: { mode: "single", prompt: prompted.prompt },
        },
      };
    }

    // Stacked with friendly military only (no unattached operative) -> remains on_map unowned
    currentFrame = {
      ...currentFrame,
      pendingTransportReassignments: currentFrame.pendingTransportReassignments.slice(1),
    };
  }

  // 3. Stacking overflow reconciliation
  while (currentFrame.pendingStackOverflowEnvironIds.length > 0) {
    const envId = currentFrame.pendingStackOverflowEnvironIds[0]!;
    const b = requireBoard(nextState);
    const envDef = findEnvironDef(services.context.campaign, envId);
    if (envDef === undefined) {
      currentFrame = {
        ...currentFrame,
        pendingStackOverflowEnvironIds: currentFrame.pendingStackOverflowEnvironIds.slice(1),
      };
      continue;
    }

    let pushedOverflow = false;
    for (const role of ["insurgent", "hegemony"] as const) {
      const units = getOnMapUnitsInEnviron(b, envId, role);
      const overflow = units.length - envDef.size;
      if (overflow > 0) {
        const { frameId: childId, allocators } = allocateFrameId(b, "stack_overflow");
        const roleUnitIds = units.map((u) => u.id);
        const lossFrame: LossAllocationFrame = {
          kind: "loss_allocation",
          frameId: childId,
          context: "stack_overflow",
          environId: envId,
          eligibleUnitSnapshot: {
            insurgent: role === "insurgent" ? roleUnitIds : [],
            hegemony: role === "hegemony" ? roleUnitIds : [],
          },
          lossCeiling: {
            insurgent: role === "insurgent" ? overflow : 0,
            hegemony: role === "hegemony" ? overflow : 0,
          },
          maxFeasibleRemoval: {
            insurgent: role === "insurgent" ? overflow : 0,
            hegemony: role === "hegemony" ? overflow : 0,
          },
          simultaneousSelections: {},
          applied: false,
        };
        nextState = { ...nextState, board: { ...b, allocators } };
        pushedOverflow = true;
        return {
          state: nextState,
          step: { kind: "push", parent: currentFrame, child: lossFrame },
        };
      }
    }

    if (!pushedOverflow) {
      currentFrame = {
        ...currentFrame,
        pendingStackOverflowEnvironIds: currentFrame.pendingStackOverflowEnvironIds.slice(1),
      };
    }
  }

  // 4. Control fixpoint (Note 3 + camp sweep on dissent/unrest/rebellion)
  if (currentFrame.controlFixpointPending) {
    const b = requireBoard(nextState);
    const nextPlanets: Record<PlanetId, PlanetState> = { ...b.planets };
    const nextEnvirons: Record<EnvironId, EnvironState> = { ...b.environs };
    const note3Transitions: PlanetId[] = [];
    const removedCamps: EnvironId[] = [];

    for (const planetId of Object.keys(b.planets).sort(compareOrdinal)) {
      const planet = nextPlanets[planetId]!;
      const control = evaluatePlanetControl(b, planetId, services.context.ruleset.config);
      if (control.note3InstantHegemonyControl && planet.controlState === "rebellion_stopped") {
        nextPlanets[planetId] = { ...planet, controlState: "hegemony_controlled" };
        note3Transitions.push(planetId);
      }

      const updatedPlanet = nextPlanets[planetId]!;
      const campIllegal =
        updatedPlanet.controlState === "rebellion" ||
        updatedPlanet.controlState === "insurgent_controlled" ||
        updatedPlanet.loyalty <= -1;
      if (campIllegal) {
        for (const envId of updatedPlanet.environIds) {
          const env = nextEnvirons[envId];
          if (env !== undefined && env.hasInsurgentCamp) {
            nextEnvirons[envId] = {
              ...env,
              hasInsurgentCamp: false,
              campUsableTurn: null,
            };
            removedCamps.push(envId);
          }
        }
      }
    }

    if (note3Transitions.length > 0 || removedCamps.length > 0) {
      nextState = {
        ...nextState,
        board: {
          ...b,
          planets: nextPlanets,
          environs: nextEnvirons,
        },
      };
      for (const pid of note3Transitions) {
        nextState = appendDomainEvent(nextState, {
          kind: "planet.control_transition",
          actorRole: null,
          visibility: "public",
          payload: {
            planetId: pid,
            from: "rebellion_stopped",
            to: "hegemony_controlled",
            reason: "control_matrix_note_3",
          },
        });
      }
      for (const eid of removedCamps) {
        nextState = appendDomainEvent(nextState, {
          kind: "camp.removed",
          actorRole: null,
          visibility: "public",
          payload: { environId: eid, reason: "loyalty_or_rebellion" },
        });
      }
    }

    currentFrame = { ...currentFrame, controlFixpointPending: false };
  }

  // 5. Instant Victory check (Province routes through victoryConditionAst "immediate"; Tier 1 RUL-08 / RUL-09)
  if (currentFrame.instantVictoryCheckPending) {
    const preBoard = requireBoard(nextState);
    const outcome =
      preBoard.province !== undefined
        ? evaluateProvinceVictory(nextState, services.context, "immediate")
        : evaluateInstantVictory(nextState, services.context, "active_turn");
    if (outcome !== null) {
      const b = requireBoard(nextState);
      nextState = {
        ...nextState,
        phase: "game_over",
        frameStack: [],
        activeDecisionWindow: null,
        board: {
          ...b,
          activeTurnPhase: "game_over",
          outcome,
          ...(b.province !== undefined
            ? {
                province: {
                  ...b.province,
                  clock: {
                    ...b.province.clock,
                    phase: "game_over",
                    strategicStage: "game_over",
                    interruptStack: [],
                  },
                },
              }
            : {}),
        },
      };
      nextState = appendDomainEvent(nextState, {
        kind: "game.ended",
        actorRole: null,
        visibility: "public",
        payload: { ...outcome },
      });
      return {
        state: nextState,
        step: { kind: "terminal", outcome },
      };
    }
    currentFrame = { ...currentFrame, instantVictoryCheckPending: false };
  }

  return {
    state: nextState,
    step: {
      kind: "complete",
      result: {
        frameId: currentFrame.frameId,
        kind: "stabilization",
        status: "completed",
        payload: { stabilized: true },
      },
    },
  };
};
