import { canonicalStringify } from "../../core/canonical.js";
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
        | "IMPORT_FAILED";
      readonly message: string;
      readonly offerExport: boolean;
    };

export interface SoloLocalPersistenceClient {
  saveToLocalSlot(slotKey: string, storage?: SoloStorageLike): Promise<SoloPersistenceResult>;
  loadFromLocalSlot(slotKey: string, storage?: SoloStorageLike): Promise<SoloPersistenceResult>;
  exportOpaqueDownloadPayload(): Promise<
    | { readonly ok: true; readonly payload: string }
    | { readonly ok: false; readonly message: string }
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
  readonly legalFor: (
    view: ObservedState,
    prompt: VisiblePrompt,
    catalog: PublicCatalog,
  ) => LegalActionSet;
  readonly queries: RulesQuerySet;
  readonly scheduler: SoloTimerScheduler;
  readonly baseStepDelayMs?: number;
  readonly maxStepsPerBurst?: number;
  readonly maxConsecutiveFailures?: number;
  readonly maxStaleRevisionsPerBurst?: number;
  readonly onActionCommitted?: (entry: {
    readonly promptId: string;
    readonly action: GameAction;
  }) => void;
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
export function createIndependentAgentSeed(
  fillRandomBytes: (bytes: Uint8Array) => Uint8Array,
): string {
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
  const seedField =
    typeof agentSeed === "string" && agentSeed.length > 0 ? { agentSeed } : {};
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
): SessionStorageClient {
  const seedBridge = toAgentSeedBridge(agentSeed);
  return {
    exportSave: async (): Promise<OpaqueSaveBlob> => {
      const aiContinuation = exportAiContinuationEnvelope(aiAgent, seedBridge?.get());
      if (agentContinuationBridge !== undefined) {
        agentContinuationBridge.set(
          aiContinuation !== undefined
            ? (aiContinuation as unknown as Readonly<Record<string, unknown>>)
            : undefined,
        );
      }
      const hostBlob = await hostStorage.exportSave();
      return {
        formatVersion: 1,
        encoded: `${SOLO_BLOB_PREFIX}${JSON.stringify({ hostBlob, aiContinuation })}`,
        checksum: hostBlob.checksum,
      };
    },
    importSave: async (blob: OpaqueSaveBlob): Promise<void> => {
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
  readonly hostStorage: SessionStorageClient;
  readonly aiAgent?: SoloAiAgentLike;
  readonly agentSeed?: string | SoloAgentSeedBridge;
  readonly agentContinuationBridge?: SoloAgentContinuationBridge;
  readonly getDefaultStorage: () => SoloStorageLike | null;
  readonly onAfterImport?: () => void;
}): SoloLocalPersistenceClient {
  const { hostStorage, aiAgent, agentSeed, agentContinuationBridge, getDefaultStorage, onAfterImport } = options;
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
    async saveToLocalSlot(
      slotKey: string,
      storage?: SoloStorageLike,
    ): Promise<SoloPersistenceResult> {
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
        const envelope = encodeTrustedSoloSaveEnvelope(hostBlob, aiContinuation);
        target.setItem(slotKey, envelope);
        return { ok: true };
      } catch (err) {
        if (isQuotaExceededError(err)) {
          return {
            ok: false,
            code: "QUOTA_EXCEEDED",
            message:
              "Save failed: browser storage quota exceeded. Use Export Save to download your snapshot.",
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

    async loadFromLocalSlot(
      slotKey: string,
      storage?: SoloStorageLike,
    ): Promise<SoloPersistenceResult> {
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
      } catch {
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
          payload: encodeTrustedSoloSaveEnvelope(hostBlob, aiContinuation),
        };
      } catch {
        return { ok: false as const, message: "Export failed: unable to serialize snapshot." };
      }
    },

    async importOpaqueDownloadPayload(raw: string): Promise<SoloPersistenceResult> {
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
      } catch {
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
    let shouldReschedule = false;
    let lastErrorReason: string | null = null;
    try {
      for (let step = 0; step < maxStepsPerBurst && !disposed; step += 1) {
        const aiView = await aiClient.getView();
        if (disposed || aiView.observed.phase === "game_over") {
          break;
        }
        const prompt = aiView.observed.visiblePrompts?.find((p) => p.role === aiRole);
        if (prompt === undefined) {
          break;
        }
        const legal = legalFor(aiView.observed, prompt, aiView.catalog);
        const action = aiAgent.selectDecision({
          observed: aiView.observed,
          prompt,
          legal,
          catalog: aiView.catalog,
          queries,
        });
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

      if (!disposed && !shouldReschedule && consecutiveFailures < maxConsecutiveFailures) {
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
      consecutiveFailures += 1;
      lastErrorReason = "Opponent AI encountered an unexpected error.";
      shouldReschedule = consecutiveFailures < maxConsecutiveFailures;
    } finally {
      aiBusy = false;
    }

    if (disposed) {
      return;
    }

    if (consecutiveFailures >= maxConsecutiveFailures) {
      emitStatus({
        state: "failed",
        message:
          lastErrorReason ??
          "Opponent AI paused after repeated failures. Retry the AI turn or export your save.",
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
    resetRetryBudget,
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
      unsubscribeAi();
      listeners.clear();
      if (pendingTimer !== null) {
        scheduler.cancel(pendingTimer);
        pendingTimer = null;
      }
    },
  };
}
