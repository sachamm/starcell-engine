import { checkedIncrementSafeInt } from "./allocators.js";
import type { RecordedAction } from "./actions.js";
import { canonicalStringify, deepCloneJson } from "./canonical.js";
import type { DecisionKind, DecisionWindow } from "./decisions.js";
import type { DomainEvent } from "./events.js";
import type { Role } from "./ids.js";
import { getTotalDraws } from "./rng.js";
import { syncPendingDecisions } from "./scheduler/runner.js";
import type { TransactionUndoFlags } from "./scheduler/types.js";
import type { GameState, SequenceAllocators } from "./state.js";
import type { UndoBarrierReason, UndoStatus } from "./undo.js";

/**
 * Default solo-only allowlist of explicitly reversible same-seat decision kinds.
 * Any action whose reversibility depends on hidden information or consumes RNG/cards
 * is excluded or immediately invalidated by the barrier detector.
 */
export const DEFAULT_UNDO_ALLOWLIST: ReadonlySet<DecisionKind> = new Set<DecisionKind>([
  "setup.placeForces",
  "setup.assignPossessions",
  "ops.prisoners",
  "ops.reorganize",
  "combat.order",
  "custody.assignGuard",
  "custody.reassignTransport",
  "missions.rearrange",
  "missions.assign",
  "missions.chooseEnviron",
  "missions.bonusOrder",
]);

export interface UndoCheckpoint {
  readonly role: Role;
  readonly checkpointViewRevision: number;
  readonly checkpointAuthoritativeRevision: number;
  readonly state: GameState;
}

export interface SerializedUndoState {
  readonly checkpoint: UndoCheckpoint | null;
  readonly blockedReason: UndoBarrierReason | null;
  readonly diagnosticReason?: UndoBarrierReason | null;
}

export interface UndoEvaluationContext {
  readonly sessionMode: "solo" | "pvp";
  readonly humanRole: Role;
  readonly actingRole: Role;
  readonly actionKind: DecisionKind;
  readonly allowlist: ReadonlySet<DecisionKind>;
  readonly beforeState: GameState;
  readonly afterState: GameState;
  readonly beforeViewRevision: number;
  readonly opponentViewChanged: boolean;
  readonly opponentEventsIncreased: boolean;
  readonly hadSimultaneousWindow: boolean;
  readonly previousUndoState?: SerializedUndoState;
  readonly transactionFlags?: TransactionUndoFlags;
}

export function createInitialUndoState(sessionMode: "solo" | "pvp"): SerializedUndoState {
  const reason: UndoBarrierReason =
    sessionMode === "pvp" ? "remote_session" : "no_reversible_checkpoint";
  return {
    checkpoint: null,
    blockedReason: reason,
    diagnosticReason: reason,
  };
}

export function getUndoStatusForSeat(
  undoState: SerializedUndoState,
  sessionMode: "solo" | "pvp",
  humanRole: Role,
  queryRole: Role,
  activeDecisionWindow?: DecisionWindow | null,
): UndoStatus {
  if (sessionMode !== "solo" || queryRole !== humanRole) {
    return {
      available: false,
      checkpointRevision: null,
      blockedReason: sessionMode === "pvp" ? "remote_session" : "no_reversible_checkpoint",
    };
  }
  if (activeDecisionWindow?.mode === "simultaneous") {
    return {
      available: false,
      checkpointRevision: null,
      blockedReason: "simultaneous_commitment",
    };
  }
  if (undoState.checkpoint !== null && undoState.checkpoint.role === queryRole) {
    return {
      available: true,
      checkpointRevision: undoState.checkpoint.checkpointViewRevision,
      blockedReason: null,
    };
  }
  return {
    available: false,
    checkpointRevision: null,
    blockedReason: undoState.blockedReason ?? "no_reversible_checkpoint",
  };
}

function didActionDeckChange(before: GameState, after: GameState): boolean {
  if (before.actionDeck === undefined && after.actionDeck === undefined) {
    return false;
  }
  return canonicalStringify(before.actionDeck ?? null) !== canonicalStringify(after.actionDeck ?? null);
}

function didRevealGrantsChangeForOpponent(
  before: GameState,
  after: GameState,
  opponentRole: Role,
): boolean {
  const beforeGrants = (before.revealGrants ?? []).filter((g) => g.viewerRole === opponentRole);
  const afterGrants = (after.revealGrants ?? []).filter((g) => g.viewerRole === opponentRole);
  return canonicalStringify(beforeGrants) !== canonicalStringify(afterGrants);
}

/**
 * Evaluates whether a committed command creates a reversible checkpoint or triggers
 * an immediate undo barrier invalidation.
 */
export function evaluateUndoAfterCommand(ctx: UndoEvaluationContext): SerializedUndoState {
  if (ctx.sessionMode !== "solo") {
    return { checkpoint: null, blockedReason: "remote_session", diagnosticReason: "remote_session" };
  }

  // 1. Terminal outcome always invalidates undo.
  if (
    ctx.afterState.phase === "game_over" ||
    (ctx.afterState.board !== undefined && ctx.afterState.board.outcome !== null)
  ) {
    return {
      checkpoint: null,
      blockedReason: "terminal_outcome",
      diagnosticReason: "terminal_outcome",
    };
  }

  // 2. Opponent or AI acted.
  //    Non-interference guarantee (R1-P2-8): if the human had NO active checkpoint before this
  //    AI command, preserve the human's public `blockedReason` unchanged so private AI commands
  //    NEVER leak via `undoStatus.blockedReason` or bump human `viewRevision`/notifications.
  if (ctx.actingRole !== ctx.humanRole) {
    const hadVisibleCheckpoint =
      ctx.previousUndoState?.checkpoint !== null &&
      ctx.previousUndoState?.checkpoint !== undefined &&
      ctx.previousUndoState.checkpoint.role === ctx.humanRole;
    const publicReason: UndoBarrierReason = hadVisibleCheckpoint
      ? "opponent_or_ai_acted"
      : (ctx.previousUndoState?.blockedReason ?? "no_reversible_checkpoint");
    return {
      checkpoint: null,
      blockedReason: publicReason,
      diagnosticReason: "opponent_or_ai_acted",
    };
  }

  // 3. Simultaneous commitment (submission or resolution).
  if (
    ctx.hadSimultaneousWindow ||
    ctx.afterState.activeDecisionWindow?.mode === "simultaneous"
  ) {
    return {
      checkpoint: null,
      blockedReason: "simultaneous_commitment",
      diagnosticReason: "simultaneous_commitment",
    };
  }

  // 4. Any RNG draw consumed.
  if (getTotalDraws(ctx.afterState.rng) > getTotalDraws(ctx.beforeState.rng)) {
    return { checkpoint: null, blockedReason: "rng_consumed", diagnosticReason: "rng_consumed" };
  }

  // 5. Any Action Deck card accessed, drawn, reserved, or shuffled (final delta OR step-level flag).
  if (ctx.transactionFlags?.cardAccessed === true || didActionDeckChange(ctx.beforeState, ctx.afterState)) {
    return { checkpoint: null, blockedReason: "card_accessed", diagnosticReason: "card_accessed" };
  }

  // 6. Any disclosure to the opponent or hidden information inspected during the transaction.
  const opponentRole: Role = ctx.humanRole === "insurgent" ? "hegemony" : "insurgent";
  if (
    ctx.opponentViewChanged ||
    ctx.opponentEventsIncreased ||
    didRevealGrantsChangeForOpponent(ctx.beforeState, ctx.afterState, opponentRole)
  ) {
    return {
      checkpoint: null,
      blockedReason: "opponent_disclosure",
      diagnosticReason: "opponent_disclosure",
    };
  }

  if (ctx.transactionFlags?.hiddenInspected === true || ctx.transactionFlags?.irreversibleEffect === true) {
    return {
      checkpoint: null,
      blockedReason: "irreversible_effect",
      diagnosticReason: "irreversible_effect",
    };
  }

  // 7. Action must be in the explicit reversible allowlist.
  if (!ctx.allowlist.has(ctx.actionKind)) {
    return {
      checkpoint: null,
      blockedReason: "irreversible_effect",
      diagnosticReason: "irreversible_effect",
    };
  }

  // Checkpoint is valid! Store a deep clone of the pre-command state.
  return {
    checkpoint: {
      role: ctx.humanRole,
      checkpointViewRevision: ctx.beforeViewRevision,
      checkpointAuthoritativeRevision: ctx.beforeState.revision,
      state: deepCloneJson(ctx.beforeState),
    },
    blockedReason: null,
    diagnosticReason: null,
  };
}

function mergeMonotonicAllocators(
  restored: SequenceAllocators,
  current: SequenceAllocators,
): SequenceAllocators {
  return {
    nextPromptSeq: Math.max(restored.nextPromptSeq, current.nextPromptSeq),
    nextEventSeq: Math.max(restored.nextEventSeq, current.nextEventSeq),
    nextFrameSeq: Math.max(restored.nextFrameSeq, current.nextFrameSeq),
    nextGrantSeq: Math.max(restored.nextGrantSeq, current.nextGrantSeq),
    nextEntitySeq: Math.max(restored.nextEntitySeq, current.nextEntitySeq),
  };
}

function reissueDecisionWindowPrompts(
  window: DecisionWindow | null | undefined,
  startPromptSeq: number,
): { readonly window: DecisionWindow | null; readonly nextPromptSeq: number } {
  if (window === undefined || window === null) {
    return { window: null, nextPromptSeq: startPromptSeq };
  }
  let seq = startPromptSeq;
  if (window.mode === "single") {
    const allocatedSeq = seq;
    seq = checkedIncrementSafeInt(seq, "nextPromptSeq");
    const freshPromptId = `prompt_undo_${allocatedSeq}`;
    return {
      window: {
        mode: "single",
        prompt: {
          ...window.prompt,
          promptId: freshPromptId,
          context: deepCloneJson(window.prompt.context),
        },
      },
      nextPromptSeq: seq,
    };
  }
  const freshPrompts = window.prompts.map((prompt) => {
    const allocatedSeq = seq;
    seq = checkedIncrementSafeInt(seq, "nextPromptSeq");
    return {
      ...prompt,
      promptId: `prompt_undo_${allocatedSeq}`,
      context: deepCloneJson(prompt.context),
    };
  });
  return {
    window: {
      mode: "simultaneous",
      barrierId: `${window.barrierId}_u${seq - 1}`,
      prompts: freshPrompts,
    },
    nextPromptSeq: seq,
  };
}

/**
 * Restores the gameplay state from `checkpoint` while strictly preserving:
 * - Monotonic authoritative `revision` (+1 from `currentState.revision`)
 * - Monotonic `viewRevisions` (+1 for `role`, unchanged for opponent)
 * - Monotonic `SequenceAllocators`
 * - Monotonic `events` stream (appending an explicit viewer-visible `system.undo` event)
 * - Monotonic `actionLog` (appending an explicit `system.undo` recorded action)
 * - Fresh reissued `promptId`s so any stale pre-undo promptId is rejected
 */
export function applyUndoCheckpoint(
  currentState: GameState,
  checkpoint: UndoCheckpoint,
): { readonly state: GameState; readonly nextUndoState: SerializedUndoState } {
  const restored = deepCloneJson(checkpoint.state);
  const role = checkpoint.role;
  const opponentRole: Role = role === "insurgent" ? "hegemony" : "insurgent";

  const nextRevision = checkedIncrementSafeInt(currentState.revision, "revision");
  const currentViewRevs = currentState.viewRevisions ?? { insurgent: 0, hegemony: 0 };
  const nextViewRevisions: Readonly<Record<Role, number>> = {
    insurgent:
      role === "insurgent"
        ? checkedIncrementSafeInt(currentViewRevs.insurgent, "viewRevisions.insurgent")
        : currentViewRevs.insurgent,
    hegemony:
      role === "hegemony"
        ? checkedIncrementSafeInt(currentViewRevs.hegemony, "viewRevisions.hegemony")
        : currentViewRevs.hegemony,
  };

  // Preserve monotonic sequence allocators.
  const currentAllocators: SequenceAllocators = currentState.board?.allocators ?? {
    nextPromptSeq: checkedIncrementSafeInt(currentState.revision, "nextPromptSeq"),
    nextEventSeq: checkedIncrementSafeInt(currentState.events?.length ?? 0, "nextEventSeq"),
    nextFrameSeq: 1,
    nextGrantSeq: 1,
    nextEntitySeq: 1,
  };
  const restoredAllocators: SequenceAllocators = restored.board?.allocators ?? currentAllocators;
  const mergedAllocators = mergeMonotonicAllocators(restoredAllocators, currentAllocators);

  // Reissue fresh promptIds so pre-undo promptIds can never be replayed.
  const reissued = reissueDecisionWindowPrompts(
    restored.activeDecisionWindow,
    mergedAllocators.nextPromptSeq,
  );
  // Allocate undo event sequence monotonically once (`nextEventSeq = undoSeq + 1`),
  // preventing duplicate event sequence numbers on subsequent events (R1-P2-7).
  const maxExistingEventSeq =
    currentState.events?.reduce((max, e) => Math.max(max, e.seq), 0) ?? 0;
  const undoSeq = Math.max(
    mergedAllocators.nextEventSeq,
    checkedIncrementSafeInt(maxExistingEventSeq, "maxExistingEventSeq"),
  );

  const finalAllocators: SequenceAllocators = {
    ...mergedAllocators,
    nextPromptSeq: reissued.nextPromptSeq,
    nextEventSeq: checkedIncrementSafeInt(undoSeq, "nextEventSeq"),
  };

  // Expose ONLY viewer-local checkpoint view revision in the projected event payload (R1-P2-6).
  // Keep authoritative checkpoint revision strictly in host-private RecordedAction.
  const undoEvent: DomainEvent = {
    id: `evt_undo_${undoSeq}`,
    seq: undoSeq,
    turn: restored.turn,
    phase: restored.phase,
    kind: "system.undo",
    actorRole: role,
    visibility: role,
    payload: {
      restoredCheckpointViewRevision: checkpoint.checkpointViewRevision,
      summary: "Undid previous action",
      procedureRoot: "system.undo",
    },
  };

  const undoRecordedAction: RecordedAction = {
    revision: nextRevision,
    turn: restored.turn,
    phase: restored.phase,
    role,
    action: {
      type: "system.undo",
      data: {
        restoredCheckpointRevision: checkpoint.checkpointAuthoritativeRevision,
      },
    },
  };

  const nextEvents = [...(currentState.events ?? []), undoEvent];
  const nextActionLog = [...currentState.actionLog, undoRecordedAction];

  const nextBoard =
    restored.board !== undefined
      ? {
          ...restored.board,
          allocators: finalAllocators,
        }
      : undefined;

  // Preserve opponent's viewRevision (guaranteed unchanged because undo is blocked on opponent disclosure).
  void opponentRole;

  const nextState: GameState = {
    ...restored,
    revision: nextRevision,
    viewRevisions: nextViewRevisions,
    activeDecisionWindow: reissued.window,
    pendingDecisions: syncPendingDecisions(reissued.window),
    events: nextEvents,
    actionLog: nextActionLog,
    ...(currentState.eventVisibilityBySeq !== undefined
      ? { eventVisibilityBySeq: deepCloneJson(currentState.eventVisibilityBySeq) }
      : {}),
    ...(nextBoard !== undefined ? { board: nextBoard } : {}),
  };

  return {
    state: nextState,
    nextUndoState: {
      checkpoint: null,
      blockedReason: "no_reversible_checkpoint",
      diagnosticReason: "no_reversible_checkpoint",
    },
  };
}
