import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { RecordedAction } from "../../engine/core/actions.js";
import { canonicalStringify } from "../../engine/core/canonical.js";
import type { DomainEvent } from "../../engine/core/events.js";
import {
  computeStateHashV3, decodeScv3SaveEnvelope, encodeScv3SaveEnvelope, ReplayValidationError,
  validateRecordedAction, validateReplayHeader, verifyReplay, type Scv3ProvinceSaveInput,
} from "../../engine/core/replay.js";
import { createRng } from "../../engine/core/rng.js";
import {
  advanceEventPrefixDigest, createInitialEventPrefixDigest, MAX_PUBLIC_PAYLOAD_BINARY_BYTES,
  decodeProvinceCheckpointBinary, encodeProvinceCheckpointBinary, packPrivateBlock, PRIVATE_BLOCK_BYTES,
  sha256Hex, TIER1_MAX_UTF8_BYTES, unpackPrivateBlock,
} from "../../engine/core/scv3-codec.js";
import type { GameState, StarSystemBoardState } from "../../engine/core/state.js";
import { createEmptyInterveningBarrierSummary } from "../../engine/core/undo-runtime.js";

const state: GameState = {
  revision: 1, turn: 2, phase: "space_combat", campaignId: "sandbox", scenarioId: "scenario",
  rng: createRng(7), pendingDecisions: [], actionLog: [], events: [],
  secretBase: { locationId: null, revealed: false },
};
const header = {
  formatVersion: 1, stateSchemaVersion: 1, commandSchemaVersion: 1, rulesVersion: "1",
  rulesFingerprint: "rules", campaignId: state.campaignId, scenarioId: state.scenarioId,
  campaignVersion: "1", campaignFingerprint: "campaign", setup: {}, rng: state.rng,
} as const;
const rewind = {
  revision: 2, turn: 1, phase: "active_healing", role: "insurgent",
  action: { type: "system.phaseRewind", data: {
    restoredCheckpointRevision: 0, clearedCount: 1, targetPhase: "active_healing", targetTurn: 1,
  } },
} as const;

test("header binds each RNG algorithm to its seed width and initialization versions", () => {
  validateReplayHeader(header);
  const wide = { algorithm: "xoshiro256ss-v2", seed: "ab".repeat(32) };
  for (const initializationVersion of [2, 3]) {
    const rng = { ...wide, initializationVersion };
    assert.deepEqual(validateReplayHeader({ ...header, rng }).rng, rng);
    assert.throws(() => validateReplayHeader({ ...header, rng: { ...rng, seed: state.rng.seed } }),
      { code: "INVALID_RNG_HEADER" });
  }
  for (const seed of [wide.seed, "x".repeat(32)]) {
    assert.throws(() => validateReplayHeader({ ...header, rng: { ...state.rng, seed } }),
      { code: "INVALID_RNG_HEADER" });
  }
  for (const rng of [{ ...wide, initializationVersion: 1 }, { ...state.rng, initializationVersion: 3 }]) {
    assert.throws(() => validateReplayHeader({ ...header, rng }), { code: "RNG_VERSION_MISMATCH" });
  }
  assert.throws(() => validateReplayHeader({ ...header, rng: { algorithm: "unknown" } }),
    { code: "RNG_ALGORITHM_MISMATCH" });
});

test("phase rewind has a closed payload and retains separate single-step undo semantics", () => {
  const check = (data: unknown) => validateRecordedAction({ ...rewind, action: { ...rewind.action, data } }).ok;
  const valid = rewind.action.data;
  assert.ok(check(valid));
  for (const key of Object.keys(valid)) {
    assert.ok(!check(Object.fromEntries(Object.entries(valid).filter(([k]) => k !== key))));
  }
  for (const change of [{ extra: true }, { clearedCount: 0 }, { clearedCount: 1.5 }, { targetTurn: 0 },
    { targetTurn: Number.MAX_SAFE_INTEGER + 1 }, { targetPhase: "" }, { targetPhase: 1 },
    { restoredCheckpointRevision: -1 }]) assert.ok(!check({ ...valid, ...change }));
  assert.ok(!check(Object.assign(Object.create({ inherited: true }), valid)));
  assert.ok(validateRecordedAction({ ...rewind, revision: 6 }).ok);
  assert.ok(!validateRecordedAction({ ...rewind, revision: 6,
    action: { type: "system.undo", data: { restoredCheckpointRevision: 0 } } }).ok);
});

test("replay checks restored turn and phase after executing a rewind", () => {
  function run(turn: number, phase: string) {
    let current = state;
    return verifyReplay({ header, actions: [rewind] }, {
      getReplayHeader: () => header, getStateSnapshot: () => current, getViewRevision: () => current.revision,
      replayRecordedAction(record) {
        current = { ...current, revision: record.revision, turn, phase };
        return { ok: true };
      },
    });
  }
  assert.ok(run(1, rewind.phase).ok);
  for (const result of [run(2, rewind.phase), run(1, state.phase)]) {
    assert.ok(!result.ok);
    assert.equal(result.code, "REPLAY_METADATA_MISMATCH");
  }
});

const events: DomainEvent[] = [1, 2, 3].map((seq) => ({
  id: "evt_" + seq, seq, turn: 1, phase: "setup", kind: "test", actorRole: null,
  visibility: seq === 2 ? "public" : "insurgent", payload: { seq },
}));
const visibility = { insurgent: ["u_1"], hegemony: [] };
const prefix = advanceEventPrefixDigest(createInitialEventPrefixDigest(), events[0]!, visibility);

test("event commitment survives partial and complete compaction and binds occurrence visibility", () => {
  const live = { ...state, events, eventVisibilityBySeq: { 1: visibility }, actionLog: [rewind] };
  const hash = computeStateHashV3(live);
  assert.equal(hash, computeStateHashV3({ ...state, events: events.slice(1) }, { eventPrefixDigest: prefix }));
  const all = events.slice(1).reduce((digest, event) => advanceEventPrefixDigest(digest, event, {}), prefix);
  assert.equal(hash, computeStateHashV3(state, { eventPrefixDigest: all }));
  assert.notEqual(hash, computeStateHashV3({ ...state, events }));
  assert.notEqual(hash, computeStateHashV3(live, { barrierCommitments: { role: "insurgent" } }));
});

test("Province hash orders set ledgers, prunes retired records and keeps referenced casualties", () => {
  function board(ids: string[], retired: boolean) {
    return {
      province: {}, missionGroups: {}, transports: {},
      units: { a: { id: "a", creationOrdinal: 2 }, b: { id: "b", creationOrdinal: 1 },
        ...(retired ? { c: { id: "c", status: "eliminated" } } : {}) },
      operatives: retired ? { d: { id: "d", isSubstitute: true, lane: "eliminated" } } : {},
      hqSearchGroupsUsedThisPhase: ids, searchersConsumedThisPhase: ids,
      closedOrdinarySearchEnvironIds: ids, closedHqSweepEnvironIds: ids,
      oncePerGameCreaturesUsed: ids, itemRespondOptOutsByRole: { insurgent: ids, hegemony: [] },
      startOfTurnMilitaryUnitIdsByActor: { actor: ids },
    } as unknown as StarSystemBoardState;
  }
  const before = board(["a", "b"], true);
  const hash = computeStateHashV3({ ...state, board: before, revealGrants: [
    { id: "g", targetEntityId: "c", viewerRole: "insurgent", expiry: { kind: "end_of_turn", turn: 1 } },
  ] });
  assert.equal(hash, computeStateHashV3({ ...state, board: board(["b", "a"], false), revealGrants: [] }));
  assert.deepEqual(before.searchersConsumedThisPhase, ["a", "b"]);
  const withReference = (retired: boolean) => computeStateHashV3({ ...state, board: board(["c"], retired) });
  assert.notEqual(withReference(true), withReference(false));
});

const slot = { slotId: "slot_1", generation: 9, publicationId: "a".repeat(32) };
const input: Scv3ProvinceSaveInput = {
  tierBodyKind: "province_checkpoint_suffix", header: slot, publicPayload: Uint8Array.of(1, 2, 255),
  checkpointBaseState: state, checkpointBaseContinuation: { barrierCommitments: null, label: "é" },
  eventPrefixDigest: prefix, seatStreamBasesByRole: { insurgent: {}, hegemony: {} },
  agentContinuation: null, recentActionSuffix: [rewind],
  terminalUndoStateHash: "a".repeat(64), terminalAuthoritativeStateHash: "b".repeat(64),
};
const encoded = encodeScv3SaveEnvelope(input);
function wire() {
  return JSON.parse(encoded.slice(5)) as {
    header: { generation: string; publicPayloadDigest: string }; privateBlock: string; publicPayload: string;
  };
}
function reject(value: ReturnType<typeof wire>) {
  assert.throws(() => decodeScv3SaveEnvelope("scv3:" + canonicalStringify(value)), ReplayValidationError);
}

test("Province envelope preserves checkpoint, suffix and public bytes with fixed-size framing", () => {
  const raw = wire();
  assert.equal(raw.header.generation, "0000000000000009");
  assert.equal(raw.header.publicPayloadDigest, sha256Hex(input.publicPayload));
  assert.equal(Buffer.from(raw.privateBlock, "base64").length, PRIVATE_BLOCK_BYTES);
  assert.equal(encodeScv3SaveEnvelope({ ...input, header: { ...slot, generation: 10 } }).length, encoded.length);
  const decoded = decodeScv3SaveEnvelope(encoded);
  assert.ok(decoded.tierBodyKind === input.tierBodyKind);
  assert.deepEqual(decoded.publicPayload, input.publicPayload);
  assert.deepEqual(decoded.checkpointBaseContinuation, input.checkpointBaseContinuation);
  assert.deepEqual(decoded.recentActionSuffix, input.recentActionSuffix);
  assert.throws(() => encodeScv3SaveEnvelope({ ...input, publicPayload: new Uint8Array(MAX_PUBLIC_PAYLOAD_BINARY_BYTES + 1) }),
    { code: "SAVE_TOO_LARGE" });
});

test("Province binary preserves extension data and reports private overflow separately", () => {
  const custom = { nested: [true, false, null, 0.5, Number.MIN_SAFE_INTEGER, "文", "\ud800"], state: { label: "ok" } };
  const result = decodeScv3SaveEnvelope(encodeScv3SaveEnvelope({ ...input, agentContinuation: custom,
    checkpointBaseContinuation: { promptTokenState: custom } }));
  assert.equal(result.tierBodyKind, "province_checkpoint_suffix");
  assert.deepEqual(result.agentContinuation, custom);
  assert.deepEqual(result.checkpointBaseContinuation["promptTokenState"], custom);
  const noise = Array.from({ length: 9000 }, (_, i) => sha256Hex(String(i)));
  assert.throws(() => encodeScv3SaveEnvelope({ ...input, agentContinuation: noise }),
    { code: "PRIVATE_CONTAINER_OVERFLOW" });
});

test("rejects corrupt framing and repacked private data even with a fresh trailer", () => {
  assert.throws(() => decodeScv3SaveEnvelope("scv3:{"), ReplayValidationError);
  reject({ ...wire(), publicPayload: "AAAA" });
  reject({ ...wire(), header: { ...wire().header, generation: "0000000000000010" } });
  for (const index of [PRIVATE_BLOCK_BYTES - 1, PRIVATE_BLOCK_BYTES - 33]) {
    const bytes = Buffer.from(wire().privateBlock, "base64");
    bytes[index] = bytes[index]! ^ 1;
    reject({ ...wire(), privateBlock: bytes.toString("base64") });
  }
  const raw = unpackPrivateBlock(Buffer.from(wire().privateBlock, "base64"));
  const inner = decodeProvinceCheckpointBinary(raw);
  const binding = Buffer.from(raw.subarray(6, 6 + Buffer.from(raw).readUInt16BE(4))).toString();
  assert.equal(binding, canonicalStringify(inner.envelopeBinding));
  for (const extra of ['"extra":true', '"slotId":"other"']) {
    const span = Buffer.from("{" + extra + "," + binding.slice(1));
    const prefix = Buffer.from(raw.subarray(0, 6));
    prefix.writeUInt16BE(span.length, 4);
    const altered = Buffer.concat([prefix, span, raw.subarray(6 + Buffer.byteLength(binding))]);
    reject({ ...wire(), privateBlock: Buffer.from(packPrivateBlock(altered)).toString("base64") });
  }
  for (const bad of [raw.slice(1), raw.slice(0, -1), Buffer.concat([raw, Buffer.from([0])])])
    reject({ ...wire(), privateBlock: Buffer.from(packPrivateBlock(bad)).toString("base64") });
  for (const change of [{ checkpointEnvelopeHash: "0".repeat(64) }, { recentActionSuffix: [] },
    { checkpointBaseState: { ...state, turn: 9 } },
    { envelopeBinding: { ...inner.envelopeBinding, slotId: "other" } }]) {
    const block = packPrivateBlock(encodeProvinceCheckpointBinary({ ...inner, ...change }));
    reject({ ...wire(), privateBlock: Buffer.from(block).toString("base64") });
  }
});

test("compacted undo requires a clean barrier summary and a reversible intervening command", () => {
  const save = (summary: unknown, interveningAction: unknown) => encodeScv3SaveEnvelope({
    ...input, checkpointBaseContinuation: { interveningAction, undoState: {
      checkpoint: { role: "insurgent", checkpointAuthoritativeRevision: 0 }, interveningBarrierSummary: summary,
    } },
  });
  const command = { ...rewind, revision: 1, action: { type: "combat.order", data: {} } };
  const empty = createEmptyInterveningBarrierSummary();
  assert.doesNotThrow(() => save(empty, command));
  assert.throws(() => save(undefined, command), ReplayValidationError);
  assert.throws(() => save({ ...empty, opponentVisibleEventDelta: 1 }, command), ReplayValidationError);
  assert.throws(() => save(empty, { ...rewind, revision: 1 }), ReplayValidationError);
});

test("compacted rewind transitions must connect the retained checkpoint to the base", () => {
  const checkpoint = {
    role: "insurgent", checkpointAuthoritativeRevision: 0, targetPhase: "active_healing",
    targetTurn: state.turn, snapshot: { ...state, phase: "active_healing", revision: 0 },
    barrierSummary: createEmptyInterveningBarrierSummary(),
  };
  const save = (toPhase: string) => encodeScv3SaveEnvelope({
    ...input, checkpointBaseContinuation: {
      undoState: { checkpoint: null, blockedReason: null, phaseRewindCheckpoints: [checkpoint] },
      rewindTransitionSummaries: [{ fromRevision: 0, toRevision: 1, fromTurn: 2, toTurn: 2,
        fromPhase: checkpoint.targetPhase, toPhase, passedDecisionKind: "combat.order", eventCountDelta: 1 }],
    },
  });
  assert.doesNotThrow(() => decodeScv3SaveEnvelope(save(state.phase)));
  assert.throws(() => save("setup"), ReplayValidationError);
});

test("full genesis preserves the original scv2 blob and rejects overflow", () => {
  const scv2Blob = readFileSync("tests/fixtures/golden-tier1/missions.scv2", "utf8").trimEnd();
  const full = { tierBodyKind: "star_system_full_genesis", header: slot, scv2Blob } as const;
  const decoded = decodeScv3SaveEnvelope(encodeScv3SaveEnvelope(full));
  assert.ok(decoded.tierBodyKind === full.tierBodyKind);
  assert.equal(decoded.scv2Blob, full.scv2Blob);
  assert.throws(() => encodeScv3SaveEnvelope({ ...full, scv2Blob: "scv2:" + "a".repeat(TIER1_MAX_UTF8_BYTES) }),
    { code: "SAVE_TOO_LARGE" });
});
