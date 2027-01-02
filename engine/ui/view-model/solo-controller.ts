import type { SaveSlotMetadata } from "./save-slots.js";
import type { PlayerSession, ConcedeResult } from "../../core/session.js";
import type { ViewUpdate } from "../../core/client.js";
import type { ObservationBatch } from "../../core/observation.js";
import { deepCloneJson, canonicalStringify } from "../../core/canonical.js";
import type {
  GameAction,
  ObservedState,
  OpaqueSaveBlob,
  PublicCatalog,
  Role,
  SeatClient,
  SessionStorageClient,
  VisiblePrompt,
} from "../../core/client.js";
import type { LegalActionSet } from "../../rules/legal/types.js";
import type { RulesQuerySet } from "../../rules/queries/types.js";
import {
  decodeTrustedSoloSaveEnvelope,
  encodeTrustedSoloSaveEnvelope,
  findLegalPassAction,
  type AiContinuationEnvelope,
} from "./live-decision.js";

/**
 * Pure, dependency-injected Solo AI turn-driver and trusted local persistence helpers.
 * Zero DOM, Preact, Node, or host-module imports (compiles under `tsconfig.sim.json`).
 */

export interface SoloStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export type SoloPersistenceResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code:
        | "QUOTA_EXCEEDED"
        | "STORAGE_UNAVAILABLE"
        | "NOT_FOUND"
        | "CORRUPT"
        | "INCOMPATIBLE_RULESET_VERSION"
        | "CAMPAIGN_VERSION_MISMATCH"
        | "CAMPAIGN_FINGERPRINT_MISMATCH"
        | "IMPORT_FAILED";
      readonly message: string;
      readonly offerExport: boolean;
    };

export interface SoloLocalPersistenceClient {
  captureSlotSnapshot?(metadata: SaveSlotMetadata): Promise<{ metadata: SaveSlotMetadata; payload: string }>;
  saveToLocalSlot(slotKey: string, storage?: SoloStorageLike): Promise<SoloPersistenceResult>;
  loadFromLocalSlot(slotKey: string, storage?: SoloStorageLike): Promise<SoloPersistenceResult>;
  exportOpaqueDownloadPayload(): Promise<
    { readonly ok: true; readonly payload: string } | { readonly ok: false; readonly message: string }
  >;
  importOpaqueDownloadPayload(raw: string): Promise<SoloPersistenceResult>;
}

export interface SoloAiTurnStatus {
  readonly state: "idle" | "running" | "failed";
  readonly message: string | null;
  readonly failures: number;
}

export interface SoloAiDecisionInput {
  readonly observed: ObservedState;
  readonly prompt: VisiblePrompt;
  readonly legal: LegalActionSet;
  readonly catalog: PublicCatalog;
  readonly queries: RulesQuerySet;
}

export interface SoloAiAgentLike {
  readonly id: string;
  readonly role: Role;
  readonly policyVersion?: string;
  selectDecision(input: SoloAiDecisionInput): GameAction;
  exportState?(): unknown;
  importState?(state: unknown): void;
  snapshotMemory?(): unknown;
  restoreMemory?(snapshot: unknown): void;
}

export interface SoloAgentContinuationBridge {
  get(): Readonly<Record<string, unknown>> | undefined;
  set(continuation: Readonly<Record<string, unknown>> | undefined): void;
}

export interface SoloAgentSeedBridge {
  get(): string | undefined;
  set(seed: string | undefined): void;
}

export interface SoloTimerScheduler {
  schedule(callback: () => void, delayMs: number): unknown;
  cancel(handle: unknown): void;
}

export interface SoloAiDriverOptions {
  readonly aiRole: Role;
  readonly aiClient: SeatClient<Role>;
  readonly aiAgent: SoloAiAgentLike;
  readonly legalFor: (view: ObservedState, prompt: VisiblePrompt, catalog: PublicCatalog) => LegalActionSet;
  readonly queries: RulesQuerySet;
  readonly scheduler: SoloTimerScheduler;
  readonly baseStepDelayMs?: number;
  readonly workerPort?: AiWorkerPort;
  readonly publication?: PublicationBarrier;
  readonly reservedFallbackBudgetMs?: number;
  readonly segmentMs?: number;
  readonly maxStepsPerBurst?: number;
  readonly maxConsecutiveFailures?: number;
  readonly maxStaleRevisionsPerBurst?: number;
  readonly onActionCommitted?: (entry: { readonly promptId: string; readonly action: GameAction }) => void;
}

export interface SoloAiDriver {
  scheduleAiStep(): void;
  resetRetryBudget(): void;
  retryAiTurn(): void;
  onStatusChange(listener: (status: SoloAiTurnStatus) => void): () => void;
  getStatus(): SoloAiTurnStatus;
  dispose(): void;
}

const DEFAULT_BASE_STEP_DELAY_MS = 16;
const DEFAULT_MAX_STEPS_PER_BURST = 32;
const DEFAULT_MAX_CONSECUTIVE_FAILURES = 3;
const DEFAULT_MAX_STALE_REVISIONS = 4;
const SOLO_BLOB_PREFIX = "solo_v1:";

/**
 * Generates an independent 128-bit lowercase hex agentSeed from a caller-provided
 * CSPRNG byte filler (e.g. browser `crypto.getRandomValues`), strictly decoupled
 * from `matchSeed` (ADR 0004 D3 / V9).
 */
export function createIndependentAgentSeed(fillRandomBytes: (bytes: Uint8Array) => Uint8Array): string {
  const bytes = new Uint8Array(16);
  fillRandomBytes(bytes);
  let hex = "";
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i]!.toString(16).padStart(2, "0");
  }
  return hex;
}

export function exportAiContinuationEnvelope(
  agent: SoloAiAgentLike,
  agentSeed?: string,
): AiContinuationEnvelope | undefined {
  const seedField = typeof agentSeed === "string" && agentSeed.length > 0 ? { agentSeed } : {};
  if (typeof agent.exportState === "function") {
    return {
      format: "exportState",
      agentId: agent.id,
      policyVersion: agent.policyVersion ?? "v1",
      ...seedField,
      state: agent.exportState(),
    };
  }
  if (typeof agent.snapshotMemory === "function") {
    return {
      format: "snapshotMemory",
      agentId: agent.id,
      policyVersion: agent.policyVersion ?? "v1",
      ...seedField,
      state: agent.snapshotMemory(),
    };
  }
  return undefined;
}

export function validateAiContinuationCompatibility(
  agent: SoloAiAgentLike,
  envelope: AiContinuationEnvelope | undefined,
): string | null {
  if (envelope === undefined) {
    return null;
  }
  if (
    envelope === null ||
    typeof envelope !== "object" ||
    Array.isArray(envelope) ||
    (envelope.format !== "exportState" && envelope.format !== "snapshotMemory") ||
    typeof envelope.agentId !== "string" ||
    envelope.agentId.length === 0 ||
    typeof envelope.policyVersion !== "string" ||
    envelope.policyVersion.length === 0 ||
    !("state" in envelope) ||
    envelope.state === undefined ||
    envelope.state === null ||
    typeof envelope.state !== "object"
  ) {
    return "Invalid AI continuation envelope.";
  }
  if (envelope.agentId !== agent.id) {
    return "AI continuation agent identity does not match this session.";
  }
  if (agent.policyVersion !== undefined && envelope.policyVersion !== agent.policyVersion) {
    return "AI continuation policy version does not match this session.";
  }
  const hasImport = typeof agent.importState === "function";
  const hasRestore = typeof agent.restoreMemory === "function";
  if (
    (envelope.format === "exportState" && !hasImport && !hasRestore) ||
    (envelope.format === "snapshotMemory" && !hasRestore && !hasImport)
  ) {
    return "AI agent does not support restoring this continuation format.";
  }
  return null;
}

export function restoreAiContinuationEnvelope(
  agent: SoloAiAgentLike,
  envelope: AiContinuationEnvelope | undefined,
): void {
  if (envelope === undefined) {
    return;
  }
  const err = validateAiContinuationCompatibility(agent, envelope);
  if (err !== null) {
    throw new Error(err);
  }
  if (envelope.format === "exportState" && typeof agent.importState === "function") {
    agent.importState(envelope.state);
    return;
  }
  if (envelope.format === "snapshotMemory" && typeof agent.restoreMemory === "function") {
    agent.restoreMemory(envelope.state);
    return;
  }
  if (typeof agent.importState === "function") {
    agent.importState(envelope.state);
  } else if (typeof agent.restoreMemory === "function") {
    agent.restoreMemory(envelope.state);
  }
}

function parseEmbeddedAgentContinuation(
  raw: Readonly<Record<string, unknown>> | undefined,
):
  | { readonly kind: "absent" }
  | { readonly kind: "valid"; readonly envelope: AiContinuationEnvelope }
  | { readonly kind: "invalid" } {
  if (raw === undefined) {
    return { kind: "absent" };
  }
  if (raw === null || typeof raw !== "object") {
    return { kind: "invalid" };
  }
  const format = raw["format"];
  const agentId = raw["agentId"];
  const policyVersion = raw["policyVersion"];
  const agentSeed = raw["agentSeed"];
  if (
    (format !== "exportState" && format !== "snapshotMemory") ||
    typeof agentId !== "string" ||
    agentId.length === 0 ||
    typeof policyVersion !== "string" ||
    policyVersion.length === 0 ||
    (agentSeed !== undefined && typeof agentSeed !== "string") ||
    !("state" in raw)
  ) {
    return { kind: "invalid" };
  }
  return {
    kind: "valid",
    envelope: {
      format,
      agentId,
      policyVersion,
      ...(typeof agentSeed === "string" && agentSeed.length > 0 ? { agentSeed } : {}),
      state: raw["state"],
    },
  };
}

async function transactionalRestoreHostAndAi(
  hostStorage: SessionStorageClient,
  hostBlob: OpaqueSaveBlob,
  aiAgent: SoloAiAgentLike | undefined,
  aiContinuation: AiContinuationEnvelope | undefined,
  agentContinuationBridge?: SoloAgentContinuationBridge,
  agentSeedBridge?: SoloAgentSeedBridge,
): Promise<void> {
  if (aiAgent !== undefined && aiContinuation !== undefined) {
    const compatErr = validateAiContinuationCompatibility(aiAgent, aiContinuation);
    if (compatErr !== null) {
      throw new Error(compatErr);
    }
  }

  // Snapshot prior state before mutating either component when post-import validation or AI restoration may occur;
  // abort immediately if backup capture fails so we never leave the match partially restored.
  let prevHostBlob: OpaqueSaveBlob | null = null;
  let prevAiEnvelope: AiContinuationEnvelope | undefined;
  const prevBridgeContinuation = agentContinuationBridge?.get();
  const prevAgentSeed = agentSeedBridge?.get();
  if (agentContinuationBridge !== undefined || (aiAgent !== undefined && aiContinuation !== undefined)) {
    prevHostBlob = await hostStorage.exportSave();
    if (aiAgent !== undefined) {
      prevAiEnvelope = exportAiContinuationEnvelope(aiAgent, prevAgentSeed);
      if (aiContinuation !== undefined && prevAiEnvelope === undefined) {
        throw new Error("Unable to capture AI rollback state before import.");
      }
    }
  }

  try {
    await hostStorage.importSave(hostBlob);
    let effectiveContinuation = aiContinuation;
    // RC3-P2-3: ALWAYS validate embedded continuation when bridge is present, and reject
    // malformed or inconsistent outer + embedded combinations transactionally!
    if (agentContinuationBridge !== undefined) {
      const parsedEmbedded = parseEmbeddedAgentContinuation(agentContinuationBridge.get());
      if (parsedEmbedded.kind === "invalid") {
        throw new Error("Invalid embedded AI continuation envelope.");
      }
      if (parsedEmbedded.kind === "valid") {
        if (effectiveContinuation !== undefined) {
          if (canonicalStringify(effectiveContinuation) !== canonicalStringify(parsedEmbedded.envelope)) {
            throw new Error("Outer and embedded AI continuation envelopes do not match.");
          }
        } else {
          effectiveContinuation = parsedEmbedded.envelope;
        }
      }
    }
    if (aiAgent !== undefined && effectiveContinuation !== undefined) {
      const compatErr = validateAiContinuationCompatibility(aiAgent, effectiveContinuation);
      if (compatErr !== null) {
        throw new Error(compatErr);
      }
      if (prevAiEnvelope === undefined) {
        throw new Error("Unable to capture AI rollback state before import.");
      }
      restoreAiContinuationEnvelope(aiAgent, effectiveContinuation);
      agentContinuationBridge?.set(effectiveContinuation as unknown as Readonly<Record<string, unknown>>);
      if (effectiveContinuation.agentSeed !== undefined) {
        agentSeedBridge?.set(effectiveContinuation.agentSeed);
      }
    }
  } catch (err) {
    // Roll back both host and AI to pre-import snapshot on any failure
    if (prevHostBlob !== null) {
      try {
        await hostStorage.importSave(prevHostBlob);
      } catch {
        // Best-effort rollback
      }
    }
    if (agentContinuationBridge !== undefined) {
      try {
        agentContinuationBridge.set(prevBridgeContinuation);
      } catch {
        // Best-effort rollback
      }
    }
    if (agentSeedBridge !== undefined) {
      try {
        agentSeedBridge.set(prevAgentSeed);
      } catch {
        // Best-effort rollback
      }
    }
    if (aiAgent !== undefined && prevAiEnvelope !== undefined) {
      try {
        restoreAiContinuationEnvelope(aiAgent, prevAiEnvelope);
      } catch {
        // Best-effort rollback
      }
    }
    throw err;
  }
}

function isQuotaExceededError(err: unknown): boolean {
  if (err instanceof Error) {
    return (
      err.name === "QuotaExceededError" ||
      err.name === "NS_ERROR_DOM_QUOTA_REACHED" ||
      /quota/i.test(err.message)
    );
  }
  return false;
}

function toAgentSeedBridge(
  agentSeed: string | SoloAgentSeedBridge | undefined,
): SoloAgentSeedBridge | undefined {
  if (agentSeed === undefined) {
    return undefined;
  }
  if (typeof agentSeed !== "string") {
    return agentSeed;
  }
  let current: string | undefined = agentSeed;
  return {
    get: () => current,
    set: (next) => {
      current = next;
    },
  };
}

export function createSoloSessionStorageWrapper(
  hostStorage: SessionStorageClient,
  aiAgent: SoloAiAgentLike,
  onAfterImport?: () => void,
  agentContinuationBridge?: SoloAgentContinuationBridge,
  agentSeed?: string | SoloAgentSeedBridge,
  publication?: PublicationBarrier,
): SessionStorageClient {
  const seedBridge = toAgentSeedBridge(agentSeed);
  return {
    exportSave: async (): Promise<OpaqueSaveBlob> => {
      if (publication?.pending()) await publication.waitForSave();
      const aiContinuation = exportAiContinuationEnvelope(aiAgent, seedBridge?.get());
      if (agentContinuationBridge !== undefined) {
        agentContinuationBridge.set(
          aiContinuation !== undefined
            ? (aiContinuation as unknown as Readonly<Record<string, unknown>>)
            : undefined,
        );
      }
      const hostBlob = await hostStorage.exportSave();
      if (hostBlob.encoded.startsWith("scv3:")) return hostBlob;
      return {
        formatVersion: 1,
        encoded: `${SOLO_BLOB_PREFIX}${JSON.stringify({ hostBlob, aiContinuation })}`,
        checksum: hostBlob.checksum,
      };
    },
    importSave: async (blob: OpaqueSaveBlob): Promise<void> => {
      publication?.cancelQueuedSaves();
      if (blob.encoded.startsWith(SOLO_BLOB_PREFIX)) {
        const rawParsed: unknown = JSON.parse(blob.encoded.slice(SOLO_BLOB_PREFIX.length));
        if (rawParsed === null || typeof rawParsed !== "object" || Array.isArray(rawParsed)) {
          throw new Error("Invalid solo continuation save payload.");
        }
        const wrapper = rawParsed as Record<string, unknown>;
        const rawHostBlob = wrapper["hostBlob"];
        if (
          rawHostBlob === null ||
          typeof rawHostBlob !== "object" ||
          Array.isArray(rawHostBlob) ||
          typeof (rawHostBlob as Record<string, unknown>)["formatVersion"] !== "number" ||
          typeof (rawHostBlob as Record<string, unknown>)["encoded"] !== "string" ||
          typeof (rawHostBlob as Record<string, unknown>)["checksum"] !== "string"
        ) {
          throw new Error("Invalid solo continuation save: missing or malformed hostBlob.");
        }
        const rawAiCont = wrapper["aiContinuation"];
        if (rawAiCont !== undefined) {
          if (
            rawAiCont === null ||
            typeof rawAiCont !== "object" ||
            Array.isArray(rawAiCont) ||
            !("state" in rawAiCont) ||
            (rawAiCont as Record<string, unknown>)["state"] === undefined ||
            (rawAiCont as Record<string, unknown>)["state"] === null ||
            typeof (rawAiCont as Record<string, unknown>)["state"] !== "object"
          ) {
            throw new Error("Invalid solo continuation save: malformed aiContinuation.");
          }
        }
        await transactionalRestoreHostAndAi(
          hostStorage,
          rawHostBlob as OpaqueSaveBlob,
          aiAgent,
          rawAiCont as AiContinuationEnvelope | undefined,
          agentContinuationBridge,
          seedBridge,
        );
      } else {
        await transactionalRestoreHostAndAi(
          hostStorage,
          blob,
          aiAgent,
          undefined,
          agentContinuationBridge,
          seedBridge,
        );
      }
      onAfterImport?.();
    },
  };
}

export function createTrustedLocalPersistence(options: {
  readonly publication?: PublicationBarrier;
  readonly releasedMetadata?: (metadata: SaveSlotMetadata) => SaveSlotMetadata;
  readonly hostStorage: SessionStorageClient;
  readonly aiAgent?: SoloAiAgentLike;
  readonly agentSeed?: string | SoloAgentSeedBridge;
  readonly agentContinuationBridge?: SoloAgentContinuationBridge;
  readonly getDefaultStorage: () => SoloStorageLike | null;
  readonly onAfterImport?: () => void;
}): SoloLocalPersistenceClient {
  const { hostStorage, aiAgent, agentSeed, agentContinuationBridge, getDefaultStorage, onAfterImport } =
    options;
  const seedBridge = toAgentSeedBridge(agentSeed);

  const resolveStorage = (override?: SoloStorageLike): SoloStorageLike | null => {
    if (override !== undefined) {
      return override;
    }
    try {
      return getDefaultStorage();
    } catch {
      return null;
    }
  };

  return {
    async captureSlotSnapshot(metadata) {
      if (options.publication?.pending()) await options.publication.waitForSave();
      const released = options.releasedMetadata?.(metadata) ?? metadata;
      const result = await this.exportOpaqueDownloadPayload();
      if (!result.ok) throw new Error(result.message);
      return { metadata: released, payload: result.payload };
    },
    async saveToLocalSlot(slotKey: string, storage?: SoloStorageLike): Promise<SoloPersistenceResult> {
      const target = resolveStorage(storage);
      if (target === null) {
        return {
          ok: false,
          code: "STORAGE_UNAVAILABLE",
          message: "Browser storage is unavailable. Use Export Save to download your snapshot.",
          offerExport: true,
        };
      }
      try {
        if (options.publication?.pending()) await options.publication.waitForSave();
        const aiContinuation =
          aiAgent !== undefined ? exportAiContinuationEnvelope(aiAgent, seedBridge?.get()) : undefined;
        // RC3-P2-4: Only overwrite agentContinuationBridge when aiAgent is present;
        // preserve existing bridge continuation when aiAgent is absent!
        if (aiAgent !== undefined && agentContinuationBridge !== undefined) {
          agentContinuationBridge.set(
            aiContinuation !== undefined
              ? (aiContinuation as unknown as Readonly<Record<string, unknown>>)
              : undefined,
          );
        }
        const hostBlob = await hostStorage.exportSave();
        const envelope = hostBlob.encoded.startsWith("scv3:")
          ? hostBlob.encoded
          : encodeTrustedSoloSaveEnvelope(hostBlob, aiContinuation);
        target.setItem(slotKey, envelope);
        return { ok: true };
      } catch (err) {
        if (isQuotaExceededError(err)) {
          return {
            ok: false,
            code: "QUOTA_EXCEEDED",
            message: "Save failed: browser storage quota exceeded. Use Export Save to download your snapshot.",
            offerExport: true,
          };
        }
        return {
          ok: false,
          code: "STORAGE_UNAVAILABLE",
          message:
            "Save failed: unable to write to browser storage. Use Export Save to download your snapshot.",
          offerExport: true,
        };
      }
    },

    async loadFromLocalSlot(slotKey: string, storage?: SoloStorageLike): Promise<SoloPersistenceResult> {
      const target = resolveStorage(storage);
      if (target === null) {
        return {
          ok: false,
          code: "STORAGE_UNAVAILABLE",
          message: "Load failed: browser storage is unavailable.",
          offerExport: false,
        };
      }
      let raw: string | null = null;
      try {
        raw = target.getItem(slotKey);
      } catch {
        return {
          ok: false,
          code: "STORAGE_UNAVAILABLE",
          message: "Load failed: unable to read browser storage.",
          offerExport: false,
        };
      }
      if (raw === null) {
        return {
          ok: false,
          code: "NOT_FOUND",
          message: "No saved snapshot found for this scenario and seat.",
          offerExport: false,
        };
      }
      options.publication?.cancelQueuedSaves();
      const decoded = decodeTrustedSoloSaveEnvelope(raw);
      if (decoded === null) {
        return {
          ok: false,
          code: "CORRUPT",
          message: "Saved snapshot could not be decoded.",
          offerExport: false,
        };
      }
      try {
        await transactionalRestoreHostAndAi(
          hostStorage,
          decoded.hostBlob,
          aiAgent,
          decoded.aiContinuation,
          agentContinuationBridge,
          seedBridge,
        );
        onAfterImport?.();
        return { ok: true };
      } catch (error) {
        const code = classifyImportFailure(error);
        if (code)
          return {
            ok: false,
            code,
            message: "This save requires a matching campaign and rules version. Export it to keep a copy.",
            offerExport: true,
          };
        return {
          ok: false,
          code: "IMPORT_FAILED",
          message: "Load failed: saved snapshot is invalid or incompatible with this session.",
          offerExport: false,
        };
      }
    },

    async exportOpaqueDownloadPayload() {
      try {
        if (options.publication?.pending()) await options.publication.waitForSave();
        const aiContinuation =
          aiAgent !== undefined ? exportAiContinuationEnvelope(aiAgent, seedBridge?.get()) : undefined;
        // RC3-P2-4: Preserve existing bridge continuation when aiAgent is absent!
        if (aiAgent !== undefined && agentContinuationBridge !== undefined) {
          agentContinuationBridge.set(
            aiContinuation !== undefined
              ? (aiContinuation as unknown as Readonly<Record<string, unknown>>)
              : undefined,
          );
        }
        const hostBlob = await hostStorage.exportSave();
        return {
          ok: true as const,
          payload: hostBlob.encoded.startsWith("scv3:")
            ? hostBlob.encoded
            : encodeTrustedSoloSaveEnvelope(hostBlob, aiContinuation),
        };
      } catch {
        return { ok: false as const, message: "Export failed: unable to serialize snapshot." };
      }
    },

    async importOpaqueDownloadPayload(raw: string): Promise<SoloPersistenceResult> {
      options.publication?.cancelQueuedSaves();
      const decoded = decodeTrustedSoloSaveEnvelope(raw);
      if (decoded === null) {
        return {
          ok: false,
          code: "CORRUPT",
          message: "Imported snapshot could not be decoded.",
          offerExport: false,
        };
      }
      try {
        await transactionalRestoreHostAndAi(
          hostStorage,
          decoded.hostBlob,
          aiAgent,
          decoded.aiContinuation,
          agentContinuationBridge,
          seedBridge,
        );
        onAfterImport?.();
        return { ok: true };
      } catch (error) {
        const code = classifyImportFailure(error);
        if (code)
          return {
            ok: false,
            code,
            message: "This save requires a matching campaign and rules version. Export it to keep a copy.",
            offerExport: true,
          };
        return {
          ok: false,
          code: "IMPORT_FAILED",
          message: "Import failed: snapshot file is invalid or incompatible with this session.",
          offerExport: false,
        };
      }
    },
  };
}

export function createSoloAiDriver(options: SoloAiDriverOptions): SoloAiDriver {
  const {
    aiRole,
    aiClient,
    aiAgent,
    legalFor,
    queries,
    scheduler,
    baseStepDelayMs = DEFAULT_BASE_STEP_DELAY_MS,
    maxStepsPerBurst = DEFAULT_MAX_STEPS_PER_BURST,
    maxConsecutiveFailures = DEFAULT_MAX_CONSECUTIVE_FAILURES,
    maxStaleRevisionsPerBurst = DEFAULT_MAX_STALE_REVISIONS,
    onActionCommitted,
  } = options;

  let disposed = false;
  let aiBusy = false;
  let epoch = 0;
  let consecutiveFailures = 0;
  // RC3-P3-1: Carry consecutive stale-revision count across bursts so small maxStepsPerBurst cannot loop indefinitely.
  let consecutiveStaleRevisions = 0;
  let pendingTimer: unknown = null;
  let currentStatus: SoloAiTurnStatus = { state: "idle", message: null, failures: 0 };
  const listeners = new Set<(status: SoloAiTurnStatus) => void>();

  const emitStatus = (next: SoloAiTurnStatus): void => {
    currentStatus = next;
    for (const listener of listeners) {
      listener(next);
    }
  };

  const resetRetryBudget = (): void => {
    consecutiveFailures = 0;
    consecutiveStaleRevisions = 0;
    if (currentStatus.state !== "idle" || currentStatus.failures !== 0) {
      emitStatus({ state: "idle", message: null, failures: 0 });
    }
  };

  const runBurst = async (): Promise<void> => {
    if (disposed || aiBusy || consecutiveFailures >= maxConsecutiveFailures) {
      return;
    }
    aiBusy = true;
    const runEpoch = epoch;
    let shouldReschedule = false;
    let lastErrorReason: string | null = null;
    try {
      for (let step = 0; step < maxStepsPerBurst && !disposed; step += 1) {
        const aiView = await aiClient.getView();
        if (disposed || epoch !== runEpoch || aiView.observed.phase === "game_over") {
          break;
        }
        const prompt = aiView.observed.visiblePrompts?.find((p) => p.role === aiRole);
        if (prompt === undefined) {
          break;
        }
        options.publication?.begin(options.segmentMs ?? 500);
        const legal = legalFor(aiView.observed, prompt, aiView.catalog);
        const input = {
          observed: aiView.observed,
          prompt,
          legal,
          catalog: aiView.catalog,
          queries,
        };
        const action = options.workerPort
          ? await decideWithFallback(
              options.workerPort,
              input,
              scheduler,
              options.publication?.remaining() ?? options.segmentMs ?? 500,
              options.reservedFallbackBudgetMs ?? 50,
              () => aiAgent.selectDecision(input),
            )
          : aiAgent.selectDecision(input);
        if (disposed || epoch !== runEpoch) break;
        const res = await aiClient.submit({
          expectedView: aiView.view,
          promptId: prompt.promptId,
          action,
        });
        if (res.ok) {
          resetRetryBudget();
          if ("awaitingPeer" in res) return;
          onActionCommitted?.({ promptId: prompt.promptId, action });
          continue;
        }
        if (res.code === "STALE_REVISION") {
          consecutiveStaleRevisions += 1;
          if (consecutiveStaleRevisions >= maxStaleRevisionsPerBurst) {
            consecutiveFailures += 1;
            lastErrorReason = "Opponent AI encountered repeated revision conflicts.";
            shouldReschedule = consecutiveFailures < maxConsecutiveFailures;
            break;
          }
          continue;
        }
        const fallbackPass = findLegalPassAction(legal);
        if (fallbackPass !== null) {
          const fallbackRes = await aiClient.submit({
            expectedView: aiView.view,
            promptId: prompt.promptId,
            action: fallbackPass,
          });
          if (fallbackRes.ok) {
            resetRetryBudget();
            if ("awaitingPeer" in fallbackRes) return;
            onActionCommitted?.({ promptId: prompt.promptId, action: fallbackPass });
            continue;
          }
        }
        consecutiveFailures += 1;
        lastErrorReason = "Opponent AI could not submit a legal decision.";
        shouldReschedule = consecutiveFailures < maxConsecutiveFailures;
        break;
      }

      if (
        runEpoch === epoch &&
        !disposed &&
        !shouldReschedule &&
        consecutiveFailures < maxConsecutiveFailures
      ) {
        const followUp = await aiClient.getView();
        if (
          !disposed &&
          followUp.observed.phase !== "game_over" &&
          followUp.observed.visiblePrompts?.some((p) => p.role === aiRole)
        ) {
          shouldReschedule = true;
        }
      }
    } catch {
      if (epoch !== runEpoch || disposed) return;
      consecutiveFailures += 1;
      lastErrorReason = "Opponent AI encountered an unexpected error.";
      shouldReschedule = consecutiveFailures < maxConsecutiveFailures;
    } finally {
      aiBusy = false;
      if (runEpoch !== epoch && !disposed) scheduleAiStep();
    }

    if (disposed || runEpoch !== epoch) {
      return;
    }

    if (consecutiveFailures >= maxConsecutiveFailures) {
      emitStatus({
        state: "failed",
        message: options.publication
          ? "The opponent can't continue right now."
          : (lastErrorReason ??
            "Opponent AI paused after repeated failures. Retry the AI turn or export your save."),
        failures: consecutiveFailures,
      });
      return;
    }

    if (shouldReschedule) {
      scheduleAiStep();
    }
  };

  const scheduleAiStep = (): void => {
    if (disposed || pendingTimer !== null || consecutiveFailures >= maxConsecutiveFailures) {
      return;
    }
    const backoffDelay =
      consecutiveFailures === 0 ? baseStepDelayMs : baseStepDelayMs * (1 << consecutiveFailures);
    pendingTimer = scheduler.schedule(() => {
      pendingTimer = null;
      void runBurst();
    }, backoffDelay);
  };

  const unsubscribeAi = aiClient.subscribe((update) => {
    if (
      !disposed &&
      update.observed.phase !== "game_over" &&
      update.observed.visiblePrompts?.some((p) => p.role === aiRole)
    ) {
      scheduleAiStep();
    }
  });

  return {
    scheduleAiStep,
    resetRetryBudget: () => {
      epoch++;
      options.workerPort?.reset?.();
      resetRetryBudget();
    },
    retryAiTurn: () => {
      if (disposed) return;
      resetRetryBudget();
      scheduleAiStep();
    },
    onStatusChange: (listener) => {
      listeners.add(listener);
      listener(currentStatus);
      return () => {
        listeners.delete(listener);
      };
    },
    getStatus: () => currentStatus,
    dispose: () => {
      disposed = true;
      options.workerPort?.dispose?.();
      unsubscribeAi();
      listeners.clear();
      if (pendingTimer !== null) {
        scheduler.cancel(pendingTimer);
        pendingTimer = null;
      }
    },
  };
}

function classifyImportFailure(error: unknown) {
  const code = error && typeof error === "object" && "code" in error ? error.code : String(error);
  for (const id of [
    "INCOMPATIBLE_RULESET_VERSION",
    "CAMPAIGN_VERSION_MISMATCH",
    "CAMPAIGN_FINGERPRINT_MISMATCH",
  ] as const) {
    if (String(code).includes(id)) return id;
  }
  return null;
}

export interface AiWorkerPort {
  decide(input: SoloAiDecisionInput): Promise<GameAction>;
  fallback?(input: SoloAiDecisionInput): GameAction | Promise<GameAction>;
  reset?(): void;
  dispose?(): void;
}

export async function decideWithFallback(
  port: AiWorkerPort,
  input: SoloAiDecisionInput,
  scheduler: SoloTimerScheduler,
  remainingMs: number,
  reservedFallbackBudgetMs: number,
  fallback: () => GameAction,
): Promise<GameAction> {
  const budget = remainingMs - reservedFallbackBudgetMs;
  const recover = () => port.fallback?.(input) ?? fallback();
  if (budget <= 0) return recover();
  let timer: unknown;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = scheduler.schedule(() => reject(new Error("Worker cutoff")), budget);
    });
    return await Promise.race([port.decide(input), timeout]);
  } catch {
    port.reset?.();
    return recover();
  } finally {
    scheduler.cancel(timer);
  }
}

export interface PublicationBarrier {
  begin(durationMs: number): void;
  pending(): boolean;
  remaining(): number;
  waitForSave(): Promise<void>;
  cancelQueuedSaves(): void;
}

/** The host is synchronous behind its promise-based local clients. Start every
 * snapshot read in the same turn, before allowing any private work to run. */
export function createHumanSeatPublicationAdapter<R extends Role>(options: {
  client: SeatClient<R>;
  session: PlayerSession<R>;
  scheduler: SoloTimerScheduler;
  now: () => number;
  validate: (view: ObservedState, prompt: VisiblePrompt, action: GameAction, catalog: PublicCatalog) => boolean;
}) {
  const { client, session, scheduler, now } = options;
  const views = new Set<(u: ViewUpdate<R>) => void>();
  const batches = new Set<(b: ObservationBatch) => void>();
  const statuses = new Set<(s: SoloAiTurnStatus) => void>();
  let status: SoloAiTurnStatus = { state: "idle", message: null, failures: 0 };
  let publicStatus = status;
  const announce = (s: SoloAiTurnStatus) => {
    publicStatus = s;
    for (const f of statuses) f(s);
  };
  const capture = () => ({
    view: client.getView(),
    events: client.getEvents(-1),
    undo: client.getUndoStatus(),
    playback: client.getRetainedPlaybackWindow?.(),
    snapshot: session.getSnapshot(),
    batch: session.getObservationBatch(),
    decision: session.getActiveDecision(),
    disclosure: session.getPostMatchDisclosure(),
  });
  type Segment = ReturnType<typeof capture> & {
    releaseAt: number;
    consumed: boolean;
    timer?: unknown;
    focus?: GameAction["kind"];
    updates: ViewUpdate<R>[];
    batches: ObservationBatch[];
    command?: () => Promise<unknown>;
    concede?: { promise: Promise<ConcedeResult>; resolve: (result: ConcedeResult) => void };
  };
  let active: Segment | undefined;
  const saves = new Set<{ resolve: () => void; reject: (e: Error) => void }>();
  const offView = client.subscribe((u) => {
    if (active) active.updates.push(deepCloneJson(u));
    else for (const f of views) f(u);
  });
  const offBatch = session.subscribe((b) => {
    if (active) active.batches.push(deepCloneJson(b));
    else for (const f of batches) f(b);
  });
  const release = async (s: Segment) => {
    if (active !== s) return;
    if (now() < s.releaseAt) {
      s.timer = scheduler.schedule(() => void release(s), s.releaseAt - now());
      return;
    }
    try {
      await s.command?.();
      if (active !== s) return;
      if (s.concede) {
        const terminal = await session.getPostMatchDisclosure();
        const result: ConcedeResult = terminal
          ? { ok: true, outcome: terminal.outcome, batch: await session.getObservationBatch() }
          : await session.concede();
        s.concede.resolve(result);
      } else if (s.focus) await client.focusHubTab?.(s.focus);
    } catch {
      s.concede?.resolve({ ok: false, code: "ENGINE_FAULT", message: "Concession failed." });
      status = { state: "failed", failures: 1, message: "The opponent can't continue right now." };
    } finally {
      if (active === s) {
        active = undefined;
        for (const save of saves) save.resolve();
        saves.clear();
        for (const u of s.updates) for (const f of views) f(u);
        for (const b of s.batches) for (const f of batches) f(b);
        announce(status);
      }
    }
  };
  const barrier: PublicationBarrier = {
    begin(ms) {
      if (active || ms <= 0) return;
      const s: Segment = { ...capture(), releaseAt: now() + ms, consumed: false, updates: [], batches: [] };
      active = s;
      s.timer = scheduler.schedule(() => void release(s), ms);
    },
    remaining: () => (active ? Math.max(0, active.releaseAt - now()) : 0),
    pending: () => !!active,
    waitForSave() {
      if (!active) return Promise.resolve();
      if (!active.concede) announce({ state: "running", failures: 0, message: "Save queued" });
      return new Promise((resolve, reject) => saves.add({ resolve, reject }));
    },
    cancelQueuedSaves() {
      if (saves.size && !active?.concede) announce({ state: "idle", message: "Save cancelled", failures: 0 });
      for (const save of saves) save.reject(new Error("Save cancelled"));
      saves.clear();
    },
  };
  const stale = { ok: false, code: "STALE_REVISION", message: "The released view has changed." } as const;
  const invalid = { ok: false, code: "INVALID_DECISION_TOKEN", message: "Decision unavailable." } as const;
  const half = { ok: true, awaitingPeer: true } as const;
  async function reserve(s: Segment, action: GameAction, send: () => Promise<unknown>, promptId?: string) {
    const view = await s.view;
    const prompt = view.observed.visiblePrompts?.find(
      (p) =>
        p.role === client.role && p.kind === action.kind && (promptId === undefined || p.promptId === promptId),
    );
    if (active !== s || s.consumed || !prompt || action.kind !== "space.allocateLosses") return false;
    try {
      if (!options.validate(view.observed, prompt, action, view.catalog)) return false;
    } catch {
      return false;
    }
    s.consumed = true;
    s.command = send;
    return true;
  }
  const published: SeatClient<R> = {
    role: client.role,
    async getView() {
      const s = active;
      if (!s) return client.getView();
      const view = deepCloneJson(await s.view);
      if (!s.focus) return view;
      return {
        ...view,
        observed: {
          ...view.observed,
          visiblePrompts: (view.observed.visiblePrompts ?? []).map((p) =>
            p.role === client.role ? { ...p, kind: s.focus! } : p,
          ),
        },
      };
    },
    async getEvents(seq) {
      return active ? deepCloneJson((await active.events).filter((e) => e.seq > seq)) : client.getEvents(seq);
    },
    async getUndoStatus() {
      return active ? deepCloneJson(await active.undo) : client.getUndoStatus();
    },
    ...(client.getRetainedPlaybackWindow && {
      async getRetainedPlaybackWindow() {
        return active ? deepCloneJson(await active.playback!) : client.getRetainedPlaybackWindow!();
      },
    }),
    async submit(cmd) {
      const s = active;
      if (!s) return client.submit(cmd);
      const v = (await s.view).view;
      const saved = deepCloneJson(cmd);
      if (
        v.role !== cmd.expectedView.role ||
        v.revision !== cmd.expectedView.revision ||
        v.sessionGeneration !== cmd.expectedView.sessionGeneration
      )
        return stale;
      return (await reserve(s, saved.action, () => client.submit(saved), saved.promptId)) ? half : stale;
    },
    async undo(v) {
      return active ? stale : client.undo(v);
    },
    async rewindPhase(v) {
      return active || !client.rewindPhase ? stale : client.rewindPhase(v);
    },
    async focusHubTab(kind) {
      const s = active;
      if (!s) return client.focusHubTab?.(kind) ?? false;
      const kinds = (await s.view).observed.visiblePrompts?.find((p) => p.role === client.role)?.context[
        "availableKinds"
      ];
      if (!Array.isArray(kinds) || !kinds.includes(kind)) return false;
      s.focus = kind;
      return true;
    },
    subscribe(f) {
      views.add(f);
      return () => views.delete(f);
    },
  };
  const playerSession: PlayerSession<R> = {
    role: session.role,
    async getSnapshot() {
      return active ? deepCloneJson(await active.snapshot) : session.getSnapshot();
    },
    async getActiveDecision() {
      return active ? deepCloneJson(await active.decision) : session.getActiveDecision();
    },
    async getPostMatchDisclosure() {
      return active ? deepCloneJson(await active.disclosure) : session.getPostMatchDisclosure();
    },
    async getObservationBatch(from = 0) {
      if (!active) return session.getObservationBatch(from);
      const batch = deepCloneJson(await active.batch);
      return from <= batch.fromSeq
        ? batch
        : { ...batch, fromSeq: from, events: batch.events.filter((e) => e.seq >= from) };
    },
    async submitDecision(cmd) {
      const s = active;
      if (!s) return session.submitDecision(cmd);
      const d = await s.decision;
      const saved = deepCloneJson(cmd);
      if (!d || d.decisionToken !== saved.decisionToken || d.kind !== saved.action.kind) return invalid;
      return (await reserve(s, saved.action, () => session.submitDecision(saved))) ? half : invalid;
    },
    concede() {
      const s = active;
      if (!s) return session.concede();
      if (!s.concede) {
        let resolve!: (result: ConcedeResult) => void;
        const promise = new Promise<ConcedeResult>((r) => {
          resolve = r;
        });
        s.concede = { promise, resolve };
        announce({ state: "running", failures: 0, message: "Conceding..." });
      }
      return s.concede.promise;
    },
    subscribe(f) {
      batches.add(f);
      return () => batches.delete(f);
    },
  };
  function reset() {
    barrier.cancelQueuedSaves();
    if (active) {
      scheduler.cancel(active.timer);
      active.concede?.resolve({ ok: false, code: "ENGINE_FAULT", message: "Session closed." });
      active = undefined;
      announce(status);
    }
  }
  return {
    barrier,
    client: published,
    playerSession,
    reset,
    onAiStatusChange(f: (s: SoloAiTurnStatus) => void) {
      statuses.add(f);
      f(publicStatus);
      return () => statuses.delete(f);
    },
    updateStatus(next: SoloAiTurnStatus) {
      status = next;
      if (!active) announce(next);
    },
    dispose() {
      reset();
      offView();
      offBatch();
      views.clear();
      batches.clear();
      statuses.clear();
    },
  };
}
