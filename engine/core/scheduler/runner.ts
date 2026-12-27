import type {
  FrameHandler,
  FrameStepInput,
  HandlerServices,
  RulesKernel,
} from "../../rules/contracts.js";
import { canonicalStringify } from "../canonical.js";
import type { DecisionWindow, PendingDecision } from "../decisions.js";
import type { DomainEvent } from "../events.js";
import type { GameOutcome, ResolutionFrame, ResolutionFrameKind, StepResult } from "../frames.js";
import { getTotalDraws } from "../rng.js";
import type { GameState } from "../state.js";
import type { SchedulerRunResult, TransactionUndoFlags } from "./types.js";

const CARD_ACCESS_FRAME_KINDS: ReadonlySet<ResolutionFrameKind> = new Set([
  "mission_card",
  "bonus_draw_batch",
  "mission_cleanup",
]);

const HIDDEN_INSPECTION_FRAME_KINDS: ReadonlySet<ResolutionFrameKind> = new Set([
  "search",
  "detection",
]);

const IRREVERSIBLE_FRAME_KINDS: ReadonlySet<ResolutionFrameKind> = new Set([
  "detection",
  "defense_fire",
  "military_combat",
  "loss_allocation",
  "search",
  "operative_combat",
  "mission_card",
  "bonus_draw_batch",
  "rebellion_spawn",
  "rebellion_combat_sequence",
]);

function detectStepUndoFlags(
  prevState: GameState,
  nextState: GameState,
  step: StepResult,
  activeFrameKind?: ResolutionFrameKind,
): TransactionUndoFlags {
  const pushedOrContinuedKind: ResolutionFrameKind | undefined =
    step.kind === "continue" || step.kind === "await"
      ? step.frame.kind
      : step.kind === "push"
        ? step.child.kind
        : undefined;

  const deckChanged =
    canonicalStringify(prevState.actionDeck ?? null) !==
    canonicalStringify(nextState.actionDeck ?? null);
  const newEvents = (nextState.events ?? []).slice(prevState.events?.length ?? 0);
  const cardEvent = newEvents.some(
    (e) =>
      e.kind.startsWith("deck.") ||
      e.kind.startsWith("card.") ||
      e.kind.startsWith("mission.card"),
  );
  const cardAccessed =
    deckChanged ||
    cardEvent ||
    (activeFrameKind !== undefined && CARD_ACCESS_FRAME_KINDS.has(activeFrameKind)) ||
    (pushedOrContinuedKind !== undefined && CARD_ACCESS_FRAME_KINDS.has(pushedOrContinuedKind));

  const grantsChanged =
    canonicalStringify(prevState.revealGrants ?? []) !==
    canonicalStringify(nextState.revealGrants ?? []);
  const lastKnownChanged =
    canonicalStringify(prevState.lastKnownByRole ?? null) !==
    canonicalStringify(nextState.lastKnownByRole ?? null);
  const secretBaseNewlyRevealed = !prevState.secretBase.revealed && nextState.secretBase.revealed;
  let unitNewlyRevealed = false;
  if (prevState.board !== undefined && nextState.board !== undefined) {
    for (const [uid, nextUnit] of Object.entries(nextState.board.units)) {
      if (nextUnit.revealed && prevState.board.units[uid]?.revealed === false) {
        unitNewlyRevealed = true;
        break;
      }
    }
  }
  const hiddenInspected =
    grantsChanged ||
    lastKnownChanged ||
    secretBaseNewlyRevealed ||
    unitNewlyRevealed ||
    (activeFrameKind !== undefined && HIDDEN_INSPECTION_FRAME_KINDS.has(activeFrameKind)) ||
    (pushedOrContinuedKind !== undefined && HIDDEN_INSPECTION_FRAME_KINDS.has(pushedOrContinuedKind));

  const rngConsumed = getTotalDraws(nextState.rng) > getTotalDraws(prevState.rng);
  const irreversibleEffect =
    rngConsumed ||
    step.kind === "terminal" ||
    (activeFrameKind !== undefined && IRREVERSIBLE_FRAME_KINDS.has(activeFrameKind)) ||
    (pushedOrContinuedKind !== undefined && IRREVERSIBLE_FRAME_KINDS.has(pushedOrContinuedKind));

  return { cardAccessed, hiddenInspected, irreversibleEffect };
}

export const DEFAULT_MAX_SCHEDULER_STEPS = 2048;

export interface RunSchedulerOptions {
  readonly maxSteps?: number;
  readonly onEventsEmitted?: (
    newEvents: readonly DomainEvent[],
    occurrenceState: GameState,
  ) => void;
}

/**
 * Synchronizes legacy `GameState.pendingDecisions` from the authoritative `DecisionWindow`.
 */
export function syncPendingDecisions(window: DecisionWindow | null): PendingDecision[] {
  if (window === null) {
    return [];
  }
  if (window.mode === "single") {
    return [
      {
        role: window.prompt.role,
        kind: window.prompt.kind,
        promptId: window.prompt.promptId,
      },
    ];
  }
  return window.prompts.map((prompt) => ({
    role: prompt.role,
    kind: prompt.kind,
    promptId: prompt.promptId,
  }));
}

function applyTerminalOutcome(state: GameState, outcome: GameOutcome): GameState {
  const nextBoard =
    state.board !== undefined
      ? {
          ...state.board,
          activeTurnPhase: "game_over" as const,
          outcome,
        }
      : undefined;

  return {
    ...state,
    phase: "game_over",
    frameStack: [],
    activeDecisionWindow: null,
    pendingDecisions: [],
    ...(nextBoard !== undefined ? { board: nextBoard } : {}),
  };
}

/**
 * Resumable LIFO ResolutionFrame stack machine.
 *
 * - Invokes the top frame's registered `FrameHandler` with `HandlerServices` and `FrameStepInput`.
 * - Delegates to `phaseDriver.advance` whenever the frame stack is empty.
 * - Immediately clears `frameStack`, `activeDecisionWindow`, and `pendingDecisions` on `terminal`.
 * - Never publishes intermediate automatic steps; returns only at an `await` window, idle `complete`,
 *   `terminal` outcome, or `fault`.
 */
export function runScheduler(
  initialState: GameState,
  kernel: RulesKernel,
  initialInput?: FrameStepInput,
  options: RunSchedulerOptions = {},
): SchedulerRunResult {
  const maxSteps = options.maxSteps ?? DEFAULT_MAX_SCHEDULER_STEPS;
  const services: HandlerServices = {
    context: kernel.context,
    profiles: kernel.profiles,
    modifiers: kernel.modifiers,
  };

  let currentState: GameState = initialState;
  let pendingInput: FrameStepInput | undefined = initialInput;
  let stepsExecuted = 0;
  let cardAccessed = false;
  let hiddenInspected = false;
  let irreversibleEffect = false;

  while (stepsExecuted < maxSteps) {
    stepsExecuted += 1;
    const prevStepState = currentState;
    const stack: readonly ResolutionFrame[] = currentState.frameStack ?? [];

    let stepOut: { readonly state: GameState; readonly step: StepResult };
    let activeFrameKind: ResolutionFrameKind | undefined;

    if (
      stack.length === 0 ||
      (stack.length === 1 && stack[0]!.frameId.startsWith("phase_prompt_"))
    ) {
      if (stack.length === 1) {
        currentState = { ...currentState, frameStack: [] };
      }
      stepOut = kernel.phaseDriver.advance(currentState, services, pendingInput);
      pendingInput = undefined;
    } else {
      const topFrame = stack[stack.length - 1]!;
      activeFrameKind = topFrame.kind;
      const handler = kernel.handlers[topFrame.kind] as FrameHandler | undefined;
      if (handler === undefined) {
        return {
          ok: false,
          faultCode: "UNREGISTERED_FRAME_HANDLER",
          message: `No handler registered for frame kind "${topFrame.kind}".`,
        };
      }
      const stepInput: FrameStepInput = pendingInput ?? { kind: "enter" };
      pendingInput = undefined;
      stepOut = handler(currentState, topFrame, services, stepInput);
    }

    currentState = stepOut.state;
    const step = stepOut.step;
    if (step.kind !== "fault" && options.onEventsEmitted !== undefined) {
      const prevEventCount = prevStepState.events?.length ?? 0;
      const nextEvents = currentState.events;
      if (nextEvents !== undefined && nextEvents.length > prevEventCount) {
        options.onEventsEmitted(nextEvents.slice(prevEventCount), currentState);
      }
    }
    const stepFlags = detectStepUndoFlags(prevStepState, currentState, step, activeFrameKind);
    if (stepFlags.cardAccessed) cardAccessed = true;
    if (stepFlags.hiddenInspected) hiddenInspected = true;
    if (stepFlags.irreversibleEffect) irreversibleEffect = true;
    const currentStack: readonly ResolutionFrame[] = currentState.frameStack ?? [];

    switch (step.kind) {
      case "continue": {
        const nextStack =
          currentStack.length === 0
            ? [step.frame]
            : [...currentStack.slice(0, currentStack.length - 1), step.frame];
        currentState = {
          ...currentState,
          frameStack: nextStack,
          activeDecisionWindow: null,
          pendingDecisions: [],
        };
        pendingInput = { kind: "enter" };
        break;
      }

      case "push": {
        const nextStack =
          currentStack.length === 0
            ? [step.parent, step.child]
            : [...currentStack.slice(0, currentStack.length - 1), step.parent, step.child];
        currentState = {
          ...currentState,
          frameStack: nextStack,
          activeDecisionWindow: null,
          pendingDecisions: [],
        };
        pendingInput = { kind: "enter" };
        break;
      }

      case "await": {
        const nextStack =
          currentStack.length === 0
            ? [step.frame]
            : [...currentStack.slice(0, currentStack.length - 1), step.frame];
        currentState = {
          ...currentState,
          frameStack: nextStack,
          activeDecisionWindow: step.decision,
          pendingDecisions: syncPendingDecisions(step.decision),
        };
        return {
          ok: true,
          state: currentState,
          outcome: null,
          stepsExecuted,
          undoFlags: { cardAccessed, hiddenInspected, irreversibleEffect },
        };
      }

      case "complete": {
        if (currentStack.length === 0) {
          // Phase driver completed with no active frame and no decision window (idle/paused).
          currentState = {
            ...currentState,
            activeDecisionWindow: null,
            pendingDecisions: [],
          };
          return {
            ok: true,
            state: currentState,
            outcome: null,
            stepsExecuted,
            undoFlags: { cardAccessed, hiddenInspected, irreversibleEffect },
          };
        }
        const poppedStack = currentStack.slice(0, currentStack.length - 1);
        currentState = {
          ...currentState,
          frameStack: poppedStack,
          activeDecisionWindow: null,
          pendingDecisions: [],
        };
        pendingInput = { kind: "child_complete", result: step.result };
        break;
      }

      case "terminal": {
        const terminalState = applyTerminalOutcome(currentState, step.outcome);
        return {
          ok: true,
          state: terminalState,
          outcome: step.outcome,
          stepsExecuted,
          undoFlags: { cardAccessed, hiddenInspected, irreversibleEffect: true },
        };
      }

      case "fault": {
        return {
          ok: false,
          faultCode: step.code,
          message: `Scheduler halted with engine fault "${step.code}".`,
        };
      }
    }
  }

  return {
    ok: false,
    faultCode: "INVARIANT_VIOLATION",
    message: `Scheduler exceeded maximum step budget (${maxSteps}).`,
  };
}
