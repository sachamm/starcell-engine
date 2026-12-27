import type {
  FrameHandler,
  FrameStepInput,
  HandlerServices,
  RulesKernel,
} from "../../rules/contracts.js";
import type { DecisionWindow, PendingDecision } from "../decisions.js";
import type { GameOutcome, ResolutionFrame, StepResult } from "../frames.js";
import type { GameState } from "../state.js";
import type { SchedulerRunResult } from "./types.js";

export const DEFAULT_MAX_SCHEDULER_STEPS = 2048;

export interface RunSchedulerOptions {
  readonly maxSteps?: number;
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

  while (stepsExecuted < maxSteps) {
    stepsExecuted += 1;
    const stack: readonly ResolutionFrame[] = currentState.frameStack ?? [];

    let stepOut: { readonly state: GameState; readonly step: StepResult };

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
