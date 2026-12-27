import { compareOrdinal } from "../core/canonical.js";
import type {
  MilitaryCombatFrame,
  MovementFrame,
  ReactionFrame,
  StabilizationFrame,
} from "../core/frames.js";
import type { EnvironId, OperativeId, Role, TransportId, UnitId } from "../core/ids.js";
import type { GameState, OperativeState, TransportState, UnitState } from "../core/state.js";
import type { PhaseDriver, RuleContext } from "./contracts.js";
import { runInterphase } from "./interphase.js";
import {
  applyBeginMovementDecision,
  applyPrisonerReassignment,
  type BeginMovementPayload,
  placeWithheldRebellionUnits,
} from "./movement/begin-movement.js";
import { computeEligibleReactionDestinations } from "./movement/reaction.js";
import {
  allocateFrameId,
  appendDomainEvent,
  applyMissionStackContagion,
  findCharacterDef,
  findEnvironDef,
  findScenarioDef,
  findTransportDef,
  getControlledPlanetIds,
  getOnMapUnitsInEnviron,
  makePrompt,
  opponentOf,
  requireBoard,
} from "./politics/state-helpers.js";
import { evaluateInstantVictory } from "./victory.js";

function findContestedMilitaryEnvirons(state: GameState): readonly EnvironId[] {
  const board = requireBoard(state);
  return Object.keys(board.environs)
    .sort(compareOrdinal)
    .filter((envId) => {
      const ins = getOnMapUnitsInEnviron(board, envId, "insurgent");
      const heg = getOnMapUnitsInEnviron(board, envId, "hegemony");
      return ins.length > 0 && heg.length > 0;
    });
}

function findOverflowEnvirons(state: GameState, context: RuleContext): readonly EnvironId[] {
  const board = requireBoard(state);
  return Object.keys(board.environs)
    .sort(compareOrdinal)
    .filter((envId) => {
      const def = findEnvironDef(context.campaign, envId);
      if (def === undefined) return false;
      const ins = getOnMapUnitsInEnviron(board, envId, "insurgent").length;
      const heg = getOnMapUnitsInEnviron(board, envId, "hegemony").length;
      return ins > def.size || heg > def.size;
    });
}

/**
 * Natural Healing at End-of-Player-Turn (SS-HEAL-01 & ERR-21):
 * Any wounded operative of `role` (including wounded prisoners of `role`) with
 * `actedThisTurn === false` erases all wounds.
 */
export function applyNaturalHealing(state: GameState, role: Role): GameState {
  const board = requireBoard(state);
  const nextOps: Record<OperativeId, OperativeState> = { ...board.operatives };
  const healedIds: OperativeId[] = [];

  for (const op of Object.values(board.operatives)) {
    if (
      op.role === role &&
      op.wounds > 0 &&
      !op.actedThisTurn &&
      (op.lane === "mission_stack" ||
        op.lane === "military_stack" ||
        op.lane === "prisoner")
    ) {
      nextOps[op.id] = { ...op, wounds: 0 };
      healedIds.push(op.id);
    }
  }

  if (healedIds.length === 0) {
    return state;
  }

  let nextState: GameState = {
    ...state,
    board: { ...board, operatives: nextOps },
  };
  nextState = appendDomainEvent(nextState, {
    kind: "turn.natural_healing",
    actorRole: role,
    visibility: "public",
    payload: { role, healedOperativeIds: healedIds.sort(compareOrdinal) },
  });
  return nextState;
}

/**
 * End-of-Hegemony-Turn Elite Officer Transport Replacement (SS-POS-13 & ERR-20):
 * If Hegemony transports in play < starting scenario count, an `eliteOfficer` on a
 * Hegemony-controlled planet receives a standard Hegemony transport from the reusable pool.
 */
export function applyEliteOfficerTransportReplacement(
  state: GameState,
  context: RuleContext,
): GameState {
  const board = requireBoard(state);
  const scenario = findScenarioDef(context.campaign, state.scenarioId);
  const startingCount = scenario.startingForces.hegemony.transportIds.length;
  const activeCount = Object.values(board.transports).filter(
    (t) => t.role === "hegemony" && t.zone === "on_map",
  ).length;
  if (activeCount >= startingCount) {
    return state;
  }

  const controlledPlanets = new Set(
    getControlledPlanetIds(board, "hegemony", context.ruleset.config),
  );
  if (controlledPlanets.size === 0) {
    return state;
  }

  const eligibleOfficer = Object.values(board.operatives)
    .sort((a, b) => compareOrdinal(a.id, b.id))
    .find((op) => {
      if (op.role !== "hegemony" || op.environId === null || op.transportId !== null) {
        return false;
      }
      if (op.lane !== "mission_stack" && op.lane !== "military_stack") {
        return false;
      }
      const env = board.environs[op.environId];
      if (env === undefined || !controlledPlanets.has(env.planetId)) {
        return false;
      }
      const def = findCharacterDef(context.campaign, op.id);
      return def?.eliteOfficer === true;
    });

  if (eligibleOfficer === undefined || eligibleOfficer.environId === null) {
    return state;
  }

  const replacement = Object.values(board.transports)
    .sort((a, b) => compareOrdinal(a.id, b.id))
    .find((t) => {
      if (t.role !== "hegemony" || t.zone !== "deck") return false;
      const tDef = findTransportDef(context.campaign, t.id);
      return tDef?.reusableReplacementPool === true;
    });

  if (replacement === undefined) {
    return state;
  }

  const nextTransports: Record<TransportId, TransportState> = {
    ...board.transports,
    [replacement.id]: {
      ...replacement,
      zone: "on_map",
      environId: eligibleOfficer.environId,
      ownerOperativeId: eligibleOfficer.id,
      damaged: false,
    },
  };
  const nextOps: Record<OperativeId, OperativeState> = {
    ...board.operatives,
    [eligibleOfficer.id]: {
      ...eligibleOfficer,
      transportId: replacement.id,
    },
  };

  let nextState: GameState = {
    ...state,
    board: {
      ...board,
      transports: nextTransports,
      operatives: nextOps,
    },
  };
  nextState = appendDomainEvent(nextState, {
    kind: "turn.elite_officer_transport_replaced",
    actorRole: "hegemony",
    visibility: "public",
    payload: {
      operativeId: eligibleOfficer.id,
      transportId: replacement.id,
      environId: eligibleOfficer.environId,
    },
  });
  return nextState;
}

/**
 * Full Star System Phase Driver sequencing:
 * Setup (Hegemony -> Insurgent) -> Insurgent Turn -> Hegemony Turn -> Interphase -> Turn N+1 / Terminal Victory.
 */
export function createStarSystemPhaseDriver(): PhaseDriver {
  return {
    advance(state, services, input) {
      const board = requireBoard(state);
      const activeRole: Role = state.activeTurnRole ?? "insurgent";

      if (board.activeTurnPhase === "game_over" && board.outcome !== null) {
        return {
          state,
          step: { kind: "terminal", outcome: board.outcome },
        };
      }

      // --- SETUP PHASE ---
      if (board.activeTurnPhase === "setup") {
        if (input?.kind === "action" && input.action.kind === "setup.placeForces") {
          const placements =
            (input.action.payload["unitPlacements"] as
              | readonly { readonly unitId: UnitId; readonly environId: EnvironId }[]
              | undefined) ?? [];
          const operativeEnvironId =
            (input.action.payload["operativeEnvironId"] as EnvironId | null | undefined) ?? null;

          const nextUnits: Record<UnitId, UnitState> = { ...board.units };
          for (const p of placements) {
            const u = nextUnits[p.unitId];
            if (u !== undefined && u.role === activeRole && u.status === "pool") {
              nextUnits[p.unitId] = { ...u, status: "on_map", environId: p.environId };
            }
          }

          const nextOps: Record<OperativeId, OperativeState> = { ...board.operatives };
          const nextTransports: Record<TransportId, TransportState> = { ...board.transports };
          if (operativeEnvironId !== null) {
            for (const op of Object.values(nextOps)) {
              if (op.role === activeRole && op.lane === "mission_stack" && op.environId === null) {
                nextOps[op.id] = { ...op, environId: operativeEnvironId };
              }
            }
            for (const t of Object.values(nextTransports)) {
              if (t.role === activeRole && t.zone === "on_map" && t.environId === null) {
                nextTransports[t.id] = { ...t, environId: operativeEnvironId };
              }
            }
          }

          if (activeRole === "hegemony") {
            const nextState: GameState = {
              ...state,
              activeTurnRole: "insurgent",
              board: {
                ...board,
                units: nextUnits,
                operatives: nextOps,
                transports: nextTransports,
              },
            };
            const prompted = makePrompt(nextState, "insurgent", "setup.placeForces", {
              role: "insurgent",
            });
            return {
              state: prompted.state,
              step: {
                kind: "await",
                frame: makePhaseStabilizationFrame(prompted.state),
                decision: { mode: "single", prompt: prompted.prompt },
              },
            };
          }

          // Insurgent finished placing forces -> Turn 1 Insurgent turn_start_heal
          const nextState: GameState = {
            ...state,
            phase: "turn_start_heal",
            activeTurnRole: "insurgent",
            board: {
              ...board,
              activeTurnPhase: "turn_start_heal",
              units: nextUnits,
              operatives: nextOps,
              transports: nextTransports,
            },
          };
          return {
            state: nextState,
            step: {
              kind: "complete",
              result: {
                frameId: "phase_setup",
                kind: "stabilization",
                status: "completed",
                payload: { nextPhase: "turn_start_heal" },
              },
            },
          };
        }

        const prompted = makePrompt(state, activeRole, "setup.placeForces", {
          role: activeRole,
        });
        return {
          state: prompted.state,
          step: {
            kind: "await",
            frame: makePhaseStabilizationFrame(prompted.state),
            decision: { mode: "single", prompt: prompted.prompt },
          },
        };
      }

      // --- TURN START HEAL ---
      if (board.activeTurnPhase === "turn_start_heal") {
        // Place withheld rebellion units before ops.begin_movement
        let nextState = placeWithheldRebellionUnits(state, services.context, activeRole);
        const b2 = requireBoard(nextState);
        nextState = {
          ...nextState,
          phase: "movement",
          board: { ...b2, activeTurnPhase: "movement" },
        };
        const prompted = makePrompt(nextState, activeRole, "ops.begin_movement", {
          role: activeRole,
          turn: nextState.turn,
        });
        return {
          state: prompted.state,
          step: {
            kind: "await",
            frame: makePhaseStabilizationFrame(prompted.state),
            decision: { mode: "single", prompt: prompted.prompt },
          },
        };
      }

      // --- MOVEMENT PHASE ---
      if (board.activeTurnPhase === "movement") {
        if (input?.kind === "action") {
          if (input.action.kind === "ops.begin_movement") {
            const nextState = applyBeginMovementDecision(
              state,
              services.context,
              activeRole,
              input.action.payload as BeginMovementPayload,
            );
            const prompted = makePrompt(nextState, activeRole, "ops.move", {
              role: activeRole,
            });
            return {
              state: prompted.state,
              step: {
                kind: "await",
                frame: makePhaseStabilizationFrame(prompted.state),
                decision: { mode: "single", prompt: prompted.prompt },
              },
            };
          }

          if (input.action.kind === "ops.prisoners") {
            const assignments =
              (input.action.payload["assignments"] as
                | readonly { readonly prisonerId: OperativeId; readonly guardId: string }[]
                | undefined) ?? [];
            const nextState = applyPrisonerReassignment(state, activeRole, assignments);
            const prompted = makePrompt(nextState, activeRole, "ops.move", {
              role: activeRole,
            });
            return {
              state: prompted.state,
              step: {
                kind: "await",
                frame: makePhaseStabilizationFrame(prompted.state),
                decision: { mode: "single", prompt: prompted.prompt },
              },
            };
          }

          if (input.action.kind === "ops.move") {
            const done = input.action.payload["done"] === true;
            if (!done) {
              const b2 = requireBoard(state);
              const { frameId, allocators } = allocateFrameId(b2, "move");
              const moveFrame: MovementFrame = {
                kind: "movement",
                frameId,
                role: activeRole,
                originEnvironId:
                  (input.action.payload["originEnvironId"] as EnvironId | null | undefined) ?? null,
                destinationEnvironId: input.action.payload["destinationEnvironId"] as EnvironId,
                cohortIds: (input.action.payload["cohortIds"] as readonly string[] | undefined) ?? [],
                passengerIds:
                  (input.action.payload["passengerIds"] as readonly OperativeId[] | undefined) ?? [],
                escortUnitIds:
                  (input.action.payload["escortUnitIds"] as readonly UnitId[] | undefined) ?? [],
                transportId:
                  (input.action.payload["transportId"] as TransportId | null | undefined) ?? null,
                mode:
                  (input.action.payload["mode"] as "foot" | "transport" | "military_escort" | undefined) ??
                  "foot",
                stage: "in_transit",
                consumedMovementEntityIds: [],
              };
              const nextState: GameState = {
                ...state,
                board: { ...b2, allocators },
              };
              return {
                state: nextState,
                step: { kind: "continue", frame: moveFrame },
              };
            }

            // Done moving -> reorganize & stabilize stacking overflow -> Reaction phase
            const overflowEnvs = findOverflowEnvirons(state, services.context);
            const nextState: GameState = {
              ...state,
              phase: "reaction",
              board: { ...board, activeTurnPhase: "reaction" },
            };
            const stabFrame: StabilizationFrame = {
              ...makePhaseStabilizationFrame(nextState),
              pendingStackOverflowEnvironIds: overflowEnvs,
            };
            return {
              state: nextState,
              step: { kind: "continue", frame: stabFrame },
            };
          }

          if (input.action.kind === "ops.reorganize") {
            const nextOps: Record<OperativeId, OperativeState> = { ...board.operatives };
            const envId = input.action.payload["environId"] as EnvironId | undefined;
            const missionStackIds =
              (input.action.payload["missionStackOperativeIds"] as readonly OperativeId[] | undefined) ??
              [];
            const militaryStackIds =
              (input.action.payload["militaryStackOperativeIds"] as readonly OperativeId[] | undefined) ??
              [];
            for (const opId of missionStackIds) {
              const op = nextOps[opId];
              if (op !== undefined && op.role === activeRole) {
                nextOps[opId] = { ...op, lane: "mission_stack", detected: false };
              }
            }
            for (const opId of militaryStackIds) {
              const op = nextOps[opId];
              if (op !== undefined && op.role === activeRole) {
                nextOps[opId] = { ...op, lane: "military_stack" };
              }
            }
            let updatedBoard = { ...board, operatives: nextOps };
            if (envId !== undefined) {
              updatedBoard = applyMissionStackContagion(updatedBoard, envId, activeRole);
            }
            const nextState: GameState = {
              ...state,
              phase: "reaction",
              board: { ...updatedBoard, activeTurnPhase: "reaction" },
            };
            return {
              state: nextState,
              step: {
                kind: "continue",
                frame: {
                  ...makePhaseStabilizationFrame(nextState),
                  pendingStackOverflowEnvironIds: findOverflowEnvirons(nextState, services.context),
                },
              },
            };
          }
        }
      }

      // --- REACTION PHASE ---
      if (board.activeTurnPhase === "reaction") {
        const eligibleDestinations = computeEligibleReactionDestinations(state, activeRole);
        const nextState: GameState = {
          ...state,
          phase: "military_combat",
          board: { ...board, activeTurnPhase: "military_combat" },
        };
        if (eligibleDestinations.length > 0 && input?.kind !== "child_complete") {
          const { frameId, allocators } = allocateFrameId(requireBoard(nextState), "reaction");
          const reactionFrame: ReactionFrame = {
            kind: "reaction",
            frameId,
            reactingRole: opponentOf(activeRole),
            eligibleDestinationIds: eligibleDestinations,
            consumedDestinationIds: [],
            currentDestinationId: null,
            usedMoverIds: [],
            reactionAllowed: false,
          };
          return {
            state: { ...nextState, board: { ...requireBoard(nextState), allocators } },
            step: { kind: "continue", frame: reactionFrame },
          };
        }
        return {
          state: nextState,
          step: {
            kind: "complete",
            result: {
              frameId: "phase_reaction",
              kind: "reaction",
              status: "completed",
              payload: { nextPhase: "military_combat" },
            },
          },
        };
      }

      // --- MILITARY COMBAT PHASE ---
      if (board.activeTurnPhase === "military_combat") {
        const contested = findContestedMilitaryEnvirons(state);
        const nextState: GameState = {
          ...state,
          phase: "search",
          board: { ...board, activeTurnPhase: "search" },
        };
        if (contested.length > 0 && input?.kind !== "child_complete") {
          const { frameId, allocators } = allocateFrameId(requireBoard(nextState), "mil_combat");
          const combatFrame: MilitaryCombatFrame = {
            kind: "military_combat",
            frameId,
            phasingRole: activeRole,
            remainingEnvironIds: contested,
            currentEnvironId: null,
            declarationStage: "select_environ",
            attackerRole: null,
            attackerLeaderId: null,
            defenderLeaderId: null,
            revealGrantIds: [],
            frozenInputs: null,
            rolledLosses: null,
          };
          return {
            state: { ...nextState, board: { ...requireBoard(nextState), allocators } },
            step: { kind: "continue", frame: combatFrame },
          };
        }
        return {
          state: nextState,
          step: {
            kind: "complete",
            result: {
              frameId: "phase_military_combat",
              kind: "military_combat",
              status: "completed",
              payload: { nextPhase: "search" },
            },
          },
        };
      }

      // --- SEARCH PHASE (delegated to WS-3B when composed; advances cleanly when empty) ---
      if (board.activeTurnPhase === "search") {
        const nextState: GameState = {
          ...state,
          phase: "mission",
          board: { ...board, activeTurnPhase: "mission" },
        };
        return {
          state: nextState,
          step: {
            kind: "complete",
            result: {
              frameId: "phase_search",
              kind: "search",
              status: "completed",
              payload: { nextPhase: "mission" },
            },
          },
        };
      }

      // --- MISSION PHASE (delegated to WS-3B when composed; advances cleanly when empty) ---
      if (board.activeTurnPhase === "mission") {
        const nextState: GameState = {
          ...state,
          phase: "turn_end_heal",
          board: { ...board, activeTurnPhase: "turn_end_heal" },
        };
        return {
          state: nextState,
          step: {
            kind: "complete",
            result: {
              frameId: "phase_mission",
              kind: "mission_environ",
              status: "completed",
              payload: { nextPhase: "turn_end_heal" },
            },
          },
        };
      }

      // --- TURN END HEAL ---
      if (board.activeTurnPhase === "turn_end_heal") {
        let nextState = applyNaturalHealing(state, activeRole);
        if (activeRole === "hegemony") {
          nextState = applyEliteOfficerTransportReplacement(nextState, services.context);
        }

        const instantOutcome = evaluateInstantVictory(nextState, services.context, "active_turn");
        if (instantOutcome !== null) {
          const b2 = requireBoard(nextState);
          nextState = {
            ...nextState,
            phase: "game_over",
            frameStack: [],
            activeDecisionWindow: null,
            board: { ...b2, activeTurnPhase: "game_over", outcome: instantOutcome },
          };
          return { state: nextState, step: { kind: "terminal", outcome: instantOutcome } };
        }

        const b2 = requireBoard(nextState);
        if (activeRole === "insurgent") {
          // Advance to Hegemony Turn
          nextState = {
            ...nextState,
            phase: "turn_start_heal",
            activeTurnRole: "hegemony",
            board: { ...b2, activeTurnPhase: "turn_start_heal" },
          };
        } else {
          // Advance to Game Turn Interphase
          nextState = {
            ...nextState,
            phase: "interphase",
            board: { ...b2, activeTurnPhase: "interphase" },
          };
        }

        return {
          state: nextState,
          step: {
            kind: "complete",
            result: {
              frameId: "phase_turn_end",
              kind: "stabilization",
              status: "completed",
              payload: { nextPhase: requireBoard(nextState).activeTurnPhase },
            },
          },
        };
      }

      // --- INTERPHASE ---
      if (board.activeTurnPhase === "interphase") {
        const res = runInterphase(state, services.context);
        if (res.outcome !== null) {
          return {
            state: res.state,
            step: { kind: "terminal", outcome: res.outcome },
          };
        }
        return {
          state: res.state,
          step: {
            kind: "complete",
            result: {
              frameId: "phase_interphase",
              kind: "stabilization",
              status: "completed",
              payload: { turn: res.state.turn, nextPhase: "turn_start_heal" },
            },
          },
        };
      }

      return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
    },
  };
}

function makePhaseStabilizationFrame(state: GameState): StabilizationFrame {
  const board = requireBoard(state);
  return {
    kind: "stabilization",
    frameId: `stab_${board.allocators.nextFrameSeq}`,
    pendingCustodyIds: [],
    pendingTransportReassignments: [],
    pendingStackOverflowEnvironIds: [],
    controlFixpointPending: true,
    instantVictoryCheckPending: true,
  };
}

export const starSystemPhaseDriver: PhaseDriver = createStarSystemPhaseDriver();
