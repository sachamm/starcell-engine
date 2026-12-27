import { canonicalStringify, deepCloneJson } from "./canonical.js";
import type { OpaqueSaveBlob } from "./client.js";
import type { EventLogEntry } from "./events.js";
import type { GameOutcome } from "./frames.js";
import type { PromptId, Role } from "./ids.js";
import { checkStateInvariants, type InvariantCheckOptions } from "./invariants.js";
import type { ObservationEvent, ObservedStateV2 } from "./observation.js";
import type { PresentationBeat } from "./presentation.js";
import type {
  AgentContinuationState,
  ReplayHeader,
  ReplayRecord,
} from "./replay-types.js";
import { restoreRng, RNG_ALGORITHM, RNG_INITIALIZATION_VERSION } from "./rng.js";
import type { BarrierCommitments } from "./scheduler/types.js";
import type { GameState } from "./state.js";
import type { UndoBarrierReason } from "./undo.js";
import type { SerializedUndoState } from "./undo-runtime.js";

const VALID_ROLES: ReadonlySet<string> = new Set(["insurgent", "hegemony"]);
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
]);
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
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

export class ReplayValidationError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "ReplayValidationError";
    this.code = code;
  }
}

export const CURRENT_PROJECTION_POLICY_VERSION = 2 as const;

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

function validateHeader(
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
  if (rngRec["algorithm"] !== RNG_ALGORITHM) {
    throw new ReplayValidationError("RNG_ALGORITHM_MISMATCH", "Unsupported RNG algorithm in header.");
  }
  if (rngRec["initializationVersion"] !== RNG_INITIALIZATION_VERSION) {
    throw new ReplayValidationError(
      "RNG_VERSION_MISMATCH",
      "Unsupported RNG initializationVersion in header.",
    );
  }
  if (typeof rngRec["seed"] !== "string" || rngRec["seed"].length !== 32) {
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
  const header = validateHeader(snap["header"], expected);

  const rawState = snap["state"];
  if (rawState === null || typeof rawState !== "object" || Array.isArray(rawState)) {
    throw new ReplayValidationError("INVALID_STATE", "Save snapshot missing state.");
  }
  const state = deepCloneJson(rawState as GameState);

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

  // Validate RNG protocol and seed parity with header.
  let restoredRng;
  try {
    restoredRng = restoreRng(state.rng);
  } catch (err) {
    throw new ReplayValidationError(
      "INVALID_RNG_STATE",
      err instanceof Error ? err.message : "Invalid RNG state in snapshot.",
    );
  }
  if (restoredRng.seed !== header.rng.seed) {
    throw new ReplayValidationError("RNG_SEED_MISMATCH", "State RNG seed does not match header.");
  }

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
  const inv = checkStateInvariants(state, expected?.invariants);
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

  // Verify semantic state hash (including pending simultaneous commitments, with legacy v1 fallback).
  const declaredHash = snap["stateHash"];
  if (typeof declaredHash !== "string" || !SHA256_HEX_RE.test(declaredHash)) {
    throw new ReplayValidationError("INVALID_STATE_HASH", "Save snapshot missing valid stateHash.");
  }
  const actualHash = computeStateHash(state, { barrierCommitments });
  const hashVersion = snap["stateHashVersion"];
  if (hashVersion !== undefined && hashVersion !== 1 && hashVersion !== 2) {
    throw new ReplayValidationError(
      "UNSUPPORTED_STATE_HASH_VERSION",
      `Unsupported save snapshot stateHashVersion: ${String(hashVersion)}.`,
    );
  }
  let legacyHashMatches = false;
  if ((hashVersion === undefined || hashVersion === 1) && actualHash !== declaredHash) {
    if (barrierCommitments !== null && computeStateHash(state) === declaredHash) {
      legacyHashMatches = true;
    } else if (agentContinuation !== undefined) {
      const { actionLog: _a, ...withoutLog } = state;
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

  // Validate replayPosition & actionLog completeness (R1-P1-4, RC1-P2-7).
  const isCurrentVersionSave = hashVersion === 2;
  if (isCurrentVersionSave) {
    if (
      typeof snap["replayPosition"] !== "number" ||
      !Number.isSafeInteger(snap["replayPosition"]) ||
      snap["replayPosition"] !== state.actionLog.length
    ) {
      throw new ReplayValidationError(
        "REPLAY_POSITION_MISMATCH",
        `Save snapshot replayPosition (${String(snap["replayPosition"])}) does not match actionLog length (${state.actionLog.length}).`,
      );
    }
    if (state.actionLog.length !== state.revision) {
      throw new ReplayValidationError(
        "REPLAY_POSITION_MISMATCH",
        `Current-version save actionLog length (${state.actionLog.length}) must match state.revision (${state.revision}).`,
      );
    }
    for (let i = 0; i < state.actionLog.length; i += 1) {
      const rec = state.actionLog[i];
      if (!isPlainRecord(rec) || rec["revision"] !== i + 1) {
        throw new ReplayValidationError(
          "REPLAY_POSITION_MISMATCH",
          `Current-version save actionLog has non-contiguous revision at index ${i}.`,
        );
      }
    }
  } else if (snap["replayPosition"] !== undefined) {
    if (
      typeof snap["replayPosition"] !== "number" ||
      !Number.isSafeInteger(snap["replayPosition"]) ||
      snap["replayPosition"] !== state.actionLog.length
    ) {
      throw new ReplayValidationError(
        "REPLAY_POSITION_MISMATCH",
        `Save snapshot replayPosition (${String(snap["replayPosition"])}) does not match actionLog length (${state.actionLog.length}).`,
      );
    }
  }
  const replayPosition = state.actionLog.length;

  // Validate persisted stateHashesByRevision history BEFORE undo checkpoint lineage check.
  let stateHashesByRevision: Readonly<Record<number, string>> | undefined;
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
        revNum > state.revision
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
    if (validatedHistory[state.revision] !== undefined) {
      if (validatedHistory[state.revision] === actualHash) {
        // Already current v2 hash
      } else if (legacyHashMatches && validatedHistory[state.revision] === declaredHash) {
        // Normalize migrated legacy current-revision hash so re-serialization stays consistent.
        validatedHistory[state.revision] = actualHash;
      } else {
        throw new ReplayValidationError(
          "STATE_HASH_MISMATCH",
          "stateHashesByRevision entry for current revision does not match stateHash.",
        );
      }
    }
    stateHashesByRevision = validatedHistory;
  }

  // On current-version saves, require complete contiguous stateHashesByRevision for 0..state.revision (RC1-P2-7).
  if (isCurrentVersionSave) {
    if (stateHashesByRevision === undefined) {
      throw new ReplayValidationError(
        "INVALID_STATE_HASH_HISTORY",
        "Current-version save snapshot must include stateHashesByRevision.",
      );
    }
    for (let rev = 0; rev <= state.revision; rev += 1) {
      if (stateHashesByRevision[rev] === undefined) {
        throw new ReplayValidationError(
          "INVALID_STATE_HASH_HISTORY",
          `Current-version save stateHashesByRevision is missing required revision ${rev}.`,
        );
      }
    }
  }

  // Validate undoState checkpoint lineage, viewRevision, action history, and historical hash (R1-P1-4, P2-6).
  let undoState: SerializedUndoState | null = null;
  if (snap["undoState"] !== undefined && snap["undoState"] !== null) {
    const rawUndo = snap["undoState"];
    if (!isPlainRecord(rawUndo)) {
      throw new ReplayValidationError("INVALID_UNDO_STATE", "Save snapshot undoState must be an object.");
    }
    const rawReason = rawUndo["blockedReason"];
    if (
      rawReason !== null &&
      rawReason !== undefined &&
      (typeof rawReason !== "string" || !VALID_UNDO_REASONS.has(rawReason as UndoBarrierReason))
    ) {
      throw new ReplayValidationError("INVALID_UNDO_STATE", "Invalid undoState.blockedReason.");
    }
    const rawCp = rawUndo["checkpoint"];
    if (rawCp !== null && rawCp !== undefined) {
      if (
        !isPlainRecord(rawCp) ||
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
      const cpAuthRev = rawCp["checkpointAuthoritativeRevision"] as number;
      const cpViewRev = rawCp["checkpointViewRevision"] as number;
      const cpState = deepCloneJson(rawCp["state"] as unknown as GameState);
      if (cpAuthRev >= state.revision || cpState.revision !== cpAuthRev) {
        throw new ReplayValidationError(
          "UNDO_LINEAGE_MISMATCH",
          "Undo checkpoint authoritative revision is inconsistent with snapshot revision.",
        );
      }
      const cpOwnViewRev = cpState.viewRevisions?.[cpRole] ?? cpState.revision;
      const currentSeatViewRev = state.viewRevisions?.[cpRole] ?? state.revision;
      if (cpViewRev !== cpOwnViewRev || cpViewRev > currentSeatViewRev) {
        throw new ReplayValidationError(
          "UNDO_LINEAGE_MISMATCH",
          "Undo checkpoint viewRevision is inconsistent with checkpoint or current seat viewRevision.",
        );
      }
      if (
        cpState.campaignId !== header.campaignId ||
        cpState.scenarioId !== header.scenarioId ||
        cpState.turn > state.turn
      ) {
        throw new ReplayValidationError(
          "UNDO_LINEAGE_MISMATCH",
          "Undo checkpoint identity or turn is inconsistent with snapshot state.",
        );
      }
      let cpRng;
      try {
        cpRng = restoreRng(cpState.rng);
      } catch {
        throw new ReplayValidationError("UNDO_LINEAGE_MISMATCH", "Undo checkpoint has invalid RNG state.");
      }
      if (cpRng.seed !== header.rng.seed) {
        throw new ReplayValidationError(
          "UNDO_LINEAGE_MISMATCH",
          "Undo checkpoint RNG seed does not match header.",
        );
      }
      const cpInv = checkStateInvariants(cpState, expected?.invariants);
      if (!cpInv.ok) {
        throw new ReplayValidationError(
          "UNDO_LINEAGE_MISMATCH",
          `Undo checkpoint failed invariants: ${cpInv.violations.map((v) => v.code).join(", ")}.`,
        );
      }
      // Verify action-history prefix lineage
      if (cpState.actionLog.length > state.actionLog.length) {
        throw new ReplayValidationError(
          "UNDO_LINEAGE_MISMATCH",
          "Undo checkpoint actionLog is longer than current snapshot actionLog.",
        );
      }
      for (let i = 0; i < cpState.actionLog.length; i += 1) {
        if (canonicalStringify(cpState.actionLog[i]) !== canonicalStringify(state.actionLog[i])) {
          throw new ReplayValidationError(
            "UNDO_LINEAGE_MISMATCH",
            "Undo checkpoint actionLog diverges from snapshot action history.",
          );
        }
      }
      // Require mandatory historical state hash entries for revision 0 and every undo checkpoint (RC1-P1-3).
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
    undoState = deepCloneJson(rawUndo as unknown as SerializedUndoState);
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

  // Validate persisted projectedHistory (immutable per-role events & beats materialized at occurrence).
  // Current-version (v2) saves MUST provide valid projectedHistory matching authoritative events 1:1
  // so historical events are never reconstructed against later-revealed visibility.
  let projectedHistory: ProjectedRoleHistorySnapshot | undefined;
  const authoritativeEvents = state.events ?? [];
  if (isCurrentVersionSave && snap["projectedHistory"] === undefined) {
    throw new ReplayValidationError(
      "INVALID_CONTINUATION",
      "Current-version save snapshot is missing required projectedHistory.",
    );
  }
  if (snap["projectedHistory"] !== undefined) {
    const rawPh = snap["projectedHistory"];
    if (
      !isPlainRecord(rawPh) ||
      rawPh["projectionVersion"] !== CURRENT_PROJECTION_POLICY_VERSION ||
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

    for (const r of ["insurgent", "hegemony"] as const) {
      const expectedVisible = authoritativeEvents.filter(
        (evt) => evt.visibility === "public" || evt.visibility === r,
      );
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
          typeof beat["beatId"] !== "string" ||
          beat["seq"] !== localSeq ||
          beat["kind"] !== authEvt.kind ||
          beat["actorRole"] !== authEvt.actorRole ||
          typeof beat["summary"] !== "string" ||
          (beat["procedureRoot"] !== null && typeof beat["procedureRoot"] !== "string") ||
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
            !Array.isArray(patch["entityIds"]) ||
            !(patch["entityIds"] as unknown[]).every((id) => typeof id === "string") ||
            !isPlainRecord(patch["detail"])
          ) {
            throw new ReplayValidationError(
              "INVALID_CONTINUATION",
              `projectedHistory.beatsByRole.${r}[${i}] contains malformed patch.`,
            );
          }
        }
      }
    }
    projectedHistory = deepCloneJson(rawPh as unknown as ProjectedRoleHistorySnapshot);
  } else if (authoritativeEvents.length === 0) {
    // Legacy save with zero events migrates cleanly to v2 with an explicit empty projectedHistory.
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

  return {
    header,
    state: {
      ...state,
      rng: restoredRng,
    },
    stateHash: actualHash,
    stateHashVersion: 2,
    barrierCommitments,
    undoState,
    replayPosition,
    ...(stateHashesByRevision !== undefined ? { stateHashesByRevision } : {}),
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
    validateHeader(replay.header, expected);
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
      validateHeader(driverHeader);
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

  let expectedRevision = initialState.revision;
  for (const record of replay.actions) {
    const rawRecord: unknown = record;
    if (
      !isPlainRecord(rawRecord) ||
      !isPlainRecord(rawRecord["action"]) ||
      typeof rawRecord["action"]["type"] !== "string" ||
      rawRecord["action"]["type"].length === 0
    ) {
      return {
        ok: false,
        code: "INVALID_ACTION",
        message: `Malformed replay command record at revision ${expectedRevision + 1}.`,
        failedAtRevision: expectedRevision + 1,
      };
    }
    if (
      !Number.isInteger(record.revision) ||
      record.revision !== expectedRevision + 1
    ) {
      return {
        ok: false,
        code: "REPLAY_REVISION_GAP",
        message: `Expected contiguous revision ${expectedRevision + 1}, got ${String(record.revision)}.`,
        failedAtRevision: expectedRevision + 1,
      };
    }

    const preState = hostDriver.getStateSnapshot();
    const isUndoRecord = record.action.type === "system.undo";
    if (!isUndoRecord) {
      if (record.turn !== preState.turn || record.phase !== preState.phase) {
        return {
          ok: false,
          code: "REPLAY_METADATA_MISMATCH",
          message: `Recorded turn/phase (${String(record.turn)}/${String(record.phase)}) does not match live state (${preState.turn}/${preState.phase}) at revision ${record.revision}.`,
          failedAtRevision: record.revision,
        };
      }
      if (
        record.gameAction !== undefined &&
        record.gameAction !== null &&
        typeof record.gameAction === "object" &&
        record.action.type !== record.gameAction.kind
      ) {
        return {
          ok: false,
          code: "REPLAY_ACTION_TYPE_MISMATCH",
          message: `Recorded action.type "${record.action.type}" does not match gameAction.kind "${String(record.gameAction.kind)}" at revision ${record.revision}.`,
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
    if (isUndoRecord && (record.turn !== currentState.turn || record.phase !== currentState.phase)) {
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
