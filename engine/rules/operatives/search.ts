import type { Effect, PossessionDef, PossessionMode } from "../../core/campaign.js";
import { compareOrdinal } from "../../core/canonical.js";
import type { DecisionPrompt } from "../../core/decisions.js";
import type { EngineFaultCode, OperativeCombatFrame, SearchFrame } from "../../core/frames.js";
import type { EntityId, EnvironId, GrantId, OperativeId, PossessionId, Role } from "../../core/ids.js";
import { rollDieRouted } from "../../core/rng-adapter.js";
import type { GameState } from "../../core/state.js";
import { resolveEffectiveUnitTemplate } from "../../core/unit-resolve.js";
import type { FrameHandler, ProfileProviderFn, RuleContext } from "../contracts.js";
import {
  addRevealGrant,
  allocateId,
  appendDomainEvent,
  applyEnvironDetectionContagion,
  clearDanglingPrisonerGuards,
  findCharacterDef,
  findEnvironDef,
  findPossessionDef,
  findUnitTemplateDef,
  getEffectiveOperativeStat,
  getOperativesInEnviron,
  getUnitsInEnviron,
  pruneDanglingRevealGrants,
  pruneMissionGroupsToActiveMembers,
  requireBoard,
} from "../effects/helpers.js";
import { expireRevealGrants } from "../politics/state-helpers.js";
import { activatePossessionMode, canActivatePossessionMode } from "../possessions/activation.js";
import { disposeOperativeEquipment, retireProvinceSubstitute } from "../possessions/disposal.js";
import { searchPossessionModifier } from "../possessions/modifiers.js";
import { returnToProvincePool } from "../province/economy.js";
import type { ProvinceBoard } from "../province/types.js";
import { isOperableOwnedPossession } from "../queries/possessions.js";
import { activationPhaseOf } from "../queries/province-phases.js";
import { makeFraction, oppositeRole, type SearchTableCell } from "../queries/tables.js";
import type { Fraction } from "../queries/types.js";
import {
  HIDING_ROWS,
  hidingValueToRowIndex,
  lookupSearchCell,
  SEARCH_COLUMNS,
  searchValueToColumnIndex,
} from "../tables/search.js";
import {
  evaluateSpecialistAmbushTrigger,
  resolveUnitDependentSquadProfile,
  resolveVariants,
  type SquadGeneratorCandidate,
} from "../variants/index.js";

export const UNSUPPORTED_SUSPENDING_SEARCH_EFFECT = "UNSUPPORTED_SUSPENDING_SEARCH_EFFECT" as const;

export interface DeclaredSearchModeSelection {
  readonly possessionId: PossessionId;
  readonly modeId: string;
}

type ProvinceSearchFrame = SearchFrame & {
  readonly declaredSearcherItemIds?: readonly PossessionId[];
  readonly declaredSearcherSelections?: readonly DeclaredSearchModeSelection[];
};

function effectContainsSuspendingChoice(effect: Effect): boolean {
  if (effect.kind === "choose_one") return true;
  if (effect.kind === "conditional") {
    return (
      effect.then.some(effectContainsSuspendingChoice) ||
      (effect.else?.some(effectContainsSuspendingChoice) ?? false)
    );
  }
  return false;
}

export function modeHasSuspendingSearchEffect(mode: PossessionMode): boolean {
  return mode.effects.some(effectContainsSuspendingChoice);
}

/**
 * Shared military search unit strength calculation (preserving T2-ORC-MIS-041):
 * on Province (`board.province !== undefined || ruleset.config.tier === "province"`),
 * `specialist_ambush` units are excluded whenever at least one ordinary military unit is present.
 */
export function computeMilitarySearchUnitStrength(
  state: GameState,
  environId: EnvironId,
  searchingRole: Role,
  context: RuleContext,
): number {
  const board = requireBoard(state);
  const isProvince = board.province !== undefined || context.ruleset.config.tier === "province";
  const units = getUnitsInEnviron(board, environId, searchingRole);
  const resolveUnit = (templateId: string) => {
    const tmpl = findUnitTemplateDef(context.campaign, templateId);
    if (tmpl === undefined) return undefined;
    return isProvince ? resolveEffectiveUnitTemplate(tmpl, "province") : tmpl;
  };
  const hasOrdinaryMilitary =
    isProvince &&
    units.some((u) => {
      const tmpl = resolveUnit(u.templateId);
      return tmpl !== undefined && tmpl.unitClass !== "specialist_ambush" && tmpl.environCombat > 0;
    });
  let total = 0;
  for (const u of units) {
    const tmpl = resolveUnit(u.templateId);
    if (isProvince && hasOrdinaryMilitary && tmpl?.unitClass === "specialist_ambush") {
      continue;
    }
    total += tmpl?.environCombat ?? 0;
  }
  return total;
}

/**
 * Resolves the first eligible search mode (`on_search_attempt` or `passive`) on a declared possession,
 * evaluating `activationWindows`, `usesPerPhase`, operability, and `mode.when`.
 */
export function resolveEligibleDeclaredSearchMode(
  state: GameState,
  possessionId: PossessionId,
  check: {
    readonly actorRole: Role;
    readonly environId: EnvironId;
    readonly searcherKind: "military" | "operative";
    readonly explicitModeId?: string;
  },
  context: RuleContext,
):
  | {
      readonly ok: true;
      readonly mode: PossessionMode;
      readonly def: PossessionDef;
      readonly ownerOperativeId: OperativeId;
    }
  | { readonly ok: false; readonly reason: string } {
  const board = requireBoard(state);
  const isProvince = board.province !== undefined || context.ruleset.config.tier === "province";
  const pos = board.possessions[possessionId];
  if (pos === undefined || pos.ownerOperativeId === null) {
    return { ok: false, reason: `Possession "${possessionId}" is not owned.` };
  }
  if (isProvince ? !isOperableOwnedPossession(pos) : pos.zone !== "owned") {
    return { ok: false, reason: `Possession "${possessionId}" is not operable.` };
  }
  const def = findPossessionDef(context.campaign, possessionId);
  if (def === undefined) {
    return { ok: false, reason: `Possession definition "${possessionId}" not found.` };
  }

  const phaseRaw = isProvince ? activationPhaseOf(state.phase) : state.phase;
  const currentPhase: "movement" | "search" | "mission" | "none" =
    phaseRaw === "movement" || phaseRaw === "search" || phaseRaw === "mission" ? phaseRaw : "none";
  if (currentPhase === "none") {
    return { ok: false, reason: `Phase "${state.phase}" does not allow search item activation.` };
  }

  const candidates =
    check.explicitModeId !== undefined
      ? def.modes.filter((m) => m.id === check.explicitModeId)
      : def.modes.filter((m) => m.trigger === "on_search_attempt" || m.trigger === "passive");

  const activeTurnRole = state.activeTurnRole ?? check.actorRole;
  let lastReason = `No eligible search mode on "${possessionId}".`;
  for (const mode of candidates) {
    if (mode.trigger !== "on_search_attempt" && mode.trigger !== "passive") {
      lastReason = `Mode "${mode.id}" is not a search mode.`;
      continue;
    }
    const elig = canActivatePossessionMode(state, possessionId, mode.id, {
      trigger: mode.trigger,
      activeTurnRole,
      currentPhase,
      evalContext: {
        ruleContext: context,
        actorRole: check.actorRole,
        actorOperativeId: pos.ownerOperativeId,
        environId: check.environId,
        searcherKind: check.searcherKind,
      },
    });
    if (elig.ok) {
      return { ok: true, mode, def, ownerOperativeId: pos.ownerOperativeId };
    }
    lastReason = elig.reason;
  }

  return { ok: false, reason: lastReason };
}

function orderByManifestPossessions<T extends { readonly possessionId: PossessionId }>(
  items: readonly T[],
  context: RuleContext,
): readonly T[] {
  const indexById = new Map<PossessionId, number>();
  context.campaign.possessions.possessions.forEach((p, idx) => indexById.set(p.id, idx));
  return [...items].sort((a, b) => (indexById.get(a.possessionId) ?? 999999) - (indexById.get(b.possessionId) ?? 999999));
}

function evaluateModeSearchModifiers(
  selections: readonly { readonly mode: PossessionMode; readonly ownerOperativeId: OperativeId }[],
  searcherKind: "military" | "operative",
): {
  readonly searchDelta: number;
  readonly hidingDelta: number;
  readonly forceIntelligenceDelta: number;
  readonly intelligenceDeltaByOwner: Readonly<Record<OperativeId, number>>;
} {
  let searchDelta = 0;
  let hidingDelta = 0;
  let forceIntelligenceDelta = 0;
  const intelligenceDeltaByOwner: Record<OperativeId, number> = {};

  for (const { mode, ownerOperativeId } of selections) {
    for (const eff of mode.effects) {
      if (eff.kind !== "modify_stat") continue;
      if (eff.searcherKinds !== undefined && !eff.searcherKinds.includes(searcherKind)) {
        continue;
      }
      if (eff.stat === "search") {
        searchDelta += eff.delta;
      } else if (eff.stat === "hiding") {
        hidingDelta += eff.delta;
      } else if (eff.stat === "intelligence") {
        if (eff.appliesTo === "owner_force") {
          forceIntelligenceDelta += eff.delta;
        } else {
          intelligenceDeltaByOwner[ownerOperativeId] =
            (intelligenceDeltaByOwner[ownerOperativeId] ?? 0) + eff.delta;
        }
      }
    }
  }

  return { searchDelta, hidingDelta, forceIntelligenceDelta, intelligenceDeltaByOwner };
}

export interface SearchProfileResult {
  readonly searchValue: number;
  readonly hidingValue: number;
  readonly maxIntelligence: number;
  readonly environSize: number;
  readonly hidingOperativeCount: number;
  readonly hidingBonus: number;
  readonly cell: SearchTableCell;
  readonly searchColumnLabel: string;
  readonly hidingRowLabel: string;
  readonly foundProbability: Fraction;
  readonly consumesRng: boolean;
}

/**
 * Shared pure Search profile calculation (SS-TBL-SRC, ERR-09, ERR-12, ERR-15, RUL-04).
 * Consumed by both `handleSearchFrame` and `ProfileProviders.search` / `previewSearchOdds`.
 */
export function buildSearchProfile(
  state: GameState,
  params: Readonly<Record<string, unknown>>,
  context: RuleContext,
): SearchProfileResult {
  const board = requireBoard(state);
  const environId = params["environId"] as EnvironId;
  const searchType = params["searchType"] as "military" | "operative";
  const searchingRole = (params["searchingRole"] as Role | undefined) ?? oppositeRole(state.activeTurnRole ?? "insurgent");
  const hidingRole = oppositeRole(searchingRole);
  const searcherIds = (params["searcherIds"] as readonly EntityId[] | undefined) ?? [];
  const leaderId = (params["leaderId"] as OperativeId | null | undefined) ?? null;
  const declaredItemIds = (params["declaredItemIds"] as readonly PossessionId[] | undefined) ?? [];
  const declaredSearcherItemIds =
    (params["declaredSearcherItemIds"] as readonly PossessionId[] | undefined) ?? [];
  const declaredSearcherSelections =
    (params["declaredSearcherSelections"] as readonly DeclaredSearchModeSelection[] | undefined) ?? [];
  const declaredDefenderSelections =
    (params["declaredDefenderSelections"] as readonly DeclaredSearchModeSelection[] | undefined) ?? [];
  const isProvince = board.province !== undefined || context.ruleset.config.tier === "province";

  const envDef = findEnvironDef(context.campaign, environId);
  const environSize = envDef?.size ?? 1;

  // 1. Compute Search Value
  let searchValue = 0;
  if (searchType === "military") {
    // ERR-09: Military Search MUST commit ALL friendly military units in the Environ
    searchValue += computeMilitarySearchUnitStrength(state, environId, searchingRole, context);
    if (leaderId !== null) {
      const leaderOp = board.operatives[leaderId];
      const charDef = findCharacterDef(context.campaign, leaderOp?.characterDefId ?? leaderId);
      if (
        leaderOp !== undefined &&
        charDef !== undefined &&
        leaderOp.role === searchingRole &&
        leaderOp.environId === environId &&
        (leaderOp.lane === "mission_stack" || leaderOp.lane === "military_stack") &&
        !leaderOp.disabledThisPhase &&
        charDef.leadership >= 1
      ) {
        searchValue += getEffectiveOperativeStat(leaderOp, charDef, "leadership");
      }
    }
  } else {
    const seenSearchers = new Set<string>();
    for (const opId of searcherIds) {
      if (seenSearchers.has(opId)) continue;
      seenSearchers.add(opId);
      const op = board.operatives[opId];
      const charDef = findCharacterDef(context.campaign, op?.characterDefId ?? opId);
      if (
        op !== undefined &&
        charDef !== undefined &&
        op.role === searchingRole &&
        op.environId === environId &&
        (op.lane === "mission_stack" || op.lane === "military_stack") &&
        !op.disabledThisPhase
      ) {
        searchValue += getEffectiveOperativeStat(op, charDef, "intelligence");
      }
    }
  }

  // W3: Conditional searcher-item search bonuses (evaluated via mode.when)
  if (isProvince && (declaredSearcherSelections.length > 0 || declaredSearcherItemIds.length > 0)) {
    const resolvedSearcherModes: { readonly mode: PossessionMode; readonly ownerOperativeId: OperativeId }[] = [];
    if (declaredSearcherSelections.length > 0) {
      for (const sel of declaredSearcherSelections) {
        const pos = board.possessions[sel.possessionId];
        const def = findPossessionDef(context.campaign, sel.possessionId);
        const mode = def?.modes.find((m) => m.id === sel.modeId);
        if (pos !== undefined && pos.ownerOperativeId !== null && mode !== undefined) {
          resolvedSearcherModes.push({ mode, ownerOperativeId: pos.ownerOperativeId });
        }
      }
    } else {
      for (const pid of declaredSearcherItemIds) {
        const res = resolveEligibleDeclaredSearchMode(
          state,
          pid,
          { actorRole: searchingRole, environId, searcherKind: searchType },
          context,
        );
        if (res.ok) {
          resolvedSearcherModes.push({ mode: res.mode, ownerOperativeId: res.ownerOperativeId });
        }
      }
    }
    const searcherMods = evaluateModeSearchModifiers(resolvedSearcherModes, searchType);
    searchValue += searcherMods.searchDelta;
    if (searchType === "operative") {
      for (const opId of searcherIds) {
        searchValue += searcherMods.intelligenceDeltaByOwner[opId] ?? 0;
      }
      searchValue += searcherMods.forceIntelligenceDelta;
    }
  }

  // 2. Compute Hiding Value (ERR-12: companions do NOT count toward hidingOperativeCount!)
  const targetGroupId = (params["targetGroupId"] as EntityId | null | undefined) ?? null;
  const allMissionOps = getOperativesInEnviron(board, environId, hidingRole, "mission_stack");
  const hidingOps =
    targetGroupId !== null && board.missionGroups[targetGroupId] !== undefined
      ? allMissionOps.filter((o) => board.missionGroups[targetGroupId]!.memberIds.includes(o.id))
      : allMissionOps;

  const hidingOperativeCount = hidingOps.length;
  let hidingBonus = 0;
  let intelBonusByOwner: Readonly<Record<OperativeId, number>> = {};
  let forceIntelBonus = 0;

  if (isProvince && (declaredDefenderSelections.length > 0 || declaredItemIds.length > 0)) {
    const resolvedDefenderModes: { readonly mode: PossessionMode; readonly ownerOperativeId: OperativeId }[] = [];
    if (declaredDefenderSelections.length > 0) {
      for (const sel of declaredDefenderSelections) {
        const pos = board.possessions[sel.possessionId];
        const def = findPossessionDef(context.campaign, sel.possessionId);
        const mode = def?.modes.find((m) => m.id === sel.modeId);
        if (pos !== undefined && pos.ownerOperativeId !== null && mode !== undefined) {
          resolvedDefenderModes.push({ mode, ownerOperativeId: pos.ownerOperativeId });
        }
      }
    } else {
      for (const pid of declaredItemIds) {
        const res = resolveEligibleDeclaredSearchMode(
          state,
          pid,
          { actorRole: hidingRole, environId, searcherKind: searchType },
          context,
        );
        if (res.ok) {
          resolvedDefenderModes.push({ mode: res.mode, ownerOperativeId: res.ownerOperativeId });
        }
      }
    }
    const defMods = evaluateModeSearchModifiers(resolvedDefenderModes, searchType);
    hidingBonus = defMods.hidingDelta;
    intelBonusByOwner = defMods.intelligenceDeltaByOwner;
    forceIntelBonus = defMods.forceIntelligenceDelta;
  } else {
    const modEval = searchPossessionModifier.evaluate(
      state,
      { searcherKind: searchType, declaredItemIds },
      context,
    );
    hidingBonus = Number(modEval["hidingDelta"] ?? 0);
    intelBonusByOwner =
      (modEval["intelligenceDeltaByOwner"] as Readonly<Record<OperativeId, number>> | undefined) ?? {};
    forceIntelBonus = Number(modEval["forceIntelligenceDelta"] ?? 0);
  }

  // R-P2-8: Add owner-keyed item intelligence bonuses to the owner BEFORE taking max() across hiding ops
  let maxIntelligence = 0;
  for (const op of hidingOps) {
    const charDef = findCharacterDef(context.campaign, op.characterDefId ?? op.id);
    if (charDef === undefined) continue;
    const effInt =
      getEffectiveOperativeStat(op, charDef, "intelligence", {
        searcherKind: searchType,
      }) +
      (intelBonusByOwner[op.id] ?? 0) +
      forceIntelBonus;
    if (effInt > maxIntelligence) {
      maxIntelligence = effInt;
    }
  }

  const hidingValue = maxIntelligence + environSize - hidingOperativeCount + hidingBonus;
  // R-P2-11: Route live search table lookup through engine/rules/tables/search.ts with tableOverrides
  const tableCell = lookupSearchCell(searchValue, hidingValue, context.ruleset.config.tableOverrides);
  const colIdx = searchValueToColumnIndex(searchValue);
  const rowIdx = hidingValueToRowIndex(hidingValue);
  const searchColumnLabel = colIdx === null ? "0" : (SEARCH_COLUMNS[colIdx] ?? "23+");
  const hidingRowLabel = HIDING_ROWS[rowIdx] ?? ">=8";
  const cell: SearchTableCell =
    tableCell.kind === "impossible"
      ? null
      : tableCell.kind === "auto_found"
        ? "found"
        : (tableCell.threshold as 1 | 2 | 3 | 4 | 5 | 6);
  const foundProbability: Fraction =
    tableCell.kind === "impossible"
      ? { numerator: 0, denominator: 1 }
      : tableCell.kind === "auto_found"
        ? { numerator: 1, denominator: 1 }
        : makeFraction(tableCell.threshold, 6);

  return {
    searchValue,
    hidingValue,
    maxIntelligence,
    environSize,
    hidingOperativeCount,
    hidingBonus,
    cell,
    searchColumnLabel,
    hidingRowLabel,
    foundProbability,
    consumesRng: tableCell.consumesRng,
  };
}

export const searchProfileProvider: ProfileProviderFn = (state, params, context) => {
  return buildSearchProfile(state, params, context) as unknown as Readonly<Record<string, unknown>>;
};

function clearSearchRevealGrants(
  state: GameState,
  context: RuleContext,
  searchFrameId: string,
  closedEnvironId?: EnvironId,
): GameState {
  let nextState = expireRevealGrants(state, context.campaign, context.ruleset.config, {
    kind: "end_of_search",
    searchId: searchFrameId,
  });
  const curBoard = requireBoard(nextState);
  if (curBoard.province !== undefined && closedEnvironId !== undefined) {
    const existingClosed = curBoard.closedOrdinarySearchEnvironIds ?? [];
    if (!existingClosed.includes(closedEnvironId)) {
      nextState = {
        ...nextState,
        board: {
          ...curBoard,
          closedOrdinarySearchEnvironIds: [...existingClosed, closedEnvironId],
        },
      };
    }
  }
  return nextState;
}

/**
 * Resumable `SearchFrame` handler (SS-SRC-01..08, ERR-09, ERR-12, ERR-15, RUL-04, RUL-14).
 * Supports up to 2 sequential searches per Environ with immediate optional `opcombat.engage`
 * after Search #1 before Search #2.
 */
export const handleSearchFrame: FrameHandler<"search"> = (state, frame, services, input) => {
  const board = requireBoard(state);
  const isProvince = board.province !== undefined || services.context.ruleset.config.tier === "province";
  const hidingRole = oppositeRole(frame.searchingRole);
  const pFrame = frame as ProvinceSearchFrame;

  // R-P2-5: Check if hiding targets still exist, strictly filtered by targetGroupId when searching a group
  const allMissionOps = getOperativesInEnviron(board, frame.targetEnvironId, hidingRole, "mission_stack");
  const targetGroup =
    frame.targetGroupId !== null ? board.missionGroups[frame.targetGroupId] : undefined;
  const hidingOps =
    targetGroup !== undefined
      ? allMissionOps.filter((o) => targetGroup.memberIds.includes(o.id))
      : allMissionOps.filter((o) => o.detected);
  if (hidingOps.length === 0 || frame.returnStage === "complete") {
    const cleaned = clearSearchRevealGrants(state, services.context, frame.frameId, frame.targetEnvironId);
    return {
      state: cleaned,
      step: {
        kind: "complete",
        result: {
          frameId: frame.frameId,
          kind: "search",
          status: "completed",
          payload: { environId: frame.targetEnvironId },
        },
      },
    };
  }

  // Child OperativeCombatFrame completed -> advance to next search or complete
  if (input.kind === "child_complete") {
    const nextRemaining = frame.remainingSearchTypes.slice(1);
    if (nextRemaining.length === 0) {
      const cleaned = clearSearchRevealGrants(state, services.context, frame.frameId, frame.targetEnvironId);
      return {
        state: cleaned,
        step: {
          kind: "complete",
          result: {
            frameId: frame.frameId,
            kind: "search",
            status: "completed",
            payload: { environId: frame.targetEnvironId },
          },
        },
      };
    }
    const nextFrame: ProvinceSearchFrame = {
      ...frame,
      remainingSearchTypes: nextRemaining,
      declaredSearcherItemIds: [],
      declaredSearcherSelections: [],
      returnStage: "choose_order",
    };
    return {
      state,
      step: { kind: "continue", frame: nextFrame },
    };
  }

  // Stage 1: Ask searchingRole to declare next search (type, detachments, participants, or pass)
  if (frame.returnStage === "choose_order") {
    if (input.kind === "enter") {
      if (frame.remainingSearchTypes.length === 0) {
        const cleaned = clearSearchRevealGrants(state, services.context, frame.frameId, frame.targetEnvironId);
        return {
          state: cleaned,
          step: {
            kind: "complete",
            result: {
              frameId: frame.frameId,
              kind: "search",
              status: "completed",
              payload: { environId: frame.targetEnvironId },
            },
          },
        };
      }
      const unifiedConsumed = isProvince
        ? [...new Set([...frame.consumedSearcherIds, ...(board.searchersConsumedThisPhase ?? [])])]
        : frame.consumedSearcherIds;
      const promptAlloc = allocateId(state, "prompt", "prm_search_decl");
      const prompt: DecisionPrompt = {
        promptId: promptAlloc.id,
        role: frame.searchingRole,
        kind: "search.declare",
        context: {
          frameId: frame.frameId,
          environId: frame.targetEnvironId,
          targetGroupId: frame.targetGroupId,
          remainingSearchTypes: frame.remainingSearchTypes,
          consumedSearcherIds: unifiedConsumed,
        },
      };
      return {
        state: promptAlloc.state,
        step: {
          kind: "await",
          frame,
          decision: { mode: "single", prompt },
        },
      };
    }

    if (input.kind === "action" && input.action.kind === "search.declare") {
      const payload = input.action.payload;
      if (payload["pass"] === true) {
        const cleaned = clearSearchRevealGrants(state, services.context, frame.frameId, frame.targetEnvironId);
        return {
          state: cleaned,
          step: {
            kind: "complete",
            result: {
              frameId: frame.frameId,
              kind: "search",
              status: "completed",
              payload: { environId: frame.targetEnvironId, passed: true },
            },
          },
        };
      }

      const searchType = (payload["searchType"] as "military" | "operative") ?? frame.remainingSearchTypes[0]!;
      const detachIds = (payload["detachOperativeIds"] as readonly OperativeId[] | undefined) ?? [];
      const rawSearcherIds = (payload["searcherIds"] as readonly EntityId[] | undefined) ?? [];
      const leaderId = (payload["leaderId"] as OperativeId | null | undefined) ?? null;
      const rawSearcherItemIds =
        (payload["declaredItemIds"] as readonly PossessionId[] | undefined) ?? [];
      const rawSearcherItemModes =
        (payload["declaredItemModes"] as Readonly<Record<string, string>> | undefined) ?? {};
      const unifiedConsumedSet = new Set<string>(
        isProvince
          ? [...frame.consumedSearcherIds, ...(board.searchersConsumedThisPhase ?? [])]
          : frame.consumedSearcherIds,
      );

      // RC2-P1-2: Validate role, same Environ, non-prisoner lane, and non-disabled status on every searcher AND leader!
      if (searchType === "military") {
        if (getUnitsInEnviron(board, frame.targetEnvironId, frame.searchingRole).length === 0) {
          return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
        }
        if (leaderId !== null) {
          const leaderOp = board.operatives[leaderId];
          const leaderDef = findCharacterDef(services.context.campaign, leaderOp?.characterDefId ?? leaderId);
          if (
            leaderOp === undefined ||
            leaderDef === undefined ||
            leaderOp.role !== frame.searchingRole ||
            leaderOp.environId !== frame.targetEnvironId ||
            (leaderOp.lane !== "mission_stack" && leaderOp.lane !== "military_stack") ||
            leaderOp.disabledThisPhase ||
            leaderDef.leadership < 1 ||
            unifiedConsumedSet.has(leaderId)
          ) {
            return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
          }
        }
      } else {
        const seenSearchers = new Set<string>();
        for (const opId of rawSearcherIds) {
          if (seenSearchers.has(opId) || unifiedConsumedSet.has(opId)) {
            return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
          }
          seenSearchers.add(opId);
          const op = board.operatives[opId];
          if (
            op === undefined ||
            op.role !== frame.searchingRole ||
            op.environId !== frame.targetEnvironId ||
            (op.lane !== "mission_stack" && op.lane !== "military_stack") ||
            op.disabledThisPhase
          ) {
            return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
          }
        }
      }

      // W3: Validate & capture authoritative searcher-item declarations on Province
      const declaredSearcherItemIds: PossessionId[] = [];
      const declaredSearcherSelections: DeclaredSearchModeSelection[] = [];
      if (isProvince && rawSearcherItemIds.length > 0) {
        const participatingSearcherOps = new Set<OperativeId>(
          searchType === "operative"
            ? (rawSearcherIds as readonly OperativeId[])
            : leaderId !== null
              ? [leaderId]
              : [],
        );
        const seenSearcherItems = new Set<PossessionId>();
        for (const pid of rawSearcherItemIds) {
          if (seenSearcherItems.has(pid)) {
            return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
          }
          seenSearcherItems.add(pid);
          const resolved = resolveEligibleDeclaredSearchMode(
            state,
            pid,
            {
              actorRole: frame.searchingRole,
              environId: frame.targetEnvironId,
              searcherKind: searchType,
              ...(rawSearcherItemModes[pid] !== undefined ? { explicitModeId: rawSearcherItemModes[pid] } : {}),
            },
            services.context,
          );
          if (!resolved.ok || !participatingSearcherOps.has(resolved.ownerOperativeId)) {
            return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
          }
          if (modeHasSuspendingSearchEffect(resolved.mode)) {
            return {
              state,
              step: {
                kind: "fault",
                code: UNSUPPORTED_SUSPENDING_SEARCH_EFFECT as unknown as EngineFaultCode,
              },
            };
          }
          declaredSearcherItemIds.push(pid);
          declaredSearcherSelections.push({ possessionId: pid, modeId: resolved.mode.id });
        }
      }

      // R2-P2-3: Enforce leader exclusion from subsequent Operative Search (filter out consumedSearcherIds)
      const searcherIds =
        searchType === "operative"
          ? rawSearcherIds.filter((id) => !unifiedConsumedSet.has(id))
          : [];

      let nextState = state;
      const nextGrantIds: GrantId[] = [...frame.revealedMilitaryGrantIds];
      const nextConsumed: EntityId[] = [...frame.consumedSearcherIds];
      const nextDetached: OperativeId[] = [...frame.detachedOperativeIds];
      const newlyConsumedPhaseSearchers: OperativeId[] = [];

      if (searchType === "military") {
        // ERR-09: Commit & reveal ALL friendly military units in Environ
        const units = getUnitsInEnviron(requireBoard(nextState), frame.targetEnvironId, frame.searchingRole);
        for (const u of units) {
          const granted = addRevealGrant(nextState, u.id, hidingRole, {
            kind: "end_of_search",
            searchId: frame.frameId,
          });
          nextState = granted.state;
          nextGrantIds.push(granted.grant.id);
        }
        if (leaderId !== null && !nextConsumed.includes(leaderId)) {
          nextConsumed.push(leaderId);
          newlyConsumedPhaseSearchers.push(leaderId);
        }
      } else {
        // Operative search: detach requested operatives from military_stack -> mission_stack and set detected=true
        const curBoard = requireBoard(nextState);
        const nextOps = { ...curBoard.operatives };
        for (const opId of detachIds) {
          if (unifiedConsumedSet.has(opId)) continue;
          const op = nextOps[opId];
          if (op !== undefined && op.role === frame.searchingRole && op.environId === frame.targetEnvironId && op.lane === "military_stack") {
            nextOps[opId] = { ...op, lane: "mission_stack", detected: true };
            nextDetached.push(opId);
          }
        }
        for (const opId of searcherIds) {
          const op = nextOps[opId];
          if (op !== undefined && op.role === frame.searchingRole && op.environId === frame.targetEnvironId) {
            nextOps[opId] = { ...op, detected: true };
            if (!nextConsumed.includes(opId)) {
              nextConsumed.push(opId);
            }
            newlyConsumedPhaseSearchers.push(opId);
          }
        }
        nextState = {
          ...nextState,
          board: { ...curBoard, operatives: nextOps },
        };
        nextState = applyEnvironDetectionContagion(nextState, frame.targetEnvironId, frame.searchingRole);
      }

      // W3: Record unified phase-level searchersConsumedThisPhase & hqSearchGroupsUsedThisPhase on Province
      if (isProvince && (newlyConsumedPhaseSearchers.length > 0 || frame.targetGroupId !== null)) {
        const curBoard = requireBoard(nextState);
        const prevConsumed = curBoard.searchersConsumedThisPhase ?? [];
        const mergedConsumed = [...new Set([...prevConsumed, ...newlyConsumedPhaseSearchers])];
        const prevGroups = curBoard.hqSearchGroupsUsedThisPhase ?? [];
        const nextGroups =
          frame.targetGroupId !== null && !prevGroups.includes(frame.targetGroupId)
            ? [...prevGroups, frame.targetGroupId]
            : prevGroups;
        nextState = {
          ...nextState,
          board: {
            ...curBoard,
            searchersConsumedThisPhase: mergedConsumed,
            hqSearchGroupsUsedThisPhase: nextGroups,
          },
        };
      }

      const ordered = [
        searchType,
        ...frame.remainingSearchTypes.filter((t) => t !== searchType),
      ];
      // R2-P2-3: Store activeSearcherIds & activeLeaderId in frame so search.respond cannot overwrite them
      const updatedFrame: ProvinceSearchFrame = {
        ...frame,
        remainingSearchTypes: ordered,
        chosenOrder: [...frame.chosenOrder, searchType],
        detachedOperativeIds: nextDetached,
        revealedMilitaryGrantIds: nextGrantIds,
        consumedSearcherIds: nextConsumed,
        activeSearcherIds: searcherIds,
        activeLeaderId: searchType === "military" ? leaderId : null,
        ...(isProvince
          ? {
              declaredSearcherItemIds,
              declaredSearcherSelections,
            }
          : {}),
        returnStage: "run_search",
      };

      // Open unconditional `search.respond` for hider to declare Intelligence/Hiding items
      const promptAlloc = allocateId(nextState, "prompt", "prm_search_resp");
      const prompt: DecisionPrompt = {
        promptId: promptAlloc.id,
        role: hidingRole,
        kind: "search.respond",
        context: {
          frameId: frame.frameId,
          environId: frame.targetEnvironId,
          targetGroupId: frame.targetGroupId,
          searchType,
          searcherIds,
          leaderId,
          ...(isProvince && declaredSearcherItemIds.length > 0 ? { declaredSearcherItemIds } : {}),
        },
      };
      return {
        state: promptAlloc.state,
        step: {
          kind: "await",
          frame: updatedFrame,
          decision: { mode: "single", prompt },
        },
      };
    }
  }

  // Stage 2: Receive `search.respond`, roll Search Table, and if found push OperativeCombatFrame
  if (frame.returnStage === "run_search" && input.kind === "action" && input.action.kind === "search.respond") {
    const searchType = frame.remainingSearchTypes[0] ?? "military";
    const rawDeclaredItemIds = (input.action.payload["declaredItemIds"] as readonly PossessionId[] | undefined) ?? [];
    const rawDefenderItemModes =
      (input.action.payload["declaredItemModes"] as Readonly<Record<string, string>> | undefined) ?? {};
    // RC2-P2-6: Deduplicate and verify item owner is a hiding operative in this Environ
    const hidingOpIds = new Set(hidingOps.map((o) => o.id));
    const seenItems = new Set<PossessionId>();
    const declaredItemIds: PossessionId[] = [];
    const declaredDefenderSelections: DeclaredSearchModeSelection[] = [];
    for (const pid of rawDeclaredItemIds) {
      if (seenItems.has(pid)) {
        return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
      }
      seenItems.add(pid);
      const pos = board.possessions[pid];
      if (
        pos === undefined ||
        pos.ownerOperativeId === null ||
        (board.province !== undefined ? !isOperableOwnedPossession(pos) : pos.zone !== "owned") ||
        !hidingOpIds.has(pos.ownerOperativeId)
      ) {
        return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
      }
      const ownerOp = board.operatives[pos.ownerOperativeId];
      if (ownerOp === undefined || ownerOp.disabledThisPhase || ownerOp.lane !== "mission_stack") {
        return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
      }
      if (isProvince) {
        const resolved = resolveEligibleDeclaredSearchMode(
          state,
          pid,
          {
            actorRole: hidingRole,
            environId: frame.targetEnvironId,
            searcherKind: searchType,
            ...(rawDefenderItemModes[pid] !== undefined ? { explicitModeId: rawDefenderItemModes[pid] } : {}),
          },
          services.context,
        );
        if (!resolved.ok) {
          return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
        }
        if (modeHasSuspendingSearchEffect(resolved.mode)) {
          return {
            state,
            step: {
              kind: "fault",
              code: UNSUPPORTED_SUSPENDING_SEARCH_EFFECT as unknown as EngineFaultCode,
            },
          };
        }
        declaredDefenderSelections.push({ possessionId: pid, modeId: resolved.mode.id });
      } else {
        const posDef = services.context.campaign.possessions.possessions.find((p) => p.id === pid);
        const activeTurnRole = state.activeTurnRole ?? hidingRole;
        const modeEligible =
          posDef !== undefined &&
          posDef.modes.some((m) => {
            if (m.trigger !== "on_search_attempt" && m.trigger !== "passive") return false;
            if (m.activationWindows === undefined || m.activationWindows.length === 0) return true;
            return m.activationWindows.some((w) => {
              const turnMatch =
                w.turn === "any" ||
                (w.turn === "actor" && hidingRole === activeTurnRole) ||
                (w.turn === "opponent" && hidingRole !== activeTurnRole);
              return turnMatch && w.phase === state.phase;
            });
          });
        if (!modeEligible) {
          return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
        }
      }
      declaredItemIds.push(pid);
    }
    // R2-P2-3: Read searchers & leader from SearchFrame (stored during search.declare), never from hider's search.respond!
    const searcherIds = frame.activeSearcherIds ?? frame.consumedSearcherIds;
    const leaderId = frame.activeLeaderId ?? null;
    const declaredSearcherItemIds = pFrame.declaredSearcherItemIds ?? [];
    const declaredSearcherSelections = pFrame.declaredSearcherSelections ?? [];

    // R2-P2-2: Compute search profile (including declared item modifiers) BEFORE breakdown disposal (effectStillApplies: true)!
    const profile = buildSearchProfile(
      state,
      {
        environId: frame.targetEnvironId,
        searchType,
        searchingRole: frame.searchingRole,
        searcherIds,
        leaderId,
        declaredItemIds,
        ...(isProvince
          ? {
              declaredSearcherItemIds,
              declaredSearcherSelections,
              declaredDefenderSelections,
            }
          : {}),
        targetGroupId: frame.targetGroupId,
      },
      services.context,
    );

    let nextState = state;
    if (isProvince) {
      const provincePhaseRaw = activationPhaseOf(state.phase);
      const activationPhase: "movement" | "search" | "mission" =
        provincePhaseRaw === "none" ? "search" : provincePhaseRaw;
      // W3: Activate searcher items first, then defender items, each in manifest possession order, before the search die!
      const orderedSearcher = orderByManifestPossessions(declaredSearcherSelections, services.context);
      for (const sel of orderedSearcher) {
        const def = findPossessionDef(services.context.campaign, sel.possessionId);
        const mode = def?.modes.find((m) => m.id === sel.modeId);
        if (mode === undefined) continue;
        // Skip unlimited modify_stat-only passive modes (no durability/non-stat side effects)
        const hasNonStatEffect = mode.effects.some((e) => e.kind !== "modify_stat");
        const needsActivation =
          mode.trigger === "on_search_attempt" ||
          hasNonStatEffect ||
          mode.durability.kind !== "permanent" ||
          mode.durability.usesPerPhase !== undefined;
        if (!needsActivation) continue;
        const act = activatePossessionMode(
          nextState,
          sel.possessionId,
          sel.modeId,
          {
            trigger: mode.trigger,
            activeTurnRole: state.activeTurnRole ?? frame.searchingRole,
            currentPhase: activationPhase,
            evalContext: {
              ruleContext: services.context,
              actorRole: frame.searchingRole,
              environId: frame.targetEnvironId,
              searcherKind: searchType,
            },
          },
          { skipPersistingStatModifiers: true, skipWhenRecheck: true },
        );
        nextState = act.state;
      }

      const orderedDefender = orderByManifestPossessions(declaredDefenderSelections, services.context);
      for (const sel of orderedDefender) {
        const def = findPossessionDef(services.context.campaign, sel.possessionId);
        const mode = def?.modes.find((m) => m.id === sel.modeId);
        if (mode === undefined) continue;
        const hasNonStatEffect = mode.effects.some((e) => e.kind !== "modify_stat");
        const needsActivation =
          mode.trigger === "on_search_attempt" ||
          hasNonStatEffect ||
          mode.durability.kind !== "permanent" ||
          mode.durability.usesPerPhase !== undefined;
        if (!needsActivation) continue;
        const act = activatePossessionMode(
          nextState,
          sel.possessionId,
          sel.modeId,
          {
            trigger: mode.trigger,
            activeTurnRole: state.activeTurnRole ?? hidingRole,
            currentPhase: activationPhase,
            evalContext: {
              ruleContext: services.context,
              actorRole: hidingRole,
              environId: frame.targetEnvironId,
              searcherKind: searchType,
            },
          },
          { skipPersistingStatModifiers: true, skipWhenRecheck: true },
        );
        nextState = act.state;
      }
    } else {
      // Tier 1 / Tier 3 unchanged: activate breakdown/per_use modes for declared search items (e.g. ecm_scrambler)
      for (const posId of declaredItemIds) {
        const def = services.context.campaign.possessions.possessions.find((p) => p.id === posId);
        const searchMode = def?.modes.find((m) => m.trigger === "on_search_attempt");
        if (searchMode !== undefined) {
          const act = activatePossessionMode(nextState, posId, searchMode.id, {
            trigger: "on_search_attempt",
            activeTurnRole: state.activeTurnRole ?? hidingRole,
            currentPhase: "search",
            evalContext: {
              ruleContext: services.context,
              actorRole: hidingRole,
              environId: frame.targetEnvironId,
              searcherKind: searchType,
            },
          });
          nextState = act.state;
        }
      }
    }

    let found = false;
    let rolledDie: number | null = null;
    if (profile.cell === "found") {
      found = true;
    } else if (typeof profile.cell === "number") {
      const roll = rollDieRouted(nextState.rng, 6, { legacyStream: "dice", v3Domain: "search" });
      rolledDie = roll.value;
      nextState = { ...nextState, rng: roll.next };
      found = roll.value <= profile.cell;
    }

    const ev = appendDomainEvent(nextState, "search.resolved", frame.searchingRole, "public", {
      environId: frame.targetEnvironId,
      searchType,
      searchValue: profile.searchValue,
      hidingValue: profile.hidingValue,
      die: rolledDie,
      found,
    });
    nextState = ev.state;

    const squadUnits =
      searchType === "military"
        ? getUnitsInEnviron(requireBoard(nextState), frame.targetEnvironId, frame.searchingRole)
        : [];

    if (isProvince && found) {
      const searchingEnvironUnits = getUnitsInEnviron(
        requireBoard(nextState),
        frame.targetEnvironId,
        frame.searchingRole,
      );
      const specialistUnits = searchingEnvironUnits.filter((u) => {
        const tmpl = findUnitTemplateDef(services.context.campaign, u.templateId);
        return tmpl !== undefined && resolveEffectiveUnitTemplate(tmpl, "province").unitClass === "specialist_ambush";
      });
      const ambushTrigger = evaluateSpecialistAmbushTrigger({
        context: searchType === "military" ? "military_search" : "character_search",
        searchSucceeded: found,
        foundOpposingOperatives: hidingOps.length > 0,
        hasSpecialistAmbushInEnviron: specialistUnits.length > 0,
      });
      if (ambushTrigger.triggersMutualWipeout) {
        const boardBeforeAmbush = requireBoard(nextState);
        if (boardBeforeAmbush.province !== undefined) {
          let provBoard = boardBeforeAmbush as ProvinceBoard;
          for (const sp of specialistUnits) {
            provBoard = returnToProvincePool(provBoard, sp.id, services.context.campaign);
          }
          nextState = pruneDanglingRevealGrants({ ...nextState, board: provBoard });
        } else {
          const nextUnits = { ...boardBeforeAmbush.units };
          for (const sp of specialistUnits) {
            nextUnits[sp.id] = { ...sp, status: "eliminated", environId: null };
          }
          nextState = { ...nextState, board: { ...boardBeforeAmbush, units: nextUnits } };
        }
        for (const op of hidingOps) {
          const curOp = requireBoard(nextState).operatives[op.id];
          if (curOp === undefined || curOp.lane === "eliminated") continue;
          const disposed = disposeOperativeEquipment(nextState, op.id, "killed", services.context);
          nextState = disposed.state;
          const b2 = requireBoard(nextState);
          if (b2.operatives[op.id]?.isSubstitute === true) {
            nextState = retireProvinceSubstitute(nextState, op.id);
          } else if (b2.operatives[op.id] !== undefined) {
            nextState = clearDanglingPrisonerGuards({
              ...nextState,
              board: {
                ...b2,
                operatives: {
                  ...b2.operatives,
                  [op.id]: {
                    ...b2.operatives[op.id]!,
                    lane: "eliminated",
                    environId: null,
                    detected: false,
                    transportId: null,
                    guardedById: null,
                  },
                },
              },
            });
          }
        }
        nextState = pruneMissionGroupsToActiveMembers(nextState);
        const cleaned = clearSearchRevealGrants(nextState, services.context, frame.frameId, frame.targetEnvironId);
        return {
          state: cleaned,
          step: {
            kind: "complete",
            result: {
              frameId: frame.frameId,
              kind: "search",
              status: "completed",
              payload: { environId: frame.targetEnvironId, found: true, specialistAmbush: true },
            },
          },
        };
      }
    }

    let provinceResolvedSquadProfile:
      | { readonly combat: number; readonly endurance: number; readonly hasLeaderBonus: boolean }
      | undefined;
    let provinceSquadSkipped = false;
    if (isProvince && found && searchType === "military" && squadUnits.length > 0) {
      const curBoard = requireBoard(nextState);
      const hasLeader =
        leaderId !== null ||
        getOperativesInEnviron(curBoard, frame.targetEnvironId, frame.searchingRole, "military_stack").some((o) => {
          const c = findCharacterDef(services.context.campaign, o.characterDefId ?? o.id);
          return c !== undefined && !o.disabledThisPhase && getEffectiveOperativeStat(o, c, "leadership") >= 1;
        });
      let hasElite = false;
      const candidates: SquadGeneratorCandidate[] = [];
      for (let idx = 0; idx < squadUnits.length; idx++) {
        const u = squadUnits[idx]!;
        const tmpl = findUnitTemplateDef(services.context.campaign, u.templateId);
        if (tmpl === undefined) continue;
        const eff = resolveEffectiveUnitTemplate(tmpl, "province");
        if (eff.unitClass === "elite" && u.status !== "loaded_cargo") {
          hasElite = true;
        }
        candidates.push({
          unitId: u.id,
          environCombat: eff.environCombat,
          spaceCombat: eff.spaceCombat,
          ...(eff.unitClass !== undefined ? { unitClass: eff.unitClass } : {}),
          status: u.status,
          hasStackedLeader: hasLeader,
          creationOrdinal: u.creationOrdinal ?? idx,
        });
      }
      const config = services.context.ruleset.config;
      const squadResult = resolveUnitDependentSquadProfile(
        {
          source: "search",
          candidates,
          ...(config.tableOverrides !== undefined ? { tableOverrides: config.tableOverrides } : {}),
          hegemonyHasElite: frame.searchingRole === "hegemony" && hasElite,
        },
        resolveVariants(config),
      );
      if (squadResult.skipped) {
        provinceSquadSkipped = true;
      } else {
        provinceResolvedSquadProfile = {
          combat: squadResult.combat,
          endurance: squadResult.endurance,
          hasLeaderBonus: squadResult.hasLeaderBonus,
        };
      }
    }

    if (found && (searchType !== "military" || (squadUnits.length > 0 && !provinceSquadSkipped))) {
      // Push immediate OperativeCombatFrame (optional engage in Search Phase B)
      const combatAlloc = allocateId(nextState, "frame", "opcombat");
      nextState = combatAlloc.state;
      const defenderIds = isProvince
        ? hidingOps.map((o) => o.id)
        : hidingOps.map((o) => o.id).sort(compareOrdinal);
      const combatFrame: OperativeCombatFrame = {
        kind: "operative_combat",
        frameId: combatAlloc.id,
        source: searchType === "military" ? "squad" : "operatives",
        environId: frame.targetEnvironId,
        attackerRole: frame.searchingRole,
        defenderRole: hidingRole,
        attackerIds: searchType === "military" ? squadUnits.map((u) => u.id) : [...searcherIds],
        defenderIds,
        activeDefenderIds: defenderIds,
        inactiveDefenderIds: [],
        round: 1,
        weaponMode: searchType === "military" ? "firefight" : null,
        objective: null,
        posture: { passAllowed: true, involuntaryDefense: true },
        modifiers:
          requireBoard(nextState).province !== undefined
            ? {
                ...(provinceResolvedSquadProfile !== undefined
                  ? { resolvedSquadProfile: provinceResolvedSquadProfile }
                  : {}),
              }
            : { declaredDefenderItemIds: declaredItemIds },
        rolls: null,
        pendingWoundAllocations: {},
        combatCaptiveIds: [],
        returnStage: "engage",
      };
      const parentWaiting: ProvinceSearchFrame = {
        ...frame,
        declaredSearcherItemIds: [],
        declaredSearcherSelections: [],
        returnStage: "post_combat",
      };
      return {
        state: nextState,
        step: { kind: "push", parent: parentWaiting, child: combatFrame },
      };
    }

    // Not found -> move to next remaining search type
    const nextRemaining = frame.remainingSearchTypes.slice(1);
    if (nextRemaining.length === 0) {
      const cleaned = clearSearchRevealGrants(nextState, services.context, frame.frameId, frame.targetEnvironId);
      return {
        state: cleaned,
        step: {
          kind: "complete",
          result: {
            frameId: frame.frameId,
            kind: "search",
            status: "completed",
            payload: { environId: frame.targetEnvironId, found: false },
          },
        },
      };
    }
    return {
      state: nextState,
      step: {
        kind: "continue",
        frame: {
          ...frame,
          remainingSearchTypes: nextRemaining,
          ...(isProvince ? { declaredSearcherItemIds: [], declaredSearcherSelections: [] } : {}),
          returnStage: "choose_order",
        } as ProvinceSearchFrame,
      },
    };
  }

  // Fallback completion
  const cleaned = clearSearchRevealGrants(state, services.context, frame.frameId, frame.targetEnvironId);
  return {
    state: cleaned,
    step: {
      kind: "complete",
      result: {
        frameId: frame.frameId,
        kind: "search",
        status: "completed",
        payload: { environId: frame.targetEnvironId },
      },
    },
  };
};
