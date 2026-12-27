import type { UnitTemplateDef } from "../campaign.js";
import { deepCloneJson } from "../canonical.js";
import type { DomainEvent, EventLogEntry, LastKnownSnapshot, RevealGrant } from "../events.js";
import type { EntityId, Role, UnitTemplateId } from "../ids.js";
import type { BoardPatch, PresentationBeat } from "../presentation.js";
import type { StarSystemBoardState } from "../state.js";
import { collectConcealedEnemyUnitIds } from "./military.js";

export interface EventProjectionOptions {
  readonly concealedEnemyUnitIds?: ReadonlySet<EntityId>;
  readonly board?: StarSystemBoardState;
  readonly unitTemplatesById?: ReadonlyMap<UnitTemplateId, UnitTemplateDef>;
  readonly revealGrants?: readonly RevealGrant[];
}

const INTERNAL_PAYLOAD_KEYS = new Set([
  "frameId",
  "transactionId",
  "globalSeq",
  "internalCausalParentId",
  "causalParentGlobalSeq",
  "procedureRoot",
  "summary",
  "publicSummary",
  "actorSummary",
  "roleSummaries",
  "rolePayloads",
  "rolePatches",
  "patches",
  "restoredCheckpointRevision",
  "checkpointAuthoritativeRevision",
  "authoritativeRevision",
  "secret",
  "hiddenDetails",
  "privateByRole",
]);

const SINGLE_UNIT_ID_KEYS = new Set([
  "unitId",
  "moverId",
  "escortUnitId",
  "reinforcementUnitId",
  "withheldUnitId",
]);

const ARRAY_UNIT_ID_KEYS = new Set([
  "unitIds",
  "moverIds",
  "escortUnitIds",
  "escortIds",
  "movedUnitIds",
  "reinforcementUnitIds",
  "withheldUnitIds",
  "removedUnitIds",
  "cohortIds",
  "survivingUnitIds",
  "participatingUnitIds",
  "defenderUnitIds",
  "attackerUnitIds",
  "selectedUnitIds",
]);

const UNIT_TEMPLATE_KEYS = new Set([
  "unitTemplateId",
  "templateId",
  "unitTemplateIds",
  "templateIds",
]);

const CONCEALED_UNIT_EVENT_PREFIXES = [
  "reinforcement.",
  "movement.",
  "reaction.",
  "escort.",
  "ops.move",
  "ops.begin_movement",
];

function isConcealedSensitiveEnemyEvent(event: DomainEvent, viewerRole: Role): boolean {
  if (event.actorRole === null || event.actorRole === viewerRole) {
    return false;
  }
  if (event.payload["revealed"] === true) {
    return false;
  }
  return CONCEALED_UNIT_EVENT_PREFIXES.some((prefix) => event.kind.startsWith(prefix));
}

function buildConcealedUnitSets(
  viewerRole: Role,
  options?: EventProjectionOptions,
): {
  readonly concealedUnitIds: ReadonlySet<EntityId>;
  readonly concealedTemplateIds: ReadonlySet<string>;
} {
  const concealedUnitIds = new Set<EntityId>();
  const concealedTemplateIds = new Set<string>();

  if (options?.concealedEnemyUnitIds !== undefined) {
    for (const id of options.concealedEnemyUnitIds) {
      concealedUnitIds.add(id);
    }
  }
  if (options?.board !== undefined) {
    const fromBoard = collectConcealedEnemyUnitIds(options.board, viewerRole, {
      ...(options.unitTemplatesById !== undefined
        ? { unitTemplatesById: options.unitTemplatesById }
        : {}),
      ...(options.revealGrants !== undefined ? { revealGrants: options.revealGrants } : {}),
    });
    for (const id of fromBoard) {
      concealedUnitIds.add(id);
    }
    for (const id of concealedUnitIds) {
      const unit = options.board.units[id];
      if (unit !== undefined && unit.templateId.length > 0) {
        concealedTemplateIds.add(unit.templateId);
      }
    }
  }

  return { concealedUnitIds, concealedTemplateIds };
}

function containsAnyToken(text: string, tokens: ReadonlySet<string>): boolean {
  if (tokens.size === 0 || text.length === 0) {
    return false;
  }
  for (const token of tokens) {
    if (token.length > 0 && text.includes(token)) {
      return true;
    }
  }
  return false;
}

function redactStringSecrets(
  text: string,
  concealedUnitIds: ReadonlySet<EntityId>,
  summaryConcealedTemplates?: ReadonlySet<string>,
): string {
  let result = text;
  for (const unitId of concealedUnitIds) {
    if (unitId.length > 0 && result.includes(unitId)) {
      result = result.split(unitId).join("concealed unit");
    }
  }
  if (summaryConcealedTemplates !== undefined) {
    for (const tplId of summaryConcealedTemplates) {
      if (tplId.length > 0 && result.includes(tplId)) {
        result = result.split(tplId).join("concealed unit");
      }
    }
  }
  return result;
}

function hasExactEntityToken(text: string, token: string): boolean {
  if (token.length === 0 || text.length === 0) {
    return false;
  }
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`).test(text);
}

function collectSummaryConcealedTemplates(
  text: string,
  _event: DomainEvent,
  viewerRole: Role,
  concealedUnitIds: ReadonlySet<EntityId>,
  concealedTemplateIds: ReadonlySet<string>,
  board?: StarSystemBoardState,
): ReadonlySet<string> {
  const out = new Set<string>();
  if (concealedUnitIds.size === 0 && concealedTemplateIds.size === 0) {
    return out;
  }
  // Only exempt a template if the summary has NO concealed unit token AND explicitly mentions a verified visible unit by exact token boundary.
  const visibleAnchoredTemplates = new Set<string>();
  if (board !== undefined && !containsAnyToken(text, concealedUnitIds)) {
    for (const unit of Object.values(board.units)) {
      if (
        !concealedUnitIds.has(unit.id) &&
        unit.id.length > 0 &&
        hasExactEntityToken(text, unit.id) &&
        (unit.role === viewerRole || unit.revealed)
      ) {
        visibleAnchoredTemplates.add(unit.templateId);
      }
    }
  }
  for (const tplId of concealedTemplateIds) {
    if (!visibleAnchoredTemplates.has(tplId)) {
      out.add(tplId);
    }
  }
  if (board !== undefined) {
    for (const unitId of concealedUnitIds) {
      const unit = board.units[unitId];
      if (unit !== undefined && !visibleAnchoredTemplates.has(unit.templateId)) {
        out.add(unit.templateId);
      }
    }
  }
  return out;
}

function isInternalKey(key: string): boolean {
  return (
    INTERNAL_PAYLOAD_KEYS.has(key) ||
    key.startsWith("internal") ||
    key.startsWith("private") ||
    key.startsWith("hidden")
  );
}

function sanitizeValueRecursive(
  value: unknown,
  concealedUnitIds: ReadonlySet<EntityId>,
  concealedTemplateIds: ReadonlySet<string>,
  stripEnemyUnitFields: boolean,
  redactTemplates: boolean,
  depth: number,
  viewerRole?: Role,
  board?: StarSystemBoardState,
): unknown {
  if (depth > 8) {
    return undefined;
  }
  if (value === null || typeof value === "boolean" || typeof value === "number") {
    return value;
  }
  if (typeof value === "string") {
    if (concealedUnitIds.has(value)) {
      return undefined;
    }
    const shouldRedactTpls =
      redactTemplates || stripEnemyUnitFields || containsAnyToken(value, concealedUnitIds);
    return redactStringSecrets(
      value,
      concealedUnitIds,
      shouldRedactTpls ? concealedTemplateIds : undefined,
    );
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) {
      if (typeof item === "string" && concealedUnitIds.has(item)) {
        continue;
      }
      const sanitized = sanitizeValueRecursive(
        item,
        concealedUnitIds,
        concealedTemplateIds,
        stripEnemyUnitFields,
        redactTemplates,
        depth + 1,
        viewerRole,
        board,
      );
      if (sanitized !== undefined) {
        out.push(sanitized);
      }
    }
    return out;
  }
  if (typeof value === "object") {
    const rec = value as Record<string, unknown>;
    const clean: Record<string, unknown> = {};
    let hadConcealedUnitRef = stripEnemyUnitFields;

    // First pass: check if THIS object specifically references a concealed enemy unit
    // and resolve any verified visible unit anchors against the board (exempting ONLY their own templateId).
    const anchoredVisibleTemplates = new Set<string>();
    for (const [k, v] of Object.entries(rec)) {
      if (concealedUnitIds.has(k) || containsAnyToken(k, concealedUnitIds)) {
        hadConcealedUnitRef = true;
      }
      if (typeof v === "string" && (concealedUnitIds.has(v) || containsAnyToken(v, concealedUnitIds))) {
        hadConcealedUnitRef = true;
      }
      if (
        SINGLE_UNIT_ID_KEYS.has(k) &&
        typeof v === "string" &&
        v.length > 0 &&
        !concealedUnitIds.has(v) &&
        !containsAnyToken(v, concealedUnitIds) &&
        board !== undefined
      ) {
        const unit = board.units[v];
        if (unit !== undefined && (viewerRole === undefined || unit.role === viewerRole || unit.revealed)) {
          anchoredVisibleTemplates.add(unit.templateId);
        }
      }
      if (
        Array.isArray(v) &&
        v.some(
          (x) =>
            typeof x === "string" &&
            (concealedUnitIds.has(x) || containsAnyToken(x, concealedUnitIds)),
        )
      ) {
        hadConcealedUnitRef = true;
      }
    }

    // Only exempt templates explicitly anchored by a verified visible unit on the board (and never on enemy-sensitive/concealed objects).
    let effectiveConcealedTemplates = concealedTemplateIds;
    if (!stripEnemyUnitFields && !hadConcealedUnitRef && anchoredVisibleTemplates.size > 0) {
      const filtered = new Set<string>();
      for (const tpl of concealedTemplateIds) {
        if (!anchoredVisibleTemplates.has(tpl)) {
          filtered.add(tpl);
        }
      }
      effectiveConcealedTemplates = filtered;
    }

    const childRedactTemplates =
      redactTemplates || hadConcealedUnitRef || effectiveConcealedTemplates.size > 0;

    for (const [key, child] of Object.entries(rec)) {
      if (
        isInternalKey(key) ||
        concealedUnitIds.has(key) ||
        containsAnyToken(key, concealedUnitIds) ||
        (childRedactTemplates && containsAnyToken(key, effectiveConcealedTemplates)) ||
        child === undefined
      ) {
        continue;
      }
      if (SINGLE_UNIT_ID_KEYS.has(key)) {
        if (
          stripEnemyUnitFields ||
          (typeof child === "string" &&
            (concealedUnitIds.has(child) || containsAnyToken(child, concealedUnitIds)))
        ) {
          continue;
        }
      }
      if (UNIT_TEMPLATE_KEYS.has(key)) {
        if (
          hadConcealedUnitRef ||
          stripEnemyUnitFields ||
          (childRedactTemplates &&
            typeof child === "string" &&
            (effectiveConcealedTemplates.has(child) ||
              containsAnyToken(child, effectiveConcealedTemplates)))
        ) {
          continue;
        }
      }
      if (ARRAY_UNIT_ID_KEYS.has(key) && Array.isArray(child)) {
        if (stripEnemyUnitFields && concealedUnitIds.size === 0) {
          // Without board visibility info on an enemy concealed-sensitive event, omit raw unitId arrays entirely.
          continue;
        }
        // Only retain valid, non-concealed string IDs (reject malformed/nested object entries in ID arrays).
        const visibleIds = child.filter(
          (id): id is string =>
            typeof id === "string" &&
            !concealedUnitIds.has(id) &&
            !containsAnyToken(id, concealedUnitIds),
        );
        if (!stripEnemyUnitFields || visibleIds.length > 0) {
          clean[key] = visibleIds;
        }
        continue;
      }

      // Scope visible-anchor template exemptions strictly to THIS object's own direct fields;
      // pass the original concealedTemplateIds into nested objects/arrays so each nested record is evaluated independently.
      const nextTemplateSet =
        typeof child === "string" ? effectiveConcealedTemplates : concealedTemplateIds;
      const sanitized = sanitizeValueRecursive(
        child,
        concealedUnitIds,
        nextTemplateSet,
        stripEnemyUnitFields,
        childRedactTemplates,
        depth + 1,
        viewerRole,
        board,
      );
      if (sanitized !== undefined) {
        clean[key] = sanitized;
      }
    }
    return clean;
  }
  return undefined;
}

function selectRolePayloadSource(
  event: DomainEvent,
  viewerRole: Role,
): Readonly<Record<string, unknown>> {
  const rolePayloads = event.payload["rolePayloads"];
  if (rolePayloads !== null && typeof rolePayloads === "object" && !Array.isArray(rolePayloads)) {
    const specific = (rolePayloads as Record<string, unknown>)[viewerRole];
    if (specific !== null && typeof specific === "object" && !Array.isArray(specific)) {
      return specific as Readonly<Record<string, unknown>>;
    }
  }
  return event.payload;
}

function sanitizeEventData(
  event: DomainEvent,
  viewerRole: Role,
  concealedUnitIds: ReadonlySet<EntityId>,
  concealedTemplateIds: ReadonlySet<string>,
  board?: StarSystemBoardState,
): Readonly<Record<string, unknown>> {
  const source = selectRolePayloadSource(event, viewerRole);
  const stripEnemyUnitFields = isConcealedSensitiveEnemyEvent(event, viewerRole);
  const sanitized = sanitizeValueRecursive(
    source,
    concealedUnitIds,
    concealedTemplateIds,
    stripEnemyUnitFields,
    stripEnemyUnitFields,
    0,
    viewerRole,
    board,
  );
  if (sanitized !== null && typeof sanitized === "object" && !Array.isArray(sanitized)) {
    return sanitized as Readonly<Record<string, unknown>>;
  }
  return {};
}

function extractSummary(
  event: DomainEvent,
  viewerRole: Role,
  concealedUnitIds: ReadonlySet<EntityId>,
  concealedTemplateIds: ReadonlySet<string>,
  board?: StarSystemBoardState,
): string {
  const roleSummaries = event.payload["roleSummaries"];
  if (roleSummaries !== null && typeof roleSummaries === "object" && !Array.isArray(roleSummaries)) {
    const specific = (roleSummaries as Record<string, unknown>)[viewerRole];
    if (typeof specific === "string" && specific.length > 0) {
      const tplSet = collectSummaryConcealedTemplates(
        specific,
        event,
        viewerRole,
        concealedUnitIds,
        concealedTemplateIds,
        board,
      );
      return redactStringSecrets(specific, concealedUnitIds, tplSet);
    }
  }

  if (event.actorRole === viewerRole) {
    const actorSummary = event.payload["actorSummary"];
    if (typeof actorSummary === "string" && actorSummary.length > 0) {
      const tplSet = collectSummaryConcealedTemplates(
        actorSummary,
        event,
        viewerRole,
        concealedUnitIds,
        concealedTemplateIds,
        board,
      );
      return redactStringSecrets(actorSummary, concealedUnitIds, tplSet);
    }
  } else {
    const publicSummary = event.payload["publicSummary"];
    if (typeof publicSummary === "string" && publicSummary.length > 0) {
      const tplSet = collectSummaryConcealedTemplates(
        publicSummary,
        event,
        viewerRole,
        concealedUnitIds,
        concealedTemplateIds,
        board,
      );
      return redactStringSecrets(publicSummary, concealedUnitIds, tplSet);
    }
  }

  const raw = event.payload["summary"];
  if (typeof raw === "string" && raw.length > 0) {
    const tplSet = collectSummaryConcealedTemplates(
      raw,
      event,
      viewerRole,
      concealedUnitIds,
      concealedTemplateIds,
      board,
    );
    return redactStringSecrets(raw, concealedUnitIds, tplSet);
  }
  return event.kind;
}

function extractProcedureRoot(event: DomainEvent): string | null {
  const raw = event.payload["procedureRoot"];
  return typeof raw === "string" && raw.length > 0 ? raw : null;
}

function extractPatches(
  event: DomainEvent,
  viewerRole: Role,
  concealedUnitIds: ReadonlySet<EntityId>,
  concealedTemplateIds: ReadonlySet<string>,
  board?: StarSystemBoardState,
): readonly BoardPatch[] {
  let raw: unknown = event.payload["patches"];
  const rolePatches = event.payload["rolePatches"];
  if (rolePatches !== null && typeof rolePatches === "object" && !Array.isArray(rolePatches)) {
    const specific = (rolePatches as Record<string, unknown>)[viewerRole];
    if (Array.isArray(specific)) {
      raw = specific;
    }
  }
  if (!Array.isArray(raw)) {
    return [];
  }
  const stripEnemyUnitFields = isConcealedSensitiveEnemyEvent(event, viewerRole);
  const redactTemplates = stripEnemyUnitFields || concealedTemplateIds.size > 0;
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
        typeof detail === "object" &&
        !Array.isArray(detail)
      ) {
        const filteredEntityIds = (entityIds as EntityId[]).filter(
          (id) =>
            !concealedUnitIds.has(id) &&
            !containsAnyToken(id, concealedUnitIds) &&
            !concealedTemplateIds.has(id) &&
            !containsAnyToken(id, concealedTemplateIds),
        );
        const sanitizedDetail = sanitizeValueRecursive(
          detail,
          concealedUnitIds,
          concealedTemplateIds,
          stripEnemyUnitFields,
          redactTemplates,
          0,
          viewerRole,
          board,
        );
        out.push({
          kind,
          entityIds: filteredEntityIds,
          detail:
            sanitizedDetail !== null &&
            typeof sanitizedDetail === "object" &&
            !Array.isArray(sanitizedDetail)
              ? (sanitizedDetail as Record<string, unknown>)
              : {},
        });
      }
    }
  }
  return out;
}

/**
 * Materializes a single viewer-local `EventLogEntry` + `PresentationBeat` at event occurrence.
 */
export function materializeSingleEventForRole(
  event: DomainEvent,
  viewerRole: Role,
  localSeq: number,
  globalToLocalSeq: ReadonlyMap<number, number>,
  options?: EventProjectionOptions,
): { readonly entry: EventLogEntry; readonly beat: PresentationBeat } {
  const { concealedUnitIds, concealedTemplateIds } = buildConcealedUnitSets(viewerRole, options);
  const parentGlobal = event.payload["causalParentGlobalSeq"];
  const causalParentSeq =
    typeof parentGlobal === "number" ? (globalToLocalSeq.get(parentGlobal) ?? null) : null;
  const summary = extractSummary(
    event,
    viewerRole,
    concealedUnitIds,
    concealedTemplateIds,
    options?.board,
  );
  const data = sanitizeEventData(event, viewerRole, concealedUnitIds, concealedTemplateIds, options?.board);
  const patches = extractPatches(event, viewerRole, concealedUnitIds, concealedTemplateIds, options?.board);

  return {
    entry: {
      seq: localSeq,
      turn: event.turn,
      phase: event.phase,
      kind: event.kind,
      actorRole: event.actorRole,
      causalParentSeq,
      summary,
      data,
    },
    beat: {
      beatId: `beat_${localSeq}`,
      seq: localSeq,
      kind: event.kind,
      actorRole: event.actorRole,
      causalParentSeq,
      procedureRoot: extractProcedureRoot(event),
      summary,
      detail: deepCloneJson(data),
      patches,
    },
  };
}

/**
 * Materializes viewer-local `EventLogEntry[]` from authoritative `DomainEvent[]`.
 */
export function projectEventsForRole(
  events: readonly DomainEvent[] | undefined,
  viewerRole: Role,
  afterViewerSeq = 0,
  options?: EventProjectionOptions,
): EventLogEntry[] {
  if (events === undefined || events.length === 0) {
    return [];
  }

  const { concealedUnitIds, concealedTemplateIds } = buildConcealedUnitSets(viewerRole, options);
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
        summary: extractSummary(
          event,
          viewerRole,
          concealedUnitIds,
          concealedTemplateIds,
          options?.board,
        ),
        data: sanitizeEventData(
          event,
          viewerRole,
          concealedUnitIds,
          concealedTemplateIds,
          options?.board,
        ),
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
 */
export function materializeBeatsForRole(
  events: readonly DomainEvent[] | undefined,
  viewerRole: Role,
  afterViewerSeq = 0,
  options?: EventProjectionOptions,
): PresentationBeat[] {
  if (events === undefined || events.length === 0) {
    return [];
  }

  const { concealedUnitIds, concealedTemplateIds } = buildConcealedUnitSets(viewerRole, options);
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
      summary: extractSummary(
        event,
        viewerRole,
        concealedUnitIds,
        concealedTemplateIds,
        options?.board,
      ),
      detail: sanitizeEventData(
        event,
        viewerRole,
        concealedUnitIds,
        concealedTemplateIds,
        options?.board,
      ),
      patches: extractPatches(
        event,
        viewerRole,
        concealedUnitIds,
        concealedTemplateIds,
        options?.board,
      ),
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
