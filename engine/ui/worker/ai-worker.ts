/**
 * Production Web Worker entrypoint (`engine/ui/worker/ai-worker.ts`).
 *
 * Compiled strictly against `engine/ui/worker/tsconfig.json` (`lib: ["ES2023", "WebWorker"]`,
 * zero DOM, zero Node built-ins, zero Preact/UI/host imports).
 * Delegates all AI work to `handleAiWorkerMessage` in `engine/ai/worker-entry.ts`.
 */

import {
  createWorkerAiRuntime,
  handleAiWorkerMessage,
  type WorkerAiRequest,
  type WorkerAiResponse,
  type WorkerAiRuntime,
} from "../../ai/worker-entry.js";

const VALID_REQUEST_TYPES = new Set<WorkerAiRequest["type"]>([
  "ping",
  "init",
  "observe",
  "decide",
  "snapshot",
  "restore",
  "dispose",
]);

const VALID_AGENT_KINDS = new Set<string>([
  "uniform_random_v2",
  "aggressive_random_v2",
  "star_system_heuristic",
  "province_heuristic_v2",
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export type ParsedWorkerRequest =
  | { readonly ok: true; readonly request: WorkerAiRequest }
  | { readonly ok: false; readonly requestId: string; readonly message: string };

/**
 * Validates raw inbound `postMessage` payloads before dispatching into the AI runtime.
 * Returns a deterministic structured error description on malformed input.
 */
export function validateWorkerAiRequest(raw: unknown): ParsedWorkerRequest {
  if (!isPlainRecord(raw)) {
    return {
      ok: false,
      requestId: "unknown",
      message: "Worker request payload must be a non-null plain object.",
    };
  }

  const rawRequestId = raw["requestId"];
  const requestId =
    typeof rawRequestId === "string" && rawRequestId.trim().length > 0
      ? rawRequestId
      : "unknown";
  if (typeof rawRequestId !== "string" || rawRequestId.trim().length === 0) {
    return {
      ok: false,
      requestId,
      message: "Worker request must include a non-empty string requestId.",
    };
  }

  const rawType = raw["type"];
  if (typeof rawType !== "string" || !VALID_REQUEST_TYPES.has(rawType as WorkerAiRequest["type"])) {
    return {
      ok: false,
      requestId,
      message: `Unsupported worker request type: ${String(rawType)}.`,
    };
  }

  switch (rawType as WorkerAiRequest["type"]) {
    case "ping":
    case "snapshot":
    case "dispose":
      return { ok: true, request: raw as unknown as WorkerAiRequest };

    case "init": {
      if (typeof raw["agentKind"] !== "string" || !VALID_AGENT_KINDS.has(raw["agentKind"])) {
        return {
          ok: false,
          requestId,
          message: `Invalid init.agentKind: ${String(raw["agentKind"])}.`,
        };
      }
      if (typeof raw["agentSeed"] !== "string") {
        return {
          ok: false,
          requestId,
          message: "init.agentSeed must be a string.",
        };
      }
      if (!isPlainRecord(raw["publicRules"]) || !isPlainRecord(raw["roleSetup"]) || !isPlainRecord(raw["profile"])) {
        return {
          ok: false,
          requestId,
          message: "init request must include publicRules, roleSetup, and profile objects.",
        };
      }
      return { ok: true, request: raw as unknown as WorkerAiRequest };
    }

    case "observe": {
      if (!isPlainRecord(raw["batch"])) {
        return {
          ok: false,
          requestId,
          message: "observe request must include a batch object.",
        };
      }
      return { ok: true, request: raw as unknown as WorkerAiRequest };
    }

    case "decide": {
      if (
        typeof raw["promptOrdinal"] !== "number" ||
        !Number.isInteger(raw["promptOrdinal"]) ||
        typeof raw["kind"] !== "string" ||
        typeof raw["deadlinePhase"] !== "string" ||
        !isPlainRecord(raw["context"]) ||
        !isPlainRecord(raw["observed"])
      ) {
        return {
          ok: false,
          requestId,
          message: "decide request must include promptOrdinal, kind, deadlinePhase, context, and observed.",
        };
      }
      if (raw["legalActions"] === undefined && !Array.isArray(raw["candidateActions"])) {
        return {
          ok: false,
          requestId,
          message: "decide request must include either legalActions or candidateActions.",
        };
      }
      return { ok: true, request: raw as unknown as WorkerAiRequest };
    }

    case "restore": {
      if (
        !isPlainRecord(raw["snapshot"]) ||
        !isPlainRecord(raw["tail"]) ||
        !Array.isArray(raw["tailDecisions"])
      ) {
        return {
          ok: false,
          requestId,
          message: "restore request must include snapshot, tail, and tailDecisions.",
        };
      }
      return { ok: true, request: raw as unknown as WorkerAiRequest };
    }
  }
}

/**
 * Dispatches one raw inbound worker payload against a `WorkerAiRuntime`,
 * returning a deterministic `WorkerAiResponse` without throwing.
 */
export async function dispatchRawAiWorkerMessage(
  runtime: WorkerAiRuntime,
  raw: unknown,
): Promise<WorkerAiResponse> {
  const parsed = validateWorkerAiRequest(raw);
  if (!parsed.ok) {
    return {
      type: "error",
      requestId: parsed.requestId,
      code: "INVALID_REQUEST",
      message: parsed.message,
    };
  }
  return handleAiWorkerMessage(runtime, parsed.request);
}

const runtime: WorkerAiRuntime = createWorkerAiRuntime();
let messageQueue: Promise<void> = Promise.resolve();

if (typeof self !== "undefined" && typeof self.postMessage === "function") {
  self.onmessage = (event: MessageEvent<unknown>): void => {
    const payload = event.data;
    messageQueue = messageQueue.then(async () => {
      const response = await dispatchRawAiWorkerMessage(runtime, payload);
      self.postMessage(response);
    });
  };
}
