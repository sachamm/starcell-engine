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

/**
 * Decodes either a `scv2:` trusted solo envelope or a legacy `scv1:` OpaqueSaveBlob envelope.
 */
export function decodeTrustedSoloSaveEnvelope(raw: string): TrustedSoloSaveEnvelope | null {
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
): ResolvedComposedBuilderState {
  const effectiveDraft = attachDeclaredItemsToDraft(state.draft, declaredItemIds, includeItems);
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

export function attachDeclaredItemsToDraft(
  draft: Readonly<Record<string, unknown>>,
  declaredItemIds: readonly string[],
  includeItems: boolean,
): Record<string, unknown> {
  if (draft["declare_hiding_items"] === "none") {
    return { ...draft, declaredItemIds: [] };
  }
  if (includeItems && draft["set_combat_posture"] !== undefined) {
    return { ...draft, declaredItemIds: [...declaredItemIds] };
  }
  if (!includeItems || declaredItemIds.length === 0) {
    return { ...draft };
  }
  return {
    ...draft,
    declaredItemIds: [...declaredItemIds],
  };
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
    "combat.declare": ["on_military_combat", "passive"],
    "combat.nameLeader": ["on_military_combat", "passive"],
    "search.declare": ["on_search_attempt", "passive"],
    "search.respond": ["on_search_attempt", "passive"],
    "opcombat.engage": ["on_character_combat", "passive"],
    "opcombat.posture": ["on_character_combat", "passive"],
    "missions.assign": ["on_declare_mission", "passive"],
  };
  const allowedTriggers = triggerByKind[prompt.kind];
  if (allowedTriggers === undefined) {
    return [];
  }

  const ctx = prompt.context;
  const rawAssignments = Array.isArray(draft["assignments"])
    ? (draft["assignments"] as readonly Record<string, unknown>[])
    : [];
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
  if (prompt.kind === "ops.move") {
    const pax = Array.isArray(draft["passengerIds"])
      ? (draft["passengerIds"] as readonly unknown[]).filter((v): v is string => typeof v === "string")
      : [];
    const pilotId = typeof draft["pilotId"] === "string" ? draft["pilotId"] : null;
    if (pax.length > 0 || pilotId !== null) {
      participantIds = new Set([...pax, ...(pilotId !== null ? [pilotId] : [])]);
    }
  } else if (prompt.kind === "search.declare") {
    const searchType = draft["searchType"];
    if (searchType === "operative" && Array.isArray(draft["searcherIds"])) {
      participantIds = new Set(
        (draft["searcherIds"] as readonly unknown[]).filter((v): v is string => typeof v === "string"),
      );
    } else if (searchType === "military") {
      const lid = typeof draft["leaderId"] === "string" ? draft["leaderId"] : null;
      participantIds = lid !== null ? new Set([lid]) : new Set();
    }
  } else if (prompt.kind === "search.respond") {
    const targetGroupId = typeof ctx["targetGroupId"] === "string" ? ctx["targetGroupId"] : null;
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
    } else if (rawAssignments.length > 0) {
      const assignedMembers = new Set<string>();
      for (const asgn of rawAssignments) {
        if (Array.isArray(asgn["memberIds"])) {
          for (const mid of asgn["memberIds"] as readonly unknown[]) {
            if (typeof mid === "string") assignedMembers.add(mid);
          }
        }
      }
      if (assignedMembers.size > 0) {
        participantIds = assignedMembers;
      }
    } else if (Array.isArray(draft["_memberIds"])) {
      participantIds = new Set(
        (draft["_memberIds"] as readonly unknown[]).filter((v): v is string => typeof v === "string"),
      );
    }
  }

  const allowedLanes: readonly string[] =
    prompt.kind === "search.respond" ? ["mission_stack"] : ["mission_stack", "military_stack"];
  const activeTurnRole = observed.turnContext?.activeTurnRole ?? observed.viewerRole;
  const resolvedPhase: "movement" | "search" | "mission" =
    observed.phase === "mission"
      ? "mission"
      : observed.phase === "search"
        ? "search"
        : "movement";

  const eligible = new Set<string>();
  for (const planet of observed.planets ?? []) {
    for (const env of planet.environs) {
      if (scopedEnvId !== null && env.id !== scopedEnvId) {
        continue;
      }
      for (const op of env.operatives) {
        if (
          op.role !== observed.viewerRole ||
          op.disabledThisPhase ||
          !allowedLanes.includes(op.lane) ||
          op.ownedPossessionIds === null
        ) {
          continue;
        }
        if (participantIds !== null && !participantIds.has(op.id)) {
          continue;
        }
        for (const posId of op.ownedPossessionIds) {
          const def = catalog.possessions.find((p) => p.id === posId);
          if (def === undefined) continue;
          const modeEligible = def.modes.some((m) => {
            if (!allowedTriggers.includes(m.trigger)) return false;
            if (m.activationWindows === undefined || m.activationWindows.length === 0) return true;
            return m.activationWindows.some((w) => {
              const turnMatch =
                w.turn === "any" ||
                (w.turn === "actor" && observed.viewerRole === activeTurnRole) ||
                (w.turn === "opponent" && observed.viewerRole !== activeTurnRole);
              return turnMatch && w.phase === resolvedPhase;
            });
          });
          if (modeEligible) {
            eligible.add(posId);
          }
        }
      }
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
): GameAction {
  const nextPayload: Record<string, unknown> = { ...action.payload };
  if ((action.kind === "search.respond" || action.kind === "opcombat.posture") && includeItems) {
    nextPayload["declaredItemIds"] =
      nextPayload["declare_hiding_items"] === "none" ? [] : [...declaredItemIds];
  } else if (includeItems && declaredItemIds.length > 0) {
    if (action.kind === "item.respond") {
      if (nextPayload["pass"] !== true) {
        nextPayload["declaredItemIds"] = [...declaredItemIds];
      }
    } else if (nextPayload["pass"] !== true && nextPayload["done"] !== true) {
      nextPayload["declaredItemIds"] = [...declaredItemIds];
    }
  }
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
): boolean {
  return suppressed[triggerId] === turn;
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
  return catalog.characters.find((c) => c.id === charId)?.name ?? charId;
}

function resolveTransportName(catalog: PublicCatalog, transportId: string): string {
  return catalog.transports.find((t) => t.id === transportId)?.name ?? transportId;
}

function resolvePossessionName(catalog: PublicCatalog, possessionId: string): string {
  return catalog.possessions.find((p) => p.id === possessionId)?.name ?? possessionId;
}

function resolveUnitName(
  catalog: PublicCatalog,
  unitId: string,
  observed?: ObservedState | null,
): string {
  const directTpl = catalog.units.find((u) => u.id === unitId);
  if (directTpl !== undefined) {
    return `${directTpl.name} (${directTpl.environCombat} SP)`;
  }
  if (observed !== undefined && observed !== null) {
    for (const planet of observed.planets ?? []) {
      for (const env of planet.environs) {
        for (const m of env.military) {
          if (m.kind === "revealed_unit" && m.unitId === unitId) {
            const tpl = catalog.units.find((u) => u.id === m.templateId);
            const name = tpl?.name ?? m.templateId;
            return `${name} (${m.environCombat} SP)`;
          }
        }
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
  const ch = catalog.characters.find((c) => c.id === entityId);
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
  const replacements = new Map<string, string>();

  for (const sys of catalog.systems) {
    for (const p of sys.planets) {
      replacements.set(p.id, p.name);
      for (const env of p.environs) {
        replacements.set(env.id, env.name);
      }
    }
  }
  for (const ch of catalog.characters) {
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
    for (const planet of observed.planets ?? []) {
      for (const env of planet.environs) {
        for (const m of env.military) {
          if (m.kind === "revealed_unit") {
            const tpl = catalog.units.find((u) => u.id === m.templateId);
            replacements.set(
              m.unitId,
              tpl !== undefined ? `${tpl.name} (${m.environCombat} SP)` : `${m.templateId} (${m.environCombat} SP)`,
            );
          }
        }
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
  const declaredItemIds = asStringArray(draft["declaredItemIds"] ?? payload?.["declaredItemIds"]);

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
    return explain("Forces beyond the local stacking limit are withheld. Skipping spends no points and ends recruitment here.");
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
    return buildOddsCardFromContinueMission(preview, commitLabel, enabled, disabledReason, {
      role: missionRole,
      loyaltyLocked,
      ...(missionDef !== undefined ? { missionName: missionDef.name } : {}),
      ...(group !== undefined ? { accumulatedLetters: group.accumulatedLetters } : {}),
    });
  }

  if (prompt.kind === "missions.assign") {
    const rawAssignments = Array.isArray(draft["assignments"])
      ? (draft["assignments"] as readonly Record<string, unknown>[])
      : Array.isArray(payload?.["assignments"])
        ? (payload["assignments"] as readonly Record<string, unknown>[])
        : [];
    const lastAsgn =
      rawAssignments.length > 0 ? rawAssignments[rawAssignments.length - 1] : undefined;
    const missionEnvId =
      draftEnvId ??
      asNonEmptyString(draft["_envId"]) ??
      asNonEmptyString(lastAsgn?.["environId"]);
    const rawCode = asNonEmptyString(
      draft["missionCode"] ??
        payload?.["missionCode"] ??
        lastAsgn?.["missionCode"] ??
        draft["_code"] ??
        ctx["missionCode"],
    );
    const memberIds = asStringArray(
      draft["memberIds"] ??
        payload?.["memberIds"] ??
        lastAsgn?.["memberIds"] ??
        draft["_memberIds"] ??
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
    const preview = queries.previewMissionSummary(observed, catalog, {
      environId: missionEnvId,
      missionCode: rawCode as MissionCode,
      memberIds,
      ...(declaredItemIds.length > 0 ? { declaredItemIds } : {}),
    });
    return buildOddsCardFromMissionSummary(preview, commitLabel, enabled, disabledReason);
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
      const lc = formatPlanetControlLifecycle(controlPreview.value);
      return {
        outcomeBar: {
          label: `${lc.controlledNowLabel} · ${lc.loyaltyLabel}`,
          percentage: 100,
          fractionText: null,
          segments: [],
        },
        consequences: [
          `Base repair parity: ${lc.nextBaseRepairParityLabel}`,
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
