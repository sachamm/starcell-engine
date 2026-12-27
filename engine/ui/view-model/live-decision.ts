import type {
  GameAction,
  ObservedState,
  OpaqueSaveBlob,
  PublicCatalog,
  VisiblePrompt,
} from "../../core/client.js";
import type { CombatMode, CombatObjective, MissionCode } from "../../core/ids.js";
import type { LegalActionSet } from "../../rules/legal/types.js";
import type { RulesQuerySet } from "../../rules/queries/types.js";
import {
  buildOddsCardFromContinueMission,
  buildOddsCardFromDetection,
  buildOddsCardFromItemUse,
  buildOddsCardFromMilitaryCombat,
  buildOddsCardFromMissionSummary,
  buildOddsCardFromOperativeCombat,
  buildOddsCardFromSearch,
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

export function formatLegalActionLabel(action: GameAction, catalog: PublicCatalog): string {
  const p = action.payload;
  switch (action.kind) {
    case "base.detect":
      return p["conduct"] === false ? "Decline Detection Check" : "Conduct Detection Check";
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
      const unitId = typeof p["unitId"] === "string" ? p["unitId"] : "unit";
      return `React ${unitId} → ${resolveEnvironName(catalog, destId)}`;
    }
    case "loss.allocate":
    case "loss.allocateTransit":
    case "stack.overflow": {
      const unitIds = Array.isArray(p["unitIds"]) ? (p["unitIds"] as readonly string[]) : [];
      return unitIds.length === 0 ? "No Units Removed" : `Remove Units: ${unitIds.join(", ")}`;
    }
    case "custody.assignGuard": {
      const guardId = typeof p["guardId"] === "string" ? p["guardId"] : "";
      return `Assign Guard: ${resolveCharacterName(catalog, guardId)}`;
    }
    case "custody.reassignTransport": {
      const trId = typeof p["transportId"] === "string" ? p["transportId"] : "";
      const ownerId = typeof p["ownerOperativeId"] === "string" ? p["ownerOperativeId"] : null;
      return ownerId === null
        ? `Return ${resolveTransportName(catalog, trId)} to Deck`
        : `Assign ${resolveTransportName(catalog, trId)} to ${resolveCharacterName(catalog, ownerId)}`;
    }
    default:
      return `${action.kind}: ${JSON.stringify(p)}`;
  }
}

export function isPassLikeAction(action: GameAction): boolean {
  const p = action.payload;
  return (
    p["pass"] === true ||
    p["done"] === true ||
    p["fire"] === false ||
    p["attack"] === false ||
    p["conduct"] === false ||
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

/**
 * Builds a real 5-part OddsCardModel from RulesQuerySet for the active live prompt.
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
  const firstPlanetId = observed.planets?.[0]?.id ?? "planet_01";
  const firstEnvironId = observed.planets?.[0]?.environs[0]?.id ?? "env_01";
  const draftEnvId =
    typeof draft["destinationEnvironId"] === "string"
      ? draft["destinationEnvironId"]
      : typeof draft["environId"] === "string"
        ? draft["environId"]
        : typeof selectedAction?.payload["destinationEnvironId"] === "string"
          ? selectedAction.payload["destinationEnvironId"]
          : typeof selectedAction?.payload["environId"] === "string"
            ? selectedAction.payload["environId"]
            : typeof ctx["environId"] === "string"
              ? ctx["environId"]
              : firstEnvironId;

  const targetPlanetId =
    (observed.planets ?? []).find((p) => p.environs.some((e) => e.id === draftEnvId))?.id ??
    (typeof ctx["planetId"] === "string" ? ctx["planetId"] : firstPlanetId);

  if (prompt.kind === "combat.declare" || prompt.kind === "combat.order" || prompt.kind === "combat.nameLeader" || prompt.kind === "rebellion.attack") {
    const leaderId =
      typeof selectedAction?.payload["leaderId"] === "string"
        ? selectedAction.payload["leaderId"]
        : null;
    const preview = queries.previewMilitaryCombat(observed, catalog, {
      environId: draftEnvId,
      attackerRole: prompt.role,
      attackerLeaderId: leaderId,
      isRebellionCombat: prompt.kind === "rebellion.attack",
    });
    return buildOddsCardFromMilitaryCombat(preview, commitLabel, enabled, disabledReason);
  }

  if (prompt.kind === "search.declare" || prompt.kind === "search.respond") {
    const searchType = draft["searchType"] === "operative" ? "operative" : "military";
    const searcherIds = Array.isArray(draft["searcherIds"])
      ? (draft["searcherIds"] as readonly string[])
      : [];
    const preview = queries.previewSearchOdds(observed, catalog, {
      environId: draftEnvId,
      searchType,
      searcherIds,
    });
    return buildOddsCardFromSearch(preview, commitLabel, enabled, disabledReason);
  }

  if (prompt.kind === "opcombat.engage" || prompt.kind === "opcombat.posture" || prompt.kind === "opcombat.resolveDisabled") {
    const mode: CombatMode =
      selectedAction?.payload["mode"] === "firefight" || draft["mode"] === "firefight"
        ? "firefight"
        : "hand_to_hand";
    const objective: CombatObjective =
      selectedAction?.payload["objective"] === "capture" || draft["objective"] === "capture"
        ? "capture"
        : "kill";
    const preview = queries.previewOperativeCombatRound(observed, catalog, {
      environId: draftEnvId,
      mode,
      objective,
      activeDefenderIds: [],
    });
    return buildOddsCardFromOperativeCombat(preview, commitLabel, enabled, disabledReason);
  }

  if (prompt.kind === "missions.bankOrContinue" || prompt.kind === "missions.drawOrStop") {
    const groupId = typeof ctx["groupId"] === "string" ? ctx["groupId"] : "group_1";
    const preview = queries.previewContinueMission(observed, catalog, {
      environId: draftEnvId,
      groupId,
    });
    return buildOddsCardFromContinueMission(preview, commitLabel, enabled, disabledReason);
  }

  if (prompt.kind === "missions.assign" || prompt.kind === "missions.chooseEnviron" || prompt.kind === "missions.bonusOrder") {
    const rawCode = typeof ctx["missionCode"] === "string" ? (ctx["missionCode"] as MissionCode) : "D";
    const preview = queries.previewMissionSummary(observed, catalog, {
      environId: draftEnvId,
      missionCode: rawCode,
      memberIds: [],
    });
    return buildOddsCardFromMissionSummary(preview, commitLabel, enabled, disabledReason);
  }

  if (prompt.kind === "item.respond") {
    const itemId =
      typeof ctx["possessionId"] === "string"
        ? ctx["possessionId"]
        : catalog.possessions[0]?.id ?? "personal_shield";
    const modeId = typeof ctx["modeId"] === "string" ? ctx["modeId"] : "default";
    const preview = queries.previewItemUse(observed, catalog, {
      possessionId: itemId,
      modeId,
    });
    return buildOddsCardFromItemUse(preview, commitLabel, enabled, disabledReason);
  }

  if (prompt.kind === "ops.move" || prompt.kind === "reaction.move" || prompt.kind === "base.detect") {
    const firstTransportId = catalog.transports.find((t) => t.role === prompt.role)?.id;
    const firstOpId = (observed.planets ?? [])
      .flatMap((p) => p.environs.flatMap((e) => e.operatives))
      .find((o) => o.role === prompt.role)?.id;
    if (firstTransportId !== undefined && firstOpId !== undefined) {
      const preview = queries.previewDetectionOdds(observed, catalog, {
        transportId: firstTransportId,
        pilotId: firstOpId,
        planetId: targetPlanetId,
      });
      return buildOddsCardFromDetection(preview, commitLabel, enabled, disabledReason);
    }
  }

  // Fallback for setup, begin_movement, reorganize, and control-oriented prompts:
  // drive from real explainPlanetControl query.
  const controlPreview = queries.explainPlanetControl(observed, catalog, targetPlanetId);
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
        title: `Planetary Control (${targetPlanetId})`,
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

  return {
    outcomeBar: {
      label: "Deterministic Rule Step",
      percentage: null,
      fractionText: null,
      segments: [],
    },
    consequences: ["Review options above and commit your decision."],
    working: {
      title: prompt.kind,
      baseLabel: "Observable state",
      orderedSteps: [],
      finalTarget: prompt.kind,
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
