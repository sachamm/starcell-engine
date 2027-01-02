import { checkedIncrementSafeInt } from "./allocators.js";
import type { RecordedAction } from "./actions.js";
import { canonicalStringify, deepCloneJson } from "./canonical.js";
import type { DecisionKind, DecisionWindow } from "./decisions.js";
import type { DomainEvent } from "./events.js";
import type { Role } from "./ids.js";
import type { HqMode } from "./config.js";
import { getTotalDrawsAny } from "./rng-adapter.js";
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

export const MAX_PHASE_REWIND_CHECKPOINTS = 16;

export interface RewindTransitionSummary {
  readonly fromRevision: number;
  readonly toRevision: number;
  readonly fromPhase: string;
  readonly toPhase: string;
  readonly fromTurn: number;
  readonly toTurn: number;
  readonly passedDecisionKind: string;
  readonly eventCountDelta: number;
}

export interface InterveningBarrierSummary {
  readonly rngDrawDelta: number;
  readonly cardDrawn: boolean;
  readonly hiddenDisclosure: boolean;
  readonly phaseBoundaryCrossed: boolean;
  readonly opponentVisibleEventDelta: number;
}

export interface PhaseRewindCheckpoint {
  readonly role: Role;
  readonly checkpointAuthoritativeRevision: number;
  readonly targetPhase: string;
  readonly targetTurn: number;
  readonly snapshot: GameState;
  readonly barrierSummary: InterveningBarrierSummary;
  readonly transitionSummary?: RewindTransitionSummary;
}

export interface PhaseRewindState {
  readonly phaseRewindCheckpoints?: readonly PhaseRewindCheckpoint[];
  readonly interveningBarrierSummary?: InterveningBarrierSummary;
  readonly blockedReason: UndoBarrierReason | null;
}

export interface SerializedUndoState extends PhaseRewindState {
  readonly checkpoint: UndoCheckpoint | null;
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
  rewindState?: PhaseRewindState,
): UndoStatus {
  const status = getActionUndoStatus(undoState, sessionMode, humanRole, queryRole, activeDecisionWindow);
  if (!rewindState) return status;
  const top = rewindState.phaseRewindCheckpoints?.at(-1);
  let reason: UndoBarrierReason | null;
  if (sessionMode !== "solo" || queryRole !== humanRole || activeDecisionWindow?.mode === "simultaneous") {
    reason = status.blockedReason;
  } else if (top?.role !== humanRole) {
    reason = rewindState.blockedReason ?? "no_reversible_checkpoint";
  } else if (activeDecisionWindow && activeDecisionWindow.prompt.role !== humanRole) {
    reason = "opponent_or_ai_acted";
  } else {
    reason = summaryBarrier(rewindState.interveningBarrierSummary) ?? summaryBarrier(top.barrierSummary);
  }
  return {
    ...status,
    phaseRewindAvailable: reason === null,
    phaseRewindTargetPhase: reason === null ? top?.targetPhase ?? null : null,
    phaseRewindBlockedReason: reason,
  };
}

function getActionUndoStatus(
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
  if (getTotalDrawsAny(ctx.afterState.rng) > getTotalDrawsAny(ctx.beforeState.rng)) {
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

export function createEmptyInterveningBarrierSummary(): InterveningBarrierSummary {
  return {
    rngDrawDelta: 0, cardDrawn: false, hiddenDisclosure: false,
    phaseBoundaryCrossed: false, opponentVisibleEventDelta: 0,
  };
}

function addCount(a: number, b: number): number {
  if (a < 0 || b < 0 || !Number.isSafeInteger(a) || !Number.isSafeInteger(b) || !Number.isSafeInteger(a + b)) {
    throw new RangeError("Invalid rewind count");
  }
  return a + b;
}

export function accumulateInterveningBarrierSummary(
  prev: InterveningBarrierSummary,
  delta: Partial<InterveningBarrierSummary>,
): InterveningBarrierSummary {
  return {
    rngDrawDelta: addCount(prev.rngDrawDelta, delta.rngDrawDelta ?? 0),
    cardDrawn: prev.cardDrawn || delta.cardDrawn === true,
    hiddenDisclosure: prev.hiddenDisclosure || delta.hiddenDisclosure === true,
    phaseBoundaryCrossed: prev.phaseBoundaryCrossed || delta.phaseBoundaryCrossed === true,
    opponentVisibleEventDelta: addCount(prev.opponentVisibleEventDelta, delta.opponentVisibleEventDelta ?? 0),
  };
}

function summaryBarrier(summary?: InterveningBarrierSummary): UndoBarrierReason | null {
  if (!summary) return null;
  if (summary.phaseBoundaryCrossed) return "phase_boundary_barrier";
  if (summary.rngDrawDelta !== 0) return "rng_consumed";
  if (summary.cardDrawn) return "card_accessed";
  if (summary.hiddenDisclosure || summary.opponentVisibleEventDelta !== 0) return "opponent_disclosure";
  return null;
}

export function clearPhaseRewindCheckpoints(reason: UndoBarrierReason): PhaseRewindState {
  return { blockedReason: reason };
}

/** Record an audited pass against the post-command state. Oldest checkpoint comes first. */
export function recordPhaseRewindCheckpoint(
  state: GameState,
  checkpoint: PhaseRewindCheckpoint,
  existingStack: readonly PhaseRewindCheckpoint[],
  summary?: InterveningBarrierSummary,
): PhaseRewindState {
  let previous = -1;
  for (const entry of [...existingStack, checkpoint]) {
    const revision = entry.checkpointAuthoritativeRevision;
    if (!Number.isSafeInteger(revision) || revision <= previous || revision >= state.revision ||
        entry.snapshot.revision !== revision || entry.role !== checkpoint.role ||
        entry.targetPhase !== entry.snapshot.phase || entry.targetTurn !== entry.snapshot.turn) {
      throw new RangeError("Invalid phase rewind checkpoint lineage");
    }
    previous = revision;
    const reason = summaryBarrier(entry.barrierSummary);
    if (reason) return clearPhaseRewindCheckpoints(reason);
  }
  const reason = summaryBarrier(summary);
  if (reason) return clearPhaseRewindCheckpoints(reason);
  return {
    blockedReason: null,
    phaseRewindCheckpoints: [...existingStack.slice(1 - MAX_PHASE_REWIND_CHECKPOINTS), deepCloneJson(checkpoint)],
  };
}

/** Fold reverted excursions into the preceding live pass, preserving the revision and event span. */
export function compactRewindLineageSummaries(
  summaries: readonly RewindTransitionSummary[],
  retainedCheckpoints: readonly PhaseRewindCheckpoint[],
): readonly RewindTransitionSummary[] {
  const retained = retainedCheckpoints.slice(-MAX_PHASE_REWIND_CHECKPOINTS);
  if (!retained.length) return [];
  const result: RewindTransitionSummary[] = [];
  let destination: RewindTransitionSummary | undefined;
  function verifyReturn(): void {
    const last = result.at(-1);
    if (last && (last.toPhase !== destination?.toPhase || last.toTurn !== destination.toTurn)) {
      throw new RangeError("Unreverted phase rewind transition");
    }
  }
  for (const step of summaries) {
    const last = result.at(-1);
    const next = retained[result.length];
    if (!last && step.fromRevision < retained[0]!.checkpointAuthoritativeRevision) continue;
    if (!Number.isSafeInteger(step.fromRevision) || !Number.isSafeInteger(step.toRevision) ||
        !Number.isSafeInteger(step.eventCountDelta) || step.eventCountDelta < 0 ||
        step.toRevision <= step.fromRevision || (last && (last.toRevision !== step.fromRevision ||
        last.toPhase !== step.fromPhase || last.toTurn !== step.fromTurn))) {
      throw new RangeError("Discontinuous phase rewind lineage");
    }
    if (next && next.checkpointAuthoritativeRevision === step.fromRevision) {
      verifyReturn();
      if (step.fromPhase !== next.targetPhase || step.fromTurn !== next.targetTurn) {
        throw new RangeError("Phase rewind checkpoint does not match transition");
      }
      destination = step;
      result.push(step);
    } else {
      if (!last) throw new RangeError("Missing initial phase rewind transition");
      result[result.length - 1] = {
        ...last, toRevision: step.toRevision, toPhase: step.toPhase, toTurn: step.toTurn,
        eventCountDelta: addCount(last.eventCountDelta, step.eventCountDelta),
      };
    }
  }
  verifyReturn();
  if (result.length !== retained.length) throw new RangeError("Missing phase rewind transition");
  return result;
}

export interface PhaseRewindEvaluation {
  readonly sessionMode: "solo" | "pvp";
  readonly humanRole: Role;
  readonly actingRole: Role;
  readonly beforeState: GameState;
  readonly afterState: GameState;
  readonly isPhaseEndingPass: boolean;
  readonly committedActionsInPhase: number;
  readonly hqMode: HqMode;
  /** Includes scheduler phases entered and left inside this transaction. */
  readonly crossedPhases: readonly string[];
  readonly opponentPrompted: boolean;
  readonly hadSimultaneousWindow: boolean;
  /** Exclude only the public clock advance from these disclosure signals. */
  readonly opponentViewChanged: boolean;
  readonly opponentEventsIncreased: boolean;
  readonly transactionFlags?: TransactionUndoFlags;
  readonly previousRewindState?: PhaseRewindState;
  readonly interveningBarrierSummary?: InterveningBarrierSummary;
}

/** A null result permits recording. Every other result replaces the entire rewind stack. */
export function evaluatePhaseRewindEligibility(input: PhaseRewindEvaluation): PhaseRewindState | null {
  const { beforeState: before, afterState: after, humanRole, previousRewindState: prior } = input;
  const block = clearPhaseRewindCheckpoints;
  if (input.sessionMode !== "solo") return block("remote_session");
  if (after.phase === "game_over" || after.board?.outcome != null) return block("terminal_outcome");
  if (input.hadSimultaneousWindow || before.activeDecisionWindow?.mode === "simultaneous" ||
      after.activeDecisionWindow?.mode === "simultaneous") return block("simultaneous_commitment");
  if (input.actingRole !== humanRole || input.opponentPrompted ||
      [before, after].some((state) => state.pendingDecisions.some((p) => p.role !== humanRole) ||
        (state.activeDecisionWindow?.mode === "single" && state.activeDecisionWindow.prompt.role !== humanRole))) {
    return block(prior?.phaseRewindCheckpoints?.at(-1)?.role === humanRole
      ? "opponent_or_ai_acted" : prior?.blockedReason ?? "no_reversible_checkpoint");
  }
  const phases = [before.phase, ...input.crossedPhases, after.phase];
  if (before.turn !== after.turn || before.activeTurnRole !== after.activeTurnRole ||
      phases.some((phase) => phase === "end_of_player_turn" || phase.startsWith("control_checkpoint") ||
        (phase === "hq_transit_init" && humanRole === "hegemony" && input.hqMode === "relocatable_extension"))) {
    return block("phase_boundary_barrier");
  }
  const barrier = summaryBarrier(prior?.interveningBarrierSummary) ?? summaryBarrier(input.interveningBarrierSummary);
  if (barrier) return block(barrier);
  if (getTotalDrawsAny(after.rng) !== getTotalDrawsAny(before.rng)) return block("rng_consumed");
  if (input.transactionFlags?.cardAccessed || didActionDeckChange(before, after)) return block("card_accessed");
  const opponent = humanRole === "insurgent" ? "hegemony" : "insurgent";
  if (input.opponentViewChanged || input.opponentEventsIncreased ||
      didRevealGrantsChangeForOpponent(before, after, opponent)) return block("opponent_disclosure");
  if (input.transactionFlags?.hiddenInspected || input.transactionFlags?.irreversibleEffect ||
      !input.isPhaseEndingPass || input.committedActionsInPhase !== 0 || before.phase === after.phase) {
    return block("irreversible_effect");
  }
  return null;
}

function mergeMonotonicAllocators(
  restored: SequenceAllocators,
  current: SequenceAllocators,
): SequenceAllocators {
  const a = restored.nextPrivateEntitySeqByRole;
  const b = current.nextPrivateEntitySeqByRole;
  const framesA = restored.nextPrivateFrameSeqByRole;
  const framesB = current.nextPrivateFrameSeqByRole;
  const entities = (role: Role) => ({
    hq: Math.max(a?.[role].hq ?? 0, b?.[role].hq ?? 0),
    mod: Math.max(a?.[role].mod ?? 0, b?.[role].mod ?? 0),
    reveal: Math.max(a?.[role].reveal ?? 0, b?.[role].reveal ?? 0),
    reinf: Math.max(a?.[role].reinf ?? 0, b?.[role].reinf ?? 0),
  });
  return {
    ...(a || b ? { nextPrivateEntitySeqByRole: {
      insurgent: entities("insurgent"), hegemony: entities("hegemony"),
    } } : {}),
    ...(framesA || framesB ? { nextPrivateFrameSeqByRole: {
      insurgent: Math.max(framesA?.insurgent ?? 0, framesB?.insurgent ?? 0),
      hegemony: Math.max(framesA?.hegemony ?? 0, framesB?.hegemony ?? 0),
    } } : {}),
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

function restorationAllocators(restored: GameState, current: GameState): SequenceAllocators {
  const live = current.board?.allocators ?? {
    nextPromptSeq: checkedIncrementSafeInt(current.revision, "nextPromptSeq"),
    nextEventSeq: checkedIncrementSafeInt(current.events?.length ?? 0, "nextEventSeq"),
    nextFrameSeq: 1,
    nextGrantSeq: 1,
    nextEntitySeq: 1,
  };
  return mergeMonotonicAllocators(restored.board?.allocators ?? live, live);
}

/** The host advances both clocks and appends the public event and action after restoration. */
export function restoreFromPhaseRewindCheckpoint(currentState: GameState, checkpoint: PhaseRewindCheckpoint): GameState {
  const { revision, viewRevisions, events, actionLog, eventVisibilityBySeq } = currentState;
  const {
    viewRevisions: _views, events: _events, eventVisibilityBySeq: _visibility, ...restored
  } = deepCloneJson(checkpoint.snapshot);
  const allocators = restorationAllocators(restored, currentState);
  const reissued = reissueDecisionWindowPrompts(restored.activeDecisionWindow, allocators.nextPromptSeq);
  return {
    ...restored,
    revision,
    actionLog,
    ...(viewRevisions && { viewRevisions }),
    ...(events && { events }),
    ...(eventVisibilityBySeq && { eventVisibilityBySeq }),
    ...(restored.board && { board: {
      ...restored.board, allocators: { ...allocators, nextPromptSeq: reissued.nextPromptSeq },
    } }),
    activeDecisionWindow: reissued.window,
    pendingDecisions: reissued.window ? syncPendingDecisions(reissued.window) : restored.pendingDecisions,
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
  const mergedAllocators = restorationAllocators(restored, currentState);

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
