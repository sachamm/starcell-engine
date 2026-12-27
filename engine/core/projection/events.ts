import { deepCloneJson } from "../canonical.js";
import type { DomainEvent, EventLogEntry, LastKnownSnapshot } from "../events.js";
import type { EntityId, Role } from "../ids.js";
import type { BoardPatch, PresentationBeat } from "../presentation.js";

const INTERNAL_PAYLOAD_KEYS = new Set([
  "frameId",
  "transactionId",
  "globalSeq",
  "internalCausalParentId",
  "causalParentGlobalSeq",
  "procedureRoot",
  "summary",
  "patches",
]);

function sanitizeEventData(payload: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload)) {
    if (INTERNAL_PAYLOAD_KEYS.has(key) || value === undefined) {
      continue;
    }
    clean[key] = deepCloneJson(value);
  }
  return clean;
}

function extractSummary(event: DomainEvent): string {
  const raw = event.payload["summary"];
  if (typeof raw === "string" && raw.length > 0) {
    return raw;
  }
  return event.kind;
}

function extractProcedureRoot(event: DomainEvent): string | null {
  const raw = event.payload["procedureRoot"];
  return typeof raw === "string" && raw.length > 0 ? raw : null;
}

function extractPatches(event: DomainEvent): readonly BoardPatch[] {
  const raw = event.payload["patches"];
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: BoardPatch[] = [];
  for (const item of raw) {
    if (item !== null && typeof item === "object") {
      const rec = item as Record<string, unknown>;
      const kind = rec["kind"];
      const entityIds = rec["entityIds"];
      const detail = rec["detail"];
      if (
        typeof kind === "string" &&
        Array.isArray(entityIds) &&
        entityIds.every((id) => typeof id === "string") &&
        detail !== null &&
        typeof detail === "object"
      ) {
        out.push({
          kind,
          entityIds: [...(entityIds as EntityId[])],
          detail: deepCloneJson(detail as Record<string, unknown>),
        });
      }
    }
  }
  return out;
}

/**
 * Materializes viewer-local `EventLogEntry[]` from authoritative `DomainEvent[]`.
 *
 * Non-interference guarantees:
 * - Filters strictly to `visibility === "public" || visibility === viewerRole`.
 * - Assigns dense viewer-local sequential `seq` (`1, 2, 3, ...`) so hidden opponent events
 *   NEVER create sequence number gaps.
 * - Remaps `causalParentGlobalSeq` (if present in payload) to the viewer-local `seq` of that
 *   parent if visible to `viewerRole`, else `null`. Never leaks internal frame IDs or global
 *   transaction IDs.
 */
export function projectEventsForRole(
  events: readonly DomainEvent[] | undefined,
  viewerRole: Role,
  afterViewerSeq = 0,
): EventLogEntry[] {
  if (events === undefined || events.length === 0) {
    return [];
  }

  const globalToLocalSeq = new Map<number, number>();
  const entries: EventLogEntry[] = [];
  let localSeq = 0;

  for (const event of events) {
    if (event.visibility !== "public" && event.visibility !== viewerRole) {
      continue;
    }
    localSeq += 1;
    globalToLocalSeq.set(event.seq, localSeq);

    const parentGlobal = event.payload["causalParentGlobalSeq"];
    const causalParentSeq =
      typeof parentGlobal === "number" ? (globalToLocalSeq.get(parentGlobal) ?? null) : null;

    if (localSeq > afterViewerSeq) {
      entries.push({
        seq: localSeq,
        turn: event.turn,
        phase: event.phase,
        kind: event.kind,
        actorRole: event.actorRole,
        causalParentSeq,
        summary: extractSummary(event),
        data: sanitizeEventData(event.payload),
      });
    }
  }

  return entries;
}

/**
 * Counts how many events in `events` are visible to `viewerRole` (the viewer-local event cursor).
 */
export function countVisibleEventsForRole(
  events: readonly DomainEvent[] | undefined,
  viewerRole: Role,
): number {
  if (events === undefined || events.length === 0) {
    return 0;
  }
  let count = 0;
  for (const event of events) {
    if (event.visibility === "public" || event.visibility === viewerRole) {
      count += 1;
    }
  }
  return count;
}

/**
 * Materializes viewer-local `PresentationBeat[]` for events strictly after `afterViewerSeq`.
 * Causal parent references strictly point to viewer-local `seq` or `null`, and procedure roots
 * reference only public procedure strings.
 */
export function materializeBeatsForRole(
  events: readonly DomainEvent[] | undefined,
  viewerRole: Role,
  afterViewerSeq = 0,
): PresentationBeat[] {
  if (events === undefined || events.length === 0) {
    return [];
  }

  const globalToLocalSeq = new Map<number, number>();
  const beats: PresentationBeat[] = [];
  let localSeq = 0;

  for (const event of events) {
    if (event.visibility !== "public" && event.visibility !== viewerRole) {
      continue;
    }
    localSeq += 1;
    globalToLocalSeq.set(event.seq, localSeq);

    if (localSeq <= afterViewerSeq) {
      continue;
    }

    const parentGlobal = event.payload["causalParentGlobalSeq"];
    const causalParentSeq =
      typeof parentGlobal === "number" ? (globalToLocalSeq.get(parentGlobal) ?? null) : null;

    beats.push({
      beatId: `beat_${localSeq}`,
      seq: localSeq,
      kind: event.kind,
      actorRole: event.actorRole,
      causalParentSeq,
      procedureRoot: extractProcedureRoot(event),
      summary: extractSummary(event),
      detail: sanitizeEventData(event.payload),
      patches: extractPatches(event),
    });
  }

  return beats;
}

/**
 * Records an immutable `LastKnownSnapshot` for an entity, replacing any prior snapshot for the
 * same entityId while preserving all other snapshots untouched. Never auto-updated by hidden moves.
 */
export function recordLastKnownSnapshot(
  existing: readonly LastKnownSnapshot[],
  snapshot: LastKnownSnapshot,
): LastKnownSnapshot[] {
  const cloned = deepCloneJson(snapshot);
  const filtered = existing.filter((entry) => entry.entityId !== cloned.entityId);
  return [...filtered, cloned];
}
