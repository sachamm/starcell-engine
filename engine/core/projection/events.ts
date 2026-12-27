import type { UnitTemplateDef } from "../campaign.js";
import { deepCloneJson } from "../canonical.js";
import { ALL_DECISION_KINDS } from "../decisions.js";
import type { DomainEvent, EventLogEntry, LastKnownSnapshot, RevealGrant } from "../events.js";
import { ALL_FRAME_KINDS } from "../frames.js";
import type { EntityId, Role, UnitTemplateId } from "../ids.js";
import type { BoardPatch, PresentationBeat } from "../presentation.js";
import type { SecretBaseState, StarSystemBoardState } from "../state.js";
import { collectConcealedEnemyUnitIds } from "./military.js";

export interface EventProjectionOptions {
  readonly concealedEnemyUnitIds?: ReadonlySet<EntityId>;
  readonly overrideConcealedEnemyUnitIds?: ReadonlySet<EntityId>;
  readonly board?: StarSystemBoardState;
  readonly unitTemplatesById?: ReadonlyMap<UnitTemplateId, UnitTemplateDef>;
  readonly revealGrants?: readonly RevealGrant[];
}

export const ALLOWED_PROCEDURE_ROOTS: ReadonlySet<string> = new Set([
  ...ALL_DECISION_KINDS,
  ...ALL_FRAME_KINDS,
  "system.undo",
  "session.undo",
  "setup",
  "interphase",
  "turn.start",
  "turn.end",
  "game.over",
]);

export const ALLOWED_BOARD_PATCH_KINDS: ReadonlySet<string> = new Set([
  "unit_placed",
  "unit_moved",
  "unit_landed",
  "unit_removed",
  "unit_revealed",
  "unit_concealed",
  "operative_moved",
  "operative_wounded",
  "operative_captured",
  "operative_freed",
  "operative_eliminated",
  "planet_control",
  "planet_loyalty",
  "planet_pdb",
  "environ_camp",
  "environ_reaction",
  "mission_assigned",
  "mission_resolved",
  "mission_aborted",
  "combat_started",
  "combat_resolved",
  "search_resolved",
  "sensor_ping",
  "possession_changed",
  "transport_changed",
  "deck_changed",
  "intel_objective",
  "outcome_declared",
  "undo_applied",
]);

export const ALLOWED_LAST_KNOWN_FACT_KEYS: ReadonlySet<string> = new Set([
  "templateId",
  "environCombat",
  "spaceCombat",
  "mobile",
  "role",
  "category",
  "wounds",
  "detected",
  "lane",
  "possessionCount",
  "damaged",
  "status",
  "revealed",
]);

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

  if (options?.overrideConcealedEnemyUnitIds !== undefined) {
    for (const id of options.overrideConcealedEnemyUnitIds) {
      concealedUnitIds.add(id);
    }
  } else {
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
    }
  }
  if (options?.unitTemplatesById !== undefined) {
    // Derive sensitive enemy templates strictly from the fixed public catalog (independent of hidden board roster)
    // so free-text/key/patch redaction is observationally invariant to concealed enemy unit composition.
    for (const [tplId, tpl] of options.unitTemplatesById.entries()) {
      if (tpl.role !== viewerRole && tpl.hiddenStrength && tplId.length > 0) {
        concealedTemplateIds.add(tplId);
      }
    }
  } else if (options?.board !== undefined) {
    for (const id of concealedUnitIds) {
      const unit = options.board.units[id];
      if (unit !== undefined && unit.templateId.length > 0) {
        concealedTemplateIds.add(unit.templateId);
      }
    }
  }

  return { concealedUnitIds, concealedTemplateIds };
}

function isIdentCharCode(code: number): boolean {
  return (
    (code >= 48 && code <= 57) || // 0-9
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) || // a-z
    code === 95 || // _
    code === 45 // -
  );
}

function hasTokenBoundaryMatch(text: string, token: string): boolean {
  if (token.length === 0 || text.length < token.length) {
    return false;
  }
  let from = 0;
  while (from <= text.length - token.length) {
    const idx = text.indexOf(token, from);
    if (idx === -1) {
      return false;
    }
    const end = idx + token.length;
    const leftOk = idx === 0 || !isIdentCharCode(text.charCodeAt(idx - 1));
    const rightOk = end === text.length || !isIdentCharCode(text.charCodeAt(end));
    if (leftOk && rightOk) {
      return true;
    }
    from = idx + 1;
  }
  return false;
}

function replaceTokenBoundaryMatches(
  text: string,
  token: string,
  replacement: string,
): string {
  if (token.length === 0 || text.length < token.length) {
    return text;
  }
  let out = "";
  let cursor = 0;
  let searchFrom = 0;
  while (searchFrom <= text.length - token.length) {
    const idx = text.indexOf(token, searchFrom);
    if (idx === -1) {
      break;
    }
    const end = idx + token.length;
    const leftOk = idx === 0 || !isIdentCharCode(text.charCodeAt(idx - 1));
    const rightOk = end === text.length || !isIdentCharCode(text.charCodeAt(end));
    if (leftOk && rightOk) {
      out += text.slice(cursor, idx) + replacement;
      cursor = end;
      searchFrom = end;
    } else {
      searchFrom = idx + 1;
    }
  }
  if (cursor === 0) {
    return text;
  }
  return out + text.slice(cursor);
}

function containsAnyToken(text: string, tokens: ReadonlySet<string>): boolean {
  if (tokens.size === 0 || text.length === 0) {
    return false;
  }
  for (const token of tokens) {
    if (hasTokenBoundaryMatch(text, token)) {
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
  const sortedUnits = [...concealedUnitIds].sort((a, b) => b.length - a.length);
  for (const unitId of sortedUnits) {
    result = replaceTokenBoundaryMatches(result, unitId, "concealed unit");
  }
  if (summaryConcealedTemplates !== undefined) {
    const sortedTemplates = [...summaryConcealedTemplates].sort((a, b) => b.length - a.length);
    for (const tplId of sortedTemplates) {
      result = replaceTokenBoundaryMatches(result, tplId, "concealed unit");
    }
  }
  return result;
}

function collectSummaryConcealedTemplates(
  _text: string,
  _event: DomainEvent,
  _viewerRole: Role,
  _concealedUnitIds: ReadonlySet<EntityId>,
  concealedTemplateIds: ReadonlySet<string>,
  _board?: StarSystemBoardState,
): ReadonlySet<string> {
  // Use the catalog-derived concealedTemplateIds set directly so summary redaction is
  // independent of which concealed enemy templates are currently present on the board.
  return concealedTemplateIds;
}

function isInternalKey(key: string): boolean {
  return (
    INTERNAL_PAYLOAD_KEYS.has(key) ||
    key.startsWith("internal") ||
    key.startsWith("private") ||
    key.startsWith("hidden")
  );
}

function isViewerVisibleStructuredUnitId(
  id: string,
  fieldKey: string,
  concealedUnitIds: ReadonlySet<EntityId>,
  concealedTemplateIds: ReadonlySet<string>,
  unitTemplatesById: ReadonlyMap<UnitTemplateId, UnitTemplateDef> | undefined,
  board: StarSystemBoardState | undefined,
): boolean {
  if (id.length === 0) {
    return false;
  }
  if (concealedUnitIds.has(id) || containsAnyToken(id, concealedUnitIds)) {
    return false;
  }
  if (concealedTemplateIds.has(id) || containsAnyToken(id, concealedTemplateIds)) {
    return false;
  }
  if (unitTemplatesById?.has(id)) {
    return false;
  }
  if (board !== undefined) {
    if (board.units[id] !== undefined) {
      return !concealedUnitIds.has(id);
    }
    if (
      (fieldKey === "moverId" || fieldKey === "moverIds" || fieldKey === "cohortIds") &&
      (board.operatives[id] !== undefined || board.transports[id] !== undefined)
    ) {
      return true;
    }
    return false;
  }
  return true;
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
  unitTemplatesById?: ReadonlyMap<UnitTemplateId, UnitTemplateDef>,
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
        unitTemplatesById,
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
        board !== undefined
      ) {
        const unit = board.units[v];
        if (unit !== undefined && !concealedUnitIds.has(v)) {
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

    // Only exempt templates explicitly anchored by a verified visible unit on the board
    // strictly for structured UNIT_TEMPLATE_KEYS fields (never for sibling labels, composite keys, or nested records).
    const allowAnchoredTemplateField =
      !stripEnemyUnitFields && !hadConcealedUnitRef && anchoredVisibleTemplates.size > 0;
    const childRedactTemplates =
      redactTemplates || hadConcealedUnitRef || concealedTemplateIds.size > 0;

    const isAllowedTemplateRef = (tpl: string): boolean => {
      if (tpl.length === 0) {
        return false;
      }
      if (allowAnchoredTemplateField && anchoredVisibleTemplates.has(tpl)) {
        return true;
      }
      if (hadConcealedUnitRef || stripEnemyUnitFields) {
        return false;
      }
      if (concealedTemplateIds.has(tpl) || containsAnyToken(tpl, concealedTemplateIds)) {
        return false;
      }
      if (unitTemplatesById !== undefined) {
        const tplDef = unitTemplatesById.get(tpl);
        if (tplDef === undefined) {
          return false;
        }
        return viewerRole === undefined || tplDef.role === viewerRole || !tplDef.hiddenStrength;
      }
      return true;
    };

    for (const [key, child] of Object.entries(rec)) {
      if (
        isInternalKey(key) ||
        concealedUnitIds.has(key) ||
        containsAnyToken(key, concealedUnitIds) ||
        (childRedactTemplates && containsAnyToken(key, concealedTemplateIds)) ||
        child === undefined
      ) {
        continue;
      }
      if (SINGLE_UNIT_ID_KEYS.has(key)) {
        if (
          stripEnemyUnitFields ||
          typeof child !== "string" ||
          !isViewerVisibleStructuredUnitId(
            child,
            key,
            concealedUnitIds,
            concealedTemplateIds,
            unitTemplatesById,
            board,
          )
        ) {
          continue;
        }
        clean[key] = child;
        continue;
      }
      if (UNIT_TEMPLATE_KEYS.has(key)) {
        if (typeof child === "string") {
          if (isAllowedTemplateRef(child)) {
            clean[key] = child;
          }
          continue;
        }
        if (Array.isArray(child)) {
          const visibleTpls = child.filter(
            (item): item is string => typeof item === "string" && isAllowedTemplateRef(item),
          );
          if (!stripEnemyUnitFields || visibleTpls.length > 0) {
            clean[key] = visibleTpls;
          }
          continue;
        }
        continue;
      }
      if (ARRAY_UNIT_ID_KEYS.has(key) && Array.isArray(child)) {
        if (stripEnemyUnitFields && concealedUnitIds.size === 0 && board === undefined) {
          // Without board visibility info on an enemy concealed-sensitive event, omit raw unitId arrays entirely.
          continue;
        }
        // Only retain valid, viewer-visible entity IDs (reject malformed/nested objects, templates, and unknown/concealed IDs).
        const visibleIds = child.filter(
          (id): id is string =>
            typeof id === "string" &&
            isViewerVisibleStructuredUnitId(
              id,
              key,
              concealedUnitIds,
              concealedTemplateIds,
              unitTemplatesById,
              board,
            ),
        );
        if (!stripEnemyUnitFields || visibleIds.length > 0) {
          clean[key] = visibleIds;
        }
        continue;
      }

      const sanitized = sanitizeValueRecursive(
        child,
        concealedUnitIds,
        concealedTemplateIds,
        stripEnemyUnitFields,
        childRedactTemplates,
        depth + 1,
        viewerRole,
        board,
        unitTemplatesById,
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
  unitTemplatesById?: ReadonlyMap<UnitTemplateId, UnitTemplateDef>,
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
    unitTemplatesById,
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

export function extractProcedureRoot(event: DomainEvent): string | null {
  const raw = event.payload["procedureRoot"];
  if (typeof raw !== "string" || raw.length === 0) {
    return null;
  }
  return ALLOWED_PROCEDURE_ROOTS.has(raw) ? raw : null;
}

function extractPatches(
  event: DomainEvent,
  viewerRole: Role,
  concealedUnitIds: ReadonlySet<EntityId>,
  concealedTemplateIds: ReadonlySet<string>,
  board?: StarSystemBoardState,
  unitTemplatesById?: ReadonlyMap<UnitTemplateId, UnitTemplateDef>,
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
        ALLOWED_BOARD_PATCH_KINDS.has(kind) &&
        Array.isArray(entityIds) &&
        entityIds.every((id) => typeof id === "string") &&
        detail !== null &&
        typeof detail === "object" &&
        !Array.isArray(detail)
      ) {
        const filteredEntityIds = (entityIds as EntityId[]).filter(
          (id) =>
            id.length > 0 &&
            !concealedUnitIds.has(id) &&
            !containsAnyToken(id, concealedUnitIds) &&
            !concealedTemplateIds.has(id) &&
            !containsAnyToken(id, concealedTemplateIds) &&
            !(unitTemplatesById?.has(id) ?? false),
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
          unitTemplatesById,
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
  const data = sanitizeEventData(
    event,
    viewerRole,
    concealedUnitIds,
    concealedTemplateIds,
    options?.board,
    options?.unitTemplatesById,
  );
  const patches = extractPatches(
    event,
    viewerRole,
    concealedUnitIds,
    concealedTemplateIds,
    options?.board,
    options?.unitTemplatesById,
  );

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
          options?.unitTemplatesById,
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
        options?.unitTemplatesById,
      ),
      patches: extractPatches(
        event,
        viewerRole,
        concealedUnitIds,
        concealedTemplateIds,
        options?.board,
        options?.unitTemplatesById,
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

function isKnownBoardEntity(board: StarSystemBoardState, entityId: EntityId): boolean {
  return (
    board.units[entityId] !== undefined ||
    board.operatives[entityId] !== undefined ||
    board.transports[entityId] !== undefined ||
    board.possessions[entityId] !== undefined ||
    board.missionGroups[entityId] !== undefined ||
    board.environs[entityId] !== undefined ||
    board.planets[entityId] !== undefined
  );
}

/**
 * Projects and sanitizes `LastKnownSnapshot[]` for `viewerRole`, enforcing entity validity,
 * viewer-local sequence/turn bounds, and authorized disclosure fact keys.
 */
export function projectLastKnownForRole(
  snapshots: readonly LastKnownSnapshot[] | undefined,
  viewerRole: Role,
  maxViewerSeq: number,
  currentTurn: number,
  board?: StarSystemBoardState,
  secretBase?: SecretBaseState,
): LastKnownSnapshot[] {
  if (!Array.isArray(snapshots) || snapshots.length === 0) {
    return [];
  }
  const hiddenSecretBaseLoc =
    secretBase !== undefined &&
    !secretBase.revealed &&
    viewerRole !== "insurgent" &&
    secretBase.locationId !== null
      ? secretBase.locationId
      : null;

  const out: LastKnownSnapshot[] = [];
  const seen = new Set<EntityId>();
  for (const snap of snapshots) {
    if (snap === null || typeof snap !== "object" || Array.isArray(snap)) {
      continue;
    }
    if (typeof snap.entityId !== "string" || snap.entityId.length === 0 || seen.has(snap.entityId)) {
      continue;
    }
    if (board !== undefined && !isKnownBoardEntity(board, snap.entityId)) {
      continue;
    }
    if (
      typeof snap.observedTurn !== "number" ||
      !Number.isSafeInteger(snap.observedTurn) ||
      snap.observedTurn < 1 ||
      snap.observedTurn > currentTurn
    ) {
      continue;
    }
    if (
      typeof snap.observedSeq !== "number" ||
      !Number.isSafeInteger(snap.observedSeq) ||
      snap.observedSeq < 0 ||
      snap.observedSeq > maxViewerSeq
    ) {
      continue;
    }
    if (snap.observedEnviron !== null) {
      if (typeof snap.observedEnviron !== "string" || snap.observedEnviron.length === 0) {
        continue;
      }
      if (board !== undefined && board.environs[snap.observedEnviron] === undefined) {
        continue;
      }
    }
    if (
      snap.disclosedFacts === null ||
      typeof snap.disclosedFacts !== "object" ||
      Array.isArray(snap.disclosedFacts)
    ) {
      continue;
    }
    const cleanFacts: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(snap.disclosedFacts)) {
      if (!ALLOWED_LAST_KNOWN_FACT_KEYS.has(k)) {
        continue;
      }
      if (
        v !== null &&
        typeof v !== "boolean" &&
        typeof v !== "number" &&
        typeof v !== "string"
      ) {
        continue;
      }
      if (typeof v === "number" && !Number.isFinite(v)) {
        continue;
      }
      if (
        typeof v === "string" &&
        hiddenSecretBaseLoc !== null &&
        hasTokenBoundaryMatch(v, hiddenSecretBaseLoc)
      ) {
        continue;
      }
      if (k === "templateId" && board !== undefined) {
        const unit = board.units[snap.entityId];
        if (unit === undefined || v !== unit.templateId) {
          continue;
        }
      }
      cleanFacts[k] = v;
    }
    seen.add(snap.entityId);
    out.push({
      entityId: snap.entityId,
      observedTurn: snap.observedTurn,
      observedSeq: snap.observedSeq,
      observedEnviron: snap.observedEnviron,
      disclosedFacts: cleanFacts,
    });
  }
  return out;
}
