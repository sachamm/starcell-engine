import { projectStateForSide } from "./projection.js";
import { createRng } from "./rng.js";
import type {
  ActionEnvelope,
  GameHost,
  GameState,
  ObservedState,
  PendingDecision,
  RecordedAction,
  Role,
  SubmitActionResult,
} from "./types.js";

export type StateReducer = (state: GameState, envelope: ActionEnvelope) => GameState;

export interface CreateInitialStateOptions {
  readonly campaignId: string;
  readonly scenarioId: string;
  readonly seed: number;
  readonly initialPhase?: string;
  readonly initialPendingDecisions?: readonly PendingDecision[];
  readonly secretBaseLocationId?: string | null;
}

export function createInitialGameState(options: CreateInitialStateOptions): GameState {
  return {
    campaignId: options.campaignId,
    scenarioId: options.scenarioId,
    revision: 0,
    turn: 1,
    phase: options.initialPhase ?? "setup",
    rng: createRng(options.seed),
    pendingDecisions: options.initialPendingDecisions
      ? options.initialPendingDecisions.map((d) => ({ ...d }))
      : [{ role: "insurgent", kind: "setup", promptId: "initial-setup" }],
    secretBase: {
      locationId: options.secretBaseLocationId ?? null,
      revealed: false,
    },
    actionLog: [],
  };
}

function defaultReducer(state: GameState, envelope: ActionEnvelope): GameState {
  const targetPromptId =
    envelope.action.promptId ??
    state.pendingDecisions.find((d) => d.role === envelope.role)?.promptId;

  let removed = false;
  const remaining = state.pendingDecisions.filter((d) => {
    if (!removed && d.role === envelope.role && d.promptId === targetPromptId) {
      removed = true;
      return false;
    }
    return true;
  });

  const recorded: RecordedAction = {
    revision: state.revision + 1,
    turn: state.turn,
    phase: state.phase,
    role: envelope.role,
    action: structuredClone(envelope.action),
  };

  return {
    ...state,
    revision: state.revision + 1,
    pendingDecisions: remaining,
    actionLog: [...state.actionLog, recorded],
  };
}

/**
 * Authoritative in-memory GameHost for solo play, local hotseat, and headless AI self-play.
 * Enforces revision concurrency, pendingDecisions ownership, and strict ObservedState projection.
 */
export class LocalGameHost implements GameHost {
  #state: GameState;
  readonly #reducer: StateReducer;

  constructor(initialState: GameState, reducer: StateReducer = defaultReducer) {
    this.#state = structuredClone(initialState);
    this.#reducer = reducer;
  }

  getObservedState(role: Role): ObservedState {
    return projectStateForSide(this.#state, role);
  }

  submitAction(envelope: ActionEnvelope): SubmitActionResult {
    if (envelope.expectedRevision !== this.#state.revision) {
      return {
        ok: false,
        code: "STALE_REVISION",
        message: `Expected revision ${this.#state.revision}, received ${envelope.expectedRevision}.`,
      };
    }

    const matchingRoleDecisions = this.#state.pendingDecisions.filter((d) => d.role === envelope.role);
    if (matchingRoleDecisions.length === 0) {
      return {
        ok: false,
        code: "UNEXPECTED_ROLE",
        message: `Role "${envelope.role}" has no pending decision in phase "${this.#state.phase}".`,
      };
    }

    if (envelope.action.promptId === undefined && matchingRoleDecisions.length > 1) {
      return {
        ok: false,
        code: "UNEXPECTED_PROMPT",
        message: `Role "${envelope.role}" has ${matchingRoleDecisions.length} pending decisions; promptId is required.`,
      };
    }

    if (
      envelope.action.promptId !== undefined &&
      !matchingRoleDecisions.some((d) => d.promptId === envelope.action.promptId)
    ) {
      return {
        ok: false,
        code: "UNEXPECTED_PROMPT",
        message: `Prompt "${envelope.action.promptId}" is not pending for role "${envelope.role}".`,
      };
    }

    const clonedEnvelope: ActionEnvelope = {
      expectedRevision: envelope.expectedRevision,
      role: envelope.role,
      action: structuredClone(envelope.action),
    };

    const nextState = this.#reducer(this.#state, clonedEnvelope);
    if (nextState.revision <= this.#state.revision) {
      return {
        ok: false,
        code: "INVALID_ACTION",
        message: "Reducer did not advance state revision.",
      };
    }

    this.#state = nextState;
    return {
      ok: true,
      revision: this.#state.revision,
      observed: this.getObservedState(envelope.role),
    };
  }

  /**
   * Host-only replay log accessor (intended for save files and server/host diagnostics,
   * never exposed directly to opponent clients during an active hidden-info match).
   */
  getActionLog(): readonly RecordedAction[] {
    return structuredClone(this.#state.actionLog);
  }
}
