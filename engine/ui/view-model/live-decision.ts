import { observedMissionMember } from "./mission-dossier.js";
import { computeTransportEvasion } from "../../rules/queries/tables/detection.js";
import { getEffectiveOperativeStat } from "../../core/operative-stats.js";
import { canonicalStringify } from "../../core/canonical.js";
import { decodeScv3Header, encodeScv3Header, PRIVATE_BLOCK_BYTES, sha256Hex, TIER1_MAX_UTF8_BYTES,
  MAX_PUBLIC_PAYLOAD_BINARY_BYTES, MAX_SCV3_TEXT_BYTES } from "../../core/scv3-codec.js";
import { resolveCharacterDef } from "../../core/character-resolve.js";
import { provinceObservation, provinceStacks } from "./deployment.js";
import { evaluateObservedCondition } from "../../core/observed-conditions.js";
import type { PossessionMode } from "../../core/campaign.js";
import { activationPhaseOf, previewDominoCascade, resolveEffectiveMissionMinLetters,
  type DominoTriggerEvent } from "../../rules/queries/index.js";
import { personalOffMapRoster } from "./deployment.js";
export { activationPhaseOf };
import type {
  DecisionKind,
  GameAction,
  ObservedState,
  OpaqueSaveBlob,
  Preview,
  PublicCatalog,
  Role,
  VisiblePrompt,
} from "../../core/client.js";
import type { CombatMode, CombatObjective, MissionCode } from "../../core/ids.js";
import type { ActionBuilder, DecisionOptionEntry, DecisionOptions, LegalActionSet } from "../../rules/legal/types.js";
import type { RulesQuerySet, VictoryExplanation } from "../../rules/queries/types.js";
import { getDecisionPresentation } from "./decision-presentation.js";
import {
  buildOddsCardFromContinueMission,
  buildOddsCardFromDetection,
  buildOddsCardFromItemUse,
  buildOddsCardFromMilitaryCombat,
  buildOddsCardFromMissionSummary,
  buildOddsCardFromOperativeCombat,
  buildOddsCardFromSearch,
  buildUnavailablePreviewCard,
  formatPlanetControlLifecycle,
  type OddsCardModel,
} from "./odds-card.js";

/**
 * Pure simulation-isolated helpers for Live Solo vs. AI decision presentation,
 * RulesQuerySet preview-to-OddsCard adaptation, and opaque local storage encoding.
 * Compiles cleanly under `tsconfig.sim.json` (zero DOM, Preact, or Node globals).
 */

const BASE64_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

const STORAGE_MASK_KEY = "starcell-opaque-v1-storage-mask";

function utf8ToBytes(str: string): Uint8Array {
  const bytes: number[] = [];
  for (let i = 0; i < str.length; i += 1) {
    let cp = str.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < str.length) {
      const low = str.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        cp = 0x10000 + ((cp - 0xd800) << 10) + (low - 0xdc00);
        i += 1;
      }
    }
    if (cp <= 0x7f) {
      bytes.push(cp);
    } else if (cp <= 0x7ff) {
      bytes.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    } else if (cp <= 0xffff) {
      bytes.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    } else {
      bytes.push(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 0x3f),
        0x80 | ((cp >> 6) & 0x3f),
        0x80 | (cp & 0x3f),
      );
    }
  }
  return new Uint8Array(bytes);
}

function bytesToUtf8(bytes: Uint8Array): string {
  const out: string[] = [];
  let i = 0;
  while (i < bytes.length) {
    const b0 = bytes[i++]!;
    if ((b0 & 0x80) === 0) {
      out.push(String.fromCharCode(b0));
    } else if ((b0 & 0xe0) === 0xc0 && i < bytes.length) {
      const b1 = bytes[i++]!;
      out.push(String.fromCharCode(((b0 & 0x1f) << 6) | (b1 & 0x3f)));
    } else if ((b0 & 0xf0) === 0xe0 && i + 1 < bytes.length) {
      const b1 = bytes[i++]!;
      const b2 = bytes[i++]!;
      out.push(String.fromCharCode(((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f)));
    } else if ((b0 & 0xf8) === 0xf0 && i + 2 < bytes.length) {
      const b1 = bytes[i++]!;
      const b2 = bytes[i++]!;
      const b3 = bytes[i++]!;
      const cp =
        (((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f)) - 0x10000;
      out.push(String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff)));
    }
  }
  return out.join("");
}

function bytesToBase64(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!;
    const has1 = i + 1 < bytes.length;
    const has2 = i + 2 < bytes.length;
    const b1 = has1 ? bytes[i + 1]! : 0;
    const b2 = has2 ? bytes[i + 2]! : 0;
    const triple = (b0 << 16) | (b1 << 8) | b2;
    out += BASE64_ALPHABET[(triple >> 18) & 0x3f]!;
    out += BASE64_ALPHABET[(triple >> 12) & 0x3f]!;
    out += has1 ? BASE64_ALPHABET[(triple >> 6) & 0x3f]! : "=";
    out += has2 ? BASE64_ALPHABET[triple & 0x3f]! : "=";
  }
  return out;
}

function base64ToBytes(encoded: string): Uint8Array | null {
  const clean = encoded.replace(/[^A-Za-z0-9+/=]/g, "");
  if (clean.length % 4 !== 0) {
    return null;
  }
  const out: number[] = [];
  for (let i = 0; i < clean.length; i += 4) {
    const c0 = BASE64_ALPHABET.indexOf(clean[i]!);
    const c1 = BASE64_ALPHABET.indexOf(clean[i + 1]!);
    const c2 = clean[i + 2] === "=" ? -1 : BASE64_ALPHABET.indexOf(clean[i + 2]!);
    const c3 = clean[i + 3] === "=" ? -1 : BASE64_ALPHABET.indexOf(clean[i + 3]!);
    if (c0 < 0 || c1 < 0 || (clean[i + 2] !== "=" && c2 < 0) || (clean[i + 3] !== "=" && c3 < 0)) {
      return null;
    }
    const triple = (c0 << 18) | (c1 << 12) | ((c2 >= 0 ? c2 : 0) << 6) | (c3 >= 0 ? c3 : 0);
    out.push((triple >> 16) & 0xff);
    if (c2 >= 0) out.push((triple >> 8) & 0xff);
    if (c3 >= 0) out.push(triple & 0xff);
  }
  return new Uint8Array(out);
}

function xorMask(bytes: Uint8Array): Uint8Array {
  const keyBytes = utf8ToBytes(STORAGE_MASK_KEY);
  const masked = new Uint8Array(bytes.length);
  for (let i = 0; i < bytes.length; i += 1) {
    masked[i] = bytes[i]! ^ keyBytes[i % keyBytes.length]! ^ ((i * 31) & 0xff);
  }
  return masked;
}

/**
 * Obfuscates an OpaqueSaveBlob into a masked base64 envelope for browser localStorage
 * so raw save JSON substrings do not appear in plaintext storage (client-side
 * obfuscation, not cryptographic secrecy).
 */
export function encodeOpaqueSaveEnvelope(blob: OpaqueSaveBlob): string {
  const json = JSON.stringify(blob);
  const masked = xorMask(utf8ToBytes(json));
  return `scv1:${bytesToBase64(masked)}`;
}

/**
 * Decodes a previously encoded opaque storage string back into an OpaqueSaveBlob.
 */
export function decodeOpaqueSaveEnvelope(raw: string): OpaqueSaveBlob | null {
  if (!raw.startsWith("scv1:")) {
    return null;
  }
  const bytes = base64ToBytes(raw.slice(5));
  if (bytes === null) {
    return null;
  }
  try {
    const json = bytesToUtf8(xorMask(bytes));
    const parsed = JSON.parse(json) as Partial<OpaqueSaveBlob> | null;
    if (
      parsed === null ||
      typeof parsed !== "object" ||
      parsed.formatVersion !== 1 ||
      typeof parsed.encoded !== "string" ||
      typeof parsed.checksum !== "string"
    ) {
      return null;
    }
    return {
      formatVersion: 1,
      encoded: parsed.encoded,
      checksum: parsed.checksum,
    };
  } catch {
    return null;
  }
}

export interface AiContinuationEnvelope {
  readonly format: "exportState" | "snapshotMemory";
  readonly agentId: string;
  readonly policyVersion: string;
  readonly agentSeed?: string;
  readonly state: unknown;
}

export interface TrustedSoloSaveEnvelope {
  readonly formatVersion: 1;
  readonly hostBlob: OpaqueSaveBlob;
  /** Province checkpoint validation and restoration must run in the trusted host. */
  readonly provinceEnvelope?: string;
  readonly aiContinuation?: AiContinuationEnvelope;
}

/**
 * Encodes a host OpaqueSaveBlob plus optional AI continuation envelope into
 * a masked base64 string for local browser storage (never exposed to UI text/ARIA).
 */
export function encodeTrustedSoloSaveEnvelope(
  hostBlob: OpaqueSaveBlob,
  aiContinuation?: AiContinuationEnvelope,
): string {
  const envelope: TrustedSoloSaveEnvelope = {
    formatVersion: 1,
    hostBlob,
    ...(aiContinuation !== undefined ? { aiContinuation } : {}),
  };
  const masked = xorMask(utf8ToBytes(JSON.stringify(envelope)));
  return `scv2:${bytesToBase64(masked)}`;
}

/** Wrap the legacy full-genesis payload in the canonical host wire format. */
export function encodeTrustedSoloSaveEnvelopeV3(hostBlob: OpaqueSaveBlob, aiContinuation?: AiContinuationEnvelope,
  binding?: { slotId: string; generation: number; publicationId: string }): string {
  const publicPayload = encodeTrustedSoloSaveEnvelope(hostBlob, aiContinuation);
  if (publicPayload.length > TIER1_MAX_UTF8_BYTES) throw new RangeError("Save is too large");
  const publicPayloadDigest = sha256Hex(publicPayload);
  const header = JSON.parse(encodeScv3Header({
    ...binding ?? { slotId: "export", generation: 0, publicationId: publicPayloadDigest.slice(0, 32) },
    publicPayloadDigest, tierBodyKind: "star_system_full_genesis",
  }).slice(5));
  return "scv3:" + canonicalStringify({ formatVersion: 3, header, publicPayload, privateBlock: null });
}

export function decodeTrustedSoloSaveEnvelope(raw: string): TrustedSoloSaveEnvelope | null {
  if (raw.startsWith("scv3:")) {
    try {
      if (raw.length > TIER1_MAX_UTF8_BYTES + 8192) return null;
      const wire = JSON.parse(raw.slice(5));
      if (wire?.formatVersion !== 3 || Object.keys(wire).length !== 4 ||
          canonicalStringify(wire) !== raw.slice(5) || typeof wire.publicPayload !== "string") return null;
      const header = decodeScv3Header("scv3:" + canonicalStringify(wire.header));
      if (header.tierBodyKind === "province_checkpoint_suffix") {
        if (raw.length > MAX_SCV3_TEXT_BYTES || typeof wire.privateBlock !== "string") return null;
        const block = base64ToBytes(wire.privateBlock);
        if (block?.length !== PRIVATE_BLOCK_BYTES || bytesToBase64(block) !== wire.privateBlock) return null;
        const bytes = base64ToBytes(wire.publicPayload);
        if (!bytes || bytes.length > MAX_PUBLIC_PAYLOAD_BINARY_BYTES || bytesToBase64(bytes) !== wire.publicPayload ||
            sha256Hex(bytes) !== header.publicPayloadDigest) return null;
        return { formatVersion: 1, provinceEnvelope: raw,
          hostBlob: { formatVersion: 1, encoded: raw, checksum: header.publicPayloadDigest } };
      }
      if (wire.privateBlock !== null || !wire.publicPayload.startsWith("scv2:") ||
          sha256Hex(wire.publicPayload) !== header.publicPayloadDigest) return null;
      raw = wire.publicPayload;
    } catch { return null; }
  }
  if (raw.startsWith("scv2:")) {
    const bytes = base64ToBytes(raw.slice(5));
    if (bytes === null) {
      return null;
    }
    try {
      const parsed = JSON.parse(bytesToUtf8(xorMask(bytes))) as Partial<TrustedSoloSaveEnvelope> | null;
      if (
        parsed === null ||
        typeof parsed !== "object" ||
        parsed.formatVersion !== 1 ||
        parsed.hostBlob === undefined ||
        parsed.hostBlob === null ||
        parsed.hostBlob.formatVersion !== 1 ||
        typeof parsed.hostBlob.encoded !== "string" ||
        typeof parsed.hostBlob.checksum !== "string"
      ) {
        return null;
      }
      if (parsed.aiContinuation !== undefined) {
        const ai = parsed.aiContinuation as Partial<AiContinuationEnvelope> | null;
        if (
          ai === null ||
          typeof ai !== "object" ||
          (ai.format !== "exportState" && ai.format !== "snapshotMemory") ||
          typeof ai.agentId !== "string" ||
          ai.agentId.length === 0 ||
          typeof ai.policyVersion !== "string" ||
          ai.policyVersion.length === 0 ||
          (ai.agentSeed !== undefined && typeof ai.agentSeed !== "string") ||
          !("state" in ai)
        ) {
          return null;
        }
      }
      return {
        formatVersion: 1,
        hostBlob: {
          formatVersion: 1,
          encoded: parsed.hostBlob.encoded,
          checksum: parsed.hostBlob.checksum,
        },
        ...(parsed.aiContinuation !== undefined ? { aiContinuation: parsed.aiContinuation } : {}),
      };
    } catch {
      return null;
    }
  }
  const legacy = decodeOpaqueSaveEnvelope(raw);
  if (legacy === null) {
    return null;
  }
  return { formatVersion: 1, hostBlob: legacy };
}

/** Setup accepts a preference only on a planet the acting side controls. */
export function deploymentLocations(observed: ObservedState, prompt: VisiblePrompt): ReadonlySet<string> {
  if (prompt.context["entersFromSpace"] === true) return new Set();
  const projected = prompt.context["eligibleEnvironIds"];
  if (Array.isArray(projected)) return new Set(asStringArray(projected));
  return new Set((observed.planets ?? [])
    .filter((planet) => planet.actualController === prompt.role)
    .flatMap((planet) => planet.environs.map((env) => env.id)));
}

export function mapProvincePhaseToRailStep(phase: string) {
  if (phase.startsWith("setup_")) return "setup";
  if (phase === "reinforcements_and_fp") return "economy";
  if (phase === "active_healing") return "healing";
  if (["interplanetary_movement", "stationary_interception", "space_combat"].includes(phase)) return "space";
  if (phase === "hq_transit_init") return "hq";
  if (phase === "character_movement") return "characters";
  if (phase === "orbit_reorganization") return "orbit";
  if (phase === "end_of_player_turn" || phase.startsWith("control_checkpoint_")) return "checkpoint";
  switch (activationPhaseOf(phase)) {
    case "search": return "search";
    case "mission": return "missions";
    case "movement": return "surface";
    default: return null;
  }
}

export type PhaseRailStep = "ops" | "search" | "missions" | "interphase";

/**
 * Maps canonical live engine phases and fixture preview phases to the 4-step Phase Rail.
 */
export function mapPhaseToRailStep(phase: string): PhaseRailStep | null {
  if (phase === "game_over") {
    return null;
  }
  if (
    phase.startsWith("ops") ||
    phase === "setup" ||
    phase === "turn" ||
    phase === "turn_start_heal" ||
    phase === "movement" ||
    phase === "base" ||
    phase === "reaction" ||
    phase === "combat" ||
    phase === "military_combat"
  ) {
    return "ops";
  }
  if (phase.startsWith("search") || phase === "opcombat") {
    return "search";
  }
  if (
    phase.startsWith("mission") ||
    phase === "rebellion" ||
    phase === "turn_end_heal"
  ) {
    return "missions";
  }
  if (phase.startsWith("interphase")) {
    return "interphase";
  }
  return null;
}

export interface DraftStepHistoryEntry {
  readonly step: string;
  readonly optionId: string;
  readonly optionLabel: string;
  readonly prevDraft: Readonly<Record<string, unknown>>;
  readonly prevSelectedByStep: Readonly<Record<string, string>>;
}

export interface ComposedDraftState {
  readonly draft: Readonly<Record<string, unknown>>;
  readonly selectedByStep: Readonly<Record<string, string>>;
  readonly history: readonly DraftStepHistoryEntry[];
}

export function createEmptyComposedDraftState(): ComposedDraftState {
  return {
    draft: {},
    selectedByStep: {},
    history: [],
  };
}

export function selectComposedOption(
  state: ComposedDraftState,
  step: string,
  optionId: string,
  optionLabel: string,
  optionData?: Readonly<Record<string, unknown>>,
): ComposedDraftState {
  return {
    draft: applyComposedOptionStep(state.draft, step, optionId, optionData),
    selectedByStep: { ...state.selectedByStep, [step]: optionId },
    history: [
      ...state.history,
      {
        step,
        optionId,
        optionLabel,
        prevDraft: state.draft,
        prevSelectedByStep: state.selectedByStep,
      },
    ],
  };
}

export function stepBackComposedDraft(state: ComposedDraftState): ComposedDraftState {
  if (state.history.length === 0) {
    return state;
  }
  const last = state.history[state.history.length - 1]!;
  return {
    draft: last.prevDraft,
    selectedByStep: last.prevSelectedByStep,
    history: state.history.slice(0, -1),
  };
}

export function resetComposedDraft(): ComposedDraftState {
  return createEmptyComposedDraftState();
}

export interface ResolvedComposedBuilderState {
  readonly desc: DecisionOptions;
  readonly activeOptionId: string | null;
  readonly canStepBack: boolean;
  readonly hasDraftSteps: boolean;
  readonly action: GameAction | null;
  readonly canCommit: boolean;
  readonly commitDisabledReason: string | null;
  readonly draft: Readonly<Record<string, unknown>>;
}

/**
 * Resolves a composed ActionBuilder strictly from the user's explicit draft state.
 * NEVER auto-applies the first enabled option or pre-selects `{ pass: true }`.
 */
export function resolveComposedBuilder(
  builder: ActionBuilder,
  state: ComposedDraftState,
  declaredItemIds: readonly string[] = [],
  includeItems = false,
  options: DeclarationOptions = {},
): ResolvedComposedBuilderState {
  const effectiveDraft = attachDeclaredItemsToDraft(state.draft, declaredItemIds, includeItems, builder.kind, options);
  const desc = builder.describe(effectiveDraft);
  const builtAction = desc.canCommit ? builder.build(effectiveDraft) : null;
  return {
    desc,
    activeOptionId: state.selectedByStep[desc.step] ?? null,
    canStepBack: state.history.length > 0,
    hasDraftSteps: state.history.length > 0 || Object.keys(state.draft).length > 0,
    action: builtAction,
    canCommit: desc.canCommit && builtAction !== null,
    commitDisabledReason: desc.commitDisabledReason ?? null,
    draft: effectiveDraft,
  };
}

type Draft = Readonly<Record<string, unknown>>;
function record(value: unknown): Draft {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Draft : {};
}

export interface DeclarationOptions {
  readonly observed?: ObservedState;
  readonly catalog?: PublicCatalog;
  readonly declaredItemModes?: Readonly<Record<string, string>>;
  readonly breakOff?: "none" | "inactive_only" | "all";
  readonly assignmentIndex?: number;
}

function assignmentRows(draft: Draft): Draft[] {
  return Array.isArray(draft["assignments"]) ? draft["assignments"].map(record) : [];
}

function declarationSource(kind: DecisionKind | undefined, draft: Draft, index?: number): Draft {
  if (kind === "space.hyperjump") {
    if ("declaredItemIds" in draft) throw new Error("Hyperjump declarations belong on the mover");
    return record(draft["mover"]);
  }
  if (kind === "missions.assign") {
    const rows = assignmentRows(draft);
    if (rows.length) return rows[index ?? rows.length - 1] ?? {};
  }
  return draft;
}

export function readDeclaredItemIds(kind: DecisionKind, draft: Draft, index?: number): readonly string[] {
  const source = declarationSource(kind, draft, index);
  return asStringArray(source["declaredPossessionIds"] ?? source["declaredItemIds"]);
}

export function normalizeMissionAssignDeclarations(draft: Draft, view: ObservedState, catalog: PublicCatalog) {
  const ops = visibleAreas(view).flatMap(a => a.operatives).filter(o => o.role === view.viewerRole);
  const rows = assignmentRows(draft);
  const assigned = new Map<string, number>();
  function assign(source: Draft, index?: number) {
    const raw = source["declaredPossessionIds"] ?? source["declaredItemIds"] ?? [];
    if (!Array.isArray(raw) || ("declaredPossessionIds" in source && "declaredItemIds" in source))
      throw new Error("Invalid mission declaration");
    for (const id of raw) {
      const owner = ops.find(o => o.ownedPossessionIds?.includes(id));
      const matches = rows.flatMap((row, i) => owner && asStringArray(row["memberIds"]).includes(owner.id) ? [i] : []);
      if (!catalog.possessions.some(p => p.id === id) || assigned.has(id) || matches.length !== 1 ||
          (index !== undefined && index !== matches[0])) throw new Error("Invalid mission item ownership or duplicate declaration");
      assigned.set(id, matches[0]!);
    }
  }
  rows.forEach(assign);
  assign(draft);
  return rows.map((row, i) => {
    const { declaredItemIds, ...rest } = row;
    return { ...rest, declaredPossessionIds: catalog.possessions.filter(p => assigned.get(p.id) === i).map(p => p.id) };
  });
}

export function attachDeclaredItemsToDraft(
  draft: Draft, declaredItemIds: readonly string[], includeItems: boolean,
  kind: DecisionKind | undefined = "mover" in draft ? "space.hyperjump" : "assignments" in draft ? "missions.assign" : undefined,
  options: DeclarationOptions = {},
): Record<string, unknown> {
  const source = declarationSource(kind, draft, options.assignmentIndex);
  const result = { ...draft };
  if (options.breakOff !== undefined) result["breakOff"] = options.breakOff;
  if (!includeItems || draft["pass"] || draft["done"]) return result;
  const ids = draft["declare_hiding_items"] === "none" ? [] : [...declaredItemIds];
  if (kind === "space.hyperjump") {
    if (draft["mover"]) result["mover"] = { ...source, declaredItemIds: ids };
    return result;
  }
  if (kind === "missions.assign" && Array.isArray(draft["assignments"])) {
    const rows = options.observed && options.catalog
      ? normalizeMissionAssignDeclarations(draft, options.observed, options.catalog) as Draft[]
      : assignmentRows(draft);
    delete result["declaredItemIds"];
    delete result["declaredPossessionIds"];
    const index = options.assignmentIndex ?? rows.length - 1;
    if (index < 0 || !rows[index]) return result;
    const { declaredItemIds: prior, ...rest } = rows[index];
    if (options.observed && options.catalog && options.assignmentIndex === undefined &&
        ids.length && rows.length > 1) {
      // A legacy combined selection is partitioned by owner before updating any row.
      const selected = normalizeMissionAssignDeclarations({
        assignments: rows.map(({ declaredPossessionIds, ...row }) => row), declaredItemIds: ids,
      }, options.observed, options.catalog);
      selected.forEach((row, i) => {
        if (i === index || row.declaredPossessionIds.length) rows[i] = row;
      });
    } else rows[index] = { ...rest, declaredPossessionIds: ids };
    result["assignments"] = rows;
    if (options.observed && options.catalog) {
      result["assignments"] = normalizeMissionAssignDeclarations(result, options.observed, options.catalog);
    }
    return result;
  }
  if (ids.length || "declaredItemIds" in draft || "set_combat_posture" in draft ||
      "declare_hiding_items" in draft || kind === "search.respond" || kind === "opcombat.posture")
    result["declaredItemIds"] = ids;
  const modes = options.declaredItemModes ?? record(draft["declaredItemModes"]);
  delete result["declaredItemModes"];
  const selected = Object.entries(modes).filter(([id, mode]) => ids.includes(id) && typeof mode === "string");
  if (selected.length) result["declaredItemModes"] = Object.fromEntries(selected);
  return result;
}

/** Resolve only from modes already filtered against the viewer's public and personal information. */
export function resolveEligibleDeclaredSearchMode(modes: readonly PossessionMode[], explicitMode?: unknown) {
  return modes.find(m => (m.trigger === "on_search_attempt" || m.trigger === "passive") &&
    (explicitMode === undefined || m.id === explicitMode));
}

export function resolveItemRespondTriggerKey(prompt: VisiblePrompt): string {
  const ctx = prompt.context;
  if (typeof ctx["triggerKey"] === "string" && ctx["triggerKey"].length > 0) {
    return ctx["triggerKey"];
  }
  if (typeof ctx["triggerId"] === "string" && ctx["triggerId"].length > 0) {
    return ctx["triggerId"];
  }
  if (typeof ctx["trigger"] === "string" && ctx["trigger"].length > 0) {
    return ctx["trigger"];
  }
  return "default_trigger";
}

/**
 * RC3-P1-1: Returns ONLY possession IDs actually eligible for inline declaration on `prompt`
 * given `observed`, `catalog`, and the current draft (preventing DecisionDrawer from offering
 * ineligible items that would be rejected by IntentKernel).
 */
export function listEligibleDrawerItemIds(
  observed: ObservedState,
  catalog: PublicCatalog,
  prompt: VisiblePrompt,
  draft: Readonly<Record<string, unknown>>,
): readonly string[] {
  const triggerByKind: Readonly<Partial<Record<DecisionKind, readonly string[]>>> = {
    "ops.move": ["on_detection_check", "passive"],
    "reaction.move": ["on_detection_check", "passive"],
    "space.hyperjump": ["on_detection_check", "passive"],
    "space.nameLeader": ["on_military_combat", "passive"],
    "province.repairPossession": ["on_activated_use", "passive"],
    "province.orbitalRescue": ["on_declare_mission", "passive"],
    "hq.sweep": ["on_search_attempt", "passive"],
    "combat.declare": ["on_military_combat", "passive"],
    "combat.nameLeader": ["on_military_combat", "passive"],
    "search.declare": ["on_search_attempt", "passive"],
    "search.respond": ["on_search_attempt", "passive"],
    "opcombat.engage": ["on_character_combat", "passive"],
    "opcombat.posture": ["on_character_combat", "passive"],
    "missions.assign": ["on_declare_mission", "passive"],
  };
  const allowedTriggers = triggerByKind[prompt.kind];
  if (allowedTriggers === undefined || prompt.role !== observed.viewerRole) {
    return [];
  }

  const ctx = prompt.context;
  const rawAssignments = assignmentRows(draft);
  const lastAssignment =
    rawAssignments.length > 0 ? rawAssignments[rawAssignments.length - 1] : undefined;

  const scopedEnvId =
    (typeof draft["originEnvironId"] === "string" ? draft["originEnvironId"] : null) ??
    (typeof draft["environId"] === "string" ? draft["environId"] : null) ??
    (typeof draft["_envId"] === "string" ? draft["_envId"] : null) ??
    (typeof lastAssignment?.["environId"] === "string"
      ? (lastAssignment["environId"] as string)
      : null) ??
    (typeof ctx["environId"] === "string" ? ctx["environId"] : null);

  let participantIds: ReadonlySet<string> | null = null;
  if (prompt.kind === "hq.sweep") {
    if (draft["mode"] !== "character") return [];
    participantIds = new Set(asStringArray(draft["operativeIds"]));
  } else if (prompt.kind === "space.nameLeader") {
    participantIds = new Set(asStringArray([draft["leaderId"]]));
  } else if (prompt.kind === "province.repairPossession") {
    participantIds = new Set(asStringArray([record(draft["repairer"])["operativeId"]]));
  } else if (prompt.kind === "space.hyperjump" || prompt.kind === "province.orbitalRescue") {
    const mover = prompt.kind === "space.hyperjump" ? record(draft["mover"]) : { ...ctx, ...draft };
    participantIds = new Set([...asStringArray([mover["pilotId"]]), ...asStringArray(mover["passengerIds"]),
      ...asStringArray(mover["escortOperativeIds"])]);
  } else if (prompt.kind === "ops.move" || prompt.kind === "reaction.move") {
    const pax = Array.isArray(draft["passengerIds"])
      ? (draft["passengerIds"] as readonly unknown[]).filter((v): v is string => typeof v === "string")
      : [];
    const pilotId = asNonEmptyString(draft["pilotId"] ?? draft["operativeId"] ?? ctx["operativeId"]);
    if (pax.length > 0 || pilotId !== null) {
      participantIds = new Set([...pax, ...(pilotId !== null ? [pilotId] : [])]);
    }
  } else if (prompt.kind === "search.declare") {
    const searchType = draft["searchType"] ?? ctx["searchType"];
    if (searchType === "operative" && Array.isArray(draft["searcherIds"])) {
      participantIds = new Set(
        (draft["searcherIds"] as readonly unknown[]).filter((v): v is string => typeof v === "string"),
      );
    } else if (searchType === "military") {
      const lid = typeof draft["leaderId"] === "string" ? draft["leaderId"] : null;
      participantIds = lid !== null ? new Set([lid]) : new Set();
    }
  } else if (prompt.kind === "search.respond") {
    const targetGroupId = asNonEmptyString(draft["targetGroupId"] ?? ctx["targetGroupId"]);
    if (targetGroupId !== null) {
      const members = new Set<string>();
      if (scopedEnvId !== null) {
        for (const planet of observed.planets ?? []) {
          const env = planet.environs.find((e) => e.id === scopedEnvId);
          const grp = env?.missionGroups.find((g) => g.id === targetGroupId);
          if (grp !== undefined && grp.memberIds !== null) {
            for (const mid of grp.memberIds) {
              members.add(mid);
            }
          }
        }
      }
      participantIds = members;
    }
  } else if (prompt.kind === "opcombat.engage" && Array.isArray(ctx["attackerIds"])) {
    participantIds = new Set(
      (ctx["attackerIds"] as readonly unknown[]).filter((v): v is string => typeof v === "string"),
    );
  } else if (prompt.kind === "opcombat.posture" && Array.isArray(ctx["defenderIds"])) {
    participantIds = new Set(
      (ctx["defenderIds"] as readonly unknown[]).filter((v): v is string => typeof v === "string"),
    );
  } else if (prompt.kind === "missions.assign") {
    if (Array.isArray(draft["memberIds"])) {
      participantIds = new Set(
        (draft["memberIds"] as readonly unknown[]).filter((v): v is string => typeof v === "string"),
      );
    } else if (lastAssignment && !Array.isArray(draft["_memberIds"])) {
      participantIds = new Set(asStringArray(lastAssignment["memberIds"]));
    } else if (Array.isArray(draft["_memberIds"])) {
      participantIds = new Set(
        (draft["_memberIds"] as readonly unknown[]).filter((v): v is string => typeof v === "string"),
      );
    }
  }

  const search = prompt.kind === "search.declare" || prompt.kind === "search.respond" || prompt.kind === "hq.sweep";
  if (search && ((draft["mode"] ?? ctx["mode"]) === "military" || scopedEnvId === null)) return [];
  const slice = provinceObservation(observed);
  const planetId = asNonEmptyString(draft["planetId"] ?? record(draft["origin"])["planetId"] ?? ctx["planetId"]);
  const code = prompt.kind === "province.orbitalRescue" ? "J" : asNonEmptyString(draft["_code"] ?? draft["missionCode"] ?? lastAssignment?.["missionCode"]);
  const eligible = new Set<string>();
  const requested = record(draft["declaredItemModes"]);
  const phase = activationPhaseOf(observed.phase);
  const acting = (observed.turnContext?.activeTurnRole ?? prompt.role) === prompt.role;
  const driftId = asNonEmptyString(draft["driftStackId"] ?? record(draft["mover"])["driftStackId"] ?? ctx["driftStackId"]);
  const holders = (observed.planets ?? []).filter(p => !driftId && (!planetId || p.id === planetId)).flatMap(p => p.environs
    .filter(e => scopedEnvId === null || e.id === scopedEnvId)
    .flatMap(e => e.operatives));
  if (prompt.kind === "province.orbitalRescue" || prompt.kind === "space.nameLeader") holders.length = 0;
  if (scopedEnvId === null && !search) {
    for (const area of provinceStacks(observed)) {
      if (driftId && (area.kind !== "drift" || area.id !== driftId)) continue;
      if (planetId && (area.kind !== "orbit" || area.id !== planetId)) continue;
      if (area.kind === "drift" && prompt.kind === "province.orbitalRescue") continue;
      holders.push(...area.stack.operatives);
    }
    if (!planetId && !driftId && prompt.kind === "space.hyperjump") holders.push(...personalOffMapRoster(observed)?.operatives ?? []);
  }
  for (const op of holders) {
    if (op.role !== prompt.role || op.disabledThisPhase || op.lane === "prisoner" || op.lane === "eliminated" ||
        (op.lane !== "mission_stack" && (prompt.kind === "search.respond" ||
          (op.lane !== "military_stack" && prompt.kind !== "space.hyperjump"))) ||
        (participantIds && !participantIds.has(op.id))) continue;
    const planet = observed.planets?.find(p => p.id === planetId || p.environs.some(e => e.id === op.environId));
    const env = planet?.environs.find(e => e.id === op.environId);
    const envDef = catalog.systems.flatMap(s => s.planets).find(p => p.id === planet?.id)?.environs.find(e => e.id === env?.id);
    for (const id of op.ownedPossessionIds ?? []) {
      if (slice.inoperativePossessionIds?.includes(id)) continue;
      const def = catalog.possessions.find(p => p.id === id);
      if (!def) continue;
      const modes = def.modes.filter(m => {
        if (!allowedTriggers.includes(m.trigger)) return false;
        if (m.durability?.usesPerPhase !== undefined &&
            (op.possessionModeUsesThisPhase?.[id]?.[m.id] ?? 0) >= m.durability.usesPerPhase) return false;
        if (m.activationWindows?.length && !m.activationWindows.some(w => w.phase === phase &&
            (w.turn === "any" || w.turn === (acting ? "actor" : "opponent")))) return false;
        if (m.when && catalog.ruleset.tier === "province" && evaluateObservedCondition(m.when, {
          ...planet, role: prompt.role, isCamp: false, missionCode: code as MissionCode | null,
          members: holders.filter(o => participantIds ? participantIds.has(o.id) : o.id === op.id)
            .map(o => observedMissionMember(catalog, o, code as MissionCode | undefined)),
          ...(env && { friendlyCamp: env.hasInsurgentCamp, location: { kind: "environ" as const, environId: env.id } }),
          ...(envDef && { environType: envDef.environType, coupRating: envDef.coupRating ?? null }),
        }) !== true) return false;
        return true;
      });
      if (search ? resolveEligibleDeclaredSearchMode(modes, requested[id]) : modes.length) eligible.add(id);
    }
  }
  return [...eligible];
}

/**
 * Intersects user-selected inline item IDs with the currently eligible item IDs
 * so stale items from a previous option/environ never leak into builder resolution or commit.
 */
export function filterEligibleSelectedItems(
  selectedItems: readonly string[],
  eligibleItemIds: readonly string[],
): readonly string[] {
  if (selectedItems.length === 0 || eligibleItemIds.length === 0) {
    return [];
  }
  const eligibleSet = new Set(eligibleItemIds);
  return selectedItems.filter((id) => eligibleSet.has(id));
}

/**
 * Resolves the role that must decide next from `observed.pendingDecisions[0]?.role`
 * first, falling back to `visiblePrompts[0]?.role`, then `activeTurnRole`, then `viewerRole`.
 */
export function resolveDecidingRole(observed: ObservedState): Role {
  return (
    observed.pendingDecisions[0]?.role ??
    observed.visiblePrompts?.[0]?.role ??
    observed.turnContext?.activeTurnRole ??
    observed.viewerRole
  );
}

/**
 * Derives a dynamic commit button label matching the currently selected action/option
 * so pass/decline/continue/stop branches never display an inverted affirmative label.
 */
export function resolveCommitButtonLabel(
  promptKind: DecisionKind,
  fallbackCommitLabel: string,
  selectedAction: GameAction | null,
  activeOptionLabel?: string | null,
): string {
  if (selectedAction === null) {
    return fallbackCommitLabel;
  }
  const p = selectedAction.payload;
  switch (selectedAction.kind) {
    case "missions.bankOrContinue":
      return p["decision"] === "continue"
        ? "Continue Drawing (Push Your Luck)"
        : "Bank Mission Now";
    case "missions.drawOrStop":
      return p["decision"] === "stop"
        ? "Stop Drawing (Forfeit Bonus Draws)"
        : "Draw Action Card";
    case "reaction.move":
      return p["pass"] === true ? "Pass Reaction" : "Execute Reaction Move";
    case "turn.replaceTransport":
      return p["operativeId"] === null
        ? "Decline Replacement Transport"
        : "Assign Replacement Transport";
    case "base.detect":
      return declinesDetection(p) ? "Decline Detection" : "Run Detection Check";
    case "base.fire":
      return p["fire"] === false ? "Hold Fire" : "Fire Planetary Defenses";
    case "combat.declare":
      return p["attack"] === false ? "Decline Attack" : "Declare Attack";
    case "combat.nameLeader":
      return p["leaderId"] === null ? "No Combat Leader" : "Confirm Combat Leader";
    case "opcombat.engage":
      return p["pass"] === true ? "Forfeit Engagement" : "Engage in Combat";
    case "opcombat.resolveDisabled":
      return p["choice"] === "capture"
        ? "Capture Disabled Operative"
        : "Eliminate Disabled Operative";
    case "rebellion.attack":
      return p["pass"] === true ? "Skip Rebellion Combat" : "Launch Rebellion Attack";
    case "search.declare":
      if (p["pass"] === true) return "Skip Search";
      if (p["searchType"] === "military") return "Launch Military Search";
      if (p["searchType"] === "operative") return "Launch Operative Search";
      return fallbackCommitLabel;
    case "ops.begin_movement":
      return !p["repairBaseId"] &&
        !(Array.isArray(p["placements"]) && p["placements"].length) &&
        !(Array.isArray(p["voluntaryReductions"]) && p["voluntaryReductions"].length)
        ? "Begin movement without changes"
        : fallbackCommitLabel;
    case "ops.move":
      return p["done"] === true || p["pass"] === true ? "End Movement" : "Commit Move Order";
    case "missions.assign":
      return p["done"] === true || p["pass"] === true
        ? "Skip Mission Assignment"
        : "Commit Mission Assignments";
    case "item.respond":
      return p["pass"] === true ? "Pass Item Window" : "Declare Selected Item";
    case "camp.sweep":
      return p["pass"] === true ? "Skip Camp Sweep" : "Reveal Military for Sweep";
    case "turn.heal":
      return p["pass"] === true ? "Skip Active Healing" : "Apply Active Healing";
    case "custody.reassignTransport":
      return p["ownerOperativeId"] === null ? "Return Transport to Deck" : "Reassign Transport";
    default: {
      if (p["pass"] === true || p["done"] === true) {
        if (typeof activeOptionLabel === "string" && activeOptionLabel.trim().length > 0) {
          return activeOptionLabel.trim();
        }
        return getDecisionPresentation(promptKind).passLabel ?? fallbackCommitLabel;
      }
      return fallbackCommitLabel;
    }
  }
}

export function attachDeclaredItemsToAction(
  action: GameAction,
  declaredItemIds: readonly string[],
  includeItems: boolean,
  optOutTriggerKey?: string | null,
  options: DeclarationOptions = {},
): GameAction {
  const nextPayload = attachDeclaredItemsToDraft(action.payload, declaredItemIds, includeItems, action.kind, options);
  if (
    action.kind === "item.respond" &&
    optOutTriggerKey !== undefined &&
    optOutTriggerKey !== null &&
    nextPayload["pass"] === true
  ) {
    nextPayload["optOut"] = true;
    nextPayload["optOutTriggerKey"] = optOutTriggerKey;
    nextPayload["triggerKey"] = optOutTriggerKey;
    nextPayload["triggerId"] = optOutTriggerKey;
  }
  return {
    kind: action.kind,
    payload: nextPayload,
  };
}

/**
 * Turn-scoped per-trigger suppression map for `item.respond` ("Don't ask again this turn").
 */
export type SuppressedTriggerMap = Readonly<Record<string, number>>;

export function isTriggerSuppressedForTurn(
  suppressed: SuppressedTriggerMap,
  triggerId: string,
  turn: number,
  tier: string = "star_system",
): boolean {
  return tier !== "province" && suppressed[triggerId] === turn;
}

export function setTriggerSuppressedForTurn(
  suppressed: SuppressedTriggerMap,
  triggerId: string,
  turn: number,
  enabled: boolean,
): SuppressedTriggerMap {
  const next: Record<string, number> = {};
  for (const [k, t] of Object.entries(suppressed)) {
    if (t === turn && k !== triggerId) {
      next[k] = t;
    }
  }
  if (enabled) {
    next[triggerId] = turn;
  }
  return next;
}

export function pruneSuppressedTriggersForTurn(
  suppressed: SuppressedTriggerMap,
  turn: number,
): SuppressedTriggerMap {
  const next: Record<string, number> = {};
  for (const [k, t] of Object.entries(suppressed)) {
    if (t === turn) {
      next[k] = t;
    }
  }
  return next;
}

export interface TerminalOutcomeViewModel {
  readonly winner: Role | "draw";
  readonly headline: string;
  readonly reason: string;
  readonly finalVp: number;
  readonly vpThreshold: number;
  readonly source: "projected" | "explainVictory" | "fallback";
}

function formatWinnerHeadline(winner: Role | "draw"): string {
  if (winner === "insurgent") return "Match Complete — Insurgent Victory";
  if (winner === "hegemony") return "Match Complete — Hegemony Victory";
  return "Match Complete — Draw";
}

function hasTriggeredInstantVictory(statuses: readonly string[]): string | null {
  const positiveRe = /\b(achieved|triggered|met|satisfied|complete(?:d)?)\b/i;
  const negativeRe = /\b(not|unmet|pending|incomplete|unsatisfied|failed)\b/i;
  for (const status of statuses) {
    if (positiveRe.test(status) && !negativeRe.test(status)) {
      return status;
    }
  }
  return null;
}

/**
 * Resolves terminal match outcome directly from projected authoritative `ObservedState.terminalOutcome`
 * when present, falling back cleanly to `explainVictory` or local VP summary.
 */
export function resolveTerminalOutcome(
  observed: ObservedState,
  catalog: PublicCatalog,
  victoryPreview: Preview<VictoryExplanation> | null,
  fallbackVp: { readonly vp: number; readonly threshold: number },
): TerminalOutcomeViewModel {
  const projected = observed.terminalOutcome;

  const explained =
    victoryPreview !== null && victoryPreview.kind === "exact" ? victoryPreview.value : null;

  if (projected !== undefined) {
    const winner: Role | "draw" =
      projected.winner === "insurgent" || projected.winner === "hegemony"
        ? projected.winner
        : "draw";
    const threshold = explained?.vpThreshold ?? catalog.victorySchedule.vpThreshold;
    const reason = projected.reason === "turn_limit_vp"
      ? "At the end of turn " + catalog.turnLimit + ", the Insurgent side scored " + projected.finalVp.insurgent +
        " VP against a target of " + threshold + "."
      : projected.reason === "instant_victory" ? "Instant victory"
      : projected.reason.length > 0
        ? projected.reason
        : winner === "draw"
          ? "Simultaneous tie-break"
          : "Authoritative terminal outcome";
    return {
      winner,
      headline: formatWinnerHeadline(winner),
      reason,
      finalVp: projected.finalVp.insurgent,
      vpThreshold: threshold,
      source: "projected",
    };
  }

  if (explained !== null) {
    const insInstant = hasTriggeredInstantVictory(explained.insurgentInstantVictoryStatus);
    const hegInstant = hasTriggeredInstantVictory(explained.hegemonyInstantVictoryStatus);
    if (insInstant !== null && hegInstant !== null) {
      const tieWinner: Role = explained.insurgentVp >= explained.vpThreshold ? "insurgent" : "hegemony";
      return {
        winner: tieWinner,
        headline: formatWinnerHeadline(tieWinner),
        reason: `Simultaneous instant victory tie-break (${insInstant} / ${hegInstant})`,
        finalVp: explained.insurgentVp,
        vpThreshold: explained.vpThreshold,
        source: "explainVictory",
      };
    }
    if (insInstant !== null) {
      return {
        winner: "insurgent",
        headline: formatWinnerHeadline("insurgent"),
        reason: `Instant victory: ${insInstant}`,
        finalVp: explained.insurgentVp,
        vpThreshold: explained.vpThreshold,
        source: "explainVictory",
      };
    }
    if (hegInstant !== null) {
      return {
        winner: "hegemony",
        headline: formatWinnerHeadline("hegemony"),
        reason: `Instant victory: ${hegInstant}`,
        finalVp: explained.insurgentVp,
        vpThreshold: explained.vpThreshold,
        source: "explainVictory",
      };
    }
    const vpWinner: Role = explained.insurgentVp >= explained.vpThreshold ? "insurgent" : "hegemony";
    return {
      winner: vpWinner,
      headline: formatWinnerHeadline(vpWinner),
      reason:
        vpWinner === "insurgent"
          ? `Insurgent reached VP threshold (${explained.insurgentVp}/${explained.vpThreshold})`
          : `Hegemony held Insurgent below VP threshold (${explained.insurgentVp}/${explained.vpThreshold})`,
      finalVp: explained.insurgentVp,
      vpThreshold: explained.vpThreshold,
      source: "explainVictory",
    };
  }

  const winner: Role = fallbackVp.vp >= fallbackVp.threshold ? "insurgent" : "hegemony";
  return {
    winner,
    headline: formatWinnerHeadline(winner),
    reason:
      winner === "insurgent"
        ? `Insurgent reached VP threshold (${fallbackVp.vp}/${fallbackVp.threshold})`
        : `Hegemony held Insurgent below VP threshold (${fallbackVp.vp}/${fallbackVp.threshold})`,
    finalVp: fallbackVp.vp,
    vpThreshold: fallbackVp.threshold,
    source: "fallback",
  };
}

function resolvePlanetName(catalog: PublicCatalog, planetId: string): string {
  for (const sys of catalog.systems) {
    const p = sys.planets.find((pl) => pl.id === planetId);
    if (p !== undefined) {
      return p.name;
    }
  }
  return planetId;
}

function resolveEnvironName(catalog: PublicCatalog, environId: string): string {
  for (const sys of catalog.systems) {
    for (const p of sys.planets) {
      const env = p.environs.find((e) => e.id === environId);
      if (env !== undefined) {
        return `${p.name} — ${env.name}`;
      }
    }
  }
  return environId;
}

function resolveCharacterName(catalog: PublicCatalog, charId: string): string {
  return resolveCharacterDef(catalog, { id: charId })?.name ?? charId;
}

function resolveTransportName(catalog: PublicCatalog, transportId: string): string {
  return catalog.transports.find((t) => t.id === transportId)?.name ?? transportId;
}

function resolvePossessionName(catalog: PublicCatalog, possessionId: string): string {
  return catalog.possessions.find((p) => p.id === possessionId)?.name ?? possessionId;
}

function visibleAreas(view: ObservedState) {
  return [...(view.planets ?? []).flatMap(p => p.environs), ...provinceStacks(view).map(a => a.stack)];
}

export function resolveUnitName(
  catalog: PublicCatalog,
  unitId: string,
  observed?: ObservedState | null,
): string {
  const directTpl = catalog.units.find((u) => u.id === unitId);
  if (directTpl !== undefined) {
    return catalog.ruleset.tier === "province" ? `${directTpl.name} (${directTpl.environCombat}-${directTpl.spaceCombat ?? 0})`
      : `${directTpl.name} (${directTpl.environCombat} SP)`;
  }
  if (observed !== undefined && observed !== null) {
    for (const area of visibleAreas(observed)) {
      for (const m of area.military) {
        if (m.kind !== "revealed_unit" || m.unitId !== unitId) continue;
        const tpl = catalog.units.find(u => u.id === m.templateId);
        const stats = catalog.ruleset.tier === "province" || m.spaceCombat !== undefined
          ? `${m.environCombat}-${m.spaceCombat ?? tpl?.spaceCombat ?? 0}` : `${m.environCombat} SP`;
        return `${tpl?.name ?? m.templateId} (${stats})`;
      }
    }
  }
  return unitId;
}

function resolveUnitOrOperativeName(
  catalog: PublicCatalog,
  entityId: string,
  observed?: ObservedState | null,
): string {
  const actor = observed && visibleAreas(observed).flatMap(a => a.operatives).find(o => o.id === entityId);
  const ch = resolveCharacterDef(catalog, actor ?? { id: entityId });
  if (ch !== undefined) {
    return ch.name;
  }
  return resolveUnitName(catalog, entityId, observed);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Resolves raw planet, environ, operative, unit, transport, and possession IDs
 * inside composed ActionBuilder option labels to match catalog/map labels, while
 * leaving already-resolved catalog labels completely untouched.
 */
export function formatComposedOptionLabel(
  option: Pick<DecisionOptionEntry, "label" | "data">,
  observed: ObservedState | null | undefined,
  catalog: PublicCatalog,
): string {
  let text = option.label;
  const target = observed?.visiblePrompts?.find(p => p.kind === "missions.chooseTarget")?.context;
  const effect = option.data?.["targetEffect"] ?? target?.["targetEffect"];
  if (target || effect !== undefined || Array.isArray(option.data?.["operativeIds"])) {
    const verb = effect === "wound" ? "Wound" : effect === "eliminate" ? "Eliminate" : "Select";
    text = text.replace(/^(Eliminate|Wound|Select)\b/, verb);
    if ((effect || target) && !/^(Eliminate|Wound|Select|Free)\b/.test(text)) text = verb + " " + text;
    if ((effect || target) && !text.includes(" of ") && (target?.["requiredCount"] ?? 1) === 1) text += " (1 of 1)";
  }
  const replacements = new Map<string, string>();

  for (const sys of catalog.systems) {
    for (const p of sys.planets) {
      replacements.set(p.id, p.name);
      for (const env of p.environs) {
        replacements.set(env.id, env.name);
      }
    }
  }
  for (const ch of [...catalog.characters, ...catalog.substituteTemplates ?? []]) {
    replacements.set(ch.id, ch.name);
  }
  for (const tr of catalog.transports) {
    replacements.set(tr.id, tr.name);
  }
  for (const pos of catalog.possessions) {
    replacements.set(pos.id, pos.name);
  }
  for (const tpl of catalog.units) {
    replacements.set(tpl.id, tpl.name);
  }
  if (observed !== undefined && observed !== null) {
    for (const area of visibleAreas(observed)) {
      for (const op of area.operatives) replacements.set(op.id, resolveCharacterDef(catalog, op)?.name ?? op.id);
      for (const m of area.military) {
        if (m.kind === "revealed_unit") replacements.set(m.unitId, resolveUnitName(catalog, m.unitId, observed));
      }
    }
  }

  // Replace longest IDs first on token boundaries so prefixes never collide
  const sortedIds = [...replacements.keys()].sort((a, b) => b.length - a.length);
  for (const id of sortedIds) {
    if (!text.includes(id)) continue;
    const name = replacements.get(id)!;
    const pattern = new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(id)}(?![A-Za-z0-9_-])`, "g");
    text = text.replace(pattern, name);
  }
  return text;
}

export function formatLegalActionLabel(
  action: GameAction,
  catalog: PublicCatalog,
  observed?: ObservedState | null,
): string {
  const p = action.payload;
  switch (action.kind) {
    case "base.detect":
      return declinesDetection(p) ? "Decline Detection Check" : "Conduct Detection Check";
    case "base.fire":
      return p["fire"] === true ? "Fire Planetary Defenses" : "Hold Fire";
    case "combat.declare":
      return p["attack"] === true ? "Declare Military Attack" : "Decline Attack";
    case "combat.order": {
      const envId = typeof p["environId"] === "string" ? p["environId"] : "";
      return `Resolve Combat in ${resolveEnvironName(catalog, envId)}`;
    }
    case "combat.nameLeader": {
      const leaderId = typeof p["leaderId"] === "string" ? p["leaderId"] : null;
      return leaderId === null ? "No Combat Leader" : `Name Leader: ${resolveCharacterName(catalog, leaderId)}`;
    }
    case "opcombat.engage": {
      if (p["pass"] === true) return "Forfeit Engagement";
      const mode = p["mode"] === "firefight" ? "Firefight (2× wounds)" : "Hand-to-Hand";
      const obj = p["objective"] === "capture" ? "Capture (−2 cols)" : "Kill";
      return `${mode} · ${obj}`;
    }
    case "opcombat.resolveDisabled":
      return p["choice"] === "capture" ? "Capture Disabled Operative" : "Eliminate Disabled Operative";
    case "missions.drawOrStop":
      return p["decision"] === "stop" ? "Stop Drawing (Forfeit Bonus Draws)" : "Draw Next Action Card";
    case "missions.bankOrContinue":
      return p["decision"] === "bank" ? "Bank Completed Mission Now" : "Continue Drawing (Push Your Luck)";
    case "missions.chooseEnviron": {
      const envId = typeof p["environId"] === "string" ? p["environId"] : "";
      return `Resolve Missions in ${resolveEnvironName(catalog, envId)}`;
    }
    case "missions.chooseTarget": {
      const targets = p["operativeIds"] ?? p["unitIds"];
      if (Array.isArray(targets)) {
        return "Targets: " + targets.map((id) => resolveUnitOrOperativeName(catalog, id, observed)).join(", ");
      }
      const targetId = typeof p["targetId"] === "string" ? p["targetId"] : "";
      const planetId = typeof p["planetId"] === "string" ? p["planetId"] : null;
      if (targetId.length > 0) {
        return `Target: ${resolveUnitOrOperativeName(catalog, targetId, observed)}`;
      }
      if (planetId !== null) {
        return `Target Planet: ${resolvePlanetName(catalog, planetId)}`;
      }
      return "Confirm Mission Target";
    }
    case "event.chooseForce":
      return p["force"] === "squad" ? "Intercept with Enemy Squad" : "Intercept with Operatives";
    case "event.chooseOption": {
      const optId = typeof p["optionId"] === "string" ? p["optionId"] : "default";
      return `Choose Event Branch: ${optId}`;
    }
    case "rebellion.attack": {
      if (p["pass"] === true) return "Skip Rebellion Combat";
      const envId = typeof p["environId"] === "string" ? p["environId"] : "";
      return `Attack in ${resolveEnvironName(catalog, envId)}`;
    }
    case "turn.replaceTransport": {
      const opId = typeof p["operativeId"] === "string" ? p["operativeId"] : null;
      return opId === null
        ? "Decline Replacement Transport"
        : `Assign Transport to ${resolveCharacterName(catalog, opId)}`;
    }
    case "reaction.move": {
      if (p["pass"] === true) return "Pass Reaction";
      const destId = typeof p["destinationEnvironId"] === "string" ? p["destinationEnvironId"] : "";
      const moverId =
        typeof p["unitId"] === "string"
          ? p["unitId"]
          : typeof p["operativeId"] === "string"
            ? p["operativeId"]
            : "unit";
      const moverLabel =
        moverId === "unit" ? "unit" : resolveUnitOrOperativeName(catalog, moverId, observed);
      const leaderId = typeof p["leaderId"] === "string" ? p["leaderId"] : null;
      const leaderSuffix =
        leaderId !== null ? ` + ${resolveCharacterName(catalog, leaderId)}` : "";
      return `React ${moverLabel}${leaderSuffix} → ${resolveEnvironName(catalog, destId)}`;
    }
    case "loss.allocate":
    case "loss.allocateTransit":
    case "stack.overflow": {
      const unitIds = Array.isArray(p["unitIds"]) ? (p["unitIds"] as readonly string[]) : [];
      return unitIds.length === 0
        ? "No Units Removed"
        : `Remove Units: ${unitIds.map((id) => resolveUnitName(catalog, id, observed)).join(", ")}`;
    }
    case "custody.assignGuard": {
      const guardId = typeof p["guardId"] === "string" ? p["guardId"] : "";
      return `Assign Guard: ${resolveUnitOrOperativeName(catalog, guardId, observed)}`;
    }
    case "custody.reassignTransport": {
      const trId = typeof p["transportId"] === "string" ? p["transportId"] : "";
      const ownerId = typeof p["ownerOperativeId"] === "string" ? p["ownerOperativeId"] : null;
      return ownerId === null
        ? `Return ${resolveTransportName(catalog, trId)} to Deck`
        : `Assign ${resolveTransportName(catalog, trId)} to ${resolveCharacterName(catalog, ownerId)}`;
    }
    case "reward.assign": {
      const posId = typeof p["possessionId"] === "string" ? p["possessionId"] : "";
      const opId = typeof p["operativeId"] === "string" ? p["operativeId"] : "";
      return `Assign ${resolvePossessionName(catalog, posId)} to ${resolveCharacterName(catalog, opId)}`;
    }
    default: {
      const envId = asNonEmptyString(p["destinationEnvironId"] ?? p["environId"]);
      const planetId = asNonEmptyString(p["planetId"]);
      const opId = asNonEmptyString(p["operativeId"]);
      const unitId = asNonEmptyString(p["unitId"]);
      const parts: string[] = [];
      if (opId !== null) parts.push(resolveCharacterName(catalog, opId));
      if (unitId !== null) parts.push(resolveUnitName(catalog, unitId, observed));
      if (envId !== null) {
        parts.push(resolveEnvironName(catalog, envId));
      } else if (planetId !== null) {
        parts.push(resolvePlanetName(catalog, planetId));
      }
      if (parts.length > 0) {
        return `${action.kind}: ${parts.join(" · ")}`;
      }
      return `${action.kind}: ${JSON.stringify(p)}`;
    }
  }
}

function declinesDetection(payload: Readonly<Record<string, unknown>>): boolean {
  return payload["attempt"] === false || payload["conduct"] === false;
}

export function isPassLikeAction(action: GameAction): boolean {
  const p = action.payload;
  return (
    p["pass"] === true ||
    p["done"] === true ||
    p["fire"] === false ||
    p["attack"] === false ||
    (action.kind === "base.detect" && declinesDetection(p)) ||
    p["decision"] === "stop" ||
    p["decision"] === "continue" ||
    p["leaderId"] === null ||
    p["operativeId"] === null ||
    p["ownerOperativeId"] === null
  );
}

/**
 * Pure step transition helper for composed multi-step ActionBuilders:
 * merges the newly selected option into the existing draft without discarding prior steps.
 */
export function applyComposedOptionStep(
  prevDraft: Readonly<Record<string, unknown>>,
  step: string,
  optionId: string,
  optionData?: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  return {
    ...prevDraft,
    [step]: optionId,
    ...(optionData ?? {}),
  };
}

/**
 * Finds a legal pass/end/confirm action from a LegalActionSet for the bottom Action Bar.
 */
export function findLegalPassAction(legal: LegalActionSet): GameAction | null {
  if (legal.mode === "enumerated") {
    return legal.actions.find((a) => isPassLikeAction(a)) ?? null;
  }
  const desc = legal.builder.describe({});
  const passOpt = desc.options.find(
    (opt) =>
      opt.enabled &&
      (opt.id === "pass" ||
        opt.id === "end_movement" ||
        opt.id === "skip" ||
        opt.id === "done" ||
        opt.id === "none" ||
        opt.data?.["pass"] === true ||
        opt.data?.["done"] === true),
  );
  if (passOpt !== undefined) {
    const built = legal.builder.build({
      [desc.step]: passOpt.id,
      ...(passOpt.data ?? {}),
    });
    if (built !== null) {
      return built;
    }
  }
  if (desc.canCommit) {
    return legal.builder.build({});
  }
  return null;
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function asStringArray(value: unknown): readonly string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((item): item is string => typeof item === "string" && item.length > 0);
}

export function buildOrbitalRescueInput(observed: ObservedState, catalog: PublicCatalog, draft: Draft) {
  const planetId = asNonEmptyString(draft["planetId"]);
  const pilotId = asNonEmptyString(draft["pilotId"]);
  const transportId = asNonEmptyString(draft["transportId"]);
  if (!planetId || !pilotId || !transportId) return null;
  const passengerIds = asStringArray(draft["passengerIds"]);
  const box = provinceObservation(observed).orbits?.[planetId];
  const pilot = box?.operatives.find(o => o.id === pilotId && o.role === observed.viewerRole);
  const def = pilot && resolveCharacterDef(catalog, pilot);
  const transport = catalog.transports.find(t => t.id === transportId);
  const prisonerId = asNonEmptyString(draft["prisonerId"] ?? draft["prisonerOperativeId"] ?? draft["targetOperativeId"]) ??
    box?.operatives.find(o => o.lane === "prisoner" && o.role === observed.viewerRole)?.id;
  const navigation = pilot && def ? getEffectiveOperativeStat({
    wounds: pilot.wounds, activeModifiers: pilot.statModifiers ?? [],
  }, def, "navigation") : 0;
  return {
    location: { kind: "orbit" as const, planetId }, planetId, missionCode: "J" as const,
    pilotId, transportId, passengerIds, ...(prisonerId && { prisonerId }), memberIds: [pilotId, ...passengerIds],
    declaredItemIds: readDeclaredItemIds("province.orbitalRescue", draft),
    expandedDiceRows: catalog.expandedDiceRows ?? [],
    ...(navigation > 0 && transport && {
      evasion: computeTransportEvasion(transport.maneuver, navigation, transport.ignorePilotNavCap),
      transportOffense: transport.offense ?? 0,
    }),
  };
}

export function previewLiveDomino(observed: ObservedState, catalog: PublicCatalog, trigger: DominoTriggerEvent,
  draft: Draft = {}, context: Draft = {}) {
  const planets = catalog.systems.flatMap(sys => sys.planets.flatMap(def => {
    const p = observed.planets?.find(x => x.id === def.id);
    if (!p || p.loyalty === null) return [];
    return [{ planetId: p.id, systemId: sys.id, provinceId: sys.provinceId ?? sys.id,
      loyalty: p.loyalty, controlState: p.controlState, isCentralSeat: !!def.isCentralGovernmentSeat,
      isProvincialCapital: !!def.isProvincialCapital || !!catalog.provinces?.some(x => x.capitalPlanetId === p.id),
      starFaringPopulations: def.starFaringPopulations ?? [] }];
  }));
  const flags = catalog.ruleset.variantFlags;
  const homes = catalog.populationHomeworlds ?? {};
  const sub = record(draft["homeworldSubstitution"]);
  const populationId = asNonEmptyString(sub["populationId"]);
  const home = asNonEmptyString(sub["homeworldPlanetId"]);
  const substitute = flags.alternateHomeworldPropagation && populationId && home &&
    asStringArray(context["homeworldSubstitutionEligiblePopIds"]).includes(populationId) &&
    homes[populationId]?.includes(home);
  const target = asNonEmptyString(draft["targetId"]);
  const quota = draft["quotaSource"];
  const pop = asNonEmptyString(record(quota)["populationId"]);
  const selections = substitute ? [{ planetId: home, quotaSource: { populationId } }] :
    target && (quota === "system" || pop) ? [{ planetId: target,
      quotaSource: pop ? { populationId: pop } : "system" as const }] : undefined;
  return previewDominoCascade({ ...trigger, planets,
    ...(selections && { selections }),
    populationHomeworlds: substitute ? { ...homes, [populationId]: [] } : homes,
    rebellionPropagationEligibility: !!flags.rebellionPropagationEligibility });
}

/**
 * Builds a real 5-part OddsCardModel from RulesQuerySet for the active live prompt.
 * Derives all preview inputs strictly from the live prompt + selected draft/action
 * (never hardcoding first friendly unit, empty defender IDs, or default Diplomacy).
 */
export function buildLiveOddsCard(
  prompt: VisiblePrompt,
  observed: ObservedState,
  catalog: PublicCatalog,
  queries: RulesQuerySet,
  draft: Readonly<Record<string, unknown>>,
  selectedAction: GameAction | null,
  commitLabel: string,
  enabled: boolean,
  disabledReason: string | null,
): OddsCardModel {
  const ctx = prompt.context;
  const payload = selectedAction?.payload;
  const selection = { ...payload, ...draft };
  const declaredItemIds = readDeclaredItemIds(prompt.kind, selection);
  const declaredItemModes = Object.fromEntries(Object.entries(record(selection["declaredItemModes"]))
    .filter(([id, mode]) => declaredItemIds.includes(id) && typeof mode === "string"));
  const modes = Object.keys(declaredItemModes).length ? { declaredItemModes } : {};
  const breakOff = selection["breakOff"] ?? ctx["breakOff"];

  const draftEnvId =
    asNonEmptyString(draft["destinationEnvironId"]) ??
    asNonEmptyString(draft["environId"]) ??
    asNonEmptyString(payload?.["destinationEnvironId"]) ??
    asNonEmptyString(payload?.["environId"]) ??
    asNonEmptyString(ctx["environId"]);

  const targetPlanetId =
    (draftEnvId !== null
      ? (observed.planets ?? []).find((p) => p.environs.some((e) => e.id === draftEnvId))?.id
      : undefined) ??
    asNonEmptyString(draft["planetId"]) ??
    asNonEmptyString(payload?.["planetId"]) ??
    asNonEmptyString(ctx["planetId"]);

  function domino(card: OddsCardModel, family: DominoTriggerEvent["family"], magnitude = 2) {
    const sourcePlanetId = asNonEmptyString(ctx["sourcePlanetId"]) ?? targetPlanetId;
    if (catalog.ruleset.tier !== "province" || !sourcePlanetId) return card;
    const direction = family === "insurgent_control_acquired" || prompt.role === "insurgent"
      ? "toward_insurgent" : "toward_hegemony";
    const result = previewLiveDomino(observed, catalog, { sourcePlanetId, family, direction, shiftMagnitude: magnitude },
      selection, ctx);
    if (result.kind !== "exact" || !result.value.triggered) return card;
    const { affectedPlanets, protectedPlanetIds, breakdown } = result.value;
    return { ...card, consequences: [...card.consequences,
      `Domino toward ${direction === "toward_insurgent" ? "Insurgent" : "Hegemony"}`,
      ...affectedPlanets.map(p => `${resolvePlanetName(catalog, p.planetId)}: ${p.beforeLoyalty} → ${p.afterLoyalty}`),
      ...affectedPlanets.filter(p => p.beforeLoyalty === -2 && p.afterLoyalty === -2)
        .map(p => `Secondary rebellion at ${resolvePlanetName(catalog, p.planetId)} resolves later.`),
      ...protectedPlanetIds.map(id => `Excluded: ${resolvePlanetName(catalog, id)}`), ...breakdown.notes] };
  }

  if (prompt.kind === "province.orbitalRescue") {
    const input = buildOrbitalRescueInput(observed, catalog, { ...ctx, ...selection });
    return buildOddsCardFromMissionSummary(input ? queries.previewMissionSummary(observed, catalog, input) :
      { kind: "unknown", reason: "incomplete_draft" }, commitLabel, enabled, disabledReason);
  }
  if (
    prompt.kind === "combat.declare" ||
    prompt.kind === "combat.order" ||
    prompt.kind === "combat.nameLeader" ||
    prompt.kind === "rebellion.attack"
  ) {
    if (draftEnvId === null) {
      return buildUnavailablePreviewCard(
        "Military Combat",
        "Preview unavailable: select a combat environ to calculate odds.",
        commitLabel,
        enabled,
        disabledReason,
      );
    }
    const leaderId = asNonEmptyString(payload?.["leaderId"] ?? draft["leaderId"]);
    const preview = queries.previewMilitaryCombat(observed, catalog, {
      environId: draftEnvId,
      attackerRole: prompt.role,
      attackerLeaderId: leaderId,
      isRebellionCombat: prompt.kind === "rebellion.attack",
    });
    return buildOddsCardFromMilitaryCombat(preview, commitLabel, enabled, disabledReason);
  }

  if (prompt.kind === "search.declare" || prompt.kind === "search.respond") {
    if (draftEnvId === null) {
      return buildUnavailablePreviewCard(
        "Search Odds",
        "Preview unavailable: search environ is not specified.",
        commitLabel,
        enabled,
        disabledReason,
      );
    }
    const rawSearchType = draft["searchType"] ?? payload?.["searchType"] ?? ctx["searchType"];
    if (rawSearchType !== "military" && rawSearchType !== "operative") {
      return buildUnavailablePreviewCard(
        "Search Odds",
        "Preview unavailable: select Military Search, Operative Search, or Pass to preview odds.",
        commitLabel,
        enabled,
        disabledReason,
      );
    }
    const searcherIds = asStringArray(
      draft["searcherIds"] ?? payload?.["searcherIds"] ?? ctx["searcherIds"],
    );
    const leaderId = asNonEmptyString(
      draft["leaderId"] ?? payload?.["leaderId"] ?? ctx["leaderId"],
    );
    if (rawSearchType === "operative" && searcherIds.length === 0) {
      return buildUnavailablePreviewCard(
        "Search Odds",
        "Preview unavailable: participating searchers are not yet disclosed.",
        commitLabel,
        enabled,
        disabledReason,
      );
    }
    const targetGroupId = asNonEmptyString(
      draft["targetGroupId"] ?? payload?.["targetGroupId"] ?? ctx["targetGroupId"],
    );
    const preview = queries.previewSearchOdds(observed, catalog, {
      environId: draftEnvId,
      ...modes,
      searchType: rawSearchType,
      searcherIds,
      ...(leaderId !== null ? { leaderId } : {}),
      ...(declaredItemIds.length > 0 ? { declaredItemIds } : {}),
      ...(targetGroupId !== null ? { targetGroupId } : {}),
    });
    return buildOddsCardFromSearch(preview, commitLabel, enabled, disabledReason);
  }

  if (
    prompt.kind === "opcombat.engage" ||
    prompt.kind === "opcombat.posture" ||
    prompt.kind === "opcombat.resolveDisabled"
  ) {
    const rawMode = payload?.["mode"] ?? draft["mode"] ?? ctx["mode"];
    const rawObjective = payload?.["objective"] ?? draft["objective"] ?? ctx["objective"];
    const activeDefenderIds = asStringArray(
      draft["activeDefenderIds"] ??
        payload?.["activeDefenderIds"] ??
        ctx["activeDefenderIds"] ??
        ctx["defenderIds"],
    );
    if (
      draftEnvId === null ||
      (rawMode !== "firefight" && rawMode !== "hand_to_hand") ||
      (rawObjective !== "capture" && rawObjective !== "kill") ||
      activeDefenderIds.length === 0
    ) {
      return buildUnavailablePreviewCard(
        "Operative Combat",
        "Preview unavailable: combat environ, weapon mode, objective, and active defenders are required.",
        commitLabel,
        enabled,
        disabledReason,
      );
    }
    const rawAttackerIds = draft["attackerIds"] ?? payload?.["attackerIds"] ?? ctx["attackerIds"];
    const hasExplicitAttackers = Array.isArray(rawAttackerIds);
    const attackerIds = asStringArray(rawAttackerIds);
    const rawSource = asNonEmptyString(draft["source"] ?? payload?.["source"] ?? ctx["source"]);
    const source =
      rawSource === "operatives" ||
      rawSource === "squad" ||
      rawSource === "creature" ||
      rawSource === "hostile_residents" ||
      rawSource === "security_drones"
        ? rawSource
        : undefined;
    const preview = queries.previewOperativeCombatRound(observed, catalog, {
      environId: draftEnvId,
      ...modes,
      ...(breakOff === "all" || breakOff === "inactive_only" || breakOff === "none"
        ? { breakOffAttempt: breakOff } : {}),
      mode: rawMode as CombatMode,
      objective: rawObjective as CombatObjective,
      activeDefenderIds,
      ...(declaredItemIds.length > 0 ? { declaredItemIds } : {}),
      ...(hasExplicitAttackers ? { attackerIds } : {}),
      ...(source !== undefined ? { source } : {}),
    });
    return buildOddsCardFromOperativeCombat(preview, commitLabel, enabled, disabledReason);
  }

  const explain = (message: string) =>
    buildUnavailablePreviewCard("Order", message, commitLabel, enabled, disabledReason);
  if (prompt.kind === "missions.drawOrStop") {
    return explain(ctx["canStopEarly"] === true
      ? "Stopping now forfeits the remaining ordinary draws and all bonus draws here."
      : "Draw the first card to begin. You can decide whether to stop after that.");
  }
  if (prompt.kind === "missions.bonusOrder") {
    return explain("The first group resolves next. Review the remaining groups after it finishes.");
  }
  if (prompt.kind === "missions.chooseEnviron") {
    return explain("Choose where to assign missions first.");
  }
  if (prompt.kind === "rebellion.purchase") {
    return domino(explain("Forces beyond the local stacking limit are withheld. Skipping spends no points and ends recruitment here."), "rebellion_start_or_stop");
  }
  if (prompt.kind === "missions.chooseTarget" && catalog.ruleset.tier === "province" &&
      (ctx["targetKind"] === "domino_targets" || ctx["family"] !== undefined || ctx["targetKind"] === "loyalty_shift")) {
    return domino(explain("Choose a loyalty shift target."), ctx["family"] === 3 ? "insurgent_control_acquired" :
      ctx["family"] === 2 ? "rebellion_start_or_stop" : "diplomacy_or_coup_shift_gte_2");
  }
  if (prompt.kind === "item.respond" && (payload?.["pass"] || (!payload && !declaredItemIds.length))) {
    return explain("Passing closes this window without revealing an item.");
  }
  if (prompt.kind === "missions.bankOrContinue") {
    const groupId = asNonEmptyString(ctx["groupId"] ?? draft["groupId"] ?? payload?.["groupId"]);
    if (draftEnvId === null || groupId === null) {
      return buildUnavailablePreviewCard(
        "Mission Banking",
        "Preview unavailable: active mission group and environ are required.",
        commitLabel,
        enabled,
        disabledReason,
      );
    }
    const planet = (observed.planets ?? []).find((p) =>
      p.environs.some((e) => e.id === draftEnvId),
    );
    const environ = planet?.environs.find((e) => e.id === draftEnvId);
    const group = environ?.missionGroups.find((g) => g.id === groupId);
    const missionRole = group?.role ?? prompt.role;
    const loyaltyLocked =
      planet !== undefined &&
      (planet.controlState === "rebellion" || planet.controlState === "insurgent_controlled");
    const missionDef =
      group !== undefined
        ? catalog.missions.find((m) => m.code === group.missionCode && m.role === missionRole)
        : undefined;
    const preview = queries.previewContinueMission(observed, catalog, {
      environId: draftEnvId,
      groupId,
    });
    const card = buildOddsCardFromContinueMission(preview, commitLabel, enabled, disabledReason, {
      role: missionRole,
      loyaltyLocked,
      ...(missionDef !== undefined ? { missionName: missionDef.name } : {}),
      ...(group !== undefined ? { accumulatedLetters: group.accumulatedLetters } : {}),
    });
    if (group && missionDef && group.accumulatedLetters < resolveEffectiveMissionMinLetters(missionDef, planet?.loyalty ?? null)) {
      const reason = "More letters required before banking.";
      const banking = selection["decision"] === "bank" || selection["choice"] === "bank" || selection["bank"] === true;
      return buildUnavailablePreviewCard("Mission progress", reason, commitLabel, enabled && !banking,
        banking ? reason : disabledReason);
    }
    return group && !loyaltyLocked && ["D", "C"].includes(group.missionCode) && group.accumulatedLetters >= 2
      ? domino(card, "diplomacy_or_coup_shift_gte_2", group.accumulatedLetters) : card;
  }

  if (prompt.kind === "missions.assign") {
    const rawAssignments = assignmentRows(selection);
    const lastAsgn =
      rawAssignments.length > 0 ? rawAssignments[rawAssignments.length - 1] : undefined;
    const missionEnvId =
      asNonEmptyString(draft["_envId"]) ?? asNonEmptyString(lastAsgn?.["environId"]) ?? draftEnvId;
    const rawCode = asNonEmptyString(
      draft["missionCode"] ??
        payload?.["missionCode"] ??
        draft["_code"] ??
        lastAsgn?.["missionCode"] ??
        ctx["missionCode"],
    );
    const memberIds = asStringArray(
      draft["memberIds"] ??
        payload?.["memberIds"] ??
        draft["_memberIds"] ??
        lastAsgn?.["memberIds"] ??
        ctx["memberIds"],
    );
    if (missionEnvId === null || rawCode === null || memberIds.length === 0) {
      return buildUnavailablePreviewCard(
        "Mission Summary",
        "Preview unavailable: choose a mission and its participants to see the odds.",
        commitLabel,
        enabled,
        disabledReason,
      );
    }
    let items = declaredItemIds;
    if (lastAsgn && catalog.ruleset.tier === "province") {
      try {
        const rows = normalizeMissionAssignDeclarations(selection, observed, catalog);
        items = asStringArray(rows.at(-1)?.["declaredPossessionIds"]).filter(id =>
          visibleAreas(observed).some(a => a.operatives.some(o => memberIds.includes(o.id) && o.ownedPossessionIds?.includes(id))));
      } catch {
        return explain("Unknown mission item ownership. Review each group.");
      }
    }
    const missionCode = rawCode as MissionCode;
    const args = { environId: missionEnvId, location: { kind: "environ" as const, environId: missionEnvId },
      missionCode, memberIds, expandedDiceRows: catalog.expandedDiceRows ?? [],
      ...(items.length > 0 ? { declaredItemIds: items } : {}) };
    const preview = queries.previewMissionSummary(observed, catalog, args);
    const def = catalog.missions.find(m => m.code === missionCode && m.role === prompt.role);
    const planet = observed.planets?.find(p => p.environs.some(e => e.id === missionEnvId));
    const summary = preview.kind === "exact" && def ? { ...preview, value: {
      effectiveRequiredLetters: resolveEffectiveMissionMinLetters(def, planet?.loyalty ?? null), ...preview.value,
    } } : preview;
    return buildOddsCardFromMissionSummary(summary, commitLabel, enabled, disabledReason);
  }

  if (prompt.kind === "item.respond") {
    const itemId =
      declaredItemIds[0] ??
      asNonEmptyString(draft["possessionId"] ?? payload?.["possessionId"] ?? ctx["possessionId"]);
    const modeId = asNonEmptyString(draft["modeId"] ?? payload?.["modeId"] ?? ctx["modeId"]) ?? "default";
    if (itemId === null) {
      return buildUnavailablePreviewCard(
        "Item Declaration",
        "Preview unavailable: select an item to preview its declaration effects.",
        commitLabel,
        enabled,
        disabledReason,
      );
    }
    const preview = queries.previewItemUse(observed, catalog, {
      possessionId: itemId,
      modeId,
    });
    return buildOddsCardFromItemUse(preview, commitLabel, enabled, disabledReason);
  }

  if (prompt.kind === "base.detect" && declinesDetection(payload ?? draft)) {
    const effect = "No detection roll. Declining on departure clears detection.";
    return {
      outcomeBar: { label: "No roll", percentage: null, fractionText: null, segments: [] },
      consequences: [effect],
      working: {
        title: "Decline Detection", baseLabel: "Optional check", orderedSteps: [],
        finalTarget: "No roll", notes: [effect],
      },
      knowledge: {
        tier: "exact", label: "Certain", reason: null,
        hasPersonalPrivateItems: false, personalVisibilityBadge: null,
      },
      commitAction: { label: commitLabel, enabled, disabledReason },
    };
  }

  if (prompt.kind === "ops.move" || prompt.kind === "reaction.move" || prompt.kind === "base.detect") {
    const transportId = asNonEmptyString(
      draft["transportId"] ?? payload?.["transportId"] ?? ctx["transportId"],
    );
    const pilotId = asNonEmptyString(
      draft["pilotId"] ?? payload?.["pilotId"] ?? ctx["pilotId"],
    );
    if (transportId === null || pilotId === null || targetPlanetId === null) {
      return buildUnavailablePreviewCard(
        "Detection Check",
        prompt.kind === "reaction.move"
          ? payload?.["pass"] === true ? "No forces will react." : "A foot reaction stays on this planet and avoids a detection roll."
          : ctx["hasInTransitOperatives"] === true
            ? "Land all operatives before ending movement."
            : "Preview unavailable: foot movement on the same planet avoids detection.",
        commitLabel,
        enabled,
        disabledReason,
      );
    }
    const preview = queries.previewDetectionOdds(observed, catalog, {
      transportId,
      pilotId,
      planetId: targetPlanetId,
      ...(declaredItemIds.length > 0 ? { declaredItemIds } : {}),
    });
    return buildOddsCardFromDetection(preview, commitLabel, enabled, disabledReason);
  }

  // Fallback for setup, begin_movement, reorganize, and control-oriented prompts:
  // drive from real explainPlanetControl query when a planetId is known.
  const fallbackPlanetId = targetPlanetId;
  if (fallbackPlanetId !== null) {
    const controlPreview = queries.explainPlanetControl(observed, catalog, fallbackPlanetId);
    if (controlPreview.kind === "exact") {
      const lc = formatPlanetControlLifecycle(controlPreview.value, false, catalog.ruleset.tier);
      const card: OddsCardModel = {
        outcomeBar: {
          label: `${lc.controlledNowLabel} · ${lc.loyaltyLabel}`,
          percentage: 100,
          fractionText: null,
          segments: [],
        },
        consequences: [
          catalog.ruleset.tier === "province" ? lc.nextBaseRepairParityLabel : `Base repair parity: ${lc.nextBaseRepairParityLabel}`,
          `Estimated rebellion yield: ${lc.rebellionYieldLabel}`,
          ...lc.nextTransitionChecklist.slice(0, 2),
        ],
        working: {
          title: `Planetary Control (${fallbackPlanetId})`,
          baseLabel: lc.controlledNowLabel,
          orderedSteps: [
            { label: "Loyalty", deltaText: lc.loyaltyLabel, privateToViewer: false },
            { label: "Rebellion Yield", deltaText: lc.rebellionYieldLabel, privateToViewer: false },
          ],
          finalTarget: lc.controlledNowLabel,
          notes: [],
        },
        knowledge: {
          tier: "exact",
          label: "Exact observable state",
          reason: null,
          hasPersonalPrivateItems: false,
          personalVisibilityBadge: null,
        },
        commitAction: { label: commitLabel, enabled, disabledReason },
      };
      return controlPreview.value.controlState === "rebellion" ? domino(card, "insurgent_control_acquired") : card;
    }
  }

  return buildUnavailablePreviewCard(
    prompt.kind,
    prompt.kind === "ops.begin_movement" && enabled
      ? "Confirm to finish base and reinforcement orders and begin movement."
      : "Review your selections before confirming.",
    commitLabel,
    enabled,
    disabledReason,
  );
}
