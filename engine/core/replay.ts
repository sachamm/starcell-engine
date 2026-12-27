import { canonicalStringify, deepCloneJson } from "./canonical.js";
import type { OpaqueSaveBlob } from "./client.js";
import { checkStateInvariants, type InvariantCheckOptions } from "./invariants.js";
import type {
  AgentContinuationState,
  ReplayHeader,
  ReplayRecord,
} from "./replay-types.js";
import { restoreRng, RNG_ALGORITHM, RNG_INITIALIZATION_VERSION } from "./rng.js";
import type { BarrierCommitments } from "./scheduler/types.js";
import type { GameState } from "./state.js";
import type { SerializedUndoState } from "./undo-runtime.js";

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

/**
 * Computes the semantic state hash of authoritative `GameState`.
 * Excludes embedded replay history (`actionLog`) and any self-referential hash field.
 */
export function computeStateHash(state: GameState): string {
  const { actionLog: _actionLog, ...withoutReplayHistory } = state;
  return computeCanonicalHash(withoutReplayHistory);
}

export class ReplayValidationError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "ReplayValidationError";
    this.code = code;
  }
}

export interface AuthoritativeSaveSnapshot {
  readonly header: ReplayHeader;
  readonly state: GameState;
  readonly stateHash: string;
  readonly barrierCommitments: BarrierCommitments | null;
  readonly undoState: SerializedUndoState | null;
  readonly replayPosition: number;
  readonly agentContinuations?: readonly AgentContinuationState[];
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
  if (rawState === null || typeof rawState !== "object") {
    throw new ReplayValidationError("INVALID_STATE", "Save snapshot missing state.");
  }
  const state = deepCloneJson(rawState as GameState);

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

  // Verify semantic state hash.
  const declaredHash = snap["stateHash"];
  if (typeof declaredHash !== "string" || declaredHash.length !== 64) {
    throw new ReplayValidationError("INVALID_STATE_HASH", "Save snapshot missing stateHash.");
  }
  const actualHash = computeStateHash(state);
  if (actualHash !== declaredHash) {
    throw new ReplayValidationError(
      "STATE_HASH_MISMATCH",
      "Deserialized state hash does not match recorded stateHash.",
    );
  }

  // Validate continuation identity: barrierCommitments must match active simultaneous window if present.
  const barrierCommitments = (snap["barrierCommitments"] ?? null) as BarrierCommitments | null;
  if (barrierCommitments !== null) {
    if (
      state.activeDecisionWindow?.mode !== "simultaneous" ||
      state.activeDecisionWindow.barrierId !== barrierCommitments.barrierId
    ) {
      throw new ReplayValidationError(
        "CONTINUATION_IDENTITY_MISMATCH",
        "Persisted barrierCommitments do not match active simultaneous DecisionWindow.",
      );
    }
  }

  // Validate committed-boundary conservation and frame/prompt invariants.
  const inv = checkStateInvariants(state, expected?.invariants);
  if (!inv.ok) {
    throw new ReplayValidationError(
      "INVARIANT_VIOLATION",
      `Save snapshot failed invariant checks: ${inv.violations.map((v) => v.code).join(", ")}.`,
    );
  }

  const replayPosition =
    typeof snap["replayPosition"] === "number" && Number.isInteger(snap["replayPosition"])
      ? snap["replayPosition"]
      : state.actionLog.length;

  const undoState = (snap["undoState"] ?? null) as SerializedUndoState | null;
  const agentContinuations = snap["agentContinuations"] as
    | readonly AgentContinuationState[]
    | undefined;

  return {
    header,
    state: {
      ...state,
      rng: restoredRng,
    },
    stateHash: actualHash,
    barrierCommitments,
    undoState,
    replayPosition,
    ...(agentContinuations !== undefined
      ? { agentContinuations: deepCloneJson(agentContinuations) }
      : {}),
  };
}

export interface ReplayHostDriver {
  getStateSnapshot(): GameState;
  getViewRevision(role: "insurgent" | "hegemony"): number;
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
 * (without ever invoking AI agents), validating header compatibility and per-revision
 * canonical state hashes.
 */
export function verifyReplay(
  replay: ReplayRecord,
  hostDriver: ReplayHostDriver,
  expected?: SaveValidationExpectations,
): ReplayVerificationResult {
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

  const hashes: Record<number, string> = {};
  const initialState = hostDriver.getStateSnapshot();
  const initialHash = computeStateHash(initialState);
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

  for (const record of replay.actions) {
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
    const currentHash = computeStateHash(currentState);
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

  return {
    ok: true,
    finalState: hostDriver.getStateSnapshot(),
    stateHashesByRevision: hashes,
  };
}
