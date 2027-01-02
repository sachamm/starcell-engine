import assert from "node:assert/strict";
import test from "node:test";
import { createRng } from "../../engine/core/rng.js";
import { nextUint32Routed } from "../../engine/core/rng-adapter.js";
import { createRngV2, drawHqSubstreamUint32, nextUint32V2, RNG_V2_DOMAINS } from "../../engine/core/rng-v2.js";
import type { GameState, SequenceAllocators } from "../../engine/core/state.js";
import {
  accumulateInterveningBarrierSummary, applyUndoCheckpoint, clearPhaseRewindCheckpoints,
  compactRewindLineageSummaries, createEmptyInterveningBarrierSummary, createInitialUndoState,
  evaluatePhaseRewindEligibility, evaluateUndoAfterCommand, getUndoStatusForSeat,
  MAX_PHASE_REWIND_CHECKPOINTS, recordPhaseRewindCheckpoint, restoreFromPhaseRewindCheckpoint,
  type PhaseRewindCheckpoint, type PhaseRewindEvaluation, type RewindTransitionSummary,
} from "../../engine/core/undo-runtime.js";

function state(revision: number, phase = "space_combat"): GameState {
  return {
    revision, phase, turn: 1, campaignId: "sandbox", scenarioId: "scenario",
    activeTurnRole: "hegemony", viewRevisions: { insurgent: revision, hegemony: revision },
    rng: createRng(7), pendingDecisions: [], actionLog: [], events: [],
    secretBase: { locationId: null, revealed: false },
  };
}

function checkpoint(snapshot: GameState): PhaseRewindCheckpoint {
  return {
    role: "hegemony", checkpointAuthoritativeRevision: snapshot.revision,
    targetPhase: snapshot.phase, targetTurn: snapshot.turn, snapshot,
    barrierSummary: createEmptyInterveningBarrierSummary(),
  };
}

const before = state(1);
const after = state(2, "character_movement");
const live = recordPhaseRewindCheckpoint(after, checkpoint(before), [checkpoint(state(0, "active_healing"))]);
const flags = { hiddenInspected: false, cardAccessed: false, irreversibleEffect: false };
const pass: PhaseRewindEvaluation = {
  sessionMode: "solo", humanRole: "hegemony", actingRole: "hegemony",
  beforeState: before, afterState: after, previousRewindState: live,
  isPhaseEndingPass: true, committedActionsInPhase: 0, hqMode: "relocatable_extension",
  crossedPhases: [], hadSimultaneousWindow: false, opponentPrompted: false,
  opponentViewChanged: false, opponentEventsIncreased: false,
};

test("rewind retains the newest 16 snapshots and rejects non-monotonic revisions", () => {
  let stack: readonly PhaseRewindCheckpoint[] = [];
  for (let i = 0; i < 40; i++) {
    stack = recordPhaseRewindCheckpoint(state(i + 1), checkpoint(state(i)), stack).phaseRewindCheckpoints!;
  }
  assert.equal(MAX_PHASE_REWIND_CHECKPOINTS, 16);
  assert.equal(stack.length, 16);
  assert.equal(stack[0]?.checkpointAuthoritativeRevision, 24);
  for (const revision of [38, 39, 40, 39.5]) {
    assert.throws(() => recordPhaseRewindCheckpoint(state(40), checkpoint(state(revision)), stack), RangeError);
  }
});

test("10,000 pass and rewind cycles retain contiguous lineage with empty event tails", () => {
  const step = (fromRevision: number, fromPhase: string, toPhase: string): RewindTransitionSummary => ({
    fromRevision, toRevision: fromRevision + 1, fromPhase, toPhase, fromTurn: 1, toTurn: 1,
    passedDecisionKind: "combat.order", eventCountDelta: 1,
  });
  const retained = live.phaseRewindCheckpoints!;
  let lineage: readonly RewindTransitionSummary[] = [
    step(0, "active_healing", before.phase), step(1, before.phase, after.phase),
  ];
  for (let i = 2; i < 20_002; i += 2) {
    const temp = checkpoint(state(i, after.phase));
    const passed = compactRewindLineageSummaries(
      [...lineage, step(i, after.phase, "active_missions")], [...retained, temp],
    );
    assert.equal(passed.length, 3);
    lineage = compactRewindLineageSummaries([...passed, step(i + 1, "active_missions", after.phase)], retained);
    assert.equal(lineage.length, 2);
  }
  assert.deepEqual(lineage[1], { ...step(1, before.phase, after.phase), toRevision: 20_002, eventCountDelta: 20_001 });
  assert.deepEqual(compactRewindLineageSummaries(lineage, []), []);
  assert.throws(() => compactRewindLineageSummaries(lineage.slice(1), retained));
  assert.throws(() => compactRewindLineageSummaries([...lineage, step(20_002, after.phase, "setup")], retained));
  assert.throws(() => compactRewindLineageSummaries([...lineage, step(20_003, after.phase, "setup")], retained));
});

test("intervening counts add without cancellation and flags remain sticky", () => {
  const empty = createEmptyInterveningBarrierSummary();
  const first = accumulateInterveningBarrierSummary(empty, { rngDrawDelta: 1, cardDrawn: true, opponentVisibleEventDelta: 3 });
  assert.deepEqual(accumulateInterveningBarrierSummary(first, {
    rngDrawDelta: 2, cardDrawn: false, hiddenDisclosure: true, phaseBoundaryCrossed: true, opponentVisibleEventDelta: 4,
  }), { rngDrawDelta: 3, cardDrawn: true, hiddenDisclosure: true, phaseBoundaryCrossed: true, opponentVisibleEventDelta: 7 });
  assert.throws(() => accumulateInterveningBarrierSummary(first, { rngDrawDelta: -1 }));
  assert.throws(() => accumulateInterveningBarrierSummary(first, { opponentVisibleEventDelta: Number.MAX_SAFE_INTEGER }));
  assert.deepEqual(recordPhaseRewindCheckpoint(after, checkpoint(before), [], first), { blockedReason: "rng_consumed" });
  assert.deepEqual(recordPhaseRewindCheckpoint(after, checkpoint(before), [], empty),
    recordPhaseRewindCheckpoint(after, checkpoint(before), []));
});

test("only the human's empty phase pass can advance the clock reversibly", () => {
  const audit = (changes: Partial<PhaseRewindEvaluation>) => evaluatePhaseRewindEligibility({ ...pass, ...changes });
  assert.equal(audit({}), null);
  const cases: [Partial<PhaseRewindEvaluation>, string][] = [
    [{ sessionMode: "pvp" }, "remote_session"],
    [{ isPhaseEndingPass: false }, "irreversible_effect"],
    [{ committedActionsInPhase: 1 }, "irreversible_effect"],
    [{ afterState: before }, "irreversible_effect"],
    [{ afterState: { ...after, rng: nextUint32Routed(before.rng, { legacyStream: "dice", v3Domain: "combat" }).next } }, "rng_consumed"],
    [{ transactionFlags: { ...flags, cardAccessed: true } }, "card_accessed"],
    [{ transactionFlags: { ...flags, hiddenInspected: true } }, "irreversible_effect"],
    [{ transactionFlags: { ...flags, irreversibleEffect: true } }, "irreversible_effect"],
    [{ opponentViewChanged: true }, "opponent_disclosure"],
    [{ opponentEventsIncreased: true }, "opponent_disclosure"],
    [{ opponentPrompted: true }, "opponent_or_ai_acted"],
    [{ actingRole: "insurgent" }, "opponent_or_ai_acted"],
    [{ hadSimultaneousWindow: true }, "simultaneous_commitment"],
    [{ crossedPhases: ["hq_transit_init"] }, "phase_boundary_barrier"],
    [{ crossedPhases: ["end_of_player_turn"] }, "phase_boundary_barrier"],
    [{ afterState: { ...after, activeTurnRole: "insurgent" } }, "phase_boundary_barrier"],
    [{ afterState: { ...after, turn: 2 } }, "phase_boundary_barrier"],
    [{ afterState: state(2, "control_checkpoint_victory") }, "phase_boundary_barrier"],
    [{ afterState: state(2, "game_over") }, "terminal_outcome"],
    [{ interveningBarrierSummary: { ...createEmptyInterveningBarrierSummary(), opponentVisibleEventDelta: 1 } }, "opponent_disclosure"],
  ];
  for (const [changes, blockedReason] of cases) assert.deepEqual(audit(changes), { blockedReason });
  const prior = clearPhaseRewindCheckpoints("card_accessed");
  assert.deepEqual(audit({ actingRole: "insurgent", previousRewindState: prior }), prior);
  assert.equal(audit({ crossedPhases: ["hq_transit_init"], hqMode: "fixed_baseline" }), null);
  assert.equal(audit({ crossedPhases: ["hq_transit_init"], actingRole: "insurgent", humanRole: "insurgent" }), null);
});

test("both audits detect every domain and private HQ counter", () => {
  const rng = createRngV2(7);
  // The base GameState contract still types rng as the legacy stream set.
  const withRng = (s: GameState, value: typeof rng): GameState => ({ ...s, rng: value as unknown as GameState["rng"] });
  for (const draw of [...RNG_V2_DOMAINS.map((domain) => nextUint32V2(rng, domain)), drawHqSubstreamUint32(rng, "sweep")]) {
    const input = { ...pass, beforeState: withRng(before, rng), afterState: withRng(after, draw.next) };
    assert.equal(evaluatePhaseRewindEligibility(input)?.blockedReason, "rng_consumed");
    assert.equal(evaluateUndoAfterCommand({
      ...input, beforeViewRevision: 1, actionKind: "combat.order", allowlist: new Set(["combat.order"]),
    }).blockedReason, "rng_consumed");
  }
});

const publicSeq = { nextPromptSeq: 4, nextEventSeq: 5, nextFrameSeq: 6, nextGrantSeq: 7, nextEntitySeq: 8 };
function withBoard(s: GameState, allocators: SequenceAllocators): GameState {
  return { ...s, board: { allocators, outcome: null } as GameState["board"] & object };
}

test("undo and rewind preserve independent public and private high water marks", () => {
  const a = { hq: 2, mod: 9, reveal: 4, reinf: 7 };
  const b = { hq: 5, mod: 1, reveal: 6, reinf: 3 };
  const snapshot = withBoard(before, {
    ...publicSeq, nextPrivateEntitySeqByRole: { insurgent: a, hegemony: b },
    nextPrivateFrameSeqByRole: { insurgent: 3, hegemony: 9 },
  });
  const current = withBoard(after, {
    ...publicSeq, nextEventSeq: 10, nextGrantSeq: 2, nextPrivateEntitySeqByRole: { insurgent: b, hegemony: { ...a, hq: 11 } },
    nextPrivateFrameSeqByRole: { insurgent: 7, hegemony: 1 },
  });
  const rewound = restoreFromPhaseRewindCheckpoint(current, checkpoint(snapshot));
  const undone = applyUndoCheckpoint(current, {
    state: snapshot, role: "hegemony", checkpointViewRevision: 1, checkpointAuthoritativeRevision: 1,
  }).state;
  const merged = { hq: 5, mod: 9, reveal: 6, reinf: 7 };
  const expected = {
    ...publicSeq, nextEventSeq: 10,
    nextPrivateEntitySeqByRole: { insurgent: merged, hegemony: { ...merged, hq: 11 } },
    nextPrivateFrameSeqByRole: { insurgent: 7, hegemony: 9 },
  };
  assert.deepEqual(rewound.board?.allocators, expected);
  assert.deepEqual(undone.board?.allocators, { ...expected, nextEventSeq: 11 });
  assert.equal(rewound.phase, before.phase);
  assert.equal(rewound.revision, current.revision);
  assert.deepEqual(rewound.viewRevisions, current.viewRevisions);
  assert.equal(undone.revision, 3);
  assert.deepEqual(undone.viewRevisions, { insurgent: 2, hegemony: 3 });
  assert.deepEqual(restoreFromPhaseRewindCheckpoint(after, checkpoint(snapshot)).board?.allocators, snapshot.board?.allocators);
});

test("rewind reissues stale prompts and keeps live history for the host to append", () => {
  const prompt = { promptId: "old", role: "hegemony", kind: "combat.order", context: {} } as const;
  const snapshot = withBoard({ ...before, activeDecisionWindow: { mode: "single", prompt } }, publicSeq);
  const current = applyUndoCheckpoint(withBoard(after, publicSeq), {
    state: after, role: "hegemony", checkpointViewRevision: 1, checkpointAuthoritativeRevision: 1,
  }).state;
  const restored = restoreFromPhaseRewindCheckpoint(current, checkpoint(snapshot));
  assert.equal(restored.pendingDecisions[0]?.promptId, "prompt_undo_4");
  assert.equal(restored.board?.allocators.nextPromptSeq, 5);
  assert.deepEqual(restored.actionLog, current.actionLog);
  assert.deepEqual(restored.events, current.events);
});

test("legacy saves and seat status omit extensions until explicitly enabled", () => {
  const initial = createInitialUndoState("solo");
  const reason = "no_reversible_checkpoint";
  assert.deepEqual(initial, { checkpoint: null, blockedReason: reason, diagnosticReason: reason });
  const status = { available: false, checkpointRevision: null, blockedReason: reason };
  assert.deepEqual(getUndoStatusForSeat(initial, "solo", "hegemony", "hegemony"), status);
  assert.deepEqual(getUndoStatusForSeat(initial, "solo", "hegemony", "hegemony", null, live), {
    ...status, phaseRewindAvailable: true, phaseRewindTargetPhase: before.phase, phaseRewindBlockedReason: null,
  });
  const other = getUndoStatusForSeat(initial, "solo", "hegemony", "insurgent", null, live);
  assert.equal(other.phaseRewindAvailable, false);
  assert.equal(other.phaseRewindTargetPhase, null);
  const undo = { ...initial, checkpoint: {
    role: "hegemony" as const, checkpointViewRevision: 1, checkpointAuthoritativeRevision: 1, state: withBoard(before, publicSeq),
  } };
  assert.deepEqual(getUndoStatusForSeat(undo, "solo", "hegemony", "hegemony", null,
    clearPhaseRewindCheckpoints("phase_boundary_barrier")), {
    available: true, checkpointRevision: 1, blockedReason: null, phaseRewindAvailable: false,
    phaseRewindTargetPhase: null, phaseRewindBlockedReason: "phase_boundary_barrier",
  });
  const result = applyUndoCheckpoint(withBoard(after, publicSeq), undo.checkpoint);
  assert.deepEqual(result.state.board?.allocators, { ...publicSeq, nextEventSeq: 6 });
  assert.deepEqual(result.nextUndoState, initial);
});
