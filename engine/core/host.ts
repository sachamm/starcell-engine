import { deepCloneJson } from "./canonical.js";
import { projectStateForSide } from "./projection.js";
import { createRng } from "./rng.js";
import type {
  ActionEnvelope,
  ActionErrorCode,
  GameHost,
  GameState,
  ObservedState,
  PendingDecision,
  RecordedAction,
  Role,
  SubmitActionResult,
} from "./types.js";

export type StateReducer = (state: GameState, envelope: ActionEnvelope) => GameState;

export type ActionLegalityValidator = (
  observed: ObservedState,
  envelope: ActionEnvelope,
) => { readonly valid: true } | { readonly valid: false };

export interface CreateInitialStateOptions {
  readonly campaignId: string;
  readonly scenarioId: string;
  readonly seed: string | number;
  readonly initialPhase?: string;
  readonly initialPendingDecisions?: readonly PendingDecision[];
  readonly secretBaseLocationId?: string | null;
}

export interface LocalGameHostOptions {
  readonly reducer?: StateReducer;
  readonly validateAction?: ActionLegalityValidator;
}

const STATIC_ERROR_MESSAGES: Record<ActionErrorCode, string> = {
  STALE_REVISION: "State revision does not match expected revision.",
  UNEXPECTED_ROLE: "No pending decision for role.",
  UNEXPECTED_PROMPT: "Prompt is not active for role.",
  INVALID_ACTION: "Action is not valid for the current prompt.",
  ENGINE_FAULT: "Action processing failed.",
};

function makeError(code: ActionErrorCode): SubmitActionResult {
  return {
    ok: false,
    code,
    message: STATIC_ERROR_MESSAGES[code],
  };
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
  const targetPromptId = envelope.action.promptId;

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
    action: deepCloneJson(envelope.action),
  };

  return {
    ...state,
    revision: state.revision + 1,
    pendingDecisions: remaining,
    actionLog: [...state.actionLog, recorded],
  };
}

/**
 * Authoritative in-memory GameHost for solo play (human vs. AI) and headless self-play.
 * Enforces atomic isolated working-state transactions, strict +1 revision increments,
 * required promptId matching, non-leaking static error payloads, and strict ObservedState projection.
 */
export class LocalGameHost implements GameHost {
  #state: GameState;
  readonly #reducer: StateReducer;
  readonly #validateAction: ActionLegalityValidator | undefined;

  constructor(initialState: GameState, reducerOrOptions: StateReducer | LocalGameHostOptions = defaultReducer) {
    this.#state = deepCloneJson(initialState);
    if (typeof reducerOrOptions === "function") {
      this.#reducer = reducerOrOptions;
      this.#validateAction = undefined;
    } else {
      this.#reducer = reducerOrOptions.reducer ?? defaultReducer;
      this.#validateAction = reducerOrOptions.validateAction;
    }
  }

  getObservedState(role: Role): ObservedState {
    return projectStateForSide(this.#state, role);
  }

  submitAction(envelope: ActionEnvelope): SubmitActionResult {
    if (envelope.expectedRevision !== this.#state.revision) {
      return makeError("STALE_REVISION");
    }

    const matchingRoleDecisions = this.#state.pendingDecisions.filter((d) => d.role === envelope.role);
    if (matchingRoleDecisions.length === 0) {
      return makeError("UNEXPECTED_ROLE");
    }

    if (typeof envelope.action.promptId !== "string" || envelope.action.promptId.length === 0) {
      return makeError("UNEXPECTED_PROMPT");
    }

    if (!matchingRoleDecisions.some((d) => d.promptId === envelope.action.promptId)) {
      return makeError("UNEXPECTED_PROMPT");
    }

    let clonedEnvelope: ActionEnvelope;
    try {
      clonedEnvelope = {
        expectedRevision: envelope.expectedRevision,
        role: envelope.role,
        action: deepCloneJson(envelope.action),
      };
    } catch {
      return makeError("INVALID_ACTION");
    }

    if (this.#validateAction !== undefined) {
      try {
        const observed = this.getObservedState(envelope.role);
        const validation = this.#validateAction(observed, clonedEnvelope);
        if (!validation.valid) {
          return makeError("INVALID_ACTION");
        }
      } catch {
        return makeError("ENGINE_FAULT");
      }
    }

    // Isolated working-state transaction: any throw or invalid revision rolls back completely.
    let nextState: GameState;
    try {
      const workingState = deepCloneJson(this.#state);
      const candidate = this.#reducer(workingState, clonedEnvelope);
      if (candidate.revision !== this.#state.revision + 1) {
        return makeError("INVALID_ACTION");
      }
      nextState = deepCloneJson(candidate);
    } catch {
      return makeError("ENGINE_FAULT");
    }

    this.#state = nextState;
    return {
      ok: true,
      revision: this.#state.revision,
      observed: this.getObservedState(envelope.role),
    };
  }

  /**
   * Host-only replay log accessor (intended for save files and host diagnostics,
   * never exposed directly to opponent clients during an active hidden-info match).
   */
  getActionLog(): readonly RecordedAction[] {
    return deepCloneJson(this.#state.actionLog);
  }
}
