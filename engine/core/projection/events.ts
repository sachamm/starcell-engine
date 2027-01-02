import type { UnitTemplateDef } from "../campaign.js";
import { deepCloneJson } from "../canonical.js";
import { ALL_DECISION_KINDS } from "../decisions.js";
import type { DomainEvent, EventLogEntry, LastKnownSnapshot, RevealGrant } from "../events.js";
import { ALL_FRAME_KINDS } from "../frames.js";
import type { EntityId, Role, UnitTemplateId } from "../ids.js";
import type { BoardPatch, PresentationBeat } from "../presentation.js";
import type { SecretBaseState, StarSystemBoardState } from "../state.js";
import { collectConcealedEnemyUnitIds, isUnitVisibleToViewer } from "./military.js";

export interface EventProjectionOptions {
  readonly concealedEnemyUnitIds?: ReadonlySet<EntityId>;
  readonly overrideConcealedEnemyUnitIds?: ReadonlySet<EntityId>;
  readonly board?: StarSystemBoardState;
  readonly unitTemplatesById?: ReadonlyMap<UnitTemplateId, UnitTemplateDef>;
  readonly keepMobileRevealed?: boolean;
  readonly currentTurn?: number;
  readonly revealGrants?: readonly RevealGrant[];
}

export const ALLOWED_PROCEDURE_ROOTS: ReadonlySet<string> = new Set([
  ...ALL_DECISION_KINDS,
  ...ALL_FRAME_KINDS,
  "system.undo",
  "system.phaseRewind",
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
        ...(options.keepMobileRevealed !== undefined
          ? { keepMobileRevealed: options.keepMobileRevealed }
          : {}),
        ...(options.currentTurn !== undefined ? { currentTurn: options.currentTurn } : {}),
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

function isAlphaNumCharCode(code: number): boolean {
  return (
    (code >= 48 && code <= 57) || // 0-9
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) // a-z
  );
}

function buildPreservedVisibleTokens(
  concealedUnitIds: ReadonlySet<EntityId>,
  concealedTemplateIds: ReadonlySet<string>,
  board?: StarSystemBoardState,
  unitTemplatesById?: ReadonlyMap<UnitTemplateId, UnitTemplateDef>,
): readonly string[] {
  const tokens = new Set<string>();
  if (board !== undefined) {
    for (const id of Object.keys(board.units)) {
      if (id.length > 0 && !concealedUnitIds.has(id)) {
        tokens.add(id);
      }
    }
    for (const id of Object.keys(board.operatives)) {
      if (id.length > 0 && !concealedUnitIds.has(id)) tokens.add(id);
    }
    for (const id of Object.keys(board.environs)) {
      if (id.length > 0 && !concealedUnitIds.has(id)) tokens.add(id);
    }
    for (const id of Object.keys(board.planets)) {
      if (id.length > 0 && !concealedUnitIds.has(id)) tokens.add(id);
    }
    for (const id of Object.keys(board.possessions)) {
      if (id.length > 0 && !concealedUnitIds.has(id)) tokens.add(id);
    }
    for (const id of Object.keys(board.transports)) {
      if (id.length > 0 && !concealedUnitIds.has(id)) tokens.add(id);
    }
    for (const id of Object.keys(board.missionGroups)) {
      if (id.length > 0 && !concealedUnitIds.has(id)) tokens.add(id);
    }
  }
  if (unitTemplatesById !== undefined) {
    for (const tplId of unitTemplatesById.keys()) {
      if (tplId.length > 0 && !concealedTemplateIds.has(tplId)) {
        tokens.add(tplId);
      }
    }
  }
  return [...tokens].sort((a, b) => b.length - a.length);
}

function matchesAtAlphaNumBoundary(text: string, token: string, pos: number): boolean {
  if (token.length === 0 || pos + token.length > text.length) {
    return false;
  }
  if (!text.startsWith(token, pos)) {
    return false;
  }
  const end = pos + token.length;
  const leftOk = pos === 0 || !isAlphaNumCharCode(text.charCodeAt(pos - 1));
  const rightOk = end === text.length || !isAlphaNumCharCode(text.charCodeAt(end));
  return leftOk && rightOk;
}

export function hasTokenBoundaryMatch(text: string, token: string): boolean {
  if (token.length === 0 || text.length < token.length) {
    return false;
  }
  let from = 0;
  while (from <= text.length - token.length) {
    const idx = text.indexOf(token, from);
    if (idx === -1) {
      return false;
    }
    if (matchesAtAlphaNumBoundary(text, token, idx)) {
      return true;
    }
    from = idx + 1;
  }
  return false;
}

function findNextLongestTokenMatch(
  text: string,
  pos: number,
  sortedSecrets: readonly string[],
  sortedVisible: readonly string[],
): { readonly kind: "secret" | "visible"; readonly len: number } | null {
  let bestSecretLen = 0;
  for (const secret of sortedSecrets) {
    if (matchesAtAlphaNumBoundary(text, secret, pos)) {
      bestSecretLen = secret.length;
      break;
    }
  }
  let bestVisibleLen = 0;
  for (const vis of sortedVisible) {
    if (matchesAtAlphaNumBoundary(text, vis, pos)) {
      bestVisibleLen = vis.length;
      break;
    }
  }
  // Equal-length conflicts always resolve in favor of concealment.
  if (bestSecretLen > 0 && bestSecretLen >= bestVisibleLen) {
    return { kind: "secret", len: bestSecretLen };
  }
  if (bestVisibleLen > 0) {
    const visibleEnd = pos + bestVisibleLen;
    // Do not consume a shorter visible prefix past an interior boundary where a secret extends further.
    for (let p = pos + 1; p < visibleEnd; p += 1) {
      for (const secret of sortedSecrets) {
        if (p + secret.length <= visibleEnd) {
          break;
        }
        if (matchesAtAlphaNumBoundary(text, secret, p)) {
          return null;
        }
      }
    }
    return { kind: "visible", len: bestVisibleLen };
  }
  return null;
}

function scanAndRedactTokens(
  text: string,
  secretTokens: ReadonlySet<string>,
  preservedVisibleTokens: readonly string[],
  stopOnFirstSecret: boolean,
): { readonly matched: boolean; readonly text: string } {
  if (secretTokens.size === 0 || text.length === 0) {
    return { matched: false, text };
  }
  const sortedSecrets = [...secretTokens].sort((a, b) => b.length - a.length);
  const sortedVisible = [...preservedVisibleTokens].sort((a, b) => b.length - a.length);
  let out = "";
  let pos = 0;
  let matched = false;

  while (pos < text.length) {
    const hit = findNextLongestTokenMatch(text, pos, sortedSecrets, sortedVisible);
    if (hit !== null) {
      if (hit.kind === "secret") {
        matched = true;
        if (stopOnFirstSecret) {
          return { matched: true, text };
        }
        out += "concealed unit";
        pos += hit.len;
        continue;
      }
      if (!stopOnFirstSecret) {
        out += text.slice(pos, pos + hit.len);
      }
      pos += hit.len;
      continue;
    }
    if (!stopOnFirstSecret) {
      out += text[pos]!;
    }
    pos += 1;
  }

  return { matched, text: matched && !stopOnFirstSecret ? out : text };
}

function containsAnyToken(
  text: string,
  tokens: ReadonlySet<string>,
  preservedVisibleTokens: readonly string[] = [],
): boolean {
  return scanAndRedactTokens(text, tokens, preservedVisibleTokens, true).matched;
}

function redactStringSecrets(
  text: string,
  concealedUnitIds: ReadonlySet<EntityId>,
  summaryConcealedTemplates?: ReadonlySet<string>,
  preservedVisibleTokens: readonly string[] = [],
): string {
  if (text.length === 0) {
    return text;
  }
  const secretTokens = new Set<string>(concealedUnitIds);
  if (summaryConcealedTemplates !== undefined) {
    for (const tplId of summaryConcealedTemplates) {
      secretTokens.add(tplId);
    }
  }
  return scanAndRedactTokens(text, secretTokens, preservedVisibleTokens, false).text;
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
  preservedVisibleTokens: readonly string[] = [],
): boolean {
  if (id.length === 0) {
    return false;
  }
  if (concealedUnitIds.has(id) || containsAnyToken(id, concealedUnitIds, preservedVisibleTokens)) {
    return false;
  }
  if (
    concealedTemplateIds.has(id) ||
    containsAnyToken(id, concealedTemplateIds, preservedVisibleTokens)
  ) {
    return false;
  }
  if (unitTemplatesById?.has(id)) {
    return false;
  }
  if (board !== undefined) {
    if (Object.hasOwn(board.units, id)) {
      return !concealedUnitIds.has(id);
    }
    if (
      (fieldKey === "moverId" || fieldKey === "moverIds" || fieldKey === "cohortIds") &&
      (Object.hasOwn(board.operatives, id) || Object.hasOwn(board.transports, id))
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
  preservedVisibleTokens: readonly string[] = [],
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
      redactTemplates ||
      stripEnemyUnitFields ||
      containsAnyToken(value, concealedUnitIds, preservedVisibleTokens);
    return redactStringSecrets(
      value,
      concealedUnitIds,
      shouldRedactTpls ? concealedTemplateIds : undefined,
      preservedVisibleTokens,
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
        preservedVisibleTokens,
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
      if (concealedUnitIds.has(k) || containsAnyToken(k, concealedUnitIds, preservedVisibleTokens)) {
        hadConcealedUnitRef = true;
      }
      if (
        typeof v === "string" &&
        (concealedUnitIds.has(v) || containsAnyToken(v, concealedUnitIds, preservedVisibleTokens))
      ) {
        hadConcealedUnitRef = true;
      }
      if (
        SINGLE_UNIT_ID_KEYS.has(k) &&
        typeof v === "string" &&
        v.length > 0 &&
        !concealedUnitIds.has(v) &&
        board !== undefined &&
        Object.hasOwn(board.units, v)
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
            (concealedUnitIds.has(x) ||
              containsAnyToken(x, concealedUnitIds, preservedVisibleTokens)),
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
      if (
        concealedTemplateIds.has(tpl) ||
        containsAnyToken(tpl, concealedTemplateIds, preservedVisibleTokens)
      ) {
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
        containsAnyToken(key, concealedUnitIds, preservedVisibleTokens) ||
        (childRedactTemplates && containsAnyToken(key, concealedTemplateIds, preservedVisibleTokens)) ||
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
            preservedVisibleTokens,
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
              preservedVisibleTokens,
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
        preservedVisibleTokens,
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
  preservedVisibleTokens: readonly string[] = [],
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
    preservedVisibleTokens,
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
  preservedVisibleTokens: readonly string[] = [],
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
      return redactStringSecrets(specific, concealedUnitIds, tplSet, preservedVisibleTokens);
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
      return redactStringSecrets(actorSummary, concealedUnitIds, tplSet, preservedVisibleTokens);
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
      return redactStringSecrets(publicSummary, concealedUnitIds, tplSet, preservedVisibleTokens);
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
    return redactStringSecrets(raw, concealedUnitIds, tplSet, preservedVisibleTokens);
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
  preservedVisibleTokens: readonly string[] = [],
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
        const filteredEntityIds = (entityIds as EntityId[]).filter((id) => {
          if (id.length === 0) return false;
          if (concealedUnitIds.has(id) || concealedTemplateIds.has(id)) return false;
          if (unitTemplatesById?.has(id) ?? false) return false;
          if (board !== undefined) {
            return isKnownBoardEntity(board, id);
          }
          return (
            !containsAnyToken(id, concealedUnitIds, preservedVisibleTokens) &&
            !containsAnyToken(id, concealedTemplateIds, preservedVisibleTokens)
          );
        });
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
          preservedVisibleTokens,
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
  const effectiveOpts: EventProjectionOptions =
    options?.currentTurn !== undefined ? options : { ...options, currentTurn: event.turn };
  const { concealedUnitIds, concealedTemplateIds } = buildConcealedUnitSets(
    viewerRole,
    effectiveOpts,
  );
  const preservedVisibleTokens = buildPreservedVisibleTokens(
    concealedUnitIds,
    concealedTemplateIds,
    effectiveOpts.board,
    effectiveOpts.unitTemplatesById,
  );
  const parentGlobal = event.payload["causalParentGlobalSeq"];
  const causalParentSeq =
    typeof parentGlobal === "number" ? (globalToLocalSeq.get(parentGlobal) ?? null) : null;
  const summary = extractSummary(
    event,
    viewerRole,
    concealedUnitIds,
    concealedTemplateIds,
    options?.board,
    preservedVisibleTokens,
  );
  const data = sanitizeEventData(
    event,
    viewerRole,
    concealedUnitIds,
    concealedTemplateIds,
    options?.board,
    options?.unitTemplatesById,
    preservedVisibleTokens,
  );
  const patches = extractPatches(
    event,
    viewerRole,
    concealedUnitIds,
    concealedTemplateIds,
    options?.board,
    options?.unitTemplatesById,
    preservedVisibleTokens,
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
  if (!Array.isArray(events) || events.length === 0) {
    return [];
  }

  const cacheByTurn = new Map<
    number,
    {
      readonly concealedUnitIds: ReadonlySet<EntityId>;
      readonly concealedTemplateIds: ReadonlySet<string>;
      readonly preservedVisibleTokens: readonly string[];
    }
  >();
  const getVisibilityForTurn = (turn: number) => {
    const cached = cacheByTurn.get(turn);
    if (cached !== undefined) return cached;
    const effectiveOpts: EventProjectionOptions =
      options?.currentTurn !== undefined ? options : { ...options, currentTurn: turn };
    const sets = buildConcealedUnitSets(viewerRole, effectiveOpts);
    const entry = {
      ...sets,
      preservedVisibleTokens: buildPreservedVisibleTokens(
        sets.concealedUnitIds,
        sets.concealedTemplateIds,
        effectiveOpts.board,
        effectiveOpts.unitTemplatesById,
      ),
    };
    cacheByTurn.set(turn, entry);
    return entry;
  };
  const globalToLocalSeq = new Map<number, number>();
  const entries: EventLogEntry[] = [];
  let localSeq = 0;

  for (const event of events) {
    if (event === null || typeof event !== "object") {
      continue;
    }
    if (event.visibility !== "public" && event.visibility !== viewerRole) {
      continue;
    }
    localSeq += 1;
    globalToLocalSeq.set(event.seq, localSeq);

    const parentGlobal = event.payload["causalParentGlobalSeq"];
    const causalParentSeq =
      typeof parentGlobal === "number" ? (globalToLocalSeq.get(parentGlobal) ?? null) : null;

    if (localSeq > afterViewerSeq) {
      const { concealedUnitIds, concealedTemplateIds, preservedVisibleTokens } =
        getVisibilityForTurn(event.turn);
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
          preservedVisibleTokens,
        ),
        data: sanitizeEventData(
          event,
          viewerRole,
          concealedUnitIds,
          concealedTemplateIds,
          options?.board,
          options?.unitTemplatesById,
          preservedVisibleTokens,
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
  if (!Array.isArray(events) || events.length === 0) {
    return 0;
  }
  let count = 0;
  for (const event of events) {
    if (event === null || typeof event !== "object") {
      continue;
    }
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
  if (!Array.isArray(events) || events.length === 0) {
    return [];
  }

  const cacheByTurn = new Map<
    number,
    {
      readonly concealedUnitIds: ReadonlySet<EntityId>;
      readonly concealedTemplateIds: ReadonlySet<string>;
      readonly preservedVisibleTokens: readonly string[];
    }
  >();
  const getVisibilityForTurn = (turn: number) => {
    const cached = cacheByTurn.get(turn);
    if (cached !== undefined) return cached;
    const effectiveOpts: EventProjectionOptions =
      options?.currentTurn !== undefined ? options : { ...options, currentTurn: turn };
    const sets = buildConcealedUnitSets(viewerRole, effectiveOpts);
    const entry = {
      ...sets,
      preservedVisibleTokens: buildPreservedVisibleTokens(
        sets.concealedUnitIds,
        sets.concealedTemplateIds,
        effectiveOpts.board,
        effectiveOpts.unitTemplatesById,
      ),
    };
    cacheByTurn.set(turn, entry);
    return entry;
  };
  const globalToLocalSeq = new Map<number, number>();
  const beats: PresentationBeat[] = [];
  let localSeq = 0;

  for (const event of events) {
    if (event === null || typeof event !== "object") {
      continue;
    }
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
    const { concealedUnitIds, concealedTemplateIds, preservedVisibleTokens } =
      getVisibilityForTurn(event.turn);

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
        preservedVisibleTokens,
      ),
      detail: sanitizeEventData(
        event,
        viewerRole,
        concealedUnitIds,
        concealedTemplateIds,
        options?.board,
        options?.unitTemplatesById,
        preservedVisibleTokens,
      ),
      patches: extractPatches(
        event,
        viewerRole,
        concealedUnitIds,
        concealedTemplateIds,
        options?.board,
        options?.unitTemplatesById,
        preservedVisibleTokens,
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
    Object.hasOwn(board.units, entityId) ||
    Object.hasOwn(board.operatives, entityId) ||
    Object.hasOwn(board.transports, entityId) ||
    Object.hasOwn(board.possessions, entityId) ||
    Object.hasOwn(board.missionGroups, entityId) ||
    Object.hasOwn(board.environs, entityId) ||
    Object.hasOwn(board.planets, entityId)
  );
}

const VALID_LAST_KNOWN_UNIT_STATUSES = new Set([
  "on_map",
  "withheld",
  "in_transit",
  "eliminated",
  "pool",
]);
const VALID_LAST_KNOWN_UNIT_CATEGORIES = new Set([
  "militia",
  "patrol",
  "line",
  "insurgent_garrison",
  "insurgent_mobile",
  "space",
  "elite",
]);
const VALID_LAST_KNOWN_OPERATIVE_LANES = new Set([
  "military_stack",
  "mission_stack",
  "prisoner",
  "in_transit",
  "eliminated",
  "reserve",
]);
const VALID_LAST_KNOWN_ROLES = new Set(["insurgent", "hegemony"]);

function isPlainRecordValue(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Formats untrusted JSON values for diagnostics without invoking object `.toString()` / coercion (#8).
 */
export function formatUntrustedValue(value: unknown): string {
  if (typeof value === "string") {
    return JSON.stringify(value);
  }
  if (
    typeof value === "number" ||
    typeof value === "boolean" ||
    value === null ||
    value === undefined
  ) {
    return String(value);
  }
  return Array.isArray(value) ? "<array>" : `<${typeof value}>`;
}

export interface InitialLastKnownValidationOptions {
  readonly isRevisionZero: boolean;
  readonly currentTurn: number;
  readonly unitTemplatesById?: ReadonlyMap<UnitTemplateId, UnitTemplateDef> | undefined;
  readonly revealGrants?: readonly RevealGrant[] | undefined;
  readonly keepMobileRevealed?: boolean | undefined;
  readonly possessionCountsVisible?: boolean | undefined;
  readonly initialBoard?: StarSystemBoardState | undefined;
  readonly initialRevealGrants?: readonly RevealGrant[] | undefined;
}

const DYNAMIC_INITIAL_FACT_KEYS: ReadonlySet<string> = new Set([
  "status",
  "revealed",
  "wounds",
  "detected",
  "lane",
  "possessionCount",
  "damaged",
]);

/**
 * Authenticates a sequence-zero `LastKnownSnapshot` against authoritative genesis (or revision-zero)
 * board state, viewer disclosure eligibility, and visibility policies (#2, P1-2, P2-3).
 *
 * When `isRevisionZero` is `false` and no authoritative `initialBoard` is supplied (standalone
 * non-genesis validation), dynamic facts and non-null `observedEnviron` fail closed while static
 * template-derived facts validate against current board identity and visibility (or current grants).
 */
export function validateInitialLastKnownSnapshot(
  snap: LastKnownSnapshot,
  viewerRole: Role,
  board: StarSystemBoardState,
  options: InitialLastKnownValidationOptions,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  const entityId = snap.entityId;
  const facts = snap.disclosedFacts;

  if (!isPlainRecordValue(facts)) {
    return {
      ok: false,
      reason: "snapshot disclosedFacts must be a plain object",
    };
  }

  if (snap.observedTurn !== 1) {
    return {
      ok: false,
      reason: `snapshot at observedSeq 0 must have observedTurn 1, got ${formatUntrustedValue(snap.observedTurn)}`,
    };
  }

  const authBoard = options.isRevisionZero ? board : options.initialBoard;
  const authGrants = options.isRevisionZero ? options.revealGrants : options.initialRevealGrants;
  const lookupBoard = authBoard ?? board;

  if (authBoard === undefined) {
    if (snap.observedEnviron !== null) {
      return {
        ok: false,
        reason: "snapshot observedEnviron at observedSeq 0 cannot be corroborated after revision 0",
      };
    }
    for (const fk of Object.keys(facts)) {
      if (DYNAMIC_INITIAL_FACT_KEYS.has(fk)) {
        return {
          ok: false,
          reason: `snapshot dynamic fact "${fk}" at observedSeq 0 cannot be corroborated after revision 0`,
        };
      }
    }
  }

  const rawUnit =
    isPlainRecordValue(lookupBoard.units) && Object.hasOwn(lookupBoard.units, entityId)
      ? lookupBoard.units[entityId]
      : undefined;
  if (isPlainRecordValue(rawUnit)) {
    const unit = rawUnit as unknown as StarSystemBoardState["units"][string];
    if (unit.role !== viewerRole) {
      const visible = isUnitVisibleToViewer(unit, viewerRole, options.unitTemplatesById?.get(unit.templateId), {
        ...(options.unitTemplatesById !== undefined ? { unitTemplatesById: options.unitTemplatesById } : {}),
        ...(options.keepMobileRevealed !== undefined
          ? { keepMobileRevealed: options.keepMobileRevealed }
          : {}),
        currentTurn: authBoard !== undefined ? 1 : options.currentTurn,
        ...(authBoard !== undefined
          ? authGrants !== undefined
            ? { revealGrants: authGrants }
            : {}
          : options.revealGrants !== undefined
            ? { revealGrants: options.revealGrants }
            : {}),
      });
      if (!visible) {
        return {
          ok: false,
          reason: `snapshot at observedSeq 0 lacks initial disclosure basis for unit "${entityId}"`,
        };
      }
    }
    if (authBoard !== undefined) {
      if (snap.observedEnviron !== null && snap.observedEnviron !== unit.environId) {
        return {
          ok: false,
          reason: `snapshot observedEnviron at revision 0 does not match unit "${entityId}"`,
        };
      }
      if (Object.hasOwn(facts, "status") && facts["status"] !== unit.status) {
        return {
          ok: false,
          reason: `snapshot status at revision 0 does not match unit "${entityId}"`,
        };
      }
      if (Object.hasOwn(facts, "revealed") && facts["revealed"] !== unit.revealed) {
        return {
          ok: false,
          reason: `snapshot revealed flag at revision 0 does not match unit "${entityId}"`,
        };
      }
    }
    return { ok: true };
  }

  const rawOp =
    isPlainRecordValue(lookupBoard.operatives) && Object.hasOwn(lookupBoard.operatives, entityId)
      ? lookupBoard.operatives[entityId]
      : undefined;
  if (isPlainRecordValue(rawOp)) {
    const op = rawOp as unknown as StarSystemBoardState["operatives"][string];
    if (op.role !== viewerRole) {
      const onMapVisible =
        op.environId !== null &&
        (op.lane === "mission_stack" || op.lane === "military_stack" || op.lane === "prisoner");
      if (!onMapVisible) {
        return {
          ok: false,
          reason: `snapshot at observedSeq 0 lacks initial visibility for off-map enemy operative "${entityId}"`,
        };
      }
    }
    if (
      Object.hasOwn(facts, "possessionCount") &&
      op.role !== viewerRole &&
      options.possessionCountsVisible !== true
    ) {
      return {
        ok: false,
        reason: `enemy operative "${entityId}" possessionCount is hidden`,
      };
    }
    if (authBoard !== undefined) {
      if (snap.observedEnviron !== null && snap.observedEnviron !== op.environId) {
        return {
          ok: false,
          reason: `snapshot observedEnviron at revision 0 does not match operative "${entityId}"`,
        };
      }
      if (Object.hasOwn(facts, "wounds") && facts["wounds"] !== op.wounds) {
        return {
          ok: false,
          reason: `snapshot wounds at revision 0 does not match operative "${entityId}"`,
        };
      }
      if (Object.hasOwn(facts, "detected") && facts["detected"] !== op.detected) {
        return {
          ok: false,
          reason: `snapshot detected at revision 0 does not match operative "${entityId}"`,
        };
      }
      if (Object.hasOwn(facts, "lane") && facts["lane"] !== op.lane) {
        return {
          ok: false,
          reason: `snapshot lane at revision 0 does not match operative "${entityId}"`,
        };
      }
      if (Object.hasOwn(facts, "possessionCount")) {
        let actualCount = 0;
        if (isPlainRecordValue(authBoard.possessions)) {
          for (const rawPos of Object.values(authBoard.possessions)) {
            if (
              isPlainRecordValue(rawPos) &&
              rawPos["zone"] === "owned" &&
              rawPos["ownerOperativeId"] === op.id
            ) {
              actualCount += 1;
            }
          }
        }
        if (facts["possessionCount"] !== actualCount) {
          return {
            ok: false,
            reason: `snapshot possessionCount at revision 0 does not match operative "${entityId}"`,
          };
        }
      }
    }
    return { ok: true };
  }

  const rawTr =
    isPlainRecordValue(lookupBoard.transports) && Object.hasOwn(lookupBoard.transports, entityId)
      ? lookupBoard.transports[entityId]
      : undefined;
  if (isPlainRecordValue(rawTr)) {
    const tr = rawTr as unknown as StarSystemBoardState["transports"][string];
    if (tr.role !== viewerRole) {
      const onMapVisible = tr.zone === "on_map" && tr.environId !== null;
      if (!onMapVisible) {
        return {
          ok: false,
          reason: `snapshot at observedSeq 0 lacks initial visibility for off-map enemy transport "${entityId}"`,
        };
      }
    }
    if (authBoard !== undefined) {
      if (snap.observedEnviron !== null && snap.observedEnviron !== tr.environId) {
        return {
          ok: false,
          reason: `snapshot observedEnviron at revision 0 does not match transport "${entityId}"`,
        };
      }
      if (Object.hasOwn(facts, "damaged") && facts["damaged"] !== tr.damaged) {
        return {
          ok: false,
          reason: `snapshot damaged at revision 0 does not match transport "${entityId}"`,
        };
      }
    }
    return { ok: true };
  }

  return {
    ok: false,
    reason: `snapshot at observedSeq 0 is not supported for entity "${entityId}"`,
  };
}

/**
 * Validates exact runtime type, range, enum membership, entity-kind applicability,
 * and authoritative template parity (failing closed if unit templates are absent) for a single
 * `LastKnownSnapshot.disclosedFacts` entry (#2, #8).
 */
export function validateLastKnownDisclosedFact(
  entityId: EntityId,
  key: string,
  value: unknown,
  board?: StarSystemBoardState,
  unitTemplatesById?: ReadonlyMap<UnitTemplateId, UnitTemplateDef>,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  if (!ALLOWED_LAST_KNOWN_FACT_KEYS.has(key)) {
    return { ok: false, reason: `unauthorized disclosedFact key "${key}"` };
  }
  const hasBoard = board !== undefined;
  const rawUnit =
    hasBoard && isPlainRecordValue(board.units) && Object.hasOwn(board.units, entityId)
      ? board.units[entityId]
      : undefined;
  const rawOp =
    hasBoard && isPlainRecordValue(board.operatives) && Object.hasOwn(board.operatives, entityId)
      ? board.operatives[entityId]
      : undefined;
  const rawTransport =
    hasBoard && isPlainRecordValue(board.transports) && Object.hasOwn(board.transports, entityId)
      ? board.transports[entityId]
      : undefined;
  const isUnit = isPlainRecordValue(rawUnit);
  const isOp = isPlainRecordValue(rawOp);
  const isTransport = isPlainRecordValue(rawTransport);
  const unitRecord = isUnit ? rawUnit : undefined;
  const unitTemplateId =
    unitRecord !== undefined && typeof unitRecord["templateId"] === "string"
      ? unitRecord["templateId"]
      : undefined;
  const unitTemplate =
    unitTemplateId !== undefined ? unitTemplatesById?.get(unitTemplateId) : undefined;

  switch (key) {
    case "templateId":
      if (typeof value !== "string" || value.length === 0) {
        return { ok: false, reason: "templateId must be a non-empty string" };
      }
      if (hasBoard && (!isUnit || unitTemplateId !== value)) {
        return { ok: false, reason: "templateId does not match authoritative unit template" };
      }
      if (unitTemplatesById !== undefined && hasBoard && isUnit && !unitTemplatesById.has(value)) {
        return { ok: false, reason: `unknown unit template "${value}"` };
      }
      return { ok: true };
    case "environCombat":
    case "spaceCombat":
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > 100) {
        return { ok: false, reason: `${key} must be a safe integer in [0, 100]` };
      }
      if (hasBoard && !isUnit) {
        return { ok: false, reason: `${key} applies only to military units` };
      }
      if (hasBoard && isUnit) {
        if (unitTemplate === undefined) {
          return { ok: false, reason: `cannot verify ${key} without authoritative unit template` };
        }
        if (value !== unitTemplate[key]) {
          return { ok: false, reason: `${key} does not match authoritative unit template` };
        }
      }
      return { ok: true };
    case "mobile":
      if (typeof value !== "boolean") {
        return { ok: false, reason: "mobile must be a boolean" };
      }
      if (hasBoard && !isUnit) {
        return { ok: false, reason: "mobile applies only to military units" };
      }
      if (hasBoard && isUnit) {
        if (unitTemplate === undefined) {
          return { ok: false, reason: "cannot verify mobile without authoritative unit template" };
        }
        if (value !== unitTemplate.mobile) {
          return { ok: false, reason: "mobile does not match authoritative unit template" };
        }
      }
      return { ok: true };
    case "revealed":
      if (typeof value !== "boolean") {
        return { ok: false, reason: "revealed must be a boolean" };
      }
      if (hasBoard && !isUnit) {
        return { ok: false, reason: "revealed applies only to military units" };
      }
      return { ok: true };
    case "category":
      if (typeof value !== "string" || !VALID_LAST_KNOWN_UNIT_CATEGORIES.has(value)) {
        return { ok: false, reason: `invalid unit category ${formatUntrustedValue(value)}` };
      }
      if (hasBoard && !isUnit) {
        return { ok: false, reason: "category applies only to military units" };
      }
      if (hasBoard && isUnit) {
        if (unitTemplate === undefined) {
          return { ok: false, reason: "cannot verify category without authoritative unit template" };
        }
        if (value !== unitTemplate.category) {
          return { ok: false, reason: "category does not match authoritative unit template" };
        }
      }
      return { ok: true };
    case "status":
      if (typeof value !== "string" || !VALID_LAST_KNOWN_UNIT_STATUSES.has(value)) {
        return { ok: false, reason: `invalid unit status ${formatUntrustedValue(value)}` };
      }
      if (hasBoard && !isUnit) {
        return { ok: false, reason: "status applies only to military units" };
      }
      return { ok: true };
    case "role":
      if (typeof value !== "string" || !VALID_LAST_KNOWN_ROLES.has(value)) {
        return { ok: false, reason: `invalid role ${formatUntrustedValue(value)}` };
      }
      if (hasBoard) {
        if (!isUnit && !isOp && !isTransport) {
          return { ok: false, reason: "role applies only to units, operatives, and transports" };
        }
        if (isUnit && unitRecord!["role"] !== value) {
          return { ok: false, reason: "role does not match unit role" };
        }
        if (isOp && rawOp["role"] !== value) {
          return { ok: false, reason: "role does not match operative role" };
        }
        if (isTransport && rawTransport["role"] !== value) {
          return { ok: false, reason: "role does not match transport role" };
        }
      }
      return { ok: true };
    case "detected":
      if (typeof value !== "boolean") {
        return { ok: false, reason: "detected must be a boolean" };
      }
      if (hasBoard && !isOp) {
        return { ok: false, reason: "detected applies only to operatives" };
      }
      return { ok: true };
    case "wounds":
    case "possessionCount":
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > 100) {
        return { ok: false, reason: `${key} must be a safe integer in [0, 100]` };
      }
      if (hasBoard && !isOp) {
        return { ok: false, reason: `${key} applies only to operatives` };
      }
      return { ok: true };
    case "lane":
      if (typeof value !== "string" || !VALID_LAST_KNOWN_OPERATIVE_LANES.has(value)) {
        return { ok: false, reason: `invalid operative lane ${formatUntrustedValue(value)}` };
      }
      if (hasBoard && !isOp) {
        return { ok: false, reason: "lane applies only to operatives" };
      }
      return { ok: true };
    case "damaged":
      if (typeof value !== "boolean") {
        return { ok: false, reason: "damaged must be a boolean" };
      }
      if (hasBoard && !isTransport) {
        return { ok: false, reason: "damaged applies only to transports" };
      }
      return { ok: true };
    default:
      return { ok: false, reason: `unsupported disclosedFact key "${key}"` };
  }
}

/**
 * Projects and sanitizes `LastKnownSnapshot[]` for `viewerRole`, enforcing entity validity,
 * viewer-local sequence/turn bounds, disclosure basis, and authorized fact types/ranges.
 */
export function projectLastKnownForRole(
  snapshots: readonly LastKnownSnapshot[] | undefined,
  viewerRole: Role,
  maxViewerSeq: number,
  currentTurn: number,
  board?: StarSystemBoardState,
  secretBase?: SecretBaseState,
  unitTemplatesById?: ReadonlyMap<UnitTemplateId, UnitTemplateDef>,
  revealGrants?: readonly RevealGrant[],
  keepMobileRevealed?: boolean,
  possessionCountsVisible?: boolean,
  isRevisionZero?: boolean,
  initialBoard?: StarSystemBoardState,
  initialRevealGrants?: readonly RevealGrant[],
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
      if (board !== undefined && !Object.hasOwn(board.environs, snap.observedEnviron)) {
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
    if (snap.observedSeq === 0 && board !== undefined) {
      const initCheck = validateInitialLastKnownSnapshot(snap, viewerRole, board, {
        isRevisionZero: isRevisionZero ?? false,
        currentTurn,
        unitTemplatesById,
        revealGrants,
        keepMobileRevealed,
        possessionCountsVisible,
        initialBoard,
        initialRevealGrants,
      });
      if (!initCheck.ok) {
        continue;
      }
    }
    const cleanFacts: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(snap.disclosedFacts)) {
      if (!validateLastKnownDisclosedFact(snap.entityId, k, v, board, unitTemplatesById).ok) {
        continue;
      }
      if (
        typeof v === "string" &&
        hiddenSecretBaseLoc !== null &&
        hasTokenBoundaryMatch(v, hiddenSecretBaseLoc)
      ) {
        continue;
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
