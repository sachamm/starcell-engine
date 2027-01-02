import { compareOrdinal } from "../../core/canonical.js";
import type { DecisionPrompt } from "../../core/decisions.js";
import type { OperativeCombatFrame, SearchFrame } from "../../core/frames.js";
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
  findCharacterDef,
  findEnvironDef,
  findUnitTemplateDef,
  getEffectiveOperativeStat,
  getOperativesInEnviron,
  getUnitsInEnviron,
  requireBoard,
} from "../effects/helpers.js";
import { expireRevealGrants } from "../politics/state-helpers.js";
import { activatePossessionMode } from "../possessions/activation.js";
import { searchPossessionModifier } from "../possessions/modifiers.js";
import { isOperableOwnedPossession } from "../queries/possessions.js";
import { makeFraction, oppositeRole, type SearchTableCell } from "../queries/tables.js";
import type { Fraction } from "../queries/types.js";
import {
  HIDING_ROWS,
  hidingValueToRowIndex,
  lookupSearchCell,
  SEARCH_COLUMNS,
  searchValueToColumnIndex,
} from "../tables/search.js";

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

  const envDef = findEnvironDef(context.campaign, environId);
  const environSize = envDef?.size ?? 1;

  // 1. Compute Search Value
  let searchValue = 0;
  if (searchType === "military") {
    // ERR-09: Military Search MUST commit ALL friendly military units in the Environ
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
    for (const u of units) {
      const tmpl = resolveUnit(u.templateId);
      if (isProvince && hasOrdinaryMilitary && tmpl?.unitClass === "specialist_ambush") {
        continue;
      }
      searchValue += tmpl?.environCombat ?? 0;
    }
    if (leaderId !== null) {
      const leaderOp = board.operatives[leaderId];
      const charDef = findCharacterDef(context.campaign, leaderId);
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
      const charDef = findCharacterDef(context.campaign, opId);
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

  // 2. Compute Hiding Value (ERR-12: companions do NOT count toward hidingOperativeCount!)
  const targetGroupId = (params["targetGroupId"] as EntityId | null | undefined) ?? null;
  const allMissionOps = getOperativesInEnviron(board, environId, hidingRole, "mission_stack");
  const hidingOps =
    targetGroupId !== null && board.missionGroups[targetGroupId] !== undefined
      ? allMissionOps.filter((o) => board.missionGroups[targetGroupId]!.memberIds.includes(o.id))
      : allMissionOps;

  const hidingOperativeCount = hidingOps.length;
  const modEval = searchPossessionModifier.evaluate(
    state,
    { searcherKind: searchType, declaredItemIds },
    context,
  );
  const hidingBonus = Number(modEval["hidingDelta"] ?? 0);
  const intelBonusByOwner =
    (modEval["intelligenceDeltaByOwner"] as Readonly<Record<OperativeId, number>> | undefined) ?? {};
  const forceIntelBonus = Number(modEval["forceIntelligenceDelta"] ?? 0);

  // R-P2-8: Add owner-keyed item intelligence bonuses to the owner BEFORE taking max() across hiding ops
  let maxIntelligence = 0;
  for (const op of hidingOps) {
    const charDef = findCharacterDef(context.campaign, op.id);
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
): GameState {
  return expireRevealGrants(state, context.campaign, context.ruleset.config, {
    kind: "end_of_search",
    searchId: searchFrameId,
  });
}

/**
 * Resumable `SearchFrame` handler (SS-SRC-01..08, ERR-09, ERR-12, ERR-15, RUL-04, RUL-14).
 * Supports up to 2 sequential searches per Environ with immediate optional `opcombat.engage`
 * after Search #1 before Search #2.
 */
export const handleSearchFrame: FrameHandler<"search"> = (state, frame, services, input) => {
  const board = requireBoard(state);
  const hidingRole = oppositeRole(frame.searchingRole);

  // R-P2-5: Check if hiding targets still exist, strictly filtered by targetGroupId when searching a group
  const allMissionOps = getOperativesInEnviron(board, frame.targetEnvironId, hidingRole, "mission_stack");
  const targetGroup =
    frame.targetGroupId !== null ? board.missionGroups[frame.targetGroupId] : undefined;
  const hidingOps =
    targetGroup !== undefined
      ? allMissionOps.filter((o) => targetGroup.memberIds.includes(o.id))
      : allMissionOps.filter((o) => o.detected);
  if (hidingOps.length === 0 || frame.returnStage === "complete") {
    const cleaned = clearSearchRevealGrants(state, services.context, frame.frameId);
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
      const cleaned = clearSearchRevealGrants(state, services.context, frame.frameId);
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
    const nextFrame: SearchFrame = {
      ...frame,
      remainingSearchTypes: nextRemaining,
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
        const cleaned = clearSearchRevealGrants(state, services.context, frame.frameId);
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
          consumedSearcherIds: frame.consumedSearcherIds,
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
        const cleaned = clearSearchRevealGrants(state, services.context, frame.frameId);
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

      // RC2-P1-2: Validate role, same Environ, non-prisoner lane, and non-disabled status on every searcher AND leader!
      if (searchType === "military") {
        if (getUnitsInEnviron(board, frame.targetEnvironId, frame.searchingRole).length === 0) {
          return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
        }
        if (leaderId !== null) {
          const leaderOp = board.operatives[leaderId];
          const leaderDef = findCharacterDef(services.context.campaign, leaderId);
          if (
            leaderOp === undefined ||
            leaderDef === undefined ||
            leaderOp.role !== frame.searchingRole ||
            leaderOp.environId !== frame.targetEnvironId ||
            (leaderOp.lane !== "mission_stack" && leaderOp.lane !== "military_stack") ||
            leaderOp.disabledThisPhase ||
            leaderDef.leadership < 1 ||
            frame.consumedSearcherIds.includes(leaderId)
          ) {
            return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
          }
        }
      } else {
        const seenSearchers = new Set<string>();
        for (const opId of rawSearcherIds) {
          if (seenSearchers.has(opId) || frame.consumedSearcherIds.includes(opId)) {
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

      // R2-P2-3: Enforce leader exclusion from subsequent Operative Search (filter out consumedSearcherIds)
      const searcherIds =
        searchType === "operative"
          ? rawSearcherIds.filter((id) => !frame.consumedSearcherIds.includes(id))
          : [];

      let nextState = state;
      const nextGrantIds: GrantId[] = [...frame.revealedMilitaryGrantIds];
      const nextConsumed: EntityId[] = [...frame.consumedSearcherIds];
      const nextDetached: OperativeId[] = [...frame.detachedOperativeIds];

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
        }
      } else {
        // Operative search: detach requested operatives from military_stack -> mission_stack and set detected=true
        const curBoard = requireBoard(nextState);
        const nextOps = { ...curBoard.operatives };
        for (const opId of detachIds) {
          if (frame.consumedSearcherIds.includes(opId)) continue;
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
          }
        }
        nextState = {
          ...nextState,
          board: { ...curBoard, operatives: nextOps },
        };
        nextState = applyEnvironDetectionContagion(nextState, frame.targetEnvironId, frame.searchingRole);
      }

      const ordered = [
        searchType,
        ...frame.remainingSearchTypes.filter((t) => t !== searchType),
      ];
      // R2-P2-3: Store activeSearcherIds & activeLeaderId in frame so search.respond cannot overwrite them
      const updatedFrame: SearchFrame = {
        ...frame,
        remainingSearchTypes: ordered,
        chosenOrder: [...frame.chosenOrder, searchType],
        detachedOperativeIds: nextDetached,
        revealedMilitaryGrantIds: nextGrantIds,
        consumedSearcherIds: nextConsumed,
        activeSearcherIds: searcherIds,
        activeLeaderId: searchType === "military" ? leaderId : null,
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
    // RC2-P2-6: Deduplicate and verify item owner is a hiding operative in this Environ
    const hidingOpIds = new Set(hidingOps.map((o) => o.id));
    const seenItems = new Set<PossessionId>();
    const declaredItemIds: PossessionId[] = [];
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
      declaredItemIds.push(pid);
    }
    // R2-P2-3: Read searchers & leader from SearchFrame (stored during search.declare), never from hider's search.respond!
    const searcherIds = frame.activeSearcherIds ?? frame.consumedSearcherIds;
    const leaderId = frame.activeLeaderId ?? null;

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
        targetGroupId: frame.targetGroupId,
      },
      services.context,
    );

    let nextState = state;
    // Activate breakdown/per_use modes for declared search items (e.g. ecm_scrambler)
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
    if (found && (searchType !== "military" || squadUnits.length > 0)) {
      // Push immediate OperativeCombatFrame (optional engage in Search Phase B)
      const combatAlloc = allocateId(nextState, "frame", "opcombat");
      nextState = combatAlloc.state;
      const defenderIds = hidingOps.map((o) => o.id).sort(compareOrdinal);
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
            ? {}
            : { declaredDefenderItemIds: declaredItemIds },
        rolls: null,
        pendingWoundAllocations: {},
        combatCaptiveIds: [],
        returnStage: "engage",
      };
      const parentWaiting: SearchFrame = {
        ...frame,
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
      const cleaned = clearSearchRevealGrants(nextState, services.context, frame.frameId);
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
          returnStage: "choose_order",
        },
      },
    };
  }

  // Fallback completion
  const cleaned = clearSearchRevealGrants(state, services.context, frame.frameId);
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
