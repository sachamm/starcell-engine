import type { RecordedAction } from "./actions.js";
import type { UnitTemplateDef } from "./campaign.js";
import { canonicalStringify, compareOrdinal, deepCloneJson } from "./canonical.js";
import type { OpaqueSaveBlob } from "./client.js";
import { ALL_DECISION_KINDS, type DecisionKind } from "./decisions.js";
import type { DomainEvent, EventLogEntry, RevealGrant } from "./events.js";
import type { EntityId, PromptId, Role, UnitTemplateId } from "./ids.js";
import type { GameOutcome } from "./frames.js";
import { checkStateInvariants, type InvariantCheckOptions } from "./invariants.js";
import type { ObservationEvent, ObservedStateV2 } from "./observation.js";
import type { PresentationBeat } from "./presentation.js";
import {
  ALLOWED_BOARD_PATCH_KINDS,
  countVisibleEventsForRole,
  extractProcedureRoot,
  materializeSingleEventForRole,
  validateInitialLastKnownSnapshot,
  validateLastKnownDisclosedFact,
} from "./projection/index.js";
import type {
  AgentContinuationState,
  ReplayHeader,
  ReplayRecord,
} from "./replay-types.js";
import { restoreRng, RNG_ALGORITHM, RNG_INITIALIZATION_VERSION } from "./rng.js";
import { RNG_V2_ALGORITHM, RNG_V2_INITIALIZATION_VERSION } from "./rng-v2.js";
import { getTotalDrawsAny, restoreAnyRng } from "./rng-adapter.js";
import {
  advanceEventPrefixDigest, computeCheckpointEnvelopeHash, createInitialEventPrefixDigest,
  decodeScv3Header, encodeFixedGen, encodeScv3Header,
  decodeProvinceCheckpointBinary, encodeProvinceCheckpointBinary, MAX_PUBLIC_PAYLOAD_BINARY_BYTES, MAX_SCV3_BINARY_BYTES,
  MAX_SCV3_TEXT_BYTES, packPrivateBlock, PRIVATE_BLOCK_BYTES, PROVINCE_CHECKPOINT_RAW_MAX_BYTES,
  RECENT_ACTION_SUFFIX_MAX_ACTIONS,
  SCV3_TOP_KEYS, sha256Hex as hashBytes, TIER1_MAX_UTF8_BYTES, unpackPrivateBlock,
  type EnvelopeBinding, type EventPrefixDigest, type Scv3Header,
} from "./scv3-codec.js";
import type { BarrierCommitments } from "./scheduler/types.js";
import type { GameState, StarSystemBoardState } from "./state.js";
import type { UndoBarrierReason } from "./undo.js";
import {
  DEFAULT_UNDO_ALLOWLIST, MAX_PHASE_REWIND_CHECKPOINTS, compactRewindLineageSummaries,
  type InterveningBarrierSummary, type PhaseRewindCheckpoint, type SerializedUndoState,
} from "./undo-runtime.js";

const VALID_ROLES: ReadonlySet<string> = new Set(["insurgent", "hegemony"]);
const ALLOWED_SYSTEM_RECORD_KEYS: ReadonlySet<string> = new Set([
  "revision",
  "turn",
  "phase",
  "role",
  "action",
]);
const DYNAMIC_LAST_KNOWN_FACT_KEYS: ReadonlySet<string> = new Set([
  "status",
  "revealed",
  "wounds",
  "detected",
  "lane",
  "possessionCount",
  "damaged",
]);
const ENTITY_SUBJECT_KEYS: ReadonlySet<string> = new Set([
  "entityId",
  "unitId",
  "operativeId",
  "targetId",
  "transportId",
  "actorId",
  "subjectId",
  "damagedUnitId",
  "woundedOperativeId",
  "capturedOperativeId",
  "eliminatedUnitId",
  "eliminatedOperativeId",
  "revealedUnitId",
  "guardId",
  "guardedById",
  "ownerOperativeId",
  "recipientOperativeId",
  "pilotId",
  "leaderId",
  "attackerLeaderId",
  "defenderLeaderId",
  "memberId",
  "id",
]);
const ENTITY_ARRAY_KEYS: ReadonlySet<string> = new Set([
  "entityIds",
  "unitIds",
  "operativeIds",
  "targetIds",
  "transportIds",
  "revealedUnitIds",
  "eliminatedUnitIds",
  "eliminatedOperativeIds",
  "woundedOperativeIds",
  "capturedOperativeIds",
  "memberIds",
  "attackerIds",
  "defenderIds",
  "survivorIds",
]);
const ENVIRON_LOCATION_KEYS: ReadonlySet<string> = new Set([
  "environId",
  "toEnvironId",
  "fromEnvironId",
  "locationId",
  "targetEnvironId",
  "destinationId",
]);

function extractDirectSubjectIds(record: Record<string, unknown>): Set<string> {
  const subjects = new Set<string>();
  for (const key of ENTITY_SUBJECT_KEYS) {
    const val = record[key];
    if (typeof val === "string" && val.length > 0) {
      subjects.add(val);
    }
  }
  for (const key of ENTITY_ARRAY_KEYS) {
    const val = record[key];
    if (Array.isArray(val)) {
      for (const item of val) {
        if (typeof item === "string" && item.length > 0) {
          subjects.add(item);
        }
      }
    }
  }
  return subjects;
}

function collectStructuredEntityEvidence(
  projEvt: { readonly data: Record<string, unknown> },
  projBeat: {
    readonly detail: Record<string, unknown>;
    readonly patches: readonly {
      readonly entityIds: readonly string[];
      readonly detail: Record<string, unknown>;
    }[];
  },
  entityId: EntityId,
): {
  readonly disclosed: boolean;
  readonly attributedEnvirons: Set<string>;
  readonly attributedRecords: Record<string, unknown>[];
} {
  let disclosed = false;
  let hasDisclosingRecordWithOwnEnviron = false;
  let hasUnambiguousDisclosingRecordWithoutEnviron = false;
  const attributedEnvirons = new Set<string>();
  const attributedRecords: Record<string, unknown>[] = [];

  const hasEnvironKey = (rec: Record<string, unknown>): boolean => {
    for (const key of ENVIRON_LOCATION_KEYS) {
      const val = rec[key];
      if (typeof val === "string" && val.length > 0) {
        return true;
      }
    }
    return false;
  };

  const addEnvirons = (rec: Record<string, unknown>, target: Set<string>): void => {
    for (const key of ENVIRON_LOCATION_KEYS) {
      const val = rec[key];
      if (typeof val === "string" && val.length > 0) {
        target.add(val);
      }
    }
  };

  const visitChildren = (rec: Record<string, unknown>, depth: number): void => {
    if (depth > 8) return;
    for (const [k, v] of Object.entries(rec)) {
      if (k === "summary" || ENTITY_SUBJECT_KEYS.has(k) || ENTITY_ARRAY_KEYS.has(k)) {
        continue;
      }
      if (isPlainRecord(v)) {
        visitRecord(v, depth + 1);
      } else if (Array.isArray(v)) {
        for (const item of v) {
          if (isPlainRecord(item)) {
            visitRecord(item, depth + 1);
          }
        }
      }
    }
  };

  const visitRecord = (rec: Record<string, unknown>, depth: number): void => {
    if (depth > 8) return;
    const directSubjects = extractDirectSubjectIds(rec);
    if (directSubjects.has(entityId)) {
      disclosed = true;
      if (hasEnvironKey(rec)) {
        hasDisclosingRecordWithOwnEnviron = true;
      } else if (directSubjects.size === 1) {
        hasUnambiguousDisclosingRecordWithoutEnviron = true;
      }
      if (directSubjects.size === 1) {
        addEnvirons(rec, attributedEnvirons);
        attributedRecords.push(rec);
      }
    }
    visitChildren(rec, depth);
  };

  visitRecord(projEvt.data, 0);
  visitRecord(projBeat.detail, 0);
  for (const patch of projBeat.patches) {
    const patchSubjects = new Set<string>();
    for (const id of patch.entityIds) {
      if (typeof id === "string" && id.length > 0) {
        patchSubjects.add(id);
      }
    }
    const detailSubjects = extractDirectSubjectIds(patch.detail);
    for (const id of detailSubjects) {
      patchSubjects.add(id);
    }
    if (patchSubjects.has(entityId)) {
      disclosed = true;
      if (hasEnvironKey(patch.detail)) {
        hasDisclosingRecordWithOwnEnviron = true;
      } else if (patchSubjects.size === 1) {
        hasUnambiguousDisclosingRecordWithoutEnviron = true;
      }
      if (patchSubjects.size === 1) {
        addEnvirons(patch.detail, attributedEnvirons);
        attributedRecords.push(patch.detail);
      }
    }
    visitChildren(patch.detail, 1);
  }

  // Sole top-level container fallback: permitted only when an unambiguous disclosing record
  // has no location of its own and no disclosing record (single- or multi-subject) supplies one.
  if (
    disclosed &&
    hasUnambiguousDisclosingRecordWithoutEnviron &&
    !hasDisclosingRecordWithOwnEnviron &&
    attributedEnvirons.size === 0 &&
    extractDirectSubjectIds(projEvt.data).size === 0 &&
    typeof projEvt.data["environId"] === "string" &&
    projEvt.data["environId"].length > 0
  ) {
    attributedEnvirons.add(projEvt.data["environId"]);
  }

  return { disclosed, attributedEnvirons, attributedRecords };
}
const VALID_DECISION_KINDS: ReadonlySet<string> = new Set(ALL_DECISION_KINDS);
const VALID_UNDO_REASONS: ReadonlySet<UndoBarrierReason> = new Set([
  "no_reversible_checkpoint",
  "rng_consumed",
  "card_accessed",
  "opponent_disclosure",
  "opponent_or_ai_acted",
  "simultaneous_commitment",
  "terminal_outcome",
  "irreversible_effect",
  "remote_session",
  "phase_boundary_barrier",
]);
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function safeCount(value: unknown, minimum = 0): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum;
}

function isRestoration(type: string): boolean {
  return type === "system.undo" || type === "system.phaseRewind";
}

export interface RecordedActionValidationOptions {
  readonly expectedRevision?: number;
  readonly requirePhase1?: boolean;
}

/**
 * Shared strict command-record validator used across save import, replay verification,
 * and host replay dispatch. Enforces canonical equality of redundant fields (`action.type`,
 * `action.promptId`, `action.data` vs `gameAction` & `promptId`) and strict undo record shape.
 */
export function validateRecordedAction(
  rawRecord: unknown,
  options: RecordedActionValidationOptions = {},
): { readonly ok: true; readonly record: RecordedAction } | { readonly ok: false; readonly code: string; readonly message: string } {
  if (!isPlainRecord(rawRecord)) {
    return {
      ok: false,
      code: "INVALID_ACTION",
      message: "Command record must be a plain object.",
    };
  }
  const revision = rawRecord["revision"];
  if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1) {
    return {
      ok: false,
      code: "REPLAY_REVISION_GAP",
      message: `Command record has invalid revision "${String(revision)}".`,
    };
  }
  if (options.expectedRevision !== undefined && revision !== options.expectedRevision) {
    return {
      ok: false,
      code: "REPLAY_REVISION_GAP",
      message: `Expected contiguous revision ${options.expectedRevision}, got ${revision}.`,
    };
  }
  const turn = rawRecord["turn"];
  if (typeof turn !== "number" || !Number.isSafeInteger(turn) || turn < 1) {
    return {
      ok: false,
      code: "INVALID_ACTION",
      message: `Command record at revision ${revision} has invalid turn.`,
    };
  }
  const phase = rawRecord["phase"];
  if (typeof phase !== "string" || phase.length === 0) {
    return {
      ok: false,
      code: "INVALID_ACTION",
      message: `Command record at revision ${revision} has invalid phase.`,
    };
  }
  const role = rawRecord["role"];
  if (typeof role !== "string" || !VALID_ROLES.has(role)) {
    return {
      ok: false,
      code: "INVALID_ACTION",
      message: `Command record at revision ${revision} has invalid role.`,
    };
  }
  const action = rawRecord["action"];
  if (!isPlainRecord(action) || typeof action["type"] !== "string" || action["type"].length === 0) {
    return {
      ok: false,
      code: "INVALID_ACTION",
      message: `Command record at revision ${revision} has malformed action.`,
    };
  }

  if (action["type"] === "session.concede") {
    const data = action["data"];
    if (Object.keys(rawRecord).some(key => !ALLOWED_SYSTEM_RECORD_KEYS.has(key)) ||
        Object.keys(action).some(key => key !== "type" && key !== "data") ||
        !isPlainRecord(data) || data["concedingRole"] !== role || Object.keys(data).length !== 1) {
      return { ok: false, code: "INVALID_ACTION", message: `Invalid concession at revision ${revision}.` };
    }
    return { ok: true, record: rawRecord as unknown as RecordedAction };
  }

  if (isRestoration(action["type"])) {
    for (const key of Object.keys(rawRecord)) {
      if (!ALLOWED_SYSTEM_RECORD_KEYS.has(key)) {
        return {
          ok: false,
          code: "INVALID_ACTION",
          message: `Undo command record at revision ${revision} contains unexpected top-level field "${key}".`,
        };
      }
    }
    if (action["promptId"] !== undefined) {
      return {
        ok: false,
        code: "INVALID_ACTION",
        message: `Undo command record at revision ${revision} must not include promptId.`,
      };
    }
    for (const key of Object.keys(action)) {
      if (key !== "type" && key !== "data") {
        return {
          ok: false,
          code: "INVALID_ACTION",
          message: `Undo command record at revision ${revision} contains unexpected action field "${key}".`,
        };
      }
    }
    const data = action["data"];
    if (!isPlainRecord(data)) {
      return {
        ok: false,
        code: "INVALID_ACTION",
        message: `Undo command record at revision ${revision} must include action.data object.`,
      };
    }
    if (action["type"] === "system.phaseRewind") {
      if (![rawRecord, action, data].every((object) =>
            Object.getPrototypeOf(object) === Object.prototype || Object.getPrototypeOf(object) === null) ||
          Reflect.ownKeys(data).length !== 4 ||
          !safeCount(data["restoredCheckpointRevision"]) || !safeCount(data["clearedCount"], 1) ||
          !safeCount(data["targetTurn"], 1) ||
          typeof data["targetPhase"] !== "string" || !data["targetPhase"].trim()) {
        return { ok: false, code: "INVALID_ACTION", message: "Invalid phase rewind payload." };
      }
      return { ok: true, record: rawRecord as unknown as RecordedAction };
    }
    for (const key of Object.keys(data)) {
      if (key !== "restoredCheckpointRevision") {
        return {
          ok: false,
          code: "INVALID_ACTION",
          message: `Undo command record at revision ${revision} contains unexpected action.data field "${key}".`,
        };
      }
    }
    const restoredRev = data["restoredCheckpointRevision"];
    if (
      revision < 2 ||
      typeof restoredRev !== "number" ||
      !Number.isSafeInteger(restoredRev) ||
      restoredRev !== revision - 2
    ) {
      return {
        ok: false,
        code: "INVALID_ACTION",
        message: `Undo command record at revision ${revision} has invalid restoredCheckpointRevision "${String(restoredRev)}" (expected ${revision - 2}).`,
      };
    }
    return { ok: true, record: rawRecord as unknown as RecordedAction };
  }

  const hasGameAction = rawRecord["gameAction"] !== undefined;
  if (hasGameAction || options.requirePhase1 === true) {
    const gameAction = rawRecord["gameAction"];
    if (
      !isPlainRecord(gameAction) ||
      typeof gameAction["kind"] !== "string" ||
      !VALID_DECISION_KINDS.has(gameAction["kind"]) ||
      !isPlainRecord(gameAction["payload"])
    ) {
      return {
        ok: false,
        code: "INVALID_ACTION",
        message: `Phase 1 command record at revision ${revision} has invalid or missing gameAction.`,
      };
    }
    const promptId = rawRecord["promptId"];
    if (typeof promptId !== "string" || promptId.length === 0) {
      return {
        ok: false,
        code: "INVALID_ACTION",
        message: `Phase 1 command record at revision ${revision} is missing promptId.`,
      };
    }
    if (action["type"] !== gameAction["kind"]) {
      return {
        ok: false,
        code: "REPLAY_ACTION_TYPE_MISMATCH",
        message: `Recorded action.type "${action["type"]}" does not match gameAction.kind "${gameAction["kind"]}" at revision ${revision}.`,
      };
    }
    if (action["promptId"] !== promptId) {
      return {
        ok: false,
        code: "INVALID_ACTION",
        message: `Recorded action.promptId does not match record.promptId at revision ${revision}.`,
      };
    }
    let payloadJson: string;
    let actionDataJson: string;
    try {
      payloadJson = canonicalStringify(gameAction["payload"]);
      actionDataJson =
        action["data"] === undefined ? "" : canonicalStringify(action["data"]);
    } catch {
      return {
        ok: false,
        code: "INVALID_ACTION",
        message: `Command record at revision ${revision} contains non-canonical JSON values.`,
      };
    }
    if (action["data"] === undefined || actionDataJson !== payloadJson) {
      return {
        ok: false,
        code: "INVALID_ACTION",
        message: `Recorded action.data does not canonically match gameAction.payload at revision ${revision}.`,
      };
    }
    return { ok: true, record: rawRecord as unknown as RecordedAction };
  }

  // Phase 0 compatibility command record
  if (
    action["promptId"] !== undefined &&
    (typeof action["promptId"] !== "string" || action["promptId"].length === 0)
  ) {
    return {
      ok: false,
      code: "INVALID_ACTION",
      message: `Command record at revision ${revision} has invalid action.promptId.`,
    };
  }
  if (
    rawRecord["promptId"] !== undefined &&
    rawRecord["promptId"] !== action["promptId"]
  ) {
    return {
      ok: false,
      code: "INVALID_ACTION",
      message: `Command record at revision ${revision} has mismatched promptId.`,
    };
  }
  if (action["data"] !== undefined) {
    try {
      canonicalStringify(action["data"]);
    } catch {
      return {
        ok: false,
        code: "INVALID_ACTION",
        message: `Command record at revision ${revision} has non-JSON action.data.`,
      };
    }
  }
  return { ok: true, record: rawRecord as unknown as RecordedAction };
}

/**
 * Pure ES2023 FIPS 180-4 SHA-256 implementation with zero `node:crypto` or DOM dependencies.
 * Guarantees bit-exact hash parity across Node.js and browser runtimes under `tsconfig.sim.json`.
 */

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr32(x: number, n: number): number {
  return ((x >>> n) | (x << (32 - n))) >>> 0;
}

/**
 * Pure ES2023 UTF-8 encoder (no TextEncoder dependency so `lib: ["ES2023"]` compiles cleanly).
 */
export function encodeUtf8(str: string): Uint8Array {
  const bytes: number[] = [];
  for (let i = 0; i < str.length; i += 1) {
    let codePoint = str.charCodeAt(i);
    if (codePoint >= 0xd800 && codePoint <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        codePoint = 0x10000 + ((codePoint - 0xd800) << 10) + (next - 0xdc00);
        i += 1;
      }
    }
    if (codePoint <= 0x7f) {
      bytes.push(codePoint);
    } else if (codePoint <= 0x7ff) {
      bytes.push(0xc0 | (codePoint >> 6), 0x80 | (codePoint & 0x3f));
    } else if (codePoint <= 0xffff) {
      bytes.push(
        0xe0 | (codePoint >> 12),
        0x80 | ((codePoint >> 6) & 0x3f),
        0x80 | (codePoint & 0x3f),
      );
    } else {
      bytes.push(
        0xf0 | (codePoint >> 18),
        0x80 | ((codePoint >> 12) & 0x3f),
        0x80 | ((codePoint >> 6) & 0x3f),
        0x80 | (codePoint & 0x3f),
      );
    }
  }
  return new Uint8Array(bytes);
}

/**
 * Computes lowercase 64-hex-char SHA-256 digest of a UTF-8 string.
 */
export function sha256Hex(input: string): string {
  const data = encodeUtf8(input);
  const bitLen = data.length * 8;

  // Pad to 56 mod 64 bytes, then append 64-bit big-endian bit length.
  const paddedLen = Math.ceil((data.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(data);
  padded[data.length] = 0x80;

  const view = new DataView(padded.buffer);
  const hiBits = Math.floor(bitLen / 0x100000000);
  const loBits = bitLen >>> 0;
  view.setUint32(paddedLen - 8, hiBits, false);
  view.setUint32(paddedLen - 4, loBits, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = (rotr32(w[i - 15]!, 7) ^ rotr32(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3)) >>> 0;
      const s1 = (rotr32(w[i - 2]!, 17) ^ rotr32(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10)) >>> 0;
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const S1 = (rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25)) >>> 0;
      const ch = ((e & f) ^ (~e & g)) >>> 0;
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = (rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22)) >>> 0;
      const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((word) => word.toString(16).padStart(8, "0"))
    .join("");
}

/**
 * Computes a deterministic SHA-256 hash of any JSON-serializable value via canonical sorted-key JSON.
 */
export function computeCanonicalHash(value: unknown): string {
  return sha256Hex(canonicalStringify(value));
}

export interface StateHashContinuation {
  readonly barrierCommitments?: BarrierCommitments | null;
}

export interface SeatPromptTokenSnapshot {
  readonly nextSeqByRole: Readonly<Record<Role, number>>;
  readonly activeTokenByRole: Readonly<
    Record<Role, { readonly internalPromptId: PromptId; readonly publicToken: PromptId } | null>
  >;
}

/**
 * Computes the semantic state hash of authoritative `GameState` plus any active
 * pending simultaneous commitments (R1-P2-11).
 * Excludes embedded replay history (`actionLog`) and host-local `agentContinuation`
 * (which is integrity-protected by the save blob checksum so replay verification
 * remains 100% deterministic).
 */
export function computeStateHash(
  state: GameState,
  continuation?: StateHashContinuation,
): string {
  const { actionLog: _actionLog, ...withoutReplayHistory } = state;
  const hasBarrier =
    continuation?.barrierCommitments !== undefined && continuation.barrierCommitments !== null;
  if (!hasBarrier) {
    return computeCanonicalHash(withoutReplayHistory);
  }
  return computeCanonicalHash({
    state: withoutReplayHistory,
    barrierCommitments: continuation.barrierCommitments,
  });
}

/** Hash gameplay state independently of how much replay history the host retains. */
export function computeStateHashV3(
  state: GameState,
  options?: { readonly barrierCommitments?: unknown; readonly eventPrefixDigest?: EventPrefixDigest },
): string {
  const { events, eventVisibilityBySeq, actionLog: _history, ...core } = state;
  let digest = options?.eventPrefixDigest ?? createInitialEventPrefixDigest();
  for (const event of events ?? []) {
    if (event.seq > (options?.eventPrefixDigest?.lastCompactedSeq ?? 0)) {
      digest = advanceEventPrefixDigest(digest, event, eventVisibilityBySeq?.[event.seq] ?? {});
    }
  }
  return computeCanonicalHash({
    coreState: core.board?.province === undefined ? core : normalizeProvince(core, core.board),
    barrierCommitments: options?.barrierCommitments ?? null,
    eventChainTipHash: digest.prefixChainHash,
    totalEventCount: digest.compactedEventCount,
  });
}

function normalizeProvince(core: Omit<GameState, "actionLog">, board: StarSystemBoardState) {
  const { units, operatives, ...otherBoard } = board;
  const { revealGrants, board: _board, ...rest } = core;
  const grants = revealGrants?.filter(({ expiry }) =>
    expiry.kind !== "end_of_turn" || expiry.turn >= core.turn);

  // Count references in both map keys and values, excluding only an entity's own identity.
  const references = new Set<string>();
  function visit(value: unknown): void {
    if (typeof value === "string") references.add(value);
    else if (Array.isArray(value)) value.forEach(visit);
    else if (isPlainRecord(value)) {
      for (const [key, item] of Object.entries(value)) {
        references.add(key);
        visit(item);
      }
    }
  }
  visit([rest, grants, otherBoard]);
  for (const { id: _id, ...fields } of [...Object.values(units), ...Object.values(operatives)]) visit(fields);
  const retainedUnits = Object.fromEntries(Object.entries(units).filter(([id, unit]) =>
    unit.status !== "eliminated" || references.has(id)));
  const retainedOperatives = Object.fromEntries(Object.entries(operatives).filter(([id, op]) =>
    !op.isSubstitute || op.lane !== "eliminated" || references.has(id)));

  // For entities without ordinals use their stable board position, never the ledger's order.
  const positions = new Map<string, number>();
  for (const table of [retainedUnits, retainedOperatives, board.missionGroups, board.transports]) {
    Object.entries(table).forEach(([id, entity], index) => positions.set(id, entity.creationOrdinal ?? index));
  }
  const ordered = (ids: readonly string[]) => [...ids].sort((a, b) =>
    (positions.get(a) ?? Infinity) - (positions.get(b) ?? Infinity) || compareOrdinal(a, b));
  const orderedMap = (map: Readonly<Record<string, readonly string[]>>) =>
    Object.fromEntries(Object.entries(map).map(([id, ids]) => [id, ordered(ids)]));
  const ledger = board.province!.preMoveLedger;
  const normalized = ledger && Object.fromEntries(Object.entries(ledger).map(([key, value]) => {
    if ((key === "loadedPairKeys" || key === "unloadedPairKeysAtBoundary") && Array.isArray(value))
      return [key, ordered(value)];
    if (key === "visitedTransferTargetsByOperative" && isPlainRecord(value))
      return [key, orderedMap(value as Record<string, string[]>)];
    return [key, value];
  }));
  return {
    ...rest, revealGrants: grants,
    board: {
      ...otherBoard, ...(normalized && { province: { ...board.province, preMoveLedger: normalized } }),
      units: retainedUnits, operatives: retainedOperatives,
      hqSearchGroupsUsedThisPhase: board.hqSearchGroupsUsedThisPhase && ordered(board.hqSearchGroupsUsedThisPhase),
      searchersConsumedThisPhase: board.searchersConsumedThisPhase && ordered(board.searchersConsumedThisPhase),
      closedOrdinarySearchEnvironIds: board.closedOrdinarySearchEnvironIds && ordered(board.closedOrdinarySearchEnvironIds),
      closedHqSweepEnvironIds: board.closedHqSweepEnvironIds && ordered(board.closedHqSweepEnvironIds),
      oncePerGameCreaturesUsed: ordered(board.oncePerGameCreaturesUsed),
      itemRespondOptOutsByRole: orderedMap(board.itemRespondOptOutsByRole),
      startOfTurnMilitaryUnitIdsByActor: board.startOfTurnMilitaryUnitIdsByActor && orderedMap(board.startOfTurnMilitaryUnitIdsByActor),
    },
  };
}

export class ReplayValidationError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "ReplayValidationError";
    this.code = code;
  }
}

/**
 * Projection policy version for persisted `projectedHistory`.
 * - v3 requires authoritative occurrence-time `state.eventVisibilityBySeq` for every historical board event.
 * - Legacy v2 saves lacking `eventVisibilityBySeq` can only be imported via trusted deterministic replay
 *   reconstruction (`SaveValidationExpectations.reconstructLegacyEventVisibility`); otherwise import fails closed.
 */
export const CURRENT_PROJECTION_POLICY_VERSION = 3 as const;

export interface Scv3SaveHeaderInput {
  readonly slotId: string;
  readonly publicationId: string;
  readonly generation: number;
  readonly [key: string]: unknown;
}

interface ProvinceCheckpoint {
  readonly checkpointBaseState: GameState;
  readonly checkpointBaseContinuation: Readonly<Record<string, unknown>>;
  readonly eventPrefixDigest: EventPrefixDigest;
  readonly seatStreamBasesByRole: Readonly<Record<Role, unknown>>;
  readonly agentContinuation: unknown;
  readonly recentActionSuffix: readonly RecordedAction[];
  readonly terminalUndoStateHash: string;
  readonly terminalAuthoritativeStateHash: string;
}

export interface Scv3ProvinceSaveInput extends ProvinceCheckpoint {
  readonly tierBodyKind: "province_checkpoint_suffix";
  readonly header: Scv3SaveHeaderInput;
  /** Already encoded viewer-public bytes. The envelope never projects private state. */
  readonly publicPayload: Uint8Array;
  readonly checkpointBaseHash?: string;
}

export interface Scv3StarSystemSaveInput {
  readonly tierBodyKind: "star_system_full_genesis";
  readonly header: Scv3SaveHeaderInput;
  readonly scv2Blob: string;
}

interface BoundCheckpoint extends ProvinceCheckpoint {
  readonly checkpointBaseHash: string;
  readonly checkpointEnvelopeHash: string;
  readonly envelopeBinding: EnvelopeBinding;
}

export type DecodedScv3Envelope =
  | (BoundCheckpoint & { readonly tierBodyKind: "province_checkpoint_suffix";
      readonly header: Scv3Header; readonly publicPayload: Uint8Array })
  | { readonly tierBodyKind: "star_system_full_genesis"; readonly header: Scv3Header; readonly scv2Blob: string };

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
function toBase64(bytes: Uint8Array): string {
  let result = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i]! << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    result += BASE64[n >>> 18]! + BASE64[(n >>> 12) & 63]! +
      (i + 1 < bytes.length ? BASE64[(n >>> 6) & 63] : "=") +
      (i + 2 < bytes.length ? BASE64[n & 63] : "=");
  }
  return result;
}

function fromBase64(text: unknown): Uint8Array {
  requireSave(typeof text === "string" && text.length % 4 === 0);
  const bytes = new Uint8Array(text.length / 4 * 3);
  let n = 0, bits = 0, size = 0;
  for (const char of text) {
    if (char === "=") break;
    const digit = BASE64.indexOf(char);
    requireSave(digit >= 0);
    n = (n << 6) | digit;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes[size++] = n >>> bits;
    }
  }
  const result = bytes.subarray(0, size);
  requireSave(toBase64(result) === text);
  return result;
}

function requireSave(condition: unknown): asserts condition {
  if (!condition) throw new ReplayValidationError("INVALID_SAVE", "Invalid scv3 envelope.");
}

function checkSize(length: number, maximum: number): void {
  if (length > maximum) throw new ReplayValidationError("SAVE_TOO_LARGE", "Save exceeds its size limit.");
}

function envelopeOperation<T>(operation: () => T): T {
  try {
    return operation();
  } catch (error) {
    if (error instanceof ReplayValidationError) throw error;
    throw new ReplayValidationError("INVALID_SAVE", "Malformed scv3 envelope.");
  }
}

function tierOneDigest(blob: unknown): string {
  requireSave(typeof blob === "string" && blob.startsWith("scv2:") && blob.length > 5);
  checkSize(blob.length, TIER1_MAX_UTF8_BYTES);
  // The full-genesis payload is already Base64 text.
  requireSave(/^[A-Za-z0-9+/]+={0,2}$/.test(blob.slice(5)));
  return hashBytes(blob);
}

function baseHash(checkpoint: ProvinceCheckpoint): string {
  return computeStateHashV3(checkpoint.checkpointBaseState, {
    eventPrefixDigest: checkpoint.eventPrefixDigest,
    barrierCommitments: checkpoint.checkpointBaseContinuation["barrierCommitments"],
  });
}

function outerHash(checkpoint: ProvinceCheckpoint & { checkpointBaseHash: string }, publicPayloadDigest: string) {
  return computeCheckpointEnvelopeHash({
    ...checkpoint, publicPayloadDigest, recentActionSuffixHash: computeCanonicalHash(checkpoint.recentActionSuffix),
  });
}

function validateSummary(raw: unknown, reversible: boolean): asserts raw is InterveningBarrierSummary {
  if (!isPlainRecord(raw) || Object.keys(raw).length !== 5 ||
      !safeCount(raw["rngDrawDelta"]) || !safeCount(raw["opponentVisibleEventDelta"]) ||
      typeof raw["cardDrawn"] !== "boolean" || typeof raw["hiddenDisclosure"] !== "boolean" ||
      typeof raw["phaseBoundaryCrossed"] !== "boolean") {
    throw new ReplayValidationError("INVALID_UNDO_STATE", "Malformed intervening barrier summary.");
  }
  if (reversible && Object.values(raw).some(Boolean)) {
    throw new ReplayValidationError("UNDO_BARRIER_VIOLATION", "Checkpoint crosses an irreversible transition.");
  }
}

function validateRewindState(
  undo: Record<string, unknown>, state: GameState, transitions?: unknown,
): Pick<SerializedUndoState, "phaseRewindCheckpoints" | "interveningBarrierSummary"> {
  const summary = undo["interveningBarrierSummary"];
  const raw = undo["phaseRewindCheckpoints"];
  const stack: PhaseRewindCheckpoint[] = [];
  if (raw !== undefined) {
    requireSave(Array.isArray(raw) && raw.length <= MAX_PHASE_REWIND_CHECKPOINTS);
    for (const entry of raw) {
      requireSave(isPlainRecord(entry) && isPlainRecord(entry["snapshot"]));
      validateSummary(entry["barrierSummary"], true);
      const cp = entry as unknown as PhaseRewindCheckpoint;
      const snapshot = cp.snapshot;
      requireSave(VALID_ROLES.has(cp.role) && (!stack.length || cp.role === stack[0]!.role) &&
        safeCount(cp.checkpointAuthoritativeRevision) &&
        cp.checkpointAuthoritativeRevision > (stack.at(-1)?.checkpointAuthoritativeRevision ?? -1) &&
        cp.checkpointAuthoritativeRevision < state.revision && snapshot.revision === cp.checkpointAuthoritativeRevision &&
        cp.targetTurn === state.turn && snapshot.turn === cp.targetTurn && snapshot.phase === cp.targetPhase &&
        typeof cp.targetPhase === "string" && cp.targetPhase.length > 0 &&
        snapshot.campaignId === state.campaignId && snapshot.scenarioId === state.scenarioId &&
        canonicalStringify(snapshot.rng) === canonicalStringify(state.rng) &&
        canonicalStringify(snapshot.actionDeck ?? null) === canonicalStringify(state.actionDeck ?? null));
      stack.push(cp);
    }
  }
  if (summary !== undefined) validateSummary(summary, stack.length > 0 || undo["checkpoint"] != null);
  const steps = transitions === undefined ? stack.map((cp) => cp.transitionSummary) : transitions;
  requireSave(Array.isArray(steps) && steps.length === stack.length);
  for (const [index, step] of steps.entries()) {
    const destination = stack[index + 1]?.snapshot ?? state;
    requireSave(isPlainRecord(step) && Object.keys(step).length === 8 &&
      step["toRevision"] === destination.revision && step["toTurn"] === destination.turn &&
      step["toPhase"] === destination.phase && typeof step["passedDecisionKind"] === "string" &&
      VALID_DECISION_KINDS.has(step["passedDecisionKind"]) &&
      (!stack[index]!.transitionSummary || canonicalStringify(step) === canonicalStringify(stack[index]!.transitionSummary)));
  }
  try {
    compactRewindLineageSummaries(steps, stack);
  } catch {
    throw new ReplayValidationError("UNDO_LINEAGE_MISMATCH", "Invalid phase rewind transitions.");
  }
  return {
    ...(raw === undefined ? {} : { phaseRewindCheckpoints: stack }),
    ...(summary === undefined ? {} : { interveningBarrierSummary: summary }),
  };
}

function validateCheckpoint(cp: BoundCheckpoint, header: Scv3Header): void {
  requireSave(Object.keys(cp).length === 11);
  for (const key of ["slotId", "publicationId", "publicPayloadDigest"] as const) {
    requireSave(cp.envelopeBinding[key] === header[key]);
  }
  requireSave(cp.envelopeBinding.generation === encodeFixedGen(header.generation));
  requireSave(cp.checkpointEnvelopeHash === outerHash(cp, header.publicPayloadDigest));
  requireSave(isPlainRecord(cp.checkpointBaseState) && isPlainRecord(cp.checkpointBaseContinuation) &&
    isPlainRecord(cp.seatStreamBasesByRole) && Object.hasOwn(cp.seatStreamBasesByRole, "insurgent") &&
    Object.hasOwn(cp.seatStreamBasesByRole, "hegemony") &&
    typeof cp.terminalUndoStateHash === "string" && SHA256_HEX_RE.test(cp.terminalUndoStateHash) &&
    typeof cp.terminalAuthoritativeStateHash === "string" && SHA256_HEX_RE.test(cp.terminalAuthoritativeStateHash));
  const state = cp.checkpointBaseState;
  const digest = cp.eventPrefixDigest;
  restoreAnyRng(state.rng);
  requireSave(safeCount(state.revision) && safeCount(digest.lastCompactedSeq) &&
    safeCount(digest.compactedEventCount) && digest.compactedEventCount <= digest.lastCompactedSeq &&
    typeof digest.prefixChainHash === "string" && SHA256_HEX_RE.test(digest.prefixChainHash) &&
    Array.isArray(state.actionLog) && state.actionLog.length === 0 &&
    (state.events ?? []).every((event) => event.seq > digest.lastCompactedSeq) &&
    Object.keys(state.eventVisibilityBySeq ?? {}).every((key) => Number(key) > digest.lastCompactedSeq));
  requireSave(cp.checkpointBaseHash === baseHash(cp));
  requireSave(Array.isArray(cp.recentActionSuffix) && cp.recentActionSuffix.length <= RECENT_ACTION_SUFFIX_MAX_ACTIONS);
  cp.recentActionSuffix.forEach((record, i) => {
    requireSave(validateRecordedAction(record, {
      expectedRevision: state.revision + i + 1, requirePhase1: state.board !== undefined,
    }).ok);
  });
  const continuation = cp.checkpointBaseContinuation;
  const undo = continuation["undoState"];
  if (undo != null) {
    requireSave(isPlainRecord(undo));
    validateRewindState(undo, state, continuation["rewindTransitionSummaries"]);
    if (undo["checkpoint"] != null) {
      const action = validateRecordedAction(continuation["interveningAction"], {
        expectedRevision: state.revision, requirePhase1: state.board !== undefined,
      });
      requireSave(action.ok && !isRestoration(action.record.action.type) &&
        DEFAULT_UNDO_ALLOWLIST.has(action.record.action.type as DecisionKind) && isPlainRecord(undo["checkpoint"]) &&
        undo["checkpoint"]["role"] === action.record.role &&
        undo["checkpoint"]["checkpointAuthoritativeRevision"] === state.revision - 1);
      if (digest.lastCompactedSeq > 0) validateSummary(undo["interveningBarrierSummary"], true);
    }
  }
}

export function encodeScv3SaveEnvelope(input: Scv3ProvinceSaveInput | Scv3StarSystemSaveInput): string {
  return envelopeOperation(() => {
    const { tierBodyKind, header } = input;
    const province = tierBodyKind === "province_checkpoint_suffix";
    if (province) {
      requireSave(input.publicPayload instanceof Uint8Array);
      checkSize(input.publicPayload.length, MAX_PUBLIC_PAYLOAD_BINARY_BYTES);
    }
    const publicPayloadDigest = province ? hashBytes(input.publicPayload) : tierOneDigest(input.scv2Blob);
    requireSave((header["tierBodyKind"] === undefined || header["tierBodyKind"] === tierBodyKind) &&
      (header["publicPayloadDigest"] === undefined || header["publicPayloadDigest"] === publicPayloadDigest));
    const fullHeader = { ...header, tierBodyKind, publicPayloadDigest };
    const headerText = encodeScv3Header(fullHeader);
    const wireHeader: unknown = JSON.parse(headerText.slice(5));
    if (!province) {
      return "scv3:" + canonicalStringify({ formatVersion: 3, header: wireHeader,
        publicPayload: input.scv2Blob, privateBlock: null });
    }
    checkSize(encodeUtf8(headerText).length + input.publicPayload.length + PRIVATE_BLOCK_BYTES, MAX_SCV3_BINARY_BYTES);
    const checkpoint = {
      checkpointBaseState: input.checkpointBaseState, checkpointBaseContinuation: input.checkpointBaseContinuation,
      eventPrefixDigest: input.eventPrefixDigest, checkpointBaseHash: input.checkpointBaseHash ?? baseHash(input),
      seatStreamBasesByRole: input.seatStreamBasesByRole, agentContinuation: input.agentContinuation,
      recentActionSuffix: input.recentActionSuffix, terminalUndoStateHash: input.terminalUndoStateHash,
      terminalAuthoritativeStateHash: input.terminalAuthoritativeStateHash,
    };
    const inner = {
      ...checkpoint, checkpointEnvelopeHash: outerHash(checkpoint, publicPayloadDigest),
      envelopeBinding: { slotId: header.slotId, generation: encodeFixedGen(header.generation),
        publicationId: header.publicationId, publicPayloadDigest },
    };
    validateCheckpoint(inner, fullHeader);
    const binary = encodeProvinceCheckpointBinary(inner);
    let block;
    try {
      if (binary.length > PROVINCE_CHECKPOINT_RAW_MAX_BYTES) throw new RangeError();
      block = packPrivateBlock(binary);
    } catch (error) {
      if (error instanceof RangeError) throw new ReplayValidationError("PRIVATE_CONTAINER_OVERFLOW", "Private block overflow.");
      throw error;
    }
    const text = "scv3:" + canonicalStringify({ formatVersion: 3, header: wireHeader,
      publicPayload: toBase64(input.publicPayload), privateBlock: toBase64(block) });
    checkSize(encodeUtf8(text).length, MAX_SCV3_TEXT_BYTES);
    return text;
  });
}

export function decodeScv3SaveEnvelope(text: string): DecodedScv3Envelope {
  return envelopeOperation(() => {
    requireSave(text.startsWith("scv3:"));
    checkSize(text.length, TIER1_MAX_UTF8_BYTES + 8192);
    const wire: unknown = JSON.parse(text.slice(5));
    requireSave(isPlainRecord(wire) && wire["formatVersion"] === 3 &&
      Object.keys(wire).length === SCV3_TOP_KEYS.length && SCV3_TOP_KEYS.every((key) => Object.hasOwn(wire, key)) &&
      canonicalStringify(wire) === text.slice(5));
    const headerText = "scv3:" + canonicalStringify(wire["header"]);
    const header = decodeScv3Header(headerText);
    const tierBodyKind = header.tierBodyKind;
    if (tierBodyKind === "star_system_full_genesis") {
      const scv2Blob = wire["publicPayload"];
      requireSave(wire["privateBlock"] === null && typeof scv2Blob === "string" &&
        tierOneDigest(scv2Blob) === header.publicPayloadDigest);
      return { tierBodyKind, header, scv2Blob };
    }
    checkSize(text.length, MAX_SCV3_TEXT_BYTES);
    checkSize(encodeUtf8(text).length, MAX_SCV3_TEXT_BYTES);
    const publicPayload = fromBase64(wire["publicPayload"]);
    checkSize(publicPayload.length, MAX_PUBLIC_PAYLOAD_BINARY_BYTES);
    checkSize(publicPayload.length + PRIVATE_BLOCK_BYTES + encodeUtf8(headerText).length, MAX_SCV3_BINARY_BYTES);
    requireSave(hashBytes(publicPayload) === header.publicPayloadDigest);
    const checkpoint = decodeProvinceCheckpointBinary(unpackPrivateBlock(fromBase64(wire["privateBlock"]))) as BoundCheckpoint;
    validateCheckpoint(checkpoint, header);
    return { ...checkpoint, tierBodyKind, header, publicPayload };
  });
}


export interface ProjectedRoleHistorySnapshot {
  readonly projectionVersion: typeof CURRENT_PROJECTION_POLICY_VERSION;
  readonly eventsByRole: Readonly<Record<Role, readonly EventLogEntry[]>>;
  readonly beatsByRole: Readonly<Record<Role, readonly PresentationBeat[]>>;
  readonly projectedEventCount: number;
}

export interface PersistedV2HandleTableSnapshot {
  readonly role: Role;
  readonly nextHandleOrdinal: number;
  readonly activeByKey: Readonly<
    Record<
      string,
      {
        readonly handle: string;
        readonly firstObservedSeq: number;
        readonly lastCount: number;
      }
    >
  >;
}

export interface PersistedV2SessionState {
  readonly eventsByRole: Readonly<Record<Role, readonly ObservationEvent[]>>;
  readonly latestSnapshotByRole: Readonly<Record<Role, ObservedStateV2>>;
  readonly handleTablesByRole: Readonly<Record<Role, PersistedV2HandleTableSnapshot>>;
  readonly promptOrdinalsByRole: Readonly<Record<Role, number>>;
  readonly activeDecisionTokensByRole: Readonly<
    Record<
      Role,
      {
        readonly internalPromptId: PromptId;
        readonly promptOrdinal: number;
        readonly decisionToken: string;
      } | null
    >
  >;
  readonly tokenCounterByRole: Readonly<Record<Role, number>>;
  readonly forwardedEventCountByRole: Readonly<Record<Role, number>>;
  readonly concessionOutcome: GameOutcome | null;
}

export interface LegacyEventVisibilityReconstructionContext {
  readonly header: ReplayHeader;
  readonly state: GameState;
  readonly barrierCommitments: BarrierCommitments | null;
  readonly stateHash: string;
  readonly stateHashesByRevision: Readonly<Record<number, string>> | undefined;
  readonly undoCheckpointRevision?: number;
  readonly undoCheckpointState?: GameState;
  readonly persistedProjectedHistory: {
    readonly eventsByRole: Readonly<Record<Role, readonly unknown[]>>;
    readonly beatsByRole: Readonly<Record<Role, readonly unknown[]>>;
    readonly projectedEventCount: number;
  };
}

export type LegacyEventVisibilityReconstructionResult =
  | {
      readonly ok: true;
      readonly upgradedState: GameState;
      readonly upgradedStateHash: string;
      readonly upgradedStateHashesByRevision: Readonly<Record<number, string>>;
      readonly upgradedProjectedHistory: ProjectedRoleHistorySnapshot;
      readonly upgradedCheckpointState?: GameState;
    }
  | { readonly ok: false; readonly message: string };

export interface AuthoritativeSaveSnapshot {
  readonly header: ReplayHeader;
  readonly state: GameState;
  readonly stateHash: string;
  readonly stateHashVersion?: 2;
  readonly barrierCommitments: BarrierCommitments | null;
  readonly undoState: SerializedUndoState | null;
  readonly replayPosition: number;
  readonly stateHashesByRevision?: Readonly<Record<number, string>>;
  readonly promptTokenState?: SeatPromptTokenSnapshot;
  readonly projectedHistory?: ProjectedRoleHistorySnapshot;
  readonly v2SessionState?: PersistedV2SessionState;
  readonly agentContinuations?: readonly AgentContinuationState[];
  readonly agentContinuation?: Readonly<Record<string, unknown>>;
}

export interface UndoCheckpointVerificationContext {
  readonly checkpointState: GameState;
  readonly checkpointRole: Role;
  readonly checkpointViewRevision: number;
  readonly checkpointAuthoritativeRevision: number;
  readonly interveningAction: RecordedAction;
  readonly importedState: GameState;
  readonly importedStateHash: string;
}

export interface SaveValidationExpectations {
  readonly stateSchemaVersion?: number;
  readonly commandSchemaVersion?: number;
  readonly rulesVersion?: string;
  readonly rulesFingerprint?: string;
  readonly campaignId?: string;
  readonly campaignVersion?: string;
  readonly campaignFingerprint?: string;
  readonly scenarioId?: string;
  readonly requireBoard?: boolean;
  readonly invariants?: InvariantCheckOptions;
  readonly unitTemplatesById?: ReadonlyMap<UnitTemplateId, UnitTemplateDef>;
  readonly keepMobileRevealed?: boolean;
  readonly possessionCountsVisible?: boolean;
  readonly undoAllowlist?: ReadonlySet<DecisionKind>;
  readonly resolveInitialGenesis?: (
    header: ReplayHeader,
  ) =>
    | {
        readonly board?: StarSystemBoardState;
        readonly revealGrants?: readonly RevealGrant[];
      }
    | undefined;
  readonly verifyUndoCheckpointTransition?: (
    ctx: UndoCheckpointVerificationContext,
  ) => { readonly ok: true } | { readonly ok: false; readonly message: string };
  readonly reconstructLegacyEventVisibility?: (
    ctx: LegacyEventVisibilityReconstructionContext,
  ) => LegacyEventVisibilityReconstructionResult;
}

/**
 * Serializes an `AuthoritativeSaveSnapshot` into a tamper-evident `OpaqueSaveBlob`.
 */
export function serializeSaveBlob(snapshot: AuthoritativeSaveSnapshot): OpaqueSaveBlob {
  const encoded = canonicalStringify(snapshot);
  const checksum = sha256Hex(encoded);
  return {
    formatVersion: 1,
    encoded,
    checksum,
  };
}

export function validateReplayHeader(
  rawHeader: unknown,
  expected?: SaveValidationExpectations,
): ReplayHeader {
  if (rawHeader === null || typeof rawHeader !== "object") {
    throw new ReplayValidationError("INVALID_HEADER", "Save snapshot missing valid ReplayHeader.");
  }
  const h = rawHeader as Record<string, unknown>;
  if (h["formatVersion"] !== 1) {
    throw new ReplayValidationError("FORMAT_VERSION_MISMATCH", "Unsupported save formatVersion.");
  }
  if (typeof h["stateSchemaVersion"] !== "number" || !Number.isInteger(h["stateSchemaVersion"])) {
    throw new ReplayValidationError("INVALID_HEADER", "Missing integer stateSchemaVersion.");
  }
  if (
    typeof h["commandSchemaVersion"] !== "number" ||
    !Number.isInteger(h["commandSchemaVersion"])
  ) {
    throw new ReplayValidationError("INVALID_HEADER", "Missing integer commandSchemaVersion.");
  }
  if (typeof h["rulesVersion"] !== "string" || h["rulesVersion"].length === 0) {
    throw new ReplayValidationError("INVALID_HEADER", "Missing rulesVersion.");
  }
  if (typeof h["rulesFingerprint"] !== "string" || h["rulesFingerprint"].length === 0) {
    throw new ReplayValidationError("INVALID_HEADER", "Missing rulesFingerprint.");
  }
  if (typeof h["campaignId"] !== "string" || h["campaignId"].length === 0) {
    throw new ReplayValidationError("INVALID_HEADER", "Missing campaignId.");
  }
  if (typeof h["campaignVersion"] !== "string" || h["campaignVersion"].length === 0) {
    throw new ReplayValidationError("INVALID_HEADER", "Missing campaignVersion.");
  }
  if (typeof h["campaignFingerprint"] !== "string" || h["campaignFingerprint"].length === 0) {
    throw new ReplayValidationError("INVALID_HEADER", "Missing campaignFingerprint.");
  }
  if (typeof h["scenarioId"] !== "string" || h["scenarioId"].length === 0) {
    throw new ReplayValidationError("INVALID_HEADER", "Missing scenarioId.");
  }
  if (!isPlainRecord(h["setup"])) {
    throw new ReplayValidationError("INVALID_HEADER", "Missing or invalid ReplayHeader.setup.");
  }
  const rng = h["rng"];
  if (rng === null || typeof rng !== "object") {
    throw new ReplayValidationError("INVALID_RNG_HEADER", "Missing ReplayRngHeader.");
  }
  const rngRec = rng as Record<string, unknown>;
  const legacy = rngRec["algorithm"] === RNG_ALGORITHM;
  if (!legacy && rngRec["algorithm"] !== RNG_V2_ALGORITHM) {
    throw new ReplayValidationError("RNG_ALGORITHM_MISMATCH", "Unsupported RNG algorithm in header.");
  }
  const version = rngRec["initializationVersion"];
  if (legacy ? version !== RNG_INITIALIZATION_VERSION : version !== 2 && version !== RNG_V2_INITIALIZATION_VERSION) {
    throw new ReplayValidationError(
      "RNG_VERSION_MISMATCH",
      "Unsupported RNG initializationVersion in header.",
    );
  }
  if (typeof rngRec["seed"] !== "string" || !(legacy ? /^[0-9a-f]{32}$/i : /^[0-9a-f]{64}$/i).test(rngRec["seed"])) {
    throw new ReplayValidationError("INVALID_RNG_HEADER", "Invalid canonical seed in header.");
  }

  if (expected !== undefined) {
    if (
      expected.stateSchemaVersion !== undefined &&
      h["stateSchemaVersion"] !== expected.stateSchemaVersion
    ) {
      throw new ReplayValidationError("STATE_SCHEMA_MISMATCH", "State schema version mismatch.");
    }
    if (
      expected.commandSchemaVersion !== undefined &&
      h["commandSchemaVersion"] !== expected.commandSchemaVersion
    ) {
      throw new ReplayValidationError("COMMAND_SCHEMA_MISMATCH", "Command schema version mismatch.");
    }
    if (expected.rulesVersion !== undefined && h["rulesVersion"] !== expected.rulesVersion) {
      throw new ReplayValidationError("RULES_VERSION_MISMATCH", "Rules version mismatch.");
    }
    if (
      expected.rulesFingerprint !== undefined &&
      h["rulesFingerprint"] !== expected.rulesFingerprint
    ) {
      throw new ReplayValidationError("RULES_FINGERPRINT_MISMATCH", "Rules fingerprint mismatch.");
    }
    if (expected.campaignId !== undefined && h["campaignId"] !== expected.campaignId) {
      throw new ReplayValidationError("CAMPAIGN_ID_MISMATCH", "Campaign ID mismatch.");
    }
    if (
      expected.campaignVersion !== undefined &&
      h["campaignVersion"] !== expected.campaignVersion
    ) {
      throw new ReplayValidationError("CAMPAIGN_VERSION_MISMATCH", "Campaign version mismatch.");
    }
    if (
      expected.campaignFingerprint !== undefined &&
      h["campaignFingerprint"] !== expected.campaignFingerprint
    ) {
      throw new ReplayValidationError(
        "CAMPAIGN_FINGERPRINT_MISMATCH",
        "Campaign fingerprint mismatch.",
      );
    }
    if (expected.scenarioId !== undefined && h["scenarioId"] !== expected.scenarioId) {
      throw new ReplayValidationError("SCENARIO_ID_MISMATCH", "Scenario ID mismatch.");
    }
  }

  return rawHeader as ReplayHeader;
}

/**
 * Validates and deserializes an `OpaqueSaveBlob` BEFORE invoking any rules resolver:
 * - Verifies formatVersion and SHA-256 checksum
 * - Validates ReplayHeader versions, fingerprints, and RNG protocol metadata
 * - Validates and restores `SeededRngState`
 * - Verifies `computeStateHash(state) === snapshot.stateHash`
 * - Verifies committed-boundary conservation & continuation invariants (`checkStateInvariants`)
 */
export function deserializeSaveBlob(
  blob: OpaqueSaveBlob,
  expected?: SaveValidationExpectations,
): AuthoritativeSaveSnapshot {
  if (blob === null || typeof blob !== "object" || blob.formatVersion !== 1) {
    throw new ReplayValidationError("INVALID_BLOB", "Unsupported or malformed save blob.");
  }
  if (typeof blob.encoded !== "string" || typeof blob.checksum !== "string") {
    throw new ReplayValidationError("INVALID_BLOB", "Save blob missing encoded payload or checksum.");
  }

  const computedChecksum = sha256Hex(blob.encoded);
  if (computedChecksum !== blob.checksum) {
    throw new ReplayValidationError("CHECKSUM_MISMATCH", "Save blob checksum verification failed.");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(blob.encoded);
  } catch {
    throw new ReplayValidationError("INVALID_JSON", "Save blob payload is not valid JSON.");
  }

  if (parsed === null || typeof parsed !== "object") {
    throw new ReplayValidationError("INVALID_SNAPSHOT", "Save snapshot must be an object.");
  }

  const snap = parsed as Record<string, unknown>;
  const header = validateReplayHeader(snap["header"], expected);

  const rawState = snap["state"];
  if (rawState === null || typeof rawState !== "object" || Array.isArray(rawState)) {
    throw new ReplayValidationError("INVALID_STATE", "Save snapshot missing state.");
  }
  let state: GameState;
  try {
    state = deepCloneJson(rawState as GameState);
  } catch (err) {
    throw new ReplayValidationError(
      "INVALID_STATE",
      err instanceof Error ? err.message : "Save snapshot state is not valid plain JSON.",
    );
  }

  // Validate header/state identity consistency (R1-P1-4).
  if (state.campaignId !== header.campaignId) {
    throw new ReplayValidationError(
      "CAMPAIGN_ID_MISMATCH",
      "State campaignId does not match ReplayHeader.",
    );
  }
  if (state.scenarioId !== header.scenarioId) {
    throw new ReplayValidationError(
      "SCENARIO_ID_MISMATCH",
      "State scenarioId does not match ReplayHeader.",
    );
  }

  // Validate RNG protocol and seed parity with header, and normalize RNG BEFORE hashing (C-P2-8).
  let restoredRng;
  try {
    restoredRng = restoreAnyRng(state.rng);
  } catch (err) {
    throw new ReplayValidationError(
      "INVALID_RNG_STATE",
      err instanceof Error ? err.message : "Invalid RNG state in snapshot.",
    );
  }
  if (state.rng.algorithm !== header.rng.algorithm || state.rng.initializationVersion !== header.rng.initializationVersion ||
      restoredRng.seed !== header.rng.seed) {
    throw new ReplayValidationError("RNG_SEED_MISMATCH", "State RNG seed does not match header.");
  }
  const normalizedState: GameState = {
    ...state,
    rng: restoredRng as GameState["rng"],
  };

  // Validate state fingerprints match header if populated on state.
  if (state.rulesFingerprint !== undefined && state.rulesFingerprint !== header.rulesFingerprint) {
    throw new ReplayValidationError(
      "RULES_FINGERPRINT_MISMATCH",
      "State rulesFingerprint does not match ReplayHeader.",
    );
  }
  if (
    state.campaignFingerprint !== undefined &&
    state.campaignFingerprint !== header.campaignFingerprint
  ) {
    throw new ReplayValidationError(
      "CAMPAIGN_FINGERPRINT_MISMATCH",
      "State campaignFingerprint does not match ReplayHeader.",
    );
  }

  // Validate required Phase 1 fields when board is expected/present or deck multiset is expected (R1-P1-4, P2-9).
  if (expected?.requireBoard === true && state.board === undefined) {
    throw new ReplayValidationError(
      "INVALID_PHASE1_STATE",
      "Phase 1 save snapshot is missing required board state.",
    );
  }
  if (state.board !== undefined) {
    if (!isPlainRecord(state.viewRevisions)) {
      throw new ReplayValidationError(
        "INVALID_PHASE1_STATE",
        "Phase 1 save snapshot with board is missing viewRevisions.",
      );
    }
    if (
      !isPlainRecord(state.actionDeck) ||
      !Array.isArray(state.actionDeck.drawPile) ||
      !Array.isArray(state.actionDeck.discardPile) ||
      !Array.isArray(state.actionDeck.resolving) ||
      !isPlainRecord(state.actionDeck.reservedBonusBatches)
    ) {
      throw new ReplayValidationError(
        "INVALID_PHASE1_STATE",
        "Phase 1 save snapshot with board is missing a valid actionDeck.",
      );
    }
  } else if (expected?.invariants?.expectedDeckMultiset !== undefined && state.actionDeck === undefined) {
    throw new ReplayValidationError(
      "INVALID_PHASE1_STATE",
      "Save snapshot missing required actionDeck.",
    );
  }

  // Validate committed-boundary conservation and frame/prompt structural invariants BEFORE
  // inspecting activeDecisionWindow.prompts or barrierCommitments (prevents native TypeErrors).
  const initialGenesis =
    normalizedState.revision > 0 ? expected?.resolveInitialGenesis?.(header) : undefined;
  const effectiveUnitTemplatesById =
    expected?.unitTemplatesById ?? expected?.invariants?.unitTemplatesById;
  const effectiveKeepMobileRevealed =
    expected?.keepMobileRevealed ?? expected?.invariants?.keepMobileRevealed;
  const effectivePossessionCountsVisible =
    expected?.possessionCountsVisible ?? expected?.invariants?.possessionCountsVisible;
  const effectiveInitialBoard = expected?.invariants?.initialBoard ?? initialGenesis?.board;
  const effectiveInitialRevealGrants =
    expected?.invariants?.initialRevealGrants ?? initialGenesis?.revealGrants;
  const mergedInvariantOptions: InvariantCheckOptions = {
    ...expected?.invariants,
    ...(effectiveUnitTemplatesById !== undefined
      ? { unitTemplatesById: effectiveUnitTemplatesById }
      : {}),
    ...(effectiveKeepMobileRevealed !== undefined
      ? { keepMobileRevealed: effectiveKeepMobileRevealed }
      : {}),
    ...(effectivePossessionCountsVisible !== undefined
      ? { possessionCountsVisible: effectivePossessionCountsVisible }
      : {}),
    ...(effectiveInitialBoard !== undefined ? { initialBoard: effectiveInitialBoard } : {}),
    ...(effectiveInitialRevealGrants !== undefined
      ? { initialRevealGrants: effectiveInitialRevealGrants }
      : {}),
  };
  const inv = checkStateInvariants(normalizedState, mergedInvariantOptions);
  if (!inv.ok) {
    throw new ReplayValidationError(
      "INVARIANT_VIOLATION",
      `Save snapshot failed invariant checks: ${inv.violations.map((v) => v.code).join(", ")}.`,
    );
  }

  // Validate continuation identity: barrierCommitments must be well-formed, match active
  // simultaneous window, and leave at least one actionable uncommitted prompt (R1-P1-4).
  const rawBarrier = snap["barrierCommitments"];
  let barrierCommitments: BarrierCommitments | null = null;
  if (rawBarrier !== undefined && rawBarrier !== null) {
    if (
      !isPlainRecord(rawBarrier) ||
      typeof rawBarrier["barrierId"] !== "string" ||
      rawBarrier["barrierId"].length === 0 ||
      !isPlainRecord(rawBarrier["actions"])
    ) {
      throw new ReplayValidationError(
        "CONTINUATION_IDENTITY_MISMATCH",
        "Malformed barrierCommitments in save snapshot.",
      );
    }
    if (
      state.activeDecisionWindow?.mode !== "simultaneous" ||
      state.activeDecisionWindow.barrierId !== rawBarrier["barrierId"]
    ) {
      throw new ReplayValidationError(
        "CONTINUATION_IDENTITY_MISMATCH",
        "Persisted barrierCommitments do not match active simultaneous DecisionWindow.",
      );
    }
    const promptByRole = new Map(state.activeDecisionWindow.prompts.map((p) => [p.role, p]));
    const committedRoles = new Set<string>();
    for (const [roleKey, act] of Object.entries(rawBarrier["actions"])) {
      if (!VALID_ROLES.has(roleKey) || !promptByRole.has(roleKey as Role)) {
        throw new ReplayValidationError(
          "CONTINUATION_IDENTITY_MISMATCH",
          `barrierCommitments contains unexpected role "${roleKey}".`,
        );
      }
      const prompt = promptByRole.get(roleKey as Role)!;
      if (
        !isPlainRecord(act) ||
        act["kind"] !== prompt.kind ||
        !isPlainRecord(act["payload"])
      ) {
        throw new ReplayValidationError(
          "CONTINUATION_IDENTITY_MISMATCH",
          `barrierCommitments action for role "${roleKey}" does not match active prompt kind.`,
        );
      }
      committedRoles.add(roleKey);
    }
    if (committedRoles.size >= state.activeDecisionWindow.prompts.length) {
      throw new ReplayValidationError(
        "CONTINUATION_BARRIER_COMPLETE",
        "Persisted simultaneous barrierCommitments already covers all prompts without resolution.",
      );
    }
    barrierCommitments = deepCloneJson(rawBarrier as unknown as BarrierCommitments);
  }

  // Validate optional opaque host-private agentContinuation JSON object (Item 19).
  let agentContinuation: Readonly<Record<string, unknown>> | undefined;
  if (snap["agentContinuation"] !== undefined) {
    if (!isPlainRecord(snap["agentContinuation"])) {
      throw new ReplayValidationError(
        "INVALID_CONTINUATION",
        "Save snapshot agentContinuation must be a plain JSON object.",
      );
    }
    agentContinuation = deepCloneJson(snap["agentContinuation"]);
  }

  // Validate optional typed agentContinuations array (R1-P1-4).
  let agentContinuations: readonly AgentContinuationState[] | undefined;
  if (snap["agentContinuations"] !== undefined) {
    if (!Array.isArray(snap["agentContinuations"])) {
      throw new ReplayValidationError(
        "INVALID_CONTINUATION",
        "Save snapshot agentContinuations must be an array.",
      );
    }
    for (const item of snap["agentContinuations"]) {
      if (
        !isPlainRecord(item) ||
        typeof item["role"] !== "string" ||
        !VALID_ROLES.has(item["role"]) ||
        typeof item["policyVersion"] !== "string" ||
        item["policyVersion"].length === 0 ||
        !isPlainRecord(item["memory"])
      ) {
        throw new ReplayValidationError(
          "INVALID_CONTINUATION",
          "Malformed entry in save snapshot agentContinuations.",
        );
      }
      try {
        restoreRng(item["agentRng"] as AgentContinuationState["agentRng"]);
      } catch {
        throw new ReplayValidationError(
          "INVALID_CONTINUATION",
          "Invalid agentRng in save snapshot agentContinuations.",
        );
      }
    }
    agentContinuations = deepCloneJson(
      snap["agentContinuations"] as readonly AgentContinuationState[],
    );
  }

  // Verify semantic state hash on normalized RNG state (including pending simultaneous commitments, with legacy v1 fallback).
  const declaredHash = snap["stateHash"];
  if (typeof declaredHash !== "string" || !SHA256_HEX_RE.test(declaredHash)) {
    throw new ReplayValidationError("INVALID_STATE_HASH", "Save snapshot missing valid stateHash.");
  }
  const actualHash = computeStateHash(normalizedState, { barrierCommitments });
  const hashVersion = snap["stateHashVersion"];
  if (hashVersion !== undefined && hashVersion !== 1 && hashVersion !== 2) {
    throw new ReplayValidationError(
      "UNSUPPORTED_STATE_HASH_VERSION",
      `Unsupported save snapshot stateHashVersion: ${String(hashVersion)}.`,
    );
  }
  let legacyHashMatches = false;
  if ((hashVersion === undefined || hashVersion === 1) && actualHash !== declaredHash) {
    if (barrierCommitments !== null && computeStateHash(normalizedState) === declaredHash) {
      legacyHashMatches = true;
    } else if (agentContinuation !== undefined) {
      const { actionLog: _a, ...withoutLog } = normalizedState;
      const legacyContHash = computeCanonicalHash({
        state: withoutLog,
        ...(barrierCommitments !== null ? { barrierCommitments } : {}),
        agentContinuation,
      });
      if (legacyContHash === declaredHash) {
        legacyHashMatches = true;
      }
    }
  }
  if (actualHash !== declaredHash && !legacyHashMatches) {
    throw new ReplayValidationError(
      "STATE_HASH_MISMATCH",
      "Deserialized state hash does not match recorded stateHash.",
    );
  }

  // Validate replayPosition & actionLog completeness using shared strict command-record validator (C-P2-6).
  const isCurrentVersionSave = hashVersion === 2;
  const requirePhase1Records = normalizedState.board !== undefined;
  if (isCurrentVersionSave) {
    if (
      typeof snap["replayPosition"] !== "number" ||
      !Number.isSafeInteger(snap["replayPosition"]) ||
      snap["replayPosition"] !== normalizedState.actionLog.length
    ) {
      throw new ReplayValidationError(
        "REPLAY_POSITION_MISMATCH",
        `Save snapshot replayPosition (${String(snap["replayPosition"])}) does not match actionLog length (${normalizedState.actionLog.length}).`,
      );
    }
    if (normalizedState.actionLog.length !== normalizedState.revision) {
      throw new ReplayValidationError(
        "REPLAY_POSITION_MISMATCH",
        `Current-version save actionLog length (${normalizedState.actionLog.length}) must match state.revision (${normalizedState.revision}).`,
      );
    }
  } else if (snap["replayPosition"] !== undefined) {
    if (
      typeof snap["replayPosition"] !== "number" ||
      !Number.isSafeInteger(snap["replayPosition"]) ||
      snap["replayPosition"] !== normalizedState.actionLog.length
    ) {
      throw new ReplayValidationError(
        "REPLAY_POSITION_MISMATCH",
        `Save snapshot replayPosition (${String(snap["replayPosition"])}) does not match actionLog length (${normalizedState.actionLog.length}).`,
      );
    }
  }

  if (normalizedState.actionLog.length !== normalizedState.revision) {
    throw new ReplayValidationError(
      "REPLAY_POSITION_MISMATCH",
      `Save snapshot actionLog length (${normalizedState.actionLog.length}) must match state.revision (${normalizedState.revision}).`,
    );
  }
  for (let i = 0; i < normalizedState.actionLog.length; i += 1) {
    const recCheck = validateRecordedAction(normalizedState.actionLog[i], {
      expectedRevision: i + 1,
      requirePhase1: requirePhase1Records,
    });
    if (!recCheck.ok) {
      throw new ReplayValidationError(recCheck.code, recCheck.message);
    }
  }
  const replayPosition = normalizedState.actionLog.length;

  // Validate persisted stateHashesByRevision history BEFORE undo checkpoint lineage check.
  let stateHashesByRevision: Record<number, string> | undefined;
  if (snap["stateHashesByRevision"] !== undefined) {
    if (!isPlainRecord(snap["stateHashesByRevision"])) {
      throw new ReplayValidationError(
        "INVALID_STATE_HASH_HISTORY",
        "stateHashesByRevision must be a plain object.",
      );
    }
    const validatedHistory: Record<number, string> = {};
    for (const [revKey, hashVal] of Object.entries(snap["stateHashesByRevision"])) {
      const revNum = Number(revKey);
      if (
        !/^(?:0|[1-9][0-9]*)$/.test(revKey) ||
        !Number.isSafeInteger(revNum) ||
        revNum > normalizedState.revision
      ) {
        throw new ReplayValidationError(
          "INVALID_STATE_HASH_HISTORY",
          `Invalid or out-of-range revision key "${revKey}" in stateHashesByRevision.`,
        );
      }
      if (typeof hashVal !== "string" || !SHA256_HEX_RE.test(hashVal)) {
        throw new ReplayValidationError(
          "INVALID_STATE_HASH_HISTORY",
          `Invalid hash for revision ${revKey} in stateHashesByRevision.`,
        );
      }
      validatedHistory[revNum] = hashVal;
    }
    if (validatedHistory[normalizedState.revision] !== undefined) {
      if (validatedHistory[normalizedState.revision] === actualHash) {
        // Already current v2 hash
      } else if (legacyHashMatches && validatedHistory[normalizedState.revision] === declaredHash) {
        // Normalize migrated legacy current-revision hash so re-serialization stays consistent.
        validatedHistory[normalizedState.revision] = actualHash;
      } else {
        throw new ReplayValidationError(
          "STATE_HASH_MISMATCH",
          "stateHashesByRevision entry for current revision does not match stateHash.",
        );
      }
    }
    stateHashesByRevision = validatedHistory;
  }

  // Enforce complete contiguous stateHashesByRevision for 0..state.revision so legacy saves migrate cleanly to v2
  // (reconstructing current revision hash when revision === 0 or prior revisions 0..rev-1 are present; rejecting safely otherwise).
  if (isCurrentVersionSave) {
    if (stateHashesByRevision === undefined) {
      throw new ReplayValidationError(
        "INVALID_STATE_HASH_HISTORY",
        "Current-version save snapshot must include stateHashesByRevision.",
      );
    }
    for (let rev = 0; rev <= normalizedState.revision; rev += 1) {
      if (stateHashesByRevision[rev] === undefined) {
        throw new ReplayValidationError(
          "INVALID_STATE_HASH_HISTORY",
          `Current-version save stateHashesByRevision is missing required revision ${rev}.`,
        );
      }
    }
  } else {
    const migratedHistory: Record<number, string> = {
      ...(stateHashesByRevision ?? {}),
      [normalizedState.revision]: actualHash,
    };
    for (let rev = 0; rev <= normalizedState.revision; rev += 1) {
      if (migratedHistory[rev] === undefined) {
        throw new ReplayValidationError(
          "INVALID_STATE_HASH_HISTORY",
          `Legacy save snapshot at revision ${normalizedState.revision} cannot be migrated because historical state hash for revision ${rev} is missing.`,
        );
      }
    }
    stateHashesByRevision = migratedHistory;
  }

  // Validate optional promptTokenState (R1-P2-9).
  let promptTokenState: SeatPromptTokenSnapshot | undefined;
  if (snap["promptTokenState"] !== undefined) {
    const rawPts = snap["promptTokenState"];
    if (
      !isPlainRecord(rawPts) ||
      !isPlainRecord(rawPts["nextSeqByRole"]) ||
      !isPlainRecord(rawPts["activeTokenByRole"])
    ) {
      throw new ReplayValidationError(
        "INVALID_CONTINUATION",
        "Malformed promptTokenState in save snapshot.",
      );
    }
    for (const r of ["insurgent", "hegemony"] as const) {
      const seq = rawPts["nextSeqByRole"][r];
      if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 0) {
        throw new ReplayValidationError(
          "INVALID_CONTINUATION",
          `Invalid promptTokenState.nextSeqByRole.${r}.`,
        );
      }
      const prefix = r === "insurgent" ? "seat_ins_" : "seat_heg_";
      const active = rawPts["activeTokenByRole"][r];
      if (active !== null) {
        if (
          !isPlainRecord(active) ||
          typeof active["internalPromptId"] !== "string" ||
          active["internalPromptId"].length === 0 ||
          typeof active["publicToken"] !== "string" ||
          !active["publicToken"].startsWith(prefix)
        ) {
          throw new ReplayValidationError(
            "INVALID_CONTINUATION",
            `Invalid promptTokenState.activeTokenByRole.${r}.`,
          );
        }
        const tokenNum = Number(active["publicToken"].slice(prefix.length));
        if (!Number.isSafeInteger(tokenNum) || tokenNum < 1 || tokenNum > seq) {
          throw new ReplayValidationError(
            "INVALID_CONTINUATION",
            `promptTokenState.activeTokenByRole.${r} sequence exceeds nextSeqByRole.`,
          );
        }
      }
    }
    promptTokenState = deepCloneJson(rawPts as unknown as SeatPromptTokenSnapshot);
  }

  // Validate persisted projectedHistory (immutable per-role events & beats materialized at occurrence)
  // BEFORE undo checkpoint validation so legacy v2 saves can upgrade both state and checkpoint via replay (#7).
  let finalNormalizedState: GameState = normalizedState;
  let finalActualHash = actualHash;
  let finalStateHashesByRevision = stateHashesByRevision;
  let projectedHistory: ProjectedRoleHistorySnapshot | undefined;
  let reconstructedFromLegacyV2 = false;
  let upgradedLegacyCheckpointState: GameState | undefined;
  const authoritativeEvents = state.events ?? [];
  if (isCurrentVersionSave && snap["projectedHistory"] === undefined) {
    throw new ReplayValidationError(
      "INVALID_CONTINUATION",
      "Current-version save snapshot is missing required projectedHistory.",
    );
  }
  if (snap["projectedHistory"] !== undefined) {
    const rawPh = snap["projectedHistory"];
    const phVersion = isPlainRecord(rawPh) ? rawPh["projectionVersion"] : undefined;
    if (
      !isPlainRecord(rawPh) ||
      (phVersion !== CURRENT_PROJECTION_POLICY_VERSION && phVersion !== 2) ||
      !isPlainRecord(rawPh["eventsByRole"]) ||
      !isPlainRecord(rawPh["beatsByRole"]) ||
      !Array.isArray(rawPh["eventsByRole"]["insurgent"]) ||
      !Array.isArray(rawPh["eventsByRole"]["hegemony"]) ||
      !Array.isArray(rawPh["beatsByRole"]["insurgent"]) ||
      !Array.isArray(rawPh["beatsByRole"]["hegemony"]) ||
      typeof rawPh["projectedEventCount"] !== "number" ||
      !Number.isSafeInteger(rawPh["projectedEventCount"]) ||
      rawPh["projectedEventCount"] !== authoritativeEvents.length
    ) {
      throw new ReplayValidationError(
        "INVALID_CONTINUATION",
        "Malformed or incompatible projectedHistory in save snapshot.",
      );
    }

    if (
      phVersion === 2 &&
      normalizedState.board !== undefined &&
      authoritativeEvents.length > 0 &&
      normalizedState.eventVisibilityBySeq === undefined
    ) {
      if (expected?.reconstructLegacyEventVisibility === undefined) {
        throw new ReplayValidationError(
          "INVALID_CONTINUATION",
          "Legacy projectionVersion 2 save with historical events lacks eventVisibilityBySeq and requires trusted deterministic replay verification.",
        );
      }
      let legacyCpAuthRev: number | undefined;
      let legacyCpState: GameState | undefined;
      const rawUndoPeek = snap["undoState"];
      if (isPlainRecord(rawUndoPeek) && isPlainRecord(rawUndoPeek["checkpoint"])) {
        const rawCpPeek = rawUndoPeek["checkpoint"];
        const peekRev = rawCpPeek["checkpointAuthoritativeRevision"];
        const peekState = rawCpPeek["state"];
        if (
          typeof peekRev === "number" &&
          Number.isSafeInteger(peekRev) &&
          peekRev >= 0 &&
          isPlainRecord(peekState)
        ) {
          try {
            legacyCpState = deepCloneJson(peekState as unknown as GameState);
            legacyCpAuthRev = peekRev;
          } catch {
            // Defer malformed checkpoint rejection to undoState validation below.
          }
        }
      }
      const reconstructed = expected.reconstructLegacyEventVisibility({
        header,
        state: deepCloneJson(normalizedState),
        barrierCommitments,
        stateHash: actualHash,
        stateHashesByRevision,
        ...(legacyCpAuthRev !== undefined && legacyCpState !== undefined
          ? { undoCheckpointRevision: legacyCpAuthRev, undoCheckpointState: legacyCpState }
          : {}),
        persistedProjectedHistory: {
          eventsByRole: {
            insurgent: deepCloneJson(rawPh["eventsByRole"]["insurgent"] as unknown[]),
            hegemony: deepCloneJson(rawPh["eventsByRole"]["hegemony"] as unknown[]),
          },
          beatsByRole: {
            insurgent: deepCloneJson(rawPh["beatsByRole"]["insurgent"] as unknown[]),
            hegemony: deepCloneJson(rawPh["beatsByRole"]["hegemony"] as unknown[]),
          },
          projectedEventCount: rawPh["projectedEventCount"] as number,
        },
      });
      if (!reconstructed.ok) {
        throw new ReplayValidationError("INVALID_CONTINUATION", reconstructed.message);
      }
      finalNormalizedState = deepCloneJson(reconstructed.upgradedState);
      finalActualHash = reconstructed.upgradedStateHash;
      finalStateHashesByRevision = deepCloneJson(reconstructed.upgradedStateHashesByRevision);
      projectedHistory = deepCloneJson(reconstructed.upgradedProjectedHistory);
      if (reconstructed.upgradedCheckpointState !== undefined) {
        upgradedLegacyCheckpointState = deepCloneJson(reconstructed.upgradedCheckpointState);
      }
      reconstructedFromLegacyV2 = true;
    }

    if (!reconstructedFromLegacyV2) {
      const expectedVisibleByRole: Record<Role, readonly EventLogEntry[] | DomainEvent[]> = {
        insurgent: authoritativeEvents.filter(
          (evt) => evt.visibility === "public" || evt.visibility === "insurgent",
        ),
        hegemony: authoritativeEvents.filter(
          (evt) => evt.visibility === "public" || evt.visibility === "hegemony",
        ),
      };

      for (const r of ["insurgent", "hegemony"] as const) {
        const expectedVisible = expectedVisibleByRole[r] as readonly DomainEvent[];
        const persistedEvents = rawPh["eventsByRole"][r] as unknown[];
        const persistedBeats = rawPh["beatsByRole"][r] as unknown[];
        if (
          persistedEvents.length !== expectedVisible.length ||
          persistedBeats.length !== expectedVisible.length
        ) {
          throw new ReplayValidationError(
            "INVALID_CONTINUATION",
            `projectedHistory for role "${r}" length does not match authoritative visible events.`,
          );
        }

        const board = normalizedState.board;
        const unitTemplatesById = effectiveUnitTemplatesById;

        const globalToLocal = new Map<number, number>();
        for (let i = 0; i < expectedVisible.length; i += 1) {
          const authEvt = expectedVisible[i]!;
          const localSeq = i + 1;
          globalToLocal.set(authEvt.seq, localSeq);
          const rawParentGlobal = authEvt.payload["causalParentGlobalSeq"];
          const expectedCausalParent =
            typeof rawParentGlobal === "number" ? (globalToLocal.get(rawParentGlobal) ?? null) : null;

          const entry = persistedEvents[i];
          if (
            !isPlainRecord(entry) ||
            entry["seq"] !== localSeq ||
            entry["kind"] !== authEvt.kind ||
            entry["turn"] !== authEvt.turn ||
            entry["phase"] !== authEvt.phase ||
            entry["actorRole"] !== authEvt.actorRole ||
            typeof entry["summary"] !== "string" ||
            !isPlainRecord(entry["data"]) ||
            entry["causalParentSeq"] !== expectedCausalParent
          ) {
            throw new ReplayValidationError(
              "INVALID_CONTINUATION",
              `projectedHistory.eventsByRole.${r}[${i}] does not match authoritative event.`,
            );
          }

          const beat = persistedBeats[i];
          if (
            !isPlainRecord(beat) ||
            beat["beatId"] !== `beat_${localSeq}` ||
            beat["seq"] !== localSeq ||
            beat["kind"] !== authEvt.kind ||
            beat["actorRole"] !== authEvt.actorRole ||
            beat["summary"] !== entry["summary"] ||
            beat["procedureRoot"] !== extractProcedureRoot(authEvt) ||
            beat["causalParentSeq"] !== expectedCausalParent ||
            !isPlainRecord(beat["detail"]) ||
            !Array.isArray(beat["patches"])
          ) {
            throw new ReplayValidationError(
              "INVALID_CONTINUATION",
              `projectedHistory.beatsByRole.${r}[${i}] does not match authoritative event.`,
            );
          }
          for (const patch of beat["patches"] as unknown[]) {
            if (
              !isPlainRecord(patch) ||
              typeof patch["kind"] !== "string" ||
              !ALLOWED_BOARD_PATCH_KINDS.has(patch["kind"]) ||
              !Array.isArray(patch["entityIds"]) ||
              !(patch["entityIds"] as unknown[]).every((id) => typeof id === "string") ||
              !isPlainRecord(patch["detail"])
            ) {
              throw new ReplayValidationError(
                "INVALID_CONTINUATION",
                `projectedHistory.beatsByRole.${r}[${i}] contains malformed or unauthorized patch.`,
              );
            }
          }

          // Strict authoritative occurrence-time projection verification (TA-P1-1, TA-P2-6).
          // Zero final-board, prefix, blanket-revealed, or lastKnown heuristics are allowed.
          const persistedEntryCanon = canonicalStringify(entry);
          const persistedBeatCanon = canonicalStringify(beat);
          let overrideConcealed: ReadonlySet<EntityId> | undefined;
          if (board !== undefined) {
            const visMap = normalizedState.eventVisibilityBySeq;
            if (visMap === undefined || !Object.hasOwn(visMap, authEvt.seq)) {
              throw new ReplayValidationError(
                "INVALID_CONTINUATION",
                `Missing authoritative occurrence-time eventVisibilityBySeq for event seq ${authEvt.seq}.`,
              );
            }
            overrideConcealed = new Set<EntityId>(visMap[authEvt.seq]![r]);
          }

          const expectedProj = materializeSingleEventForRole(
            authEvt,
            r,
            localSeq,
            globalToLocal,
            {
              ...(board !== undefined ? { board } : {}),
              ...(unitTemplatesById !== undefined ? { unitTemplatesById } : {}),
              ...(effectiveKeepMobileRevealed !== undefined
                ? { keepMobileRevealed: effectiveKeepMobileRevealed }
                : {}),
              currentTurn: authEvt.turn,
              ...(normalizedState.revealGrants !== undefined
                ? { revealGrants: normalizedState.revealGrants }
                : {}),
              ...(overrideConcealed !== undefined
                ? { overrideConcealedEnemyUnitIds: overrideConcealed }
                : {}),
            },
          );
          if (
            persistedEntryCanon !== canonicalStringify(expectedProj.entry) ||
            persistedBeatCanon !== canonicalStringify(expectedProj.beat)
          ) {
            throw new ReplayValidationError(
              "INVALID_CONTINUATION",
              `projectedHistory for role "${r}" at seq ${localSeq} does not match authoritative occurrence-time projection.`,
            );
          }
        }
      }
      projectedHistory = {
        ...deepCloneJson(rawPh as unknown as ProjectedRoleHistorySnapshot),
        projectionVersion: CURRENT_PROJECTION_POLICY_VERSION,
      };
    }
  } else if (authoritativeEvents.length === 0) {
    // Legacy save with zero events migrates cleanly with an explicit empty projectedHistory.
    projectedHistory = {
      projectionVersion: CURRENT_PROJECTION_POLICY_VERSION,
      eventsByRole: { insurgent: [], hegemony: [] },
      beatsByRole: { insurgent: [], hegemony: [] },
      projectedEventCount: 0,
    };
  }

  let v2SessionState: PersistedV2SessionState | undefined;
  if (snap["v2SessionState"] !== undefined) {
    if (!isPlainRecord(snap["v2SessionState"])) {
      throw new ReplayValidationError(
        "INVALID_CONTINUATION",
        "Save snapshot v2SessionState must be a plain JSON object.",
      );
    }
    v2SessionState = deepCloneJson(snap["v2SessionState"] as unknown as PersistedV2SessionState);
  }

  // Validate undoState checkpoint lineage, immediate predecessor, reversibility, and historical hash (C-P1-5, #6, #7).
  let undoState: SerializedUndoState | null = null;
  if (snap["undoState"] !== undefined && snap["undoState"] !== null) {
    const rawUndo = snap["undoState"];
    if (!isPlainRecord(rawUndo)) {
      throw new ReplayValidationError("INVALID_UNDO_STATE", "Save snapshot undoState must be an object.");
    }
    for (const key of Object.keys(rawUndo)) {
      if (key !== "checkpoint" && key !== "blockedReason" && key !== "diagnosticReason" &&
          key !== "phaseRewindCheckpoints" && key !== "interveningBarrierSummary") {
        throw new ReplayValidationError(
          "INVALID_UNDO_STATE",
          `Unexpected field "${key}" in undoState.`,
        );
      }
    }
    const rawReason = rawUndo["blockedReason"];
    if (
      rawReason !== null &&
      rawReason !== undefined &&
      (typeof rawReason !== "string" || !VALID_UNDO_REASONS.has(rawReason as UndoBarrierReason))
    ) {
      throw new ReplayValidationError("INVALID_UNDO_STATE", "Invalid undoState.blockedReason.");
    }
    const rawDiagReason = rawUndo["diagnosticReason"];
    if (
      rawDiagReason !== null &&
      rawDiagReason !== undefined &&
      (typeof rawDiagReason !== "string" || !VALID_UNDO_REASONS.has(rawDiagReason as UndoBarrierReason))
    ) {
      throw new ReplayValidationError("INVALID_UNDO_STATE", "Invalid undoState.diagnosticReason.");
    }
    const rewind = validateRewindState(rawUndo, finalNormalizedState);
    for (const cp of rewind.phaseRewindCheckpoints ?? []) {
      if (computeStateHash(cp.snapshot) !== finalStateHashesByRevision[cp.checkpointAuthoritativeRevision]) {
        throw new ReplayValidationError("UNDO_LINEAGE_MISMATCH", "Phase checkpoint does not match historical hash.");
      }
    }
    const rawCp = rawUndo["checkpoint"];
    if (rawCp !== null && rawCp !== undefined) {
      if (rawReason !== null && rawReason !== undefined) {
        throw new ReplayValidationError(
          "INVALID_UNDO_STATE",
          "Undo state with active checkpoint must have blockedReason === null.",
        );
      }
      if (!isPlainRecord(rawCp)) {
        throw new ReplayValidationError("INVALID_UNDO_STATE", "Malformed undoState.checkpoint.");
      }
      for (const key of Object.keys(rawCp)) {
        if (
          key !== "role" &&
          key !== "checkpointViewRevision" &&
          key !== "checkpointAuthoritativeRevision" &&
          key !== "state"
        ) {
          throw new ReplayValidationError(
            "INVALID_UNDO_STATE",
            `Unexpected field "${key}" in undoState.checkpoint.`,
          );
        }
      }
      if (
        typeof rawCp["role"] !== "string" ||
        !VALID_ROLES.has(rawCp["role"]) ||
        typeof rawCp["checkpointViewRevision"] !== "number" ||
        !Number.isSafeInteger(rawCp["checkpointViewRevision"]) ||
        rawCp["checkpointViewRevision"] < 0 ||
        typeof rawCp["checkpointAuthoritativeRevision"] !== "number" ||
        !Number.isSafeInteger(rawCp["checkpointAuthoritativeRevision"]) ||
        rawCp["checkpointAuthoritativeRevision"] < 0 ||
        !isPlainRecord(rawCp["state"])
      ) {
        throw new ReplayValidationError("INVALID_UNDO_STATE", "Malformed undoState.checkpoint.");
      }
      const cpRole = rawCp["role"] as Role;
      const opponentRole: Role = cpRole === "insurgent" ? "hegemony" : "insurgent";
      const cpAuthRev = rawCp["checkpointAuthoritativeRevision"] as number;
      const cpViewRev = rawCp["checkpointViewRevision"] as number;
      const cpStateRaw = deepCloneJson(rawCp["state"] as unknown as GameState);

      // Must be the immediately preceding authoritative revision (single-step local undo).
      if (cpAuthRev !== finalNormalizedState.revision - 1 || cpStateRaw.revision !== cpAuthRev) {
        throw new ReplayValidationError(
          "UNDO_LINEAGE_MISMATCH",
          "Undo checkpoint must reference the immediately preceding authoritative revision.",
        );
      }
      const cpOwnViewRev = cpStateRaw.viewRevisions?.[cpRole] ?? cpStateRaw.revision;
      const currentSeatViewRev = finalNormalizedState.viewRevisions?.[cpRole] ?? finalNormalizedState.revision;
      if (cpViewRev !== cpOwnViewRev || cpViewRev > currentSeatViewRev) {
        throw new ReplayValidationError(
          "UNDO_LINEAGE_MISMATCH",
          "Undo checkpoint viewRevision is inconsistent with checkpoint or current seat viewRevision.",
        );
      }
      if (
        cpStateRaw.campaignId !== header.campaignId ||
        cpStateRaw.scenarioId !== header.scenarioId ||
        cpStateRaw.turn > finalNormalizedState.turn
      ) {
        throw new ReplayValidationError(
          "UNDO_LINEAGE_MISMATCH",
          "Undo checkpoint identity or turn is inconsistent with snapshot state.",
        );
      }
      let cpRng;
      try {
        cpRng = restoreAnyRng(cpStateRaw.rng);
      } catch {
        throw new ReplayValidationError("UNDO_LINEAGE_MISMATCH", "Undo checkpoint has invalid RNG state.");
      }
      if (cpStateRaw.rng.algorithm !== header.rng.algorithm ||
          cpStateRaw.rng.initializationVersion !== header.rng.initializationVersion || cpRng.seed !== header.rng.seed) {
        throw new ReplayValidationError(
          "UNDO_LINEAGE_MISMATCH",
          "Undo checkpoint RNG seed does not match header.",
        );
      }
      const cpRawState: GameState = {
        ...cpStateRaw,
        rng: cpRng as GameState["rng"],
      };
      const cpInv = checkStateInvariants(cpRawState, mergedInvariantOptions);
      if (!cpInv.ok) {
        throw new ReplayValidationError(
          "UNDO_LINEAGE_MISMATCH",
          `Undo checkpoint failed invariants: ${cpInv.violations.map((v) => v.code).join(", ")}.`,
        );
      }
      // Verify exact immediately-preceding actionLog prefix and same-seat allowlisted command
      if (
        finalNormalizedState.actionLog.length < 1 ||
        cpRawState.actionLog.length !== finalNormalizedState.actionLog.length - 1
      ) {
        throw new ReplayValidationError(
          "UNDO_LINEAGE_MISMATCH",
          "Undo checkpoint actionLog must precede snapshot actionLog by exactly one command.",
        );
      }
      for (let i = 0; i < cpRawState.actionLog.length; i += 1) {
        if (canonicalStringify(cpRawState.actionLog[i]) !== canonicalStringify(finalNormalizedState.actionLog[i])) {
          throw new ReplayValidationError(
            "UNDO_LINEAGE_MISMATCH",
            "Undo checkpoint actionLog diverges from snapshot action history.",
          );
        }
      }

      // Require mandatory historical state hash entries for revision 0 and every undo checkpoint BEFORE barrier checks.
      let cpState: GameState = cpRawState;
      if (reconstructedFromLegacyV2) {
        if (
          stateHashesByRevision === undefined ||
          stateHashesByRevision[0] === undefined ||
          stateHashesByRevision[cpAuthRev] === undefined
        ) {
          throw new ReplayValidationError(
            "UNDO_LINEAGE_MISMATCH",
            `Undo checkpoint at revision ${cpAuthRev} requires recorded historical stateHashesByRevision for both revision 0 and revision ${cpAuthRev}.`,
          );
        }
        if (computeStateHash(cpRawState) !== stateHashesByRevision[cpAuthRev]) {
          throw new ReplayValidationError(
            "UNDO_LINEAGE_MISMATCH",
            "Legacy undo checkpoint state hash does not match recorded historical stateHash.",
          );
        }
        if (upgradedLegacyCheckpointState === undefined) {
          throw new ReplayValidationError(
            "UNDO_LINEAGE_MISMATCH",
            "Legacy undo checkpoint state could not be promoted via deterministic replay.",
          );
        }
        cpState = {
          ...deepCloneJson(upgradedLegacyCheckpointState),
          rng: restoreAnyRng(upgradedLegacyCheckpointState.rng) as GameState["rng"],
        };
        if (
          finalStateHashesByRevision === undefined ||
          finalStateHashesByRevision[0] === undefined ||
          finalStateHashesByRevision[cpAuthRev] === undefined ||
          computeStateHash(cpState) !== finalStateHashesByRevision[cpAuthRev]
        ) {
          throw new ReplayValidationError(
            "UNDO_LINEAGE_MISMATCH",
            "Promoted undo checkpoint state hash does not match reconstructed historical stateHash.",
          );
        }
      } else {
        if (
          stateHashesByRevision === undefined ||
          stateHashesByRevision[0] === undefined ||
          stateHashesByRevision[cpAuthRev] === undefined
        ) {
          throw new ReplayValidationError(
            "UNDO_LINEAGE_MISMATCH",
            `Undo checkpoint at revision ${cpAuthRev} requires recorded historical stateHashesByRevision for both revision 0 and revision ${cpAuthRev}.`,
          );
        }
        if (computeStateHash(cpState) !== stateHashesByRevision[cpAuthRev]) {
          throw new ReplayValidationError(
            "UNDO_LINEAGE_MISMATCH",
            "Undo checkpoint state hash does not match recorded historical stateHash.",
          );
        }
      }

      const intervening = finalNormalizedState.actionLog[finalNormalizedState.actionLog.length - 1]!;
      if (intervening.role !== cpRole || isRestoration(intervening.action.type)) {
        throw new ReplayValidationError(
          "UNDO_BARRIER_VIOLATION",
          "Undo checkpoint is invalid because the intervening command was not a reversible same-seat command.",
        );
      }
      const allowlist = expected?.undoAllowlist ?? DEFAULT_UNDO_ALLOWLIST;
      const interveningKind = intervening.gameAction?.kind ?? intervening.action.type;
      if (!allowlist.has(interveningKind as DecisionKind)) {
        throw new ReplayValidationError(
          "UNDO_BARRIER_VIOLATION",
          `Intervening action "${interveningKind}" is not reversible.`,
        );
      }

      // Validate all reversibility barriers between checkpoint and current state:
      // 1. Terminal outcome
      if (
        finalNormalizedState.phase === "game_over" ||
        (finalNormalizedState.board !== undefined && finalNormalizedState.board.outcome !== null)
      ) {
        throw new ReplayValidationError(
          "UNDO_BARRIER_VIOLATION",
          "Undo checkpoint is invalid on a terminal state.",
        );
      }
      // 2. Simultaneous commitment barrier
      if (
        barrierCommitments !== null ||
        cpState.activeDecisionWindow?.mode === "simultaneous" ||
        finalNormalizedState.activeDecisionWindow?.mode === "simultaneous"
      ) {
        throw new ReplayValidationError(
          "UNDO_BARRIER_VIOLATION",
          "Undo checkpoint is invalid across a simultaneous commitment barrier.",
        );
      }
      // 3. RNG consumption
      const finalRng = restoreAnyRng(finalNormalizedState.rng);
      const effectiveCpRng = restoreAnyRng(cpState.rng);
      if (
        getTotalDrawsAny(finalRng) !== getTotalDrawsAny(effectiveCpRng) ||
        canonicalStringify(finalRng) !== canonicalStringify(effectiveCpRng)
      ) {
        throw new ReplayValidationError(
          "UNDO_BARRIER_VIOLATION",
          "Undo checkpoint is invalid because RNG draws occurred in the intervening transaction.",
        );
      }
      // 4. Card access / deck mutation
      if (
        canonicalStringify(cpState.actionDeck ?? null) !==
        canonicalStringify(finalNormalizedState.actionDeck ?? null)
      ) {
        throw new ReplayValidationError(
          "UNDO_BARRIER_VIOLATION",
          "Undo checkpoint is invalid because Action Deck state changed in the intervening transaction.",
        );
      }
      // 5. Event prefix & card/disclosure checks
      const floor = mergedInvariantOptions.eventPrefixDigest?.lastCompactedSeq ?? 0;
      if (floor > 0) validateSummary(rewind.interveningBarrierSummary, true);
      const cpEvents = (cpState.events ?? []).filter((event) => event.seq > floor);
      const curEvents = finalNormalizedState.events ?? [];
      if (curEvents.length < cpEvents.length) {
        throw new ReplayValidationError(
          "UNDO_LINEAGE_MISMATCH",
          "Snapshot event stream is shorter than undo checkpoint event stream.",
        );
      }
      for (let i = 0; i < cpEvents.length; i += 1) {
        if (canonicalStringify(cpEvents[i]) !== canonicalStringify(curEvents[i])) {
          throw new ReplayValidationError(
            "UNDO_LINEAGE_MISMATCH",
            "Undo checkpoint events diverge from snapshot event stream.",
          );
        }
      }
      const interveningEvents = curEvents.slice(cpEvents.length);
      if (
        interveningEvents.some(
          (e) =>
            e.kind.startsWith("deck.") ||
            e.kind.startsWith("card.") ||
            e.kind.startsWith("mission.card"),
        )
      ) {
        throw new ReplayValidationError(
          "UNDO_BARRIER_VIOLATION",
          "Undo checkpoint is invalid because a card/deck event occurred.",
        );
      }
      if (
        countVisibleEventsForRole(curEvents, opponentRole) >
        countVisibleEventsForRole(cpEvents, opponentRole)
      ) {
        throw new ReplayValidationError(
          "UNDO_BARRIER_VIOLATION",
          "Undo checkpoint is invalid because an opponent-visible event occurred.",
        );
      }
      const cpOppViewRev = cpState.viewRevisions?.[opponentRole] ?? cpState.revision;
      const curOppViewRev = finalNormalizedState.viewRevisions?.[opponentRole] ?? finalNormalizedState.revision;
      if (curOppViewRev !== cpOppViewRev) {
        throw new ReplayValidationError(
          "UNDO_BARRIER_VIOLATION",
          "Undo checkpoint is invalid because opponent viewRevision changed.",
        );
      }
      if (
        canonicalStringify(cpState.revealGrants ?? []) !==
        canonicalStringify(finalNormalizedState.revealGrants ?? [])
      ) {
        throw new ReplayValidationError(
          "UNDO_BARRIER_VIOLATION",
          "Undo checkpoint is invalid because revealGrants changed in the intervening transaction.",
        );
      }
      if (!cpState.secretBase.revealed && finalNormalizedState.secretBase.revealed) {
        throw new ReplayValidationError(
          "UNDO_BARRIER_VIOLATION",
          "Undo checkpoint is invalid because secretBase was revealed.",
        );
      }
      if (
        canonicalStringify(cpState.lastKnownByRole ?? null) !==
        canonicalStringify(finalNormalizedState.lastKnownByRole ?? null)
      ) {
        throw new ReplayValidationError(
          "UNDO_BARRIER_VIOLATION",
          "Undo checkpoint is invalid because lastKnown snapshots changed.",
        );
      }
      if (cpState.board !== undefined && finalNormalizedState.board !== undefined) {
        for (const [uid, curUnit] of Object.entries(finalNormalizedState.board.units)) {
          if (curUnit.revealed && cpState.board.units[uid]?.revealed === false) {
            throw new ReplayValidationError(
              "UNDO_BARRIER_VIOLATION",
              `Undo checkpoint is invalid because unit "${uid}" was revealed.`,
            );
          }
        }
      }

      // 6. Independently re-execute the intervening command in isolation to verify
      //    transaction-level flags (e.g. temporary card access / hidden inspection).
      if (expected?.verifyUndoCheckpointTransition === undefined) {
        throw new ReplayValidationError(
          "UNDO_BARRIER_VIOLATION",
          "Undo checkpoint reversibility cannot be independently verified without an authoritative rules kernel.",
        );
      }
      const transitionCheck = expected.verifyUndoCheckpointTransition({
        checkpointState: deepCloneJson(cpState),
        checkpointRole: cpRole,
        checkpointViewRevision: cpViewRev,
        checkpointAuthoritativeRevision: cpAuthRev,
        interveningAction: deepCloneJson(intervening),
        importedState: deepCloneJson(finalNormalizedState),
        importedStateHash: finalActualHash,
      });
      if (!transitionCheck.ok) {
        throw new ReplayValidationError("UNDO_BARRIER_VIOLATION", transitionCheck.message);
      }

      // Construct returned undo checkpoint from validated, RNG-normalized cpState (TA-P2-7).
      undoState = {
        ...rewind,
        checkpoint: {
          role: cpRole,
          checkpointViewRevision: cpViewRev,
          checkpointAuthoritativeRevision: cpAuthRev,
          state: cpState,
        },
        blockedReason: null,
        ...(rawDiagReason !== undefined
          ? { diagnosticReason: rawDiagReason as UndoBarrierReason | null }
          : {}),
      };
    } else {
      undoState = {
        ...rewind,
        checkpoint: null,
        blockedReason: (rawReason ?? null) as UndoBarrierReason | null,
        ...(rawDiagReason !== undefined
          ? { diagnosticReason: rawDiagReason as UndoBarrierReason | null }
          : {}),
      };
    }
  }

  // Verify every lastKnownByRole snapshot has valid template-authenticated facts and disclosure basis (TA-P1-3, F2, #2).
  if (finalNormalizedState.board !== undefined && finalNormalizedState.lastKnownByRole !== undefined) {
    const lkBoard = finalNormalizedState.board;
    const lkTemplates = effectiveUnitTemplatesById;
    for (const r of ["insurgent", "hegemony"] as const) {
      for (const lkSnap of finalNormalizedState.lastKnownByRole[r]) {
        for (const [fk, fv] of Object.entries(lkSnap.disclosedFacts)) {
          const factCheck = validateLastKnownDisclosedFact(
            lkSnap.entityId,
            fk,
            fv,
            lkBoard,
            lkTemplates,
          );
          if (!factCheck.ok) {
            throw new ReplayValidationError(
              "INVALID_CONTINUATION",
              `lastKnownByRole.${r} snapshot fact "${fk}" for "${lkSnap.entityId}" failed authentication: ${factCheck.reason}.`,
            );
          }
        }

        if (lkSnap.observedSeq === 0) {
          const initCheck = validateInitialLastKnownSnapshot(lkSnap, r, lkBoard, {
            isRevisionZero: finalNormalizedState.revision === 0,
            currentTurn: finalNormalizedState.turn,
            ...(lkTemplates !== undefined ? { unitTemplatesById: lkTemplates } : {}),
            ...(finalNormalizedState.revealGrants !== undefined
              ? { revealGrants: finalNormalizedState.revealGrants }
              : {}),
            ...(effectiveKeepMobileRevealed !== undefined
              ? { keepMobileRevealed: effectiveKeepMobileRevealed }
              : {}),
            ...(effectivePossessionCountsVisible !== undefined
              ? { possessionCountsVisible: effectivePossessionCountsVisible }
              : {}),
            ...(effectiveInitialBoard !== undefined ? { initialBoard: effectiveInitialBoard } : {}),
            ...(effectiveInitialRevealGrants !== undefined
              ? { initialRevealGrants: effectiveInitialRevealGrants }
              : {}),
          });
          if (!initCheck.ok) {
            throw new ReplayValidationError(
              "INVALID_CONTINUATION",
              `lastKnownByRole.${r} snapshot at observedSeq 0 failed authentication: ${initCheck.reason}.`,
            );
          }
        } else {
          const projEvt = projectedHistory?.eventsByRole[r][lkSnap.observedSeq - 1];
          const projBeat = projectedHistory?.beatsByRole[r][lkSnap.observedSeq - 1];
          if (
            projEvt === undefined ||
            projBeat === undefined ||
            projEvt.turn !== lkSnap.observedTurn
          ) {
            throw new ReplayValidationError(
              "INVALID_CONTINUATION",
              `lastKnownByRole.${r} snapshot at observedSeq ${lkSnap.observedSeq} does not match a verified event.`,
            );
          }
          const evidence = collectStructuredEntityEvidence(projEvt, projBeat, lkSnap.entityId);
          if (!evidence.disclosed) {
            throw new ReplayValidationError(
              "INVALID_CONTINUATION",
              `lastKnownByRole.${r} snapshot for entity "${lkSnap.entityId}" lacks structured viewer disclosure at observedSeq ${lkSnap.observedSeq}.`,
            );
          }
          if (
            lkSnap.observedEnviron !== null &&
            !evidence.attributedEnvirons.has(lkSnap.observedEnviron)
          ) {
            throw new ReplayValidationError(
              "INVALID_CONTINUATION",
              `lastKnownByRole.${r} snapshot observedEnviron "${lkSnap.observedEnviron}" lacks structured attribution at observedSeq ${lkSnap.observedSeq}.`,
            );
          }
          for (const [fk, fv] of Object.entries(lkSnap.disclosedFacts)) {
            if (!DYNAMIC_LAST_KNOWN_FACT_KEYS.has(fk)) {
              continue;
            }
            const fvCanon = canonicalStringify(fv);
            const corroborated = evidence.attributedRecords.some(
              (rec) => Object.hasOwn(rec, fk) && canonicalStringify(rec[fk]) === fvCanon,
            );
            if (!corroborated) {
              throw new ReplayValidationError(
                "INVALID_CONTINUATION",
                `lastKnownByRole.${r} dynamic fact "${fk}" for "${lkSnap.entityId}" lacks unambiguous occurrence evidence at observedSeq ${lkSnap.observedSeq}.`,
              );
            }
          }
        }
      }
    }
  }

  return {
    header,
    state: finalNormalizedState,
    stateHash: finalActualHash,
    stateHashVersion: 2,
    barrierCommitments,
    undoState,
    replayPosition,
    ...(finalStateHashesByRevision !== undefined
      ? { stateHashesByRevision: finalStateHashesByRevision }
      : {}),
    ...(promptTokenState !== undefined ? { promptTokenState } : {}),
    ...(projectedHistory !== undefined ? { projectedHistory } : {}),
    ...(v2SessionState !== undefined ? { v2SessionState } : {}),
    ...(agentContinuations !== undefined ? { agentContinuations } : {}),
    ...(agentContinuation !== undefined ? { agentContinuation } : {}),
  };
}

export interface ReplayHostDriver {
  getStateSnapshot(): GameState;
  getViewRevision(role: "insurgent" | "hegemony"): number;
  getReplayHeader?(): ReplayHeader;
  getStateHash?(): string;
  replayRecordedAction(record: ReplayRecord["actions"][number]): {
    readonly ok: boolean;
    readonly error?: string;
  };
}

export type ReplayVerificationResult =
  | {
      readonly ok: true;
      readonly finalState: GameState;
      readonly stateHashesByRevision: Readonly<Record<number, string>>;
    }
  | {
      readonly ok: false;
      readonly code: string;
      readonly message: string;
      readonly failedAtRevision: number;
    };

/**
 * Deterministic command replay verifier.
 * Replays every recorded command in `replay.actions` directly through `hostDriver`
 * (without ever invoking AI agents), binding header identity/seed/config to the driver,
 * enforcing contiguous revision coverage, and verifying per-revision canonical state hashes.
 */
export function verifyReplay(
  replay: ReplayRecord,
  hostDriver: ReplayHostDriver,
  expected?: SaveValidationExpectations,
): ReplayVerificationResult {
  if (!isPlainRecord(replay) || !Array.isArray(replay.actions)) {
    return {
      ok: false,
      code: "INVALID_REPLAY",
      message: "Replay record must be an object with an actions array.",
      failedAtRevision: 0,
    };
  }

  try {
    validateReplayHeader(replay.header, expected);
  } catch (err) {
    const code = err instanceof ReplayValidationError ? err.code : "INVALID_HEADER";
    return {
      ok: false,
      code,
      message: err instanceof Error ? err.message : "Invalid replay header.",
      failedAtRevision: 0,
    };
  }

  const initialState = hostDriver.getStateSnapshot();
  if (!Number.isSafeInteger(initialState.revision) || initialState.revision < 0) {
    return {
      ok: false,
      code: "INVALID_REVISION",
      message: "Replay driver initial revision must be a non-negative safe integer.",
      failedAtRevision: 0,
    };
  }

  // Bind replay header (campaign, scenario, seed, fingerprints, rules/config) to the replay driver (R1-P2-10, RC1-P2-6).
  if (initialState.campaignId !== replay.header.campaignId) {
    return {
      ok: false,
      code: "CAMPAIGN_ID_MISMATCH",
      message: `Replay header campaignId "${replay.header.campaignId}" does not match driver "${initialState.campaignId}".`,
      failedAtRevision: initialState.revision,
    };
  }
  if (initialState.scenarioId !== replay.header.scenarioId) {
    return {
      ok: false,
      code: "SCENARIO_ID_MISMATCH",
      message: `Replay header scenarioId "${replay.header.scenarioId}" does not match driver "${initialState.scenarioId}".`,
      failedAtRevision: initialState.revision,
    };
  }
  if (
    initialState.rng.seed !== replay.header.rng.seed ||
    initialState.rng.algorithm !== replay.header.rng.algorithm ||
    initialState.rng.initializationVersion !== replay.header.rng.initializationVersion
  ) {
    return {
      ok: false,
      code: "RNG_SEED_MISMATCH",
      message: "Replay header RNG protocol or seed does not match driver initial RNG state.",
      failedAtRevision: initialState.revision,
    };
  }
  if (
    initialState.rulesFingerprint !== undefined &&
    initialState.rulesFingerprint !== replay.header.rulesFingerprint
  ) {
    return {
      ok: false,
      code: "RULES_FINGERPRINT_MISMATCH",
      message: "Replay header rulesFingerprint does not match driver initial state.",
      failedAtRevision: initialState.revision,
    };
  }
  if (
    initialState.campaignFingerprint !== undefined &&
    initialState.campaignFingerprint !== replay.header.campaignFingerprint
  ) {
    return {
      ok: false,
      code: "CAMPAIGN_FINGERPRINT_MISMATCH",
      message: "Replay header campaignFingerprint does not match driver initial state.",
      failedAtRevision: initialState.revision,
    };
  }
  if (hostDriver.getReplayHeader !== undefined) {
    let driverHeader: ReplayHeader;
    try {
      driverHeader = hostDriver.getReplayHeader();
      validateReplayHeader(driverHeader);
    } catch (err) {
      return {
        ok: false,
        code: "REPLAY_HEADER_DRIVER_MISMATCH",
        message:
          err instanceof Error
            ? `Replay driver header is invalid: ${err.message}`
            : "Replay driver header is invalid.",
        failedAtRevision: initialState.revision,
      };
    }
    if (
      driverHeader.rulesVersion !== replay.header.rulesVersion ||
      driverHeader.rulesFingerprint !== replay.header.rulesFingerprint ||
      driverHeader.campaignVersion !== replay.header.campaignVersion ||
      driverHeader.campaignFingerprint !== replay.header.campaignFingerprint ||
      driverHeader.stateSchemaVersion !== replay.header.stateSchemaVersion ||
      driverHeader.commandSchemaVersion !== replay.header.commandSchemaVersion ||
      canonicalStringify(driverHeader.setup) !== canonicalStringify(replay.header.setup)
    ) {
      return {
        ok: false,
        code: "REPLAY_HEADER_DRIVER_MISMATCH",
        message: "Replay header metadata/config does not match the target replay driver.",
        failedAtRevision: initialState.revision,
      };
    }
  } else {
    // Even when a driver omits getReplayHeader(), enforce strict binding for rulesVersion and setup.
    const setupKeys = Object.keys(replay.header.setup);
    if (expected?.rulesVersion === undefined && replay.header.rulesVersion !== "0.1.0") {
      return {
        ok: false,
        code: "REPLAY_HEADER_DRIVER_MISMATCH",
        message: `Replay header rulesVersion "${replay.header.rulesVersion}" cannot be verified without driver getReplayHeader() or explicit expectations.`,
        failedAtRevision: initialState.revision,
      };
    }
    if (setupKeys.length > 0) {
      return {
        ok: false,
        code: "REPLAY_HEADER_DRIVER_MISMATCH",
        message:
          "Replay header contains non-empty setup configuration that cannot be verified without driver getReplayHeader().",
        failedAtRevision: initialState.revision,
      };
    }
  }

  // Validate replay.stateHashesByRevision shape up-front so non-plain/null values return typed errors (C-P2-6).
  if (replay.stateHashesByRevision !== undefined) {
    if (!isPlainRecord(replay.stateHashesByRevision)) {
      return {
        ok: false,
        code: "INVALID_STATE_HASH_HISTORY",
        message: "replay.stateHashesByRevision must be a plain object.",
        failedAtRevision: initialState.revision,
      };
    }
    for (const [revKey, hashVal] of Object.entries(replay.stateHashesByRevision)) {
      const revNum = Number(revKey);
      if (!/^(?:0|[1-9][0-9]*)$/.test(revKey) || !Number.isSafeInteger(revNum)) {
        return {
          ok: false,
          code: "INVALID_STATE_HASH_HISTORY",
          message: `stateHashesByRevision contains invalid or unsafe revision key "${revKey}".`,
          failedAtRevision: initialState.revision,
        };
      }
      if (typeof hashVal !== "string" || !SHA256_HEX_RE.test(hashVal)) {
        return {
          ok: false,
          code: "INVALID_STATE_HASH_HISTORY",
          message: `stateHashesByRevision contains invalid hash for revision "${revKey}".`,
          failedAtRevision: revNum,
        };
      }
    }
  }

  const hashes: Record<number, string> = {};
  const initialHash = hostDriver.getStateHash?.() ?? computeStateHash(initialState);
  hashes[initialState.revision] = initialHash;

  const expectedInitialHash = replay.stateHashesByRevision?.[initialState.revision];
  if (expectedInitialHash !== undefined && expectedInitialHash !== initialHash) {
    return {
      ok: false,
      code: "STATE_HASH_MISMATCH",
      message: `Initial state hash mismatch at revision ${initialState.revision}.`,
      failedAtRevision: initialState.revision,
    };
  }

  const requirePhase1Records = initialState.board !== undefined;
  let expectedRevision = initialState.revision;
  for (const record of replay.actions) {
    const recCheck = validateRecordedAction(record, {
      expectedRevision: expectedRevision + 1,
      requirePhase1: requirePhase1Records,
    });
    if (!recCheck.ok) {
      return {
        ok: false,
        code: recCheck.code,
        message: recCheck.message,
        failedAtRevision: expectedRevision + 1,
      };
    }

    const preState = hostDriver.getStateSnapshot();
    const isUndoRecord = isRestoration(record.action.type);
    if (!isUndoRecord) {
      if (record.turn !== preState.turn || record.phase !== preState.phase) {
        return {
          ok: false,
          code: "REPLAY_METADATA_MISMATCH",
          message: `Recorded turn/phase (${String(record.turn)}/${String(record.phase)}) does not match live state (${preState.turn}/${preState.phase}) at revision ${record.revision}.`,
          failedAtRevision: record.revision,
        };
      }
    }

    const step = hostDriver.replayRecordedAction(record);
    if (!step.ok) {
      return {
        ok: false,
        code: "REPLAY_COMMAND_FAILED",
        message: step.error ?? `Replay failed at revision ${record.revision}.`,
        failedAtRevision: record.revision,
      };
    }

    const currentState = hostDriver.getStateSnapshot();
    if (currentState.revision !== record.revision) {
      return {
        ok: false,
        code: "REPLAY_REVISION_MISMATCH",
        message: `Driver advanced to revision ${currentState.revision}, expected ${record.revision}.`,
        failedAtRevision: record.revision,
      };
    }
    if (isUndoRecord && (record.turn !== currentState.turn || record.phase !== currentState.phase ||
        (record.action.type === "system.phaseRewind" &&
          (record.action.data?.["targetTurn"] !== currentState.turn ||
           record.action.data?.["targetPhase"] !== currentState.phase)))) {
      return {
        ok: false,
        code: "REPLAY_METADATA_MISMATCH",
        message: `Recorded undo turn/phase (${String(record.turn)}/${String(record.phase)}) does not match restored state (${currentState.turn}/${currentState.phase}) at revision ${record.revision}.`,
        failedAtRevision: record.revision,
      };
    }
    expectedRevision = currentState.revision;

    const currentHash = hostDriver.getStateHash?.() ?? computeStateHash(currentState);
    hashes[currentState.revision] = currentHash;

    const expectedHash = replay.stateHashesByRevision?.[currentState.revision];
    if (expectedHash !== undefined && expectedHash !== currentHash) {
      return {
        ok: false,
        code: "STATE_HASH_MISMATCH",
        message: `State hash mismatch at revision ${currentState.revision}.`,
        failedAtRevision: currentState.revision,
      };
    }
  }

  // Require contiguous revision coverage through the expected terminal revision when hashes are provided (R1-P2-10, P2-8).
  if (replay.stateHashesByRevision !== undefined) {
    const declaredRevs: number[] = [];
    for (const revKey of Object.keys(replay.stateHashesByRevision)) {
      const revNum = Number(revKey);
      if (!/^(?:0|[1-9][0-9]*)$/.test(revKey) || !Number.isSafeInteger(revNum)) {
        return {
          ok: false,
          code: "INVALID_STATE_HASH_HISTORY",
          message: `stateHashesByRevision contains invalid or unsafe revision key "${revKey}".`,
          failedAtRevision: expectedRevision,
        };
      }
      declaredRevs.push(revNum);
    }
    const maxDeclaredRev = declaredRevs.reduce((max, n) => Math.max(max, n), initialState.revision);
    if (maxDeclaredRev > expectedRevision) {
      return {
        ok: false,
        code: "REPLAY_INCOMPLETE_COVERAGE",
        message: `Replay actions ended at revision ${expectedRevision}, but stateHashesByRevision expects coverage through revision ${maxDeclaredRev}.`,
        failedAtRevision: expectedRevision,
      };
    }
    const stepCount = replay.actions.length;
    for (let offset = 0; offset <= stepCount; offset += 1) {
      const rev = initialState.revision + offset;
      if (replay.stateHashesByRevision[rev] === undefined) {
        return {
          ok: false,
          code: "REPLAY_INCOMPLETE_COVERAGE",
          message: `stateHashesByRevision is missing required contiguous hash at revision ${rev}.`,
          failedAtRevision: rev,
        };
      }
    }
  }

  return {
    ok: true,
    finalState: hostDriver.getStateSnapshot(),
    stateHashesByRevision: hashes,
  };
}
