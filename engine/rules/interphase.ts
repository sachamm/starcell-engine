import { compareOrdinal } from "../core/canonical.js";
import type { GameOutcome } from "../core/frames.js";
import type { OperativeId, PlanetId, TransportId, UnitId } from "../core/ids.js";
import type {
  GameState,
  OperativeState,
  PlanetState,
  TransportState,
  UnitState,
} from "../core/state.js";
import type { RuleContext } from "./contracts.js";
import {
  appendDomainEvent,
  evaluatePlanetControl,
  expireRevealGrants,
  requireBoard,
} from "./politics/state-helpers.js";
import {
  evaluateInstantVictory,
  evaluateProvinceVictory,
  evaluateTurnLimitVictory,
} from "./victory.js";

export interface InterphaseResult {
  readonly state: GameState;
  readonly outcome: GameOutcome | null;
}

/**
 * Executes the Star System Game Turn Interphase:
 * 1. Transition every `rebellion` planet meeting Control Matrix Note 1 to `insurgent_controlled` (ERR-06).
 * 2. Evaluate Instant Victory (RUL-08 / RUL-09).
 * 3. If turn === turnLimit, evaluate Turn Limit VP and terminate.
 * 4. Otherwise advance Turn + 1, expire turn-scoped reveal grants, and reset per-turn flags.
 */
export function runInterphase(
  state: GameState,
  context: RuleContext,
): InterphaseResult {
  const board = requireBoard(state);
  let nextState = state;

  // 1. Control Matrix Note 1 transitions (sorted deterministically by planetId)
  const planetIds = Object.keys(board.planets).sort(compareOrdinal);
  const nextPlanets: Record<PlanetId, PlanetState> = { ...board.planets };
  const transitionedPlanets: PlanetId[] = [];

  for (const planetId of planetIds) {
    const planet = nextPlanets[planetId]!;
    if (planet.controlState !== "rebellion") {
      continue;
    }
    const controlCell = evaluatePlanetControl(board, planetId, context.ruleset.config);
    if (controlCell.note1InterphaseToInsurgent) {
      nextPlanets[planetId] = {
        ...planet,
        controlState: "insurgent_controlled",
      };
      transitionedPlanets.push(planetId);
    }
  }

  if (transitionedPlanets.length > 0) {
    nextState = {
      ...nextState,
      board: {
        ...requireBoard(nextState),
        planets: nextPlanets,
      },
    };
    for (const planetId of transitionedPlanets) {
      nextState = appendDomainEvent(nextState, {
        kind: "planet.control_transition",
        actorRole: null,
        visibility: "public",
        payload: {
          planetId,
          from: "rebellion",
          to: "insurgent_controlled",
          reason: "interphase_note_1",
        },
      });
    }
  }

  // 2 & 3. Victory checks: Province routes solely through victoryConditionAst; Tier 1 unchanged.
  const preVictoryBoard = requireBoard(nextState);
  if (preVictoryBoard.province !== undefined) {
    const provinceOutcome = evaluateProvinceVictory(nextState, context, "end_of_game_turn");
    if (provinceOutcome !== null) {
      nextState = {
        ...nextState,
        phase: "game_over",
        frameStack: [],
        activeDecisionWindow: null,
        board: {
          ...preVictoryBoard,
          activeTurnPhase: "game_over",
          outcome: provinceOutcome,
          province: {
            ...preVictoryBoard.province,
            clock: {
              ...preVictoryBoard.province.clock,
              phase: "game_over",
              strategicStage: "game_over",
              interruptStack: [],
            },
          },
        },
      };
      nextState = appendDomainEvent(nextState, {
        kind: "game.ended",
        actorRole: null,
        visibility: "public",
        payload: { ...provinceOutcome },
      });
      return { state: nextState, outcome: provinceOutcome };
    }
  } else {
    // 2. Instant Victory check (RUL-08, RUL-09)
    const instantOutcome = evaluateInstantVictory(nextState, context, "interphase");
    if (instantOutcome !== null) {
      nextState = {
        ...nextState,
        phase: "game_over",
        frameStack: [],
        activeDecisionWindow: null,
        board: {
          ...requireBoard(nextState),
          activeTurnPhase: "game_over",
          outcome: instantOutcome,
        },
      };
      nextState = appendDomainEvent(nextState, {
        kind: "game.ended",
        actorRole: null,
        visibility: "public",
        payload: { ...instantOutcome },
      });
      return { state: nextState, outcome: instantOutcome };
    }

    // 3. Turn Limit VP check
    const currentBoard = requireBoard(nextState);
    if (nextState.turn >= currentBoard.turnLimit) {
      const vpOutcome = evaluateTurnLimitVictory(nextState, context);
      nextState = {
        ...nextState,
        phase: "game_over",
        frameStack: [],
        activeDecisionWindow: null,
        board: {
          ...currentBoard,
          activeTurnPhase: "game_over",
          outcome: vpOutcome,
        },
      };
      nextState = appendDomainEvent(nextState, {
        kind: "game.ended",
        actorRole: null,
        visibility: "public",
        payload: { ...vpOutcome },
      });
      return { state: nextState, outcome: vpOutcome };
    }
  }

  // 4. Advance Turn & expire turn-scoped reveal grants
  const completedTurn = nextState.turn;
  nextState = expireRevealGrants(nextState, context.campaign, context.ruleset.config, {
    kind: "end_of_turn",
    turn: completedTurn,
  });

  const b2 = requireBoard(nextState);
  const resetOps: Record<OperativeId, OperativeState> = {};
  for (const [id, op] of Object.entries(b2.operatives)) {
    resetOps[id] = {
      ...op,
      actedThisTurn: false,
      disabledThisPhase: false,
      movedThisSegment: false,
    };
  }
  const resetUnits: Record<UnitId, UnitState> = {};
  for (const [id, u] of Object.entries(b2.units)) {
    resetUnits[id] = {
      ...u,
      movedThisSegment: false,
      reactedThisSegment: false,
    };
  }
  const resetTransports: Record<TransportId, TransportState> = {};
  for (const [id, t] of Object.entries(b2.transports)) {
    resetTransports[id] = {
      ...t,
      movedThisSegment: false,
    };
  }

  const nextTurn = completedTurn + 1;
  nextState = {
    ...nextState,
    turn: nextTurn,
    phase: "turn_start_heal",
    activeTurnRole: "insurgent",
    board: {
      ...b2,
      activeTurnPhase: "turn_start_heal",
      operatives: resetOps,
      units: resetUnits,
      transports: resetTransports,
    },
  };

  nextState = appendDomainEvent(nextState, {
    kind: "turn.advanced",
    actorRole: null,
    visibility: "public",
    payload: { turn: nextTurn, activeTurnRole: "insurgent" },
  });

  return { state: nextState, outcome: null };
}
