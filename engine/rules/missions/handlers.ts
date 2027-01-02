import { resolveProvinceCreatureEncounter } from "../operatives/combat.js";
import type { ProvinceBoard } from "../province/types.js";
import { resolveProvincePossessionDurability } from "../queries/possessions.js";
import { resolveVariants } from "../variants/resolver.js";
import { resolveUnitDependentSquadProfile } from "../variants/combat-and-operatives.js";
import { resolveEffectiveUnitTemplate } from "../../core/unit-resolve.js";
import { accumulateGroupBonusDrawDelta, byCreation, finalizeSummonSovereignOutcome, missionForGroup,
  resolveEffectiveMissionMinLetters } from "../effects/helpers.js";
import type { ActionCardDef, ActionEventDef, Effect } from "../../core/campaign.js";
import { compareOrdinal } from "../../core/canonical.js";
import type { DecisionPrompt } from "../../core/decisions.js";
import type {
  BonusDrawBatchFrame,
  MissionCardFrame,
  MissionCleanupFrame,
  MissionEnvironFrame,
  MissionGroupResolutionFrame,
  OperativeCombatFrame,
  RebellionSpawnFrame,
  ResolutionFrame,
  SearchFrame,
} from "../../core/frames.js";
import type { ActualController, CreatureId, EntityId, EnvironId, LoyaltyLevel, MissionCode, OperativeId, PossessionId, Role, UnitId } from "../../core/ids.js";
import { nextIntRouted } from "../../core/rng-adapter.js";
import type { GameState, MissionGroupState } from "../../core/state.js";
import type { FrameHandler, RuleContext } from "../contracts.js";
import { evaluateCondition } from "../effects/conditions.js";
import {
  allocateId,
  appendDomainEvent,
  findCreatureDef,
  findEnvironDef,
  getActualController,
  getOperativesInEnviron,
  getUnitsInEnviron,
  hasSurvivingMissionGroupMember,
  isMissionGroupActive,
  pruneMissionGroupsToActiveMembers,
  requireBoard,
} from "../effects/helpers.js";
import { executeEffects } from "../effects/interpreter.js";
import type { EffectExecutionResult, EffectSideEffect } from "../effects/types.js";
import { allowsSameCardRebellion } from "../policies/index.js";
import { expireRevealGrants } from "../politics/state-helpers.js";
import { activatePossessionMode, canActivatePossessionMode } from "../possessions/activation.js";
import { oppositeRole } from "../queries/tables.js";
import {
  discardResolvingCard,
  drawActionCard,
  releaseBonusDrawBatch as releaseCards,
  reserveBonusDrawBatch,
  restoreAndReshuffleEnvironDeck,
} from "./deck.js";
import { buildMissionProfile } from "./profiles.js";

type ExtendedMissionCardFrame = MissionCardFrame & {
  readonly eventFired?: boolean;
  readonly drawnPlanetLoyalty?: LoyaltyLevel;
  readonly pendingEventTargetGroupId?: EntityId | null;
  readonly pendingRewardPossessionId?: PossessionId | undefined;
  readonly pendingRewardGroupId?: EntityId | undefined;
  readonly pendingRewardStage?: "event" | "letter" | undefined;
  readonly pendingRewardLetters?: number | undefined;
  readonly pendingTargetStage?: "event" | "letter" | undefined;
  readonly pendingTargetGroupId?: EntityId | undefined;
  readonly pendingTargetLetters?: number | undefined;
  readonly pendingTargetRevealScopeId?: EntityId | undefined;
  readonly pendingOptionStage?: "event" | "letter" | undefined;
  readonly pendingOptionGroupId?: EntityId | undefined;
  readonly pendingOptionLetters?: number | undefined;
  readonly pendingRemainingEffects?: readonly Effect[] | undefined;
  readonly pendingBoundBaseController?: ActualController | undefined;
  readonly pendingSpawnFrame?: RebellionSpawnFrame | undefined;
};

type ExtendedMissionGroupResolutionFrame = MissionGroupResolutionFrame & {
  readonly hegemonyIRespondDone?: boolean;
  readonly pendingChoiceKind?: "option" | "target" | "reward" | undefined;
  readonly pendingRewardPossessionId?: PossessionId | undefined;
  readonly pendingTargetRevealScopeId?: EntityId | undefined;
  readonly pendingRemainingEffects?: readonly Effect[] | undefined;
  readonly pendingBoundBaseController?: ActualController | undefined;
  readonly pendingSpawnFrame?: RebellionSpawnFrame | undefined;
};

type ExtendedBonusDrawBatchFrame = BonusDrawBatchFrame & {
  readonly hegemonyIRespondDone?: boolean;
  readonly pendingChoiceKind?: "option" | "target" | "reward" | undefined;
  readonly pendingRewardPossessionId?: PossessionId | undefined;
  readonly pendingLetters?: number | undefined;
  readonly pendingTargetRevealScopeId?: EntityId | undefined;
  readonly pendingRemainingEffects?: readonly Effect[] | undefined;
  readonly pendingBoundBaseController?: ActualController | undefined;
  readonly pendingSpawnFrame?: RebellionSpawnFrame | undefined;
};

type ExtendedMissionCleanupFrame = MissionCleanupFrame & {
  readonly processedCleanupGroupIds?: readonly EntityId[];
  readonly pendingCleanupGroupId?: EntityId | undefined;
  readonly pendingCleanupLetters?: number | undefined;
  readonly pendingChoiceKind?: "hegemony_I" | "option" | "target" | "reward" | undefined;
  readonly pendingRewardPossessionId?: PossessionId | undefined;
  readonly pendingTargetRevealScopeId?: EntityId | undefined;
  readonly pendingRemainingEffects?: readonly Effect[] | undefined;
  readonly pendingBoundBaseController?: ActualController | undefined;
  readonly pendingSpawnFrame?: RebellionSpawnFrame | undefined;
};

function clearCardPendingFields(
  base: ExtendedMissionCardFrame,
): ExtendedMissionCardFrame {
  return {
    ...base,
    pendingRewardPossessionId: undefined,
    pendingRewardGroupId: undefined,
    pendingRewardStage: undefined,
    pendingRewardLetters: undefined,
    pendingTargetStage: undefined,
    pendingTargetGroupId: undefined,
    pendingTargetLetters: undefined,
    pendingTargetRevealScopeId: undefined,
    pendingOptionStage: undefined,
    pendingOptionGroupId: undefined,
    pendingOptionLetters: undefined,
    pendingRemainingEffects: undefined,
    pendingBoundBaseController: undefined,
    pendingSpawnFrame: undefined,
    chosenOptionId: undefined,
  };
}

function expireTemporaryTargetReveal(
  state: GameState,
  scopeId: EntityId | undefined,
  context: RuleContext,
): GameState {
  if (scopeId === undefined) return state;
  // A choice grants temporary visibility even when mobile combat reveals normally persist.
  if (state.board?.province && state.revealGrants) {
    state = { ...state, revealGrants: state.revealGrants.filter(g =>
      g.expiry.kind !== "end_of_combat" || g.expiry.combatId !== scopeId) };
  }
  return expireRevealGrants(state, context.campaign, context.ruleset.config, {
    kind: "end_of_combat",
    combatId: scopeId,
  });
}

function isHegemonyINegationEligible(
  state: GameState,
  environId: EnvironId,
  group: MissionGroupState,
): boolean {
  if (group.missionCode !== "I" || group.role !== "hegemony") return false;
  const board = requireBoard(state);
  if ((board.itemRespondOptOutsByRole["insurgent"] ?? []).includes("mission:hegemony_I")) {
    return false;
  }
  return getOperativesInEnviron(board, environId, "insurgent").some(
    (o) => (o.lane === "military_stack" || o.lane === "mission_stack") && !o.disabledThisPhase,
  );
}

function handleHegemonyIItemRespondAction(
  state: GameState,
  environId: EnvironId,
  contextTag: string,
  role: Role,
  payload: Readonly<Record<string, unknown>>,
  context: RuleContext,
): { readonly state: GameState; readonly negated: boolean; readonly fault?: true } {
  const board = requireBoard(state);
  let nextState = state;
  const optOut = payload["optOut"] === true || typeof payload["optOutTriggerKey"] === "string";
  if (optOut) {
    const optOutKey =
      typeof payload["optOutTriggerKey"] === "string"
        ? payload["optOutTriggerKey"]
        : "mission:hegemony_I";
    const existing = board.itemRespondOptOutsByRole[role] ?? [];
    if (!existing.includes(optOutKey)) {
      nextState = {
        ...nextState,
        board: {
          ...board,
          itemRespondOptOutsByRole: {
            ...board.itemRespondOptOutsByRole,
            [role]: [...existing, optOutKey],
          },
        },
      };
    }
  }
  const isPass =
    payload["pass"] === true ||
    (payload["negate"] === false && payload["possessionId"] === undefined);
  if (isPass) {
    return { state: nextState, negated: false };
  }
  const posId = payload["possessionId"] as PossessionId | undefined;
  if (posId === undefined) return { state, negated: false, fault: true };
  const pos = requireBoard(nextState).possessions[posId];
  if (pos === undefined || pos.zone !== "owned" || pos.ownerOperativeId === null) {
    return { state, negated: false, fault: true };
  }
  const owner = requireBoard(nextState).operatives[pos.ownerOperativeId];
  if (
    owner === undefined ||
    owner.role !== role ||
    owner.environId !== environId ||
    (owner.lane !== "mission_stack" && owner.lane !== "military_stack") ||
    owner.disabledThisPhase
  ) {
    return { state, negated: false, fault: true };
  }
  const posDef = context.campaign.possessions.possessions.find((p) => p.id === posId);
  const requestedModeId = payload["modeId"] as string | undefined;
  const modeDef =
    requestedModeId !== undefined
      ? posDef?.modes.find((m) => m.id === requestedModeId)
      : posDef?.modes.find((m) => m.trigger === "on_opponent_mission_success" || m.trigger === "passive");
  if (modeDef === undefined) return { state, negated: false, fault: true };

  const env = requireBoard(nextState).environs[environId];
  const checkCtx = {
    trigger: "on_opponent_mission_success" as const,
    activeTurnRole: state.activeTurnRole ?? "hegemony",
    currentPhase: "mission" as const,
    evalContext: {
      ruleContext: context,
      actorRole: role,
      actorOperativeId: owner.id,
      environId,
      ...(env !== undefined ? { planetId: env.planetId } : {}),
    },
  };
  if (!canActivatePossessionMode(nextState, posId, modeDef.id, checkCtx).ok) {
    return { state, negated: false, fault: true };
  }
  const act = activatePossessionMode(nextState, posId, modeDef.id, checkCtx, { contextTag });
  const negated = act.sideEffects.some(
    (se) => se.kind === "negate_mission" && se.codes.includes("I"),
  );
  return { state: act.state, negated };
}

function findActionCardDef(context: RuleContext, cardId: string): ActionCardDef | undefined {
  return context.campaign.events.find((c) => c.id === cardId);
}

function getActiveGroupsInEnviron(
  state: GameState,
  environId: EnvironId,
  role: Role,
): MissionGroupState[] {
  const board = requireBoard(state);
  return Object.values(board.missionGroups)
    .filter((g) => (!board.province || g.location?.kind !== "orbit") && g.environId === environId && g.role === role && isMissionGroupActive(board, g))
    .sort(board.province ? byCreation : legacyGroupOrder);
}

function getSurvivingOperativeGroups(
  state: GameState,
  environId: EnvironId,
  role: Role,
): MissionGroupState[] {
  const board = requireBoard(state);
  return getActiveGroupsInEnviron(state, environId, role).filter((g) => {
    if (g.isCamp) return false;
    return g.memberIds.some((id) => {
      const o = board.operatives[id];
      return o !== undefined && o.lane === "mission_stack";
    });
  });
}

function missionInterrupt(state: GameState, spawn?: RebellionSpawnFrame) {
  if (spawn) return { state, child: spawn };
  if (!state.board?.province?.pendingDominoQueue?.length) return undefined;
  const alloc = allocateId(state, "frame", "domino_cascade");
  return { state: alloc.state, child: { kind: "province_domino_cascade" as const, frameId: alloc.id } };
}

function provinceEncounter(state: GameState, context: RuleContext, environId: EnvironId, role: Role,
  native: CreatureId | null, effect: { fallbackDroneCount: number; fallbackRequiresOpponentControl: boolean }) {
  const board = requireBoard(state);
  const sentries = context.campaign.galaxy.sentryFallbacks;
  const fallback = effect.fallbackDroneCount > 0
    ? { kind: "security_drones" as const, creatureId: effect.fallbackDroneCount === 2 ? sentries.two : sentries.one }
    : null;
  if (native !== null) return resolveProvinceCreatureEncounter(state, native, environId, role, context, fallback);
  if (!fallback || !findCreatureDef(context.campaign, fallback.creatureId) ||
      (effect.fallbackRequiresOpponentControl && getActualController(board, board.environs[environId]!.planetId) !== oppositeRole(role))) {
    return { kind: "none" as const };
  }
  return fallback;
}

function isPublicItemRespondEligibleForEvent(
  state: GameState,
  eventDef: ActionEventDef,
  environId: EnvironId,
  phasingRole: Role,
): boolean {
  if (phasingRole !== "insurgent") return false;
  const triggerTags = ["creature", "abort_diplomacy"];
  if (state.board?.province) triggerTags.push("security_drones");
  const matchedTag = eventDef.tags.find((t) => triggerTags.includes(t));
  if (matchedTag === undefined) return false;

  const board = requireBoard(state);
  const optOuts = board.itemRespondOptOutsByRole["insurgent"] ?? [];
  if (optOuts.includes(`event:${matchedTag}`)) {
    return false;
  }
  return getSurvivingOperativeGroups(state, environId, "insurgent").length > 0;
}

/**
 * 1. `MissionEnvironFrame` handler (`mission_environ`)
 * Drives C2 card-by-card loop -> C3 Bonus Draw batches -> MissionCleanupFrame.
 */
export const handleMissionEnvironFrame: FrameHandler<"mission_environ"> = (
  rawState,
  frame,
  services,
  input,
) => {
  const state = pruneMissionGroupsToActiveMembers(rawState, services.context);
  const board = requireBoard(state);
  const env = frame.location?.kind === "orbit" ? undefined : board.environs[frame.environId];
  const envDef = frame.location?.kind === "orbit" ? undefined : findEnvironDef(services.context.campaign, frame.environId);
  const province = board.province !== undefined;
  const orbit = province && frame.location?.kind === "orbit";
  const dice = province && resolveVariants(services.context.ruleset.config).active["VAR-EO-04"];
  const ext = frame as ProvinceMissionFrame;
  if (dice && ext.diceCursor) return resumeDiceRow(state, ext, services, input);
  if (orbit && frame.drawLimit !== 0) return { state, step: { kind: "continue", frame: { ...frame, drawLimit: 0 } } };
  if ((!env || !envDef) && !orbit) {
    return {
      state,
      step: {
        kind: "complete",
        result: { frameId: frame.frameId, kind: "mission_environ", status: "completed", payload: {} },
      },
    };
  }

  // Handle child frame completions (MissionCardFrame, BonusDrawBatchFrame, MissionCleanupFrame)
  if (input.kind === "child_complete") {
    if (input.result.kind === "mission_cleanup" || input.result.kind === "province_domino_cascade") {
      const interrupt = missionInterrupt(state);
      if (interrupt) return { state: interrupt.state, step: { kind: "push", parent: frame, child: interrupt.child } };
      return {
        state,
        step: {
          kind: "complete",
          result: {
            frameId: frame.frameId,
            kind: "mission_environ",
            status: "completed",
            payload: { environId: frame.environId },
          },
        },
      };
    }

    if (input.result.kind === "mission_card") {
      const seenEventId = input.result.payload["seenEventId"] as EntityId | undefined;
      const conflictGroup = input.result.payload["conflictGroup"] as string | undefined;
      const nextSeen =
        seenEventId !== undefined && !frame.seenEventIds.includes(seenEventId)
          ? [...frame.seenEventIds, seenEventId]
          : frame.seenEventIds;
      const nextConflicts =
        conflictGroup !== undefined && !frame.resolvedConflictGroups.includes(conflictGroup)
          ? [...frame.resolvedConflictGroups, conflictGroup]
          : frame.resolvedConflictGroups;

      const activeGroups = getActiveGroupsInEnviron(state, frame.environId, frame.phasingRole);
      const nextFrame: MissionEnvironFrame = {
        ...frame,
        remainingGroupIds: activeGroups.map((g) => g.id),
        seenEventIds: nextSeen,
        resolvedConflictGroups: nextConflicts,
        stopReason:
          activeGroups.length === 0
            ? "all_groups_finished"
            : frame.drawCount >= frame.drawLimit
              ? "completed_limit"
              : frame.stopReason,
      };
      return { state, step: { kind: "continue", frame: nextFrame } };
    }

    if (input.result.kind === "bonus_draw_batch") {
      const completedGroupId = input.result.payload["groupId"] as EntityId | undefined;
      const remaining = (ext.remainingBonusGroupIds ?? frame.remainingGroupIds).filter(id => {
        if (id === completedGroupId) return false;
        const group = board.missionGroups[id];
        return !province || (!env?.missionPhaseFlags.blockBonusDraws && !!group && isMissionGroupActive(board, group));
      });
      const nextFrame: MissionEnvironFrame = {
        ...frame,
        remainingGroupIds: remaining,
        ...(province && { remainingBonusGroupIds: remaining }),
      };
      return { state, step: { kind: "continue", frame: nextFrame } };
    }
  }

  // Handle `missions.drawOrStop` response
  if (input.kind === "action" && input.action.kind === "missions.drawOrStop") {
    const decision = input.action.payload["decision"] as "draw" | "stop" | undefined;
    if (decision === "stop") {
      // Stopping early forfeits C3 Bonus Draws and routes directly to shared MissionCleanupFrame
      const cleanupAlloc = allocateId(state, "frame", "mission_cleanup");
      const cleanupFrame: MissionCleanupFrame = {
        kind: "mission_cleanup",
        frameId: cleanupAlloc.id,
        environId: frame.environId,
        deferredCompletionGroupIds: getActiveGroupsInEnviron(cleanupAlloc.state, frame.environId, frame.phasingRole).map((g) => g.id),
        outstandingFailureRollGroupIds: [],
        cardsRestored: false,
        finalReshuffleDone: false,
      };
      return {
        state: cleanupAlloc.state,
        step: {
          kind: "push",
          parent: { ...frame, stopReason: "stopped_early", bonusEligible: false },
          child: cleanupFrame,
        },
      };
    }

    // Draw next Action Card and push MissionCardFrame
    if (orbit || !env) return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
    if (dice) {
      const row = rollMissionRow(state, services.context);
      const parent: ProvinceMissionFrame = { ...frame, drawCount: frame.drawCount + 1,
        diceCursor: { kind: "mission_card", frameId: frame.frameId, cardId: row.card.id, diceCard: row.card,
          environId: frame.environId, eventCursor: 0, letterCursor: 0, processedTargetIds: [],
          pendingMultiGroupCompletionIds: [], parentSeenEventIds: frame.seenEventIds,
          parentResolvedConflictGroups: frame.resolvedConflictGroups } };
      return { state: row.state, step: { kind: "continue", frame: parent } };
    }
    const drawn = drawActionCard(state);
    if (drawn.cardId === null) {
      return {
        state: drawn.state,
        step: { kind: "continue", frame: { ...frame, stopReason: "completed_limit" } },
      };
    }
    const envDef = findEnvironDef(services.context.campaign, frame.environId);
    const cardDef = findActionCardDef(services.context, drawn.cardId);
    const cardNumber = services.context.campaign.events.findIndex((c) => c.id === drawn.cardId) + 1;
    const section = envDef?.actionSection ?? "urban";
    const cardSection = cardDef?.[section];
    const drawnEv = appendDomainEvent(drawn.state, "mission.action_card_drawn", frame.phasingRole, "public", {
      environId: frame.environId,
      planetId: env.planetId,
      cardId: drawn.cardId,
      cardNumber: cardNumber > 0 ? cardNumber : null,
      actionSection: section,
      letters: cardSection ? [...cardSection.letters] : [],
      eventId: cardSection?.event.id ?? null,
      drawNumber: frame.drawCount + 1,
      drawLimit: frame.drawLimit,
    });
    const cardAlloc = allocateId(drawnEv.state, "frame", "mission_card");
    const drawnPlanet = requireBoard(cardAlloc.state).planets[env.planetId];
    const cardFrame: ExtendedMissionCardFrame = {
      kind: "mission_card",
      frameId: cardAlloc.id,
      environId: frame.environId,
      cardId: drawn.cardId,
      eventCursor: 0,
      letterCursor: 0,
      processedTargetIds: [],
      pendingMultiGroupCompletionIds: [],
      parentSeenEventIds: frame.seenEventIds,
      parentResolvedConflictGroups: frame.resolvedConflictGroups,
      ...(drawnPlanet !== undefined ? { drawnPlanetLoyalty: drawnPlanet.loyalty } : {}),
    };
    return {
      state: cardAlloc.state,
      step: {
        kind: "push",
        parent: { ...frame, drawCount: frame.drawCount + 1 },
        child: cardFrame,
      },
    };
  }

  // A dedicated orbital rescue assigns exactly one group, so there is no ordering choice.
  if (orbit && ext.directOrbitalRescue && input.kind === "enter" && frame.remainingGroupIds.length === 1) {
    input = { kind: "action", role: frame.phasingRole, action: {
      kind: "missions.bonusOrder", payload: { groupIds: frame.remainingGroupIds },
    } };
  }

  // Handle `missions.bonusOrder` response
  if (input.kind === "action" && input.action.kind === "missions.bonusOrder") {
    const orderedIds = (input.action.payload["groupIds"] as readonly EntityId[] | undefined) ?? frame.remainingGroupIds;
    if (province) {
      const expected = (ext.remainingBonusGroupIds ?? frame.remainingGroupIds).filter(id => {
        const g = board.missionGroups[id];
        return g && g.role === frame.phasingRole && !g.isCamp && isMissionGroupActive(board, g) &&
          (frame.location?.kind === "orbit" ? g.location?.kind === "orbit" && g.location.planetId === frame.location.planetId
            : g.location?.kind !== "orbit" && g.environId === frame.environId);
      });
      if (input.role !== frame.phasingRole || (frame.stopReason === null && frame.drawCount < frame.drawLimit) ||
          !Array.isArray(input.action.payload["groupIds"]) || !frame.bonusEligible || frame.stopReason === "stopped_early" ||
          env?.missionPhaseFlags.blockBonusDraws || !expected.length || orderedIds.length !== expected.length ||
          new Set(orderedIds).size !== expected.length || !expected.every(id => orderedIds.includes(id)))
        return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
    }
    const nextGroupId = orderedIds[0];
    if (nextGroupId === undefined) {
      const cleanupAlloc = allocateId(state, "frame", "mission_cleanup");
      const cleanupFrame: MissionCleanupFrame = {
        kind: "mission_cleanup",
        frameId: cleanupAlloc.id,
        environId: frame.environId,
        deferredCompletionGroupIds: getActiveGroupsInEnviron(cleanupAlloc.state, frame.environId, frame.phasingRole).map((g) => g.id),
        outstandingFailureRollGroupIds: [],
        cardsRestored: false,
        finalReshuffleDone: false,
      };
      return {
        state: cleanupAlloc.state,
        step: { kind: "push", parent: { ...frame, remainingGroupIds: [] }, child: cleanupFrame },
      };
    }

    const group = board.missionGroups[nextGroupId];
    if (group === undefined) {
      return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
    }
    const profile = buildMissionProfile(
      state,
      {
        environId: frame.environId,
        ...(province && { groupId: group.id, location: group.location ?? frame.location,
          missionDefId: group.missionDefId ?? frame.missionDefId, freeze: true }),
        missionCode: group.missionCode,
        role: group.role,
        memberIds: group.memberIds,
        isCamp: group.isCamp,
        declaredItemIds: group.declaredPossessionIds,
      },
      services.context,
    );
    if (province && (group.missionCode === "H" || group.missionCode === "Q" || !missionForGroup(services.context, group)))
      return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
    if (orbit && !profile.eligible) return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
    let nextState = state;
    let delta = group.bonusDrawDelta ?? 0;
    if (province) {
      for (const { mode, possessionId, snapshotOnly, check } of profile.selectedModes ?? []) {
        if (snapshotOnly) continue;
        const campaign = services.context.campaign;
        const catalog = campaign.possessions;
        const def = catalog.possessions.find(p => p.id === possessionId)!;
        // Conditions were evaluated on the frozen snapshot. Earlier declarations cannot change them.
        const { when: _when, ...frozen } = mode;
        const durability = mode.durability.kind === "breakdown" && !def.nonRepairable
          ? { ...mode.durability, returnToDeck: false } : mode.durability;
        const possessions = catalog.possessions.map(p => p !== def ? p : {
          ...p, modes: p.modes.map(m => m !== mode ? m : { ...frozen, durability }),
        });
        const ruleContext = { ...services.context, campaign: { ...campaign, possessions: { ...catalog, possessions } } };
        const act = activatePossessionMode(nextState, possessionId, mode.id,
          { ...check, evalContext: { ...check.evalContext, ruleContext } }, { skipPersistingStatModifiers: true });
        if (act.state === nextState) continue;
        const after = requireBoard(act.state);
        const disposition = resolveProvincePossessionDurability(def, mode.durability, act.brokeDown);
        const item = { ...after.possessions[possessionId]!, ...disposition,
          ...(disposition.zone !== "owned" && { ownerOperativeId: null, declaredInContext: null }) };
        nextState = { ...act.state, board: { ...after, possessions: { ...after.possessions, [possessionId]: item } } };
        if (mode.trigger === "on_declare_mission") for (const effect of act.sideEffects) {
          if (effect.kind === "bonus_draws_delta") delta = accumulateGroupBonusDrawDelta(delta, effect.delta);
        }
      }
      const b = requireBoard(nextState);
      nextState = { ...nextState, board: { ...b, missionGroups: { ...b.missionGroups,
        [group.id]: { ...b.missionGroups[group.id]!, bonusDrawDelta: delta } } } };
    } else for (const posId of group.declaredPossessionIds) {
      const pos = requireBoard(nextState).possessions[posId];
      if (pos === undefined || pos.zone !== "owned") continue;
      const def = services.context.campaign.possessions.possessions.find((p) => p.id === posId);
      const declMode = def?.modes.find((m) => m.trigger === "on_declare_mission");
      if (declMode !== undefined) {
        const act = activatePossessionMode(nextState, posId, declMode.id, {
          trigger: "on_declare_mission",
          activeTurnRole: frame.phasingRole,
          currentPhase: "mission",
          evalContext: {
            ruleContext: services.context,
            actorRole: group.role,
            environId: frame.environId,
            groupId: group.id,
            missionCode: group.missionCode,
          },
        });
        nextState = act.state;
      }
    }
    const batchAlloc = allocateId(nextState, "frame", "bonus_batch");
    const count = Math.max(0, (profile.rawBonusDraws ?? profile.bonusDraws) + delta);
    const reserved = dice ? { state: batchAlloc.state, reservedCardIds: [] }
      : reserveBonusDrawBatch(batchAlloc.state, batchAlloc.id, count);
    const batchFrame: BonusDrawBatchFrame = {
      kind: "bonus_draw_batch",
      frameId: batchAlloc.id,
      environId: frame.environId,
      groupId: nextGroupId,
      ...(province && { ...missionMetadata(frame, group), ...(dice && { diceCount: count }) }),
      reservedCardIds: reserved.reservedCardIds,
      resolvedLetters: 0,
      failureEffectStatus: "pending",
    };
    return {
      state: reserved.state,
      step: {
        kind: "push",
        parent: { ...frame, remainingGroupIds: orderedIds,
          ...(province && { remainingBonusGroupIds: orderedIds.slice(1) }) },
        child: batchFrame,
      },
    };
  }

  // Default progression ("enter"):
  // If C2 is still open, prompt `missions.drawOrStop` (or auto-draw card 1)
  const activeGroups = orbit ? Object.values(board.missionGroups).filter(g => g.location?.kind === "orbit" &&
    frame.location?.kind === "orbit" && g.location.planetId === frame.location.planetId && g.role === frame.phasingRole &&
    isMissionGroupActive(board, g)).sort(byCreation) : getActiveGroupsInEnviron(state, frame.environId, frame.phasingRole);
  if (frame.stopReason === null && frame.drawCount < frame.drawLimit && activeGroups.length > 0) {
    const promptAlloc = allocateId(state, "prompt", "prm_draw_or_stop");
    const prompt: DecisionPrompt = {
      promptId: promptAlloc.id,
      role: frame.phasingRole,
      kind: "missions.drawOrStop",
      context: {
        frameId: frame.frameId,
        environId: frame.environId,
        drawCount: frame.drawCount,
        drawLimit: frame.drawLimit,
        canStopEarly: frame.drawCount > 0,
      },
    };
    return {
      state: promptAlloc.state,
      step: { kind: "await", frame, decision: { mode: "single", prompt } },
    };
  }

  // C2 finished -> check C3 Bonus Draws
  const remainingBonusIds = ext.remainingBonusGroupIds ?? frame.remainingGroupIds;
  const bonusCandidates = activeGroups.filter((g) => !g.isCamp && remainingBonusIds.includes(g.id));
  if (
    frame.bonusEligible &&
    frame.stopReason !== "stopped_early" &&
    !env?.missionPhaseFlags.blockBonusDraws &&
    bonusCandidates.length > 0
  ) {
    // Default order: unlockers D/C before R
    const defaultOrder = [...bonusCandidates]
      .sort((a, b) => {
        const aUnlocker = a.missionCode === "D" || a.missionCode === "C" ? 0 : 1;
        const bUnlocker = b.missionCode === "D" || b.missionCode === "C" ? 0 : 1;
        if (aUnlocker !== bUnlocker) return aUnlocker - bUnlocker;
        return board.province ? byCreation(a, b) : compareOrdinal(a.id, b.id);
      })
      .map((g) => g.id);

    const promptAlloc = allocateId(state, "prompt", "prm_bonus_order");
    const prompt: DecisionPrompt = {
      promptId: promptAlloc.id,
      role: frame.phasingRole,
      kind: "missions.bonusOrder",
      context: {
        frameId: frame.frameId,
        environId: frame.environId,
        groupIds: defaultOrder,
      },
    };
    return {
      state: promptAlloc.state,
      step: { kind: "await", frame: province ? { ...frame, remainingBonusGroupIds: defaultOrder } as ProvinceMissionFrame : frame,
        decision: { mode: "single", prompt } },
    };
  }

  // Otherwise route to shared MissionCleanupFrame
  const cleanupAlloc = allocateId(state, "frame", "mission_cleanup");
  const cleanupFrame: MissionCleanupFrame = {
    kind: "mission_cleanup",
    frameId: cleanupAlloc.id,
    environId: frame.environId,
    deferredCompletionGroupIds: activeGroups.map((g) => g.id),
    ...(province && missionMetadata(frame)),
    outstandingFailureRollGroupIds: [],
    cardsRestored: false,
    finalReshuffleDone: false,
  };
  return {
    state: cleanupAlloc.state,
    step: { kind: "push", parent: province ? { ...frame, remainingBonusGroupIds: [] } as ProvinceMissionFrame : frame, child: cleanupFrame },
  };
};

/**
 * 2. `MissionCardFrame` handler (`mission_card`)
 * Resolves Action Event first, then Mission Letters, preserving exact cursor across
 * nested interrupts (Search, Operative Combat, Rebellion Spawn, Bank/Continue).
 */
export const handleMissionCardFrame: FrameHandler<"mission_card"> = (
  rawState,
  frame,
  services,
  input,
) => {
  if (input.kind === "child_complete" && input.result.kind === "rebellion_spawn") {
    const interrupt = missionInterrupt(rawState);
    if (interrupt) return { state: interrupt.state, step: { kind: "push", parent: frame, child: interrupt.child } };
  }
  const state = pruneMissionGroupsToActiveMembers(rawState, services.context);
  const extFrame = frame as ExtendedMissionCardFrame;
  const board = requireBoard(state);
  const env = board.environs[frame.environId];
  const diceCard = (frame as DiceCursor).diceCard;
  const cardDef = diceCard ?? findActionCardDef(services.context, frame.cardId);
  const envDef = findEnvironDef(services.context.campaign, frame.environId);
  const phasingRole = state.activeTurnRole ?? "insurgent";
  const enemyRole = oppositeRole(phasingRole);

  if (env === undefined || envDef === undefined || cardDef === undefined) {
    const cleaned = discardResolvingCard(state, frame.cardId);
    return {
      state: cleaned,
      step: {
        kind: "complete",
        result: { frameId: frame.frameId, kind: "mission_card", status: "completed", payload: {} },
      },
    };
  }

  const section = cardDef[envDef.actionSection];
  let eventDef = section.event;
  if (board.province) {
    const effect = eventDef.effects.find(e => e.kind === "trigger_creature_encounter");
    if (effect) {
      const encounter = provinceEncounter(state, services.context, frame.environId, phasingRole, envDef.creatureId, effect);
      if (encounter.kind !== "creature") {
        eventDef = { ...eventDef, tags: encounter.kind === "security_drones" ? eventDef.fallbackTags ?? [encounter.kind] : [] };
      }
    }
  }

  // Handle `item.respond` for tagged events or Hegemony `I` negation (R2-P1-6: requires real possessionId + activatePossessionMode!)
  if (input.kind === "action" && input.action.kind === "item.respond") {
    const payload = input.action.payload;
    const optOut = payload["optOut"] === true || typeof payload["optOutTriggerKey"] === "string";
    let nextState = state;
    if (optOut) {
      const defaultTriggerKey =
        frame.eventCursor === 0
          ? `event:${eventDef.tags[0] ?? eventDef.id}`
          : "mission:hegemony_I";
      const optOutKey =
        typeof payload["optOutTriggerKey"] === "string"
          ? payload["optOutTriggerKey"]
          : defaultTriggerKey;
      const existing = board.itemRespondOptOutsByRole[input.role] ?? [];
      if (!existing.includes(optOutKey)) {
        nextState = {
          ...nextState,
          board: {
            ...board,
            itemRespondOptOutsByRole: {
              ...board.itemRespondOptOutsByRole,
              [input.role]: [...existing, optOutKey],
            },
          },
        };
      }
    }

    const isPass =
      payload["pass"] === true ||
      (payload["negate"] === false && payload["possessionId"] === undefined);
    if (!isPass) {
      const posId = payload["possessionId"] as PossessionId | undefined;
      if (posId === undefined) {
        return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
      }
      const pos = requireBoard(nextState).possessions[posId];
      if (pos === undefined || pos.zone !== "owned" || pos.ownerOperativeId === null) {
        return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
      }
      const owner = requireBoard(nextState).operatives[pos.ownerOperativeId];
      if (
        owner === undefined ||
        owner.role !== input.role ||
        owner.environId !== frame.environId ||
        (owner.lane !== "mission_stack" && owner.lane !== "military_stack") ||
        owner.disabledThisPhase
      ) {
        return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
      }

      const expectedTrigger =
        frame.eventCursor === 0 ? ("on_action_card_drawn" as const) : ("on_opponent_mission_success" as const);
      const posDef = services.context.campaign.possessions.possessions.find((p) => p.id === posId);
      const requestedModeId = payload["modeId"] as string | undefined;
      const modeDef =
        requestedModeId !== undefined
          ? posDef?.modes.find((m) => m.id === requestedModeId)
          : posDef?.modes.find((m) => m.trigger === expectedTrigger || m.trigger === "passive");
      if (modeDef === undefined) {
        return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
      }

      const checkCtx = {
        trigger: expectedTrigger,
        activeTurnRole: phasingRole,
        currentPhase: "mission" as const,
        evalContext: {
          ruleContext: services.context,
          actorRole: input.role,
          actorOperativeId: owner.id,
          environId: frame.environId,
          planetId: env.planetId,
          eventTags: eventDef.tags,
        },
      };
      const elig = canActivatePossessionMode(nextState, posId, modeDef.id, checkCtx);
      if (!elig.ok) {
        return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
      }

      const act = activatePossessionMode(nextState, posId, modeDef.id, checkCtx, {
        contextTag: `${frame.frameId}_${frame.eventCursor}_${frame.letterCursor}`,
      });
      nextState = act.state;

      if (frame.eventCursor === 0) {
        const ignored = act.sideEffects.some(
          (se) =>
            se.kind === "ignore_event" &&
            se.consumed &&
            se.eventTags.some((t) => eventDef.tags.includes(t)),
        );
        if (ignored) {
          return {
            state: nextState,
            step: { kind: "continue", frame: { ...extFrame, eventCursor: 1, eventFired: true } },
          };
        }
      } else if (frame.eventCursor === 1) {
        const negatedI = act.sideEffects.some(
          (se) => se.kind === "negate_mission" && se.codes.includes("I"),
        );
        if (negatedI) {
          // Mark the completed Hegemony I mission group completed without applying its outcome
          const negGroupId = extFrame.frozenMatchingGroupIds?.[frame.letterCursor];
          const curBoard = requireBoard(nextState);
          const negGroup = negGroupId !== undefined ? curBoard.missionGroups[negGroupId] : undefined;
          if (negGroup !== undefined) {
            nextState = {
              ...nextState,
              board: {
                ...curBoard,
                missionGroups: {
                  ...curBoard.missionGroups,
                  [negGroup.id]: { ...negGroup, banked: true, completed: true },
                },
              },
            };
          }
          return {
            state: nextState,
            step: { kind: "continue", frame: { ...extFrame, letterCursor: frame.letterCursor + 1 } },
          };
        }
      }
    }

    // Proceed past item.respond
    return {
      state: nextState,
      step: {
        kind: "continue",
        frame: {
          ...extFrame,
          processedTargetIds: [...frame.processedTargetIds, `item_resp_${frame.eventCursor}_${frame.letterCursor}`],
        },
      },
    };
  }

  // Shared dispatchers so event/letter initial execution, event.chooseOption, reward.assign,
  // and missions.chooseTarget stay 100% consistent across chained prompts and rebellion_spawn (#1, #4, #5).
  const dispatchEventEffectResult = (
    res: EffectExecutionResult,
    stateAfterRes: GameState,
    targetGroup: MissionGroupState | undefined,
    baseFrame: ExtendedMissionCardFrame,
  ): ReturnType<FrameHandler<"mission_card">> => {
    if (board.province && targetGroup) {
      const b = requireBoard(stateAfterRes);
      const current = b.missionGroups[targetGroup.id];
      if (current) {
        let delta = current.bonusDrawDelta ?? 0;
        for (const effect of res.sideEffects) if (effect.kind === "bonus_draws_delta" && effect.groupId === current.id)
          delta = accumulateGroupBonusDrawDelta(delta, effect.delta);
        if (delta !== (current.bonusDrawDelta ?? 0)) stateAfterRes = { ...stateAfterRes, board: { ...b,
          missionGroups: { ...b.missionGroups, [current.id]: { ...current, bonusDrawDelta: delta } } } };
      }
    }
    const carrySpawn: RebellionSpawnFrame | undefined =
      baseFrame.pendingSpawnFrame ??
      res.pendingFrames.find((f): f is RebellionSpawnFrame => f.kind === "rebellion_spawn");
    const chooseOptNext = res.sideEffects.find((se) => se.kind === "choose_option_prompt");
    if (chooseOptNext !== undefined && chooseOptNext.kind === "choose_option_prompt") {
      const promptAlloc = allocateId(stateAfterRes, "prompt", "prm_event_opt");
      return {
        state: promptAlloc.state,
        step: {
          kind: "await",
          frame: {
            ...clearCardPendingFields(baseFrame),
            pendingOptionStage: "event",
            pendingEventTargetGroupId: targetGroup?.id ?? null,
            pendingRemainingEffects: res.remainingEffects,
            pendingBoundBaseController: res.boundBaseController,
            pendingSpawnFrame: carrySpawn,
          } as ExtendedMissionCardFrame,
          decision: {
            mode: "single",
            prompt: {
              promptId: promptAlloc.id,
              role: chooseOptNext.chooserRole,
              kind: "event.chooseOption",
              context: {
                frameId: frame.frameId,
                environId: frame.environId,
                eventId: eventDef.id,
                options: chooseOptNext.options,
              },
            },
          },
        },
      };
    }
    const rewardNext = res.sideEffects.find((se) => se.kind === "reward_assign_prompt");
    if (rewardNext !== undefined && rewardNext.kind === "reward_assign_prompt") {
      const promptAlloc = allocateId(stateAfterRes, "prompt", "prm_reward_assign");
      return {
        state: promptAlloc.state,
        step: {
          kind: "await",
          frame: {
            ...clearCardPendingFields(baseFrame),
            pendingRewardStage: "event",
            pendingEventTargetGroupId: targetGroup?.id ?? null,
            pendingRewardPossessionId: rewardNext.possessionId,
            pendingRemainingEffects: res.remainingEffects,
            pendingBoundBaseController: res.boundBaseController,
            pendingSpawnFrame: carrySpawn,
          } as ExtendedMissionCardFrame,
          decision: {
            mode: "single",
            prompt: {
              promptId: promptAlloc.id,
              role: rewardNext.chooserRole,
              kind: "reward.assign",
              context: {
                frameId: frame.frameId,
                environId: frame.environId,
                possessionId: rewardNext.possessionId,
                eligibleOperativeIds: rewardNext.eligibleOperativeIds,
              },
            },
          },
        },
      };
    }
    const chooseTarget = res.sideEffects.find((se) => se.kind === "choose_target_prompt");
    if (chooseTarget !== undefined && chooseTarget.kind === "choose_target_prompt") {
      const promptAlloc = allocateId(stateAfterRes, "prompt", "prm_evt_target");
      return {
        state: promptAlloc.state,
        step: {
          kind: "await",
          frame: {
            ...clearCardPendingFields(baseFrame),
            pendingTargetStage: "event",
            pendingEventTargetGroupId: targetGroup?.id ?? null,
            pendingRemainingEffects: res.remainingEffects,
            pendingBoundBaseController: res.boundBaseController,
            pendingTargetRevealScopeId: chooseTarget.revealScopeId,
            pendingSpawnFrame: carrySpawn,
          } as ExtendedMissionCardFrame,
          decision: {
            mode: "single",
            prompt: {
              promptId: promptAlloc.id,
              role: chooseTarget.chooserRole,
              kind: "missions.chooseTarget",
              context: {
                frameId: frame.frameId,
                environId: frame.environId,
                ...missionTargetFields(chooseTarget, frame.kind, !!board.province),
                eligibleTargetIds: chooseTarget.eligibleTargetIds,
                ...(chooseTarget.requiredCount !== undefined ? { requiredCount: chooseTarget.requiredCount } : {}),
                ...(chooseTarget.subvertOptions !== undefined ? { subvertOptions: chooseTarget.subvertOptions } : {}),
              },
            },
          },
        },
      };
    }
    const interruptFrame = buildInterruptFrameFromSideEffects(
      stateAfterRes,
      res.sideEffects,
      frame.environId,
      phasingRole,
      targetGroup,
      services.context,
    );
    if (interruptFrame !== null) {
      const hasTail = res.remainingEffects !== undefined && res.remainingEffects.length > 0;
      if (interruptFrame.kind === "choose_force_prompt") {
        return {
          state: interruptFrame.state,
          step: {
            kind: "await",
            frame: {
              ...clearCardPendingFields(baseFrame),
              pendingEventTargetGroupId: targetGroup?.id ?? null,
              pendingRemainingEffects: hasTail ? res.remainingEffects : undefined,
              pendingBoundBaseController: res.boundBaseController,
              pendingSpawnFrame: carrySpawn,
              processedTargetIds:
                targetGroup !== undefined
                  ? [...baseFrame.processedTargetIds, targetGroup.id]
                  : baseFrame.processedTargetIds,
            } as ExtendedMissionCardFrame,
            decision: { mode: "single", prompt: interruptFrame.prompt },
          },
        };
      }
      return {
        state: interruptFrame.state,
        step: {
          kind: "push",
          parent: {
            ...clearCardPendingFields(baseFrame),
            pendingEventTargetGroupId: targetGroup?.id ?? null,
            pendingRemainingEffects: hasTail ? res.remainingEffects : undefined,
            pendingBoundBaseController: res.boundBaseController,
            pendingSpawnFrame: carrySpawn,
            eventCursor: hasTail ? 0 : 1,
            eventFired: !hasTail,
          } as ExtendedMissionCardFrame,
          child: interruptFrame.frame,
        },
      };
    }
    if (res.remainingEffects !== undefined && res.remainingEffects.length > 0) {
      const tailRes = executeEffects(res.remainingEffects, stateAfterRes, {
        ruleContext: services.context,
        actorRole: phasingRole,
        environId: frame.environId,
        planetId: env.planetId,
        ...(targetGroup !== undefined ? { groupId: targetGroup.id, missionCode: targetGroup.missionCode } : {}),
        ...(res.boundBaseController !== undefined
          ? { boundBaseController: res.boundBaseController }
          : {}),
        eventTags: eventDef.tags,
        deferPlayerChoices: true,
        deferInterrupts: true,
      });
      return dispatchEventEffectResult(
        tailRes,
        tailRes.state,
        targetGroup,
        {
          ...clearCardPendingFields(baseFrame),
          pendingSpawnFrame: carrySpawn,
        },
      );
    }
    const interrupt = missionInterrupt(stateAfterRes, carrySpawn);
    if (interrupt) {
      return {
        state: interrupt.state,
        step: {
          kind: "push",
          parent: { ...clearCardPendingFields(baseFrame), eventCursor: 1, eventFired: true } as ExtendedMissionCardFrame,
          child: interrupt.child,
        },
      };
    }
    return {
      state: stateAfterRes,
      step: {
        kind: "continue",
        frame: { ...clearCardPendingFields(baseFrame), eventCursor: 1, eventFired: true } as ExtendedMissionCardFrame,
      },
    };
  };

  const dispatchLetterEffectResult = (
    exec: EffectExecutionResult,
    stateAfterExec: GameState,
    group: MissionGroupState,
    letters: number,
    baseFrame: ExtendedMissionCardFrame,
  ): ReturnType<FrameHandler<"mission_card">> => {
    const carrySpawn: RebellionSpawnFrame | undefined =
      baseFrame.pendingSpawnFrame ??
      exec.pendingFrames.find((f): f is RebellionSpawnFrame => f.kind === "rebellion_spawn");
    const optPrompt = exec.sideEffects.find((se) => se.kind === "choose_option_prompt");
    if (optPrompt !== undefined && optPrompt.kind === "choose_option_prompt") {
      const promptAlloc = allocateId(stateAfterExec, "prompt", "prm_mis_opt");
      return {
        state: promptAlloc.state,
        step: {
          kind: "await",
          frame: {
            ...clearCardPendingFields(baseFrame),
            pendingOptionStage: "letter",
            pendingOptionGroupId: group.id,
            pendingOptionLetters: letters,
            pendingRemainingEffects: exec.remainingEffects,
            pendingBoundBaseController: exec.boundBaseController,
            pendingSpawnFrame: carrySpawn,
          } as ExtendedMissionCardFrame,
          decision: {
            mode: "single",
            prompt: {
              promptId: promptAlloc.id,
              role: optPrompt.chooserRole,
              kind: "event.chooseOption",
              context: {
                frameId: frame.frameId,
                environId: frame.environId,
                groupId: group.id,
                options: optPrompt.options,
              },
            },
          },
        },
      };
    }
    const rewardPrompt = exec.sideEffects.find((se) => se.kind === "reward_assign_prompt");
    if (rewardPrompt !== undefined && rewardPrompt.kind === "reward_assign_prompt") {
      const promptAlloc = allocateId(stateAfterExec, "prompt", "prm_reward_assign");
      return {
        state: promptAlloc.state,
        step: {
          kind: "await",
          frame: {
            ...clearCardPendingFields(baseFrame),
            pendingRewardStage: "letter",
            pendingRewardGroupId: group.id,
            pendingRewardLetters: letters,
            pendingRewardPossessionId: rewardPrompt.possessionId,
            pendingRemainingEffects: exec.remainingEffects,
            pendingBoundBaseController: exec.boundBaseController,
            pendingSpawnFrame: carrySpawn,
          } as ExtendedMissionCardFrame,
          decision: {
            mode: "single",
            prompt: {
              promptId: promptAlloc.id,
              role: rewardPrompt.chooserRole,
              kind: "reward.assign",
              context: {
                frameId: frame.frameId,
                environId: frame.environId,
                possessionId: rewardPrompt.possessionId,
                eligibleOperativeIds: rewardPrompt.eligibleOperativeIds,
              },
            },
          },
        },
      };
    }
    const targetPrompt = exec.sideEffects.find((se) => se.kind === "choose_target_prompt");
    if (targetPrompt !== undefined && targetPrompt.kind === "choose_target_prompt") {
      const promptAlloc = allocateId(stateAfterExec, "prompt", "prm_mis_target");
      return {
        state: promptAlloc.state,
        step: {
          kind: "await",
          frame: {
            ...clearCardPendingFields(baseFrame),
            pendingTargetStage: "letter",
            pendingTargetGroupId: group.id,
            pendingTargetLetters: letters,
            pendingRemainingEffects: exec.remainingEffects,
            pendingBoundBaseController: exec.boundBaseController,
            pendingTargetRevealScopeId: targetPrompt.revealScopeId,
            pendingSpawnFrame: carrySpawn,
          } as ExtendedMissionCardFrame,
          decision: {
            mode: "single",
            prompt: {
              promptId: promptAlloc.id,
              role: targetPrompt.chooserRole,
              kind: "missions.chooseTarget",
              context: {
                frameId: frame.frameId,
                environId: frame.environId,
                groupId: group.id,
                ...missionTargetFields(targetPrompt, frame.kind, !!board.province),
                eligibleTargetIds: targetPrompt.eligibleTargetIds,
                ...(targetPrompt.requiredCount !== undefined ? { requiredCount: targetPrompt.requiredCount } : {}),
                ...(targetPrompt.subvertOptions !== undefined ? { subvertOptions: targetPrompt.subvertOptions } : {}),
              },
            },
          },
        },
      };
    }
    const interrupt = missionInterrupt(stateAfterExec, carrySpawn);
    if (interrupt) {
      return {
        state: interrupt.state,
        step: {
          kind: "push",
          parent: { ...clearCardPendingFields(baseFrame), letterCursor: baseFrame.letterCursor + 1 },
          child: interrupt.child,
        },
      };
    }
    return {
      state: stateAfterExec,
      step: {
        kind: "continue",
        frame: { ...clearCardPendingFields(baseFrame), letterCursor: baseFrame.letterCursor + 1 },
      },
    };
  };

  if (input.kind === "child_complete") {
    if (extFrame.pendingRemainingEffects !== undefined && extFrame.pendingRemainingEffects.length > 0) {
      const targetGroup =
        extFrame.pendingEventTargetGroupId !== undefined && extFrame.pendingEventTargetGroupId !== null
          ? board.missionGroups[extFrame.pendingEventTargetGroupId]
          : undefined;
      const res = executeEffects(extFrame.pendingRemainingEffects, state, {
        ruleContext: services.context,
        actorRole: phasingRole,
        environId: frame.environId,
        planetId: env.planetId,
        ...(targetGroup !== undefined ? { groupId: targetGroup.id, missionCode: targetGroup.missionCode } : {}),
        ...(extFrame.pendingBoundBaseController !== undefined
          ? { boundBaseController: extFrame.pendingBoundBaseController }
          : {}),
        eventTags: eventDef.tags,
        deferPlayerChoices: true,
        deferInterrupts: true,
      });
      return dispatchEventEffectResult(res, res.state, targetGroup, extFrame);
    }
    if (extFrame.pendingSpawnFrame !== undefined) {
      return {
        state,
        step: {
          kind: "push",
          parent: {
            ...clearCardPendingFields(extFrame),
            eventCursor: 1,
            eventFired: true,
          } as ExtendedMissionCardFrame,
          child: extFrame.pendingSpawnFrame,
        },
      };
    }
  }

  // Handle `event.chooseOption` (R2-P1-9: events like locals_raid_enemy; RC2-P1-1: mission outcomes like 2-letter Sabotage S!)
  if (input.kind === "action" && input.action.kind === "event.chooseOption") {
    const chosenOptionId = input.action.payload["optionId"] as string | undefined;
    if (extFrame.pendingOptionStage === "letter") {
      const groupId = extFrame.pendingOptionGroupId;
      const group = groupId !== undefined ? board.missionGroups[groupId] : undefined;
      const letters = extFrame.pendingOptionLetters ?? 1;
      if (group !== undefined) {
        const missionDef = missionForGroup(services.context, group);
        if (missionDef !== undefined) {
          const outcomeEffects =
            extFrame.pendingRemainingEffects ??
            missionDef.outcomesByLetterCount[String(letters)] ??
            [];
          const exec = executeEffects(outcomeEffects, state, {
            ruleContext: services.context,
            actorRole: group.role,
            actorKind: group.isCamp ? "camp" : "operative_group",
            environId: frame.environId,
            planetId: env.planetId,
            groupId: group.id,
            missionCode: group.missionCode,
            ...(group.targetOperativeId !== null ? { designatedTargetId: group.targetOperativeId } : {}),
            ...(group.memberIds[0] !== undefined ? { actorOperativeId: group.memberIds[0] } : {}),
            ...(extFrame.pendingBoundBaseController !== undefined
              ? { boundBaseController: extFrame.pendingBoundBaseController }
              : {}),
            deferPlayerChoices: true,
            ...(chosenOptionId !== undefined ? { choices: { chosenOptionId } } : {}),
          });
          return dispatchLetterEffectResult(exec, exec.state, group, letters, extFrame);
        }
      }
      return {
        state,
        step: {
          kind: "continue",
          frame: { ...clearCardPendingFields(extFrame), letterCursor: frame.letterCursor + 1 },
        },
      };
    }

    const targetGroupId = extFrame.pendingEventTargetGroupId ?? undefined;
    const targetGroup = targetGroupId !== undefined ? board.missionGroups[targetGroupId] : undefined;
    const res = executeEffects(extFrame.pendingRemainingEffects ?? eventDef.effects, state, {
      ruleContext: services.context,
      actorRole: phasingRole,
      environId: frame.environId,
      planetId: env.planetId,
      ...(targetGroup !== undefined ? { groupId: targetGroup.id, missionCode: targetGroup.missionCode } : {}),
      ...(extFrame.pendingBoundBaseController !== undefined
        ? { boundBaseController: extFrame.pendingBoundBaseController }
        : {}),
      eventTags: eventDef.tags,
      deferPlayerChoices: true,
      deferInterrupts: true,
      ...(chosenOptionId !== undefined ? { choices: { chosenOptionId } } : {}),
    });
    return dispatchEventEffectResult(res, res.state, targetGroup, extFrame);
  }

  // Handle `reward.assign` (R2-P1-9, #1, #4, #5: resume stored tail and advance the matching stage cursor)
  if (input.kind === "action" && input.action.kind === "reward.assign") {
    const recipientId = input.action.payload["recipientOperativeId"] as OperativeId | undefined;
    const posId = extFrame.pendingRewardPossessionId;
    let nextState = state;
    if (recipientId !== undefined && posId !== undefined) {
      const curBoard = requireBoard(nextState);
      const pos = curBoard.possessions[posId];
      if (pos !== undefined && pos.zone === "deck") {
        nextState = {
          ...nextState,
          board: {
            ...curBoard,
            possessions: {
              ...curBoard.possessions,
              [posId]: { ...pos, zone: "owned", ownerOperativeId: recipientId },
            },
          },
        };
        nextState = appendDomainEvent(nextState, "possession.acquired", phasingRole, phasingRole, {
          possessionId: posId,
          ownerOperativeId: recipientId,
        }).state;
      }
    }
    const rewardStage = extFrame.pendingRewardStage ?? "letter";
    const tail = extFrame.pendingRemainingEffects;
    if (rewardStage === "event") {
      const targetGroup =
        extFrame.pendingEventTargetGroupId !== undefined && extFrame.pendingEventTargetGroupId !== null
          ? requireBoard(nextState).missionGroups[extFrame.pendingEventTargetGroupId]
          : undefined;
      if (tail !== undefined && tail.length > 0) {
        const res = executeEffects(tail, nextState, {
          ruleContext: services.context,
          actorRole: phasingRole,
          environId: frame.environId,
          planetId: env.planetId,
          ...(targetGroup !== undefined ? { groupId: targetGroup.id, missionCode: targetGroup.missionCode } : {}),
          ...(extFrame.pendingBoundBaseController !== undefined
            ? { boundBaseController: extFrame.pendingBoundBaseController }
            : {}),
          eventTags: eventDef.tags,
          deferPlayerChoices: true,
          deferInterrupts: true,
        });
        return dispatchEventEffectResult(res, res.state, targetGroup, extFrame);
      }
      const interrupt = missionInterrupt(nextState, extFrame.pendingSpawnFrame);
      if (interrupt) {
        return {
          state: interrupt.state,
          step: {
            kind: "push",
            parent: { ...clearCardPendingFields(extFrame), eventCursor: 1, eventFired: true },
            child: interrupt.child,
          },
        };
      }
      return {
        state: nextState,
        step: {
          kind: "continue",
          frame: { ...clearCardPendingFields(extFrame), eventCursor: 1, eventFired: true },
        },
      };
    }
    const groupId = extFrame.pendingRewardGroupId;
    const group = groupId !== undefined ? requireBoard(nextState).missionGroups[groupId] : undefined;
    const letters = extFrame.pendingRewardLetters ?? 1;
    if (tail !== undefined && tail.length > 0 && group !== undefined) {
      const exec = executeEffects(tail, nextState, {
        ruleContext: services.context,
        actorRole: group.role,
        actorKind: group.isCamp ? "camp" : "operative_group",
        environId: frame.environId,
        planetId: env.planetId,
        groupId: group.id,
        missionCode: group.missionCode,
        ...(group.targetOperativeId !== null ? { designatedTargetId: group.targetOperativeId } : {}),
        ...(group.memberIds[0] !== undefined ? { actorOperativeId: group.memberIds[0] } : {}),
        ...(extFrame.pendingBoundBaseController !== undefined
          ? { boundBaseController: extFrame.pendingBoundBaseController }
          : {}),
        deferPlayerChoices: true,
      });
      return dispatchLetterEffectResult(exec, exec.state, group, letters, extFrame);
    }
    const interrupt = missionInterrupt(nextState, extFrame.pendingSpawnFrame);
    if (interrupt) {
      return {
        state: interrupt.state,
        step: {
          kind: "push",
          parent: { ...clearCardPendingFields(extFrame), letterCursor: frame.letterCursor + 1 },
          child: interrupt.child,
        },
      };
    }
    return {
      state: nextState,
      step: {
        kind: "continue",
        frame: { ...clearCardPendingFields(extFrame), letterCursor: frame.letterCursor + 1 },
      },
    };
  }

  // Handle `missions.chooseTarget` (R2-P1-9: non-random target selection for mission outcomes/events)
  if (input.kind === "action" && input.action.kind === "missions.chooseTarget") {
    if (board.province && !validMissionTarget(state, input.action.payload))
      return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
    const targetId = input.action.payload["targetId"] as string | undefined;
    const unitIds =
      (input.action.payload["unitIds"] as readonly UnitId[] | undefined) ??
      (targetId !== undefined ? [targetId as UnitId] : undefined);
    const operativeIds =
      (input.action.payload["operativeIds"] as readonly OperativeId[] | undefined) ??
      (targetId !== undefined ? [targetId as OperativeId] : undefined);
    const choices = {
      ...(extFrame.pendingRemainingEffects === undefined && extFrame.chosenOptionId !== undefined
        ? { chosenOptionId: extFrame.chosenOptionId }
        : {}),
      ...(unitIds !== undefined ? { chosenUnitIds: unitIds } : {}),
      ...(operativeIds !== undefined ? { chosenOperativeIds: operativeIds } : {}),
    };

    if (extFrame.pendingTargetStage === "event") {
      const targetGroup =
        extFrame.pendingEventTargetGroupId !== undefined && extFrame.pendingEventTargetGroupId !== null
          ? board.missionGroups[extFrame.pendingEventTargetGroupId]
          : undefined;
      const res = executeEffects(extFrame.pendingRemainingEffects ?? eventDef.effects, state, {
        ruleContext: services.context,
        actorRole: phasingRole,
        environId: frame.environId,
        planetId: env.planetId,
        ...(targetGroup !== undefined ? { groupId: targetGroup.id, missionCode: targetGroup.missionCode } : {}),
        ...(extFrame.pendingBoundBaseController !== undefined
          ? { boundBaseController: extFrame.pendingBoundBaseController }
          : {}),
        eventTags: eventDef.tags,
        deferPlayerChoices: true,
        deferInterrupts: true,
        choices,
      });
      const afterExpire = expireTemporaryTargetReveal(
        res.state,
        extFrame.pendingTargetRevealScopeId,
        services.context,
      );
      return dispatchEventEffectResult(res, afterExpire, targetGroup, extFrame);
    }

    const groupId = extFrame.pendingTargetGroupId;
    const group = groupId !== undefined ? board.missionGroups[groupId] : undefined;
    const letters = extFrame.pendingTargetLetters ?? 1;
    if (group !== undefined) {
      const missionDef = missionForGroup(services.context, group);
      if (missionDef !== undefined) {
        const outcomeEffects =
          extFrame.pendingRemainingEffects ??
          missionDef.outcomesByLetterCount[String(letters)] ??
          [];
        const exec = executeEffects(outcomeEffects, state, {
          ruleContext: services.context,
          actorRole: group.role,
          actorKind: group.isCamp ? "camp" : "operative_group",
          environId: frame.environId,
          planetId: env.planetId,
          groupId: group.id,
          missionCode: group.missionCode,
          ...(group.targetOperativeId !== null ? { designatedTargetId: group.targetOperativeId } : {}),
          ...(group.memberIds[0] !== undefined ? { actorOperativeId: group.memberIds[0] } : {}),
          ...(extFrame.pendingBoundBaseController !== undefined
            ? { boundBaseController: extFrame.pendingBoundBaseController }
            : {}),
          deferPlayerChoices: true,
          choices,
        });
        const afterExpire = expireTemporaryTargetReveal(
          exec.state,
          extFrame.pendingTargetRevealScopeId,
          services.context,
        );
        return dispatchLetterEffectResult(exec, afterExpire, group, letters, extFrame);
      }
    }
    const afterExpire = expireTemporaryTargetReveal(
      state,
      extFrame.pendingTargetRevealScopeId,
      services.context,
    );
    return {
      state: afterExpire,
      step: {
        kind: "continue",
        frame: { ...clearCardPendingFields(extFrame), letterCursor: frame.letterCursor + 1 },
      },
    };
  }

  // Handle `event.chooseForce` for RUL-12 auto-found (operatives vs squad)
  if (input.kind === "action" && input.action.kind === "event.chooseForce") {
    const chosenForce = (input.action.payload["force"] as "squad" | "operatives" | undefined) ?? "squad";
    const targetGroupId = frame.processedTargetIds[frame.processedTargetIds.length - 1];
    const targetGroup = targetGroupId !== undefined ? board.missionGroups[targetGroupId] : undefined;
    const squad = chosenForce === "squad" && board.province
      ? resolveEventSquad(state, services.context, frame.environId, enemyRole) : undefined;
    if (squad?.profile.skipped) return { state, step: { kind: "continue", frame: { ...frame, eventCursor: 1 } } };
    const combatAlloc = allocateId(squad?.state ?? state, "frame", "opcombat");
    const defenderIds = targetGroup !== undefined ? [...targetGroup.memberIds] : [];
    const combatFrame: OperativeCombatFrame = {
      kind: "operative_combat",
      frameId: combatAlloc.id,
      source: chosenForce,
      ...(squad && { resolvedSquadProfile: squad.profile }),
      environId: frame.environId,
      attackerRole: enemyRole,
      defenderRole: phasingRole,
      // R2-P2-7: Filter out prisoners/eliminated/disabled from combat attackerIds!
      attackerIds:
        chosenForce === "squad"
          ? getUnitsInEnviron(board, frame.environId, enemyRole).map((u) => u.id)
          : getOperativesInEnviron(board, frame.environId, enemyRole)
              .filter((o) => (o.lane === "military_stack" || o.lane === "mission_stack") && !o.disabledThisPhase)
              .map((o) => o.id),
      defenderIds,
      activeDefenderIds: defenderIds,
      inactiveDefenderIds: [],
      round: 1,
      weaponMode: chosenForce === "squad" ? "firefight" : null,
      objective: null,
      posture: { passAllowed: false },
      modifiers: {},
      rolls: null,
      pendingWoundAllocations: {},
      combatCaptiveIds: [],
      returnStage: "engage",
    };
    const hasTail =
      extFrame.pendingRemainingEffects !== undefined && extFrame.pendingRemainingEffects.length > 0;
    return {
      state: combatAlloc.state,
      step: {
        kind: "push",
        parent: {
          ...extFrame,
          pendingEventTargetGroupId: extFrame.pendingEventTargetGroupId ?? null,
          pendingRemainingEffects: hasTail ? extFrame.pendingRemainingEffects : undefined,
          pendingBoundBaseController: extFrame.pendingBoundBaseController,
          pendingSpawnFrame: extFrame.pendingSpawnFrame,
          eventCursor: hasTail ? 0 : 1,
          eventFired: !hasTail,
        } as ExtendedMissionCardFrame,
        child: combatFrame,
      },
    };
  }

  // Stage 0: Resolve Action Event FIRST
  if (frame.eventCursor === 0) {
    const tierAllowed =
      eventDef.availableTiers === undefined ||
      eventDef.availableTiers.includes(services.context.ruleset.config.tier);
    const operativeGroups = getSurvivingOperativeGroups(state, frame.environId, phasingRole);

    // R2-P2-5: Enforce seenEventIds (when not repeatableForDistinctGroups) and resolvedConflictGroups!
    const parentSeen = extFrame.parentSeenEventIds ?? [];
    const parentConflicts = extFrame.parentResolvedConflictGroups ?? [];
    const alreadySeen =
      eventDef.repeatableForDistinctGroups !== true && parentSeen.includes(eventDef.id);
    const conflictResolved =
      eventDef.conflictGroup !== undefined && parentConflicts.includes(eventDef.conflictGroup);

    // Camps are 100% immune to all Action Events; skip if no operative groups, out of tier, deduped, or conflicted
    const eventBlocked =
      !tierAllowed ||
      (board.province && !!expandedEvent(eventDef) && !resolveVariants(services.context.ruleset.config).active["VAR-EO-05"]) ||
      operativeGroups.length === 0 ||
      alreadySeen ||
      conflictResolved ||
      (eventDef.tags.includes("creature") && env.missionPhaseFlags.blockCreatures) ||
      (eventDef.id === "detected_enemy_search" && env.missionPhaseFlags.blockEnemySearch);

    const activeCodesMatch =
      eventDef.onlyIfMissionCodesActive === undefined ||
      operativeGroups.some((g) => eventDef.onlyIfMissionCodesActive!.includes(g.missionCode));

    if (!eventBlocked && activeCodesMatch) {
      const respMarker = `item_resp_0_${frame.letterCursor}`;
      if (
        !frame.processedTargetIds.includes(respMarker) &&
        isPublicItemRespondEligibleForEvent(state, eventDef, frame.environId, phasingRole)
      ) {
        const promptAlloc = allocateId(state, "prompt", "prm_item_respond");
        const prompt: DecisionPrompt = {
          promptId: promptAlloc.id,
          role: "insurgent",
          kind: "item.respond",
          context: {
            frameId: frame.frameId,
            environId: frame.environId,
            eventId: eventDef.id,
            eventTags: eventDef.tags,
            trigger: "on_action_card_drawn",
            triggerKey: `event:${eventDef.tags[0] ?? eventDef.id}`,
          },
        };
        return {
          state: promptAlloc.state,
          step: { kind: "await", frame, decision: { mode: "single", prompt } },
        };
      }

      // Select target group (random if random_mission_group, matching if matching_mission_groups)
      let nextState = state;
      let targetGroup: MissionGroupState | undefined;
      const bonusTarget = (frame as DiceCursor).bonusTargetId;
      if (bonusTarget) {
        targetGroup = board.missionGroups[bonusTarget];
      } else if (eventDef.targetScope === "random_mission_group") {
        const draw = nextIntRouted(nextState.rng, 0, operativeGroups.length - 1, { legacyStream: "dice", v3Domain: "combat" });
        nextState = { ...nextState, rng: draw.next };
        targetGroup = operativeGroups[draw.value];
      } else if (eventDef.targetScope === "matching_mission_groups" && eventDef.onlyIfMissionCodesActive !== undefined) {
        targetGroup = operativeGroups.find((g) => eventDef.onlyIfMissionCodesActive!.includes(g.missionCode));
      } else {
        targetGroup = operativeGroups[0];
      }

      const evalCtx = {
        ruleContext: services.context,
        actorRole: phasingRole,
        environId: frame.environId,
        planetId: env.planetId,
        ...(targetGroup !== undefined ? { groupId: targetGroup.id, missionCode: targetGroup.missionCode } : {}),
        eventTags: eventDef.tags,
        deferPlayerChoices: true,
        deferInterrupts: true,
      };

      const condPassed =
        eventDef.when === undefined || evaluateCondition(eventDef.when, nextState, evalCtx);

      if (condPassed) {
        const expanded = expandedEvent(eventDef);
        let effects = eventDef.effects;
        if (board.province && expanded) {
          if (!resolveVariants(services.context.ruleset.config).active["VAR-EO-05"])
            return { state: nextState, step: { kind: "continue", frame: { ...extFrame, eventCursor: 1 } } };
          if (expanded === "no_abort_mission" && targetGroup) {
            nextState = { ...nextState, board: { ...board, missionGroups: { ...board.missionGroups,
              [targetGroup.id]: { ...targetGroup, abortShieldActive: true } as MissionGroupState & { abortShieldActive: boolean } } } };
            effects = [];
          } else if (!effects.length) {
            effects = expanded === "gain_ally" ? [{ kind: "recruit_operative", count: 1 }]
              : [{ kind: "acquire_possession", count: 1 }];
          }
        }
        const res = executeEffects(effects, nextState, expanded && board.province
          ? { ...evalCtx, eventTags: [...eventDef.tags, expanded] } : evalCtx);
        return dispatchEventEffectResult(res, res.state, targetGroup, extFrame);
      }
      return {
        state: nextState,
        step: { kind: "continue", frame: { ...extFrame, eventCursor: 1 } },
      };
    }

    return {
      state,
      step: { kind: "continue", frame: { ...extFrame, eventCursor: 1 } },
    };
  }

  // Stage 1: Process Mission Letters for surviving, non-aborted groups
  // R2-P1-5: Freeze matching mission group IDs once before the letter-processing loop so
  // completing Mission A on card `AP` never shifts indices and skips Mission P!
  let frozenIds = extFrame.frozenMatchingGroupIds;
  let workingFrame: ExtendedMissionCardFrame = extFrame;
  if (frozenIds === undefined) {
    const activeGroups = getActiveGroupsInEnviron(state, frame.environId, phasingRole);
    frozenIds = activeGroups
      .filter((g) => section.letters.includes(g.missionCode))
      .map((g) => g.id);
    const snapPlanet = board.planets[env.planetId];
    workingFrame = {
      ...extFrame,
      frozenMatchingGroupIds: frozenIds,
      ...(extFrame.drawnPlanetLoyalty === undefined && snapPlanet !== undefined
        ? { drawnPlanetLoyalty: snapPlanet.loyalty }
        : {}),
    };
  }

  if (workingFrame.letterCursor < frozenIds.length) {
    const groupId = frozenIds[workingFrame.letterCursor]!;
    const group = board.missionGroups[groupId];
    if (group === undefined || !isMissionGroupActive(board, group)) {
      return {
        state,
        step: { kind: "continue", frame: { ...workingFrame, letterCursor: workingFrame.letterCursor + 1 } },
      };
    }
    const missionDef = missionForGroup(services.context, group);
    const planet = board.planets[env.planetId];

    if (missionDef === undefined) {
      return {
        state,
        step: { kind: "continue", frame: { ...workingFrame, letterCursor: workingFrame.letterCursor + 1 } },
      };
    }

    // RUL-13 / R-P2-1: Start Rebellion (R) ignores any R drawn while Loyalty is not unrest (-2),
    // gating on the planet loyalty snapshot at card draw unless `same_card_allowed` is configured.
    const drawnLoyalty = workingFrame.drawnPlanetLoyalty ?? planet?.loyalty;
    const rLoyaltyEligible =
      planet === undefined
        ? true
        : allowsSameCardRebellion(services.context.ruleset.config)
          ? planet.loyalty === -2
          : planet.loyalty === -2 && drawnLoyalty === -2;
    if (group.missionCode === "R" && group.role === "insurgent" && !rLoyaltyEligible) {
      const ev = appendDomainEvent(state, "mission.letter_ignored_loyalty", group.role, "public", {
        groupId: group.id,
        missionCode: "R",
        loyalty: drawnLoyalty ?? planet?.loyalty,
      });
      return {
        state: ev.state,
        step: { kind: "continue", frame: { ...workingFrame, letterCursor: workingFrame.letterCursor + 1 } },
      };
    }

    const nextLetters = Math.min(missionDef.maxLetters, group.accumulatedLetters + 1);
    const willCompleteImmediately =
      nextLetters >= missionDef.maxLetters || (missionDef.multiLetterBehavior === "immediate_single" &&
        (!board.province || nextLetters >= resolveEffectiveMissionMinLetters(missionDef, board, group.environId, services.context.campaign)));

    // RC2-P2-8: Trigger Hegemony `I` `item.respond` strictly on mission completion (NOT per individual letter)
    const negMarker = `item_resp_1_${workingFrame.letterCursor}`;
    if (
      willCompleteImmediately &&
      !workingFrame.processedTargetIds.includes(negMarker) &&
      isHegemonyINegationEligible(state, frame.environId, group)
    ) {
      const promptAlloc = allocateId(state, "prompt", "prm_item_respond_I");
      const prompt: DecisionPrompt = {
        promptId: promptAlloc.id,
        role: "insurgent",
        kind: "item.respond",
        context: {
          frameId: frame.frameId,
          environId: frame.environId,
          groupId: group.id,
          missionCode: "I",
          trigger: "on_opponent_mission_success",
          triggerKey: "mission:hegemony_I",
        },
      };
      return {
        state: promptAlloc.state,
        step: { kind: "await", frame: workingFrame, decision: { mode: "single", prompt } },
      };
    }

    const updatedGroup: MissionGroupState = {
      ...group,
      accumulatedLetters: nextLetters,
    };
    let nextState: GameState = {
      ...state,
      board: {
        ...board,
        missionGroups: {
          ...board.missionGroups,
          [group.id]: updatedGroup,
        },
      },
    };

    // Single-letter or reached maxLetters -> execute immediately
    if (willCompleteImmediately) {
      const completedGroup: MissionGroupState = {
        ...updatedGroup,
        banked: true,
        completed: true,
      };
      nextState = {
        ...nextState,
        board: {
          ...requireBoard(nextState),
          missionGroups: {
            ...requireBoard(nextState).missionGroups,
            [group.id]: completedGroup,
          },
        },
      };

      const outcomeEffects = missionDef.outcomesByLetterCount[String(nextLetters)] ?? [];
      const exec = executeEffects(outcomeEffects, nextState, {
        ruleContext: services.context,
        actorRole: group.role,
        actorKind: group.isCamp ? "camp" : "operative_group",
        environId: frame.environId,
        planetId: env.planetId,
        groupId: group.id,
        missionCode: group.missionCode,
        ...(group.targetOperativeId !== null ? { designatedTargetId: group.targetOperativeId } : {}),
        ...(group.memberIds[0] !== undefined ? { actorOperativeId: group.memberIds[0] } : {}),
        deferPlayerChoices: true,
      });
      return dispatchLetterEffectResult(exec, exec.state, group, nextLetters, workingFrame);
    }

    // Multi-letter mission meeting minLetters (e.g. D/C/S/I/T/F at >=1, Stop R at >=2) -> Bank or Continue
    if (nextLetters >= resolveEffectiveMissionMinLetters(missionDef, board, group.environId, services.context.campaign)) {
      const resAlloc = allocateId(nextState, "frame", "mission_group_res");
      const resFrame: MissionGroupResolutionFrame = {
        kind: "mission_group_resolution",
        ...(board.province && { missionDefId: missionDef.id }),
        frameId: resAlloc.id,
        groupId: group.id,
        missionCode: group.missionCode,
        memberIds: group.memberIds,
        accumulatedLetters: nextLetters,
        bankedState: "pending",
        aborted: false,
        declaredPossessionIds: group.declaredPossessionIds,
      };
      return {
        state: resAlloc.state,
        step: {
          kind: "push",
          parent: { ...workingFrame, letterCursor: workingFrame.letterCursor + 1 },
          child: resFrame,
        },
      };
    }

    // Multi-letter below minLetters (e.g. Stop Rebellion at 1 R): keep going without banking option
    return {
      state: nextState,
      step: { kind: "continue", frame: { ...workingFrame, letterCursor: workingFrame.letterCursor + 1 } },
    };
  }

  // Done with this card -> discard resolving card and complete (only record seenEventId/conflictGroup if event fired!)
  const finishedState = diceCard ? state : discardResolvingCard(state, frame.cardId);
  return {
    state: finishedState,
    step: {
      kind: "complete",
      result: {
        frameId: frame.frameId,
        kind: "mission_card",
        status: "completed",
        payload: {
          cardId: frame.cardId,
          ...(extFrame.eventFired === true ? { seenEventId: eventDef.id } : {}),
          ...(extFrame.eventFired === true && eventDef.conflictGroup !== undefined
            ? { conflictGroup: eventDef.conflictGroup }
            : {}),
        },
      },
    },
  };
};

function buildInterruptFrameFromSideEffects(
  state: GameState,
  sideEffects: readonly EffectSideEffect[],
  environId: EnvironId,
  phasingRole: Role,
  targetGroup: MissionGroupState | undefined,
  context: RuleContext,
):
  | { readonly kind: "frame"; readonly state: GameState; readonly frame: ResolutionFrame }
  | { readonly kind: "choose_force_prompt"; readonly state: GameState; readonly prompt: DecisionPrompt }
  | null {
  const board = requireBoard(state);
  const enemyRole = oppositeRole(phasingRole);
  const env = board.environs[environId];
  const envDef = findEnvironDef(context.campaign, environId);

  for (const eff of sideEffects) {
    if (eff.kind === "trigger_search") {
      // RUL-12: search 1 random unsearched active group (only using search types actually available in Environ)
      const unsearched = getSurvivingOperativeGroups(state, environId, phasingRole).filter(
        (g) => (!board.province || !targetGroup || targetGroup.id === g.id) &&
          (!eff.onlyUnsearchedGroup || !g.searchedThisPhase),
      );
      if (unsearched.length === 0) continue;
      const hasEnemyMil = getUnitsInEnviron(board, environId, enemyRole).length > 0;
      const hasEnemyOps = getOperativesInEnviron(board, environId, enemyRole).some(
        (o) => (o.lane === "mission_stack" || o.lane === "military_stack") && !o.disabledThisPhase,
      );
      const remainingSearchTypes: ("military" | "operative")[] = [];
      if (hasEnemyMil) remainingSearchTypes.push("military");
      if (eff.allowTwoSearches && hasEnemyOps) remainingSearchTypes.push("operative");
      if (remainingSearchTypes.length === 0) continue;
      const draw = nextIntRouted(state.rng, 0, unsearched.length - 1, { legacyStream: "dice", v3Domain: "search" });
      const picked = unsearched[draw.value]!;
      let nextState: GameState = {
        ...state,
        rng: draw.next,
        board: {
          ...board,
          missionGroups: {
            ...board.missionGroups,
            [picked.id]: { ...picked, searchedThisPhase: true },
          },
        },
      };
      const alloc = allocateId(nextState, "frame", "search_evt");
      nextState = alloc.state;
      const searchFrame: SearchFrame = {
        kind: "search",
        frameId: alloc.id,
        searchingRole: enemyRole,
        targetEnvironId: environId,
        targetGroupId: picked.id,
        remainingSearchTypes,
        chosenOrder: [],
        detachedOperativeIds: [],
        revealedMilitaryGrantIds: [],
        consumedSearcherIds: [],
        returnStage: "choose_order",
      };
      return { kind: "frame", state: nextState, frame: searchFrame };
    }

    if (eff.kind === "found_attack" && targetGroup !== undefined) {
      const hasEnemyMil = getUnitsInEnviron(board, environId, enemyRole).length > 0;
      const hasEnemyOps = getOperativesInEnviron(board, environId, enemyRole).some(
        (o) => o.lane === "military_stack" || o.lane === "mission_stack",
      );
      if (!hasEnemyMil && !hasEnemyOps) continue;

      if (eff.attackers === "non_phasing_choice" && hasEnemyMil && hasEnemyOps) {
        // RUL-12: Non-Phasing chooses operatives OR squad
        const promptAlloc = allocateId(state, "prompt", "prm_choose_force");
        return {
          kind: "choose_force_prompt",
          state: promptAlloc.state,
          prompt: {
            promptId: promptAlloc.id,
            role: enemyRole,
            kind: "event.chooseForce",
            context: { environId, groupId: targetGroup.id, options: ["squad", "operatives"] },
          },
        };
      }

      const source: "squad" | "operatives" =
        eff.attackers === "squad"
          ? "squad"
          : eff.attackers === "operatives"
            ? "operatives"
            : hasEnemyMil
              ? "squad"
              : "operatives";
      if ((source === "squad" && !hasEnemyMil) || (source === "operatives" && !hasEnemyOps)) {
        continue;
      }

      const squad = source === "squad" && board.province ? resolveEventSquad(state, context, environId, enemyRole) : undefined;
      if (squad?.profile.skipped) continue;
      const alloc = allocateId(squad?.state ?? state, "frame", "opcombat_found");
      const combatFrame: OperativeCombatFrame = {
        kind: "operative_combat",
        frameId: alloc.id,
        source,
        ...(squad && { resolvedSquadProfile: squad.profile }),
        environId,
        attackerRole: enemyRole,
        defenderRole: phasingRole,
        // R2-P2-7: Filter out prisoners/eliminated/disabled from combat attackerIds!
        attackerIds:
          source === "squad"
            ? getUnitsInEnviron(board, environId, enemyRole).map((u) => u.id)
            : getOperativesInEnviron(board, environId, enemyRole)
                .filter((o) => (o.lane === "military_stack" || o.lane === "mission_stack") && !o.disabledThisPhase)
                .map((o) => o.id),
        defenderIds: [...targetGroup.memberIds],
        activeDefenderIds: [...targetGroup.memberIds],
        inactiveDefenderIds: [],
        round: 1,
        weaponMode: source === "squad" ? "firefight" : null,
        objective: null,
        posture: { passAllowed: false },
        modifiers: {},
        rolls: null,
        pendingWoundAllocations: {},
        combatCaptiveIds: [],
        returnStage: "engage",
      };
      return { kind: "frame", state: alloc.state, frame: combatFrame };
    }

    if (eff.kind === "trigger_creature_encounter" && envDef !== undefined && targetGroup !== undefined) {
      let creatureId: CreatureId | null = envDef.creatureId;
      let source: "creature" | "security_drones" = "creature";
      if (board.province) {
        const encounter = provinceEncounter(state, context, environId, phasingRole, creatureId, eff);
        if (encounter.kind === "none") continue;
        creatureId = encounter.creatureId;
        source = encounter.kind;
      } else if (creatureId === null && eff.fallbackDroneCount > 0) {
        const oppControls =
          env !== undefined && getActualController(board, env.planetId) === enemyRole;
        if (!eff.fallbackRequiresOpponentControl || oppControls) {
          creatureId =
            eff.fallbackDroneCount === 2
              ? context.campaign.galaxy.sentryFallbacks.two
              : context.campaign.galaxy.sentryFallbacks.one;
          source = "security_drones";
        }
      }
      if (creatureId === null || findCreatureDef(context.campaign, creatureId) === undefined) {
        continue;
      }
      const alloc = allocateId(state, "frame", "opcombat_creature");
      const combatFrame: OperativeCombatFrame = {
        kind: "operative_combat",
        frameId: alloc.id,
        source,
        environId,
        attackerRole: null,
        defenderRole: phasingRole,
        attackerIds: [creatureId],
        defenderIds: [...targetGroup.memberIds],
        activeDefenderIds: [...targetGroup.memberIds],
        inactiveDefenderIds: [],
        round: 1,
        weaponMode: null,
        objective: "kill",
        posture: { passAllowed: false },
        modifiers: { creatureId, groupId: targetGroup.id },
        rolls: null,
        pendingWoundAllocations: {},
        combatCaptiveIds: [],
        returnStage: "engage",
      };
      return { kind: "frame", state: alloc.state, frame: combatFrame };
    }

    if (eff.kind === "trigger_residents_encounter" && envDef !== undefined && env !== undefined && targetGroup !== undefined) {
      const planet = board.planets[env.planetId];
      if (
        eff.ignoreIfInsurgentOnRebelliousPlanet &&
        phasingRole === "insurgent" &&
        planet !== undefined &&
        (planet.controlState === "rebellion" || planet.controlState === "insurgent_controlled")
      ) {
        continue;
      }
      const speciesId = envDef.speciesTags[0];
      if (speciesId === undefined) continue;
      const alloc = allocateId(state, "frame", "opcombat_residents");
      const combatFrame: OperativeCombatFrame = {
        kind: "operative_combat",
        frameId: alloc.id,
        source: "hostile_residents",
        environId,
        attackerRole: null,
        defenderRole: phasingRole,
        attackerIds: [speciesId],
        defenderIds: [...targetGroup.memberIds],
        activeDefenderIds: [...targetGroup.memberIds],
        inactiveDefenderIds: [],
        round: 1,
        weaponMode: null,
        objective: "kill",
        posture: { passAllowed: false },
        modifiers: { speciesId },
        rolls: null,
        pendingWoundAllocations: {},
        combatCaptiveIds: [],
        returnStage: "engage",
      };
      return { kind: "frame", state: alloc.state, frame: combatFrame };
    }
  }
  return null;
}

/**
 * 3. `MissionGroupResolutionFrame` handler (`mission_group_resolution`)
 * Prompts `missions.bankOrContinue` for multi-letter missions meeting `minLetters`.
 */
export const handleMissionGroupResolutionFrame: FrameHandler<"mission_group_resolution"> = (
  rawState,
  frame,
  services,
  input,
) => {
  if (input.kind === "child_complete" && input.result.kind === "rebellion_spawn") {
    const interrupt = missionInterrupt(rawState);
    if (interrupt) return { state: interrupt.state, step: { kind: "push", parent: frame, child: interrupt.child } };
  }
  const state = pruneMissionGroupsToActiveMembers(rawState, services.context);
  const board = requireBoard(state);
  const group = board.missionGroups[frame.groupId];
  const hasActor =
    group !== undefined && (group.isCamp || hasSurvivingMissionGroupMember(board, group));
  if (group === undefined || group.aborted || !hasActor || input.kind === "child_complete") {
    return {
      state,
      step: {
        kind: "complete",
        result: {
          frameId: frame.frameId,
          kind: "mission_group_resolution",
          status: "completed",
          payload: { groupId: frame.groupId, bankedState: frame.bankedState },
        },
      },
    };
  }

  const definition = board.province && missionForGroup(services.context, group);
  if (definition && frame.accumulatedLetters < resolveEffectiveMissionMinLetters(
    definition, board, group.environId, services.context.campaign)) {
    return { state, step: { kind: "complete", result: { frameId: frame.frameId, kind: frame.kind,
      status: "completed", payload: { groupId: frame.groupId, bankedState: "deferred" } } } };
  }
  if (input.kind === "enter") {
    // The enclosing C2 frame has already counted this card, even after a reshuffle.
    const parent = state.frameStack?.findLast((f) => f.kind === "mission_environ");
    const cursor = parent?.environId === group.environId && parent.phasingRole === group.role
      ? { drawCount: parent.drawCount, drawLimit: parent.drawLimit }
      : {};
    const promptAlloc = allocateId(state, "prompt", "prm_bank_or_continue");
    const prompt: DecisionPrompt = {
      promptId: promptAlloc.id,
      role: group.role,
      kind: "missions.bankOrContinue",
      context: {
        ...cursor,
        frameId: frame.frameId,
        environId: group.environId,
        groupId: group.id,
        missionCode: group.missionCode,
        accumulatedLetters: frame.accumulatedLetters,
      },
    };
    return {
      state: promptAlloc.state,
      step: { kind: "await", frame, decision: { mode: "single", prompt } },
    };
  }

  const extFrame = frame as ExtendedMissionGroupResolutionFrame;

  const completeBankWithEffects = (
    curState: GameState,
    choices?: {
      readonly chosenOptionId?: string;
      readonly chosenUnitIds?: readonly UnitId[];
      readonly chosenOperativeIds?: readonly OperativeId[];
    },
  ): ReturnType<FrameHandler<"mission_group_resolution">> => {
    const curBoard = requireBoard(curState);
    const curGroup = curBoard.missionGroups[frame.groupId];
    const missionDef = curGroup !== undefined
      ? missionForGroup(services.context, curGroup)
      : undefined;
    const env = curGroup !== undefined ? curBoard.environs[curGroup.environId] : undefined;

    let nextState: GameState =
      curGroup !== undefined
        ? {
            ...curState,
            board: {
              ...curBoard,
              missionGroups: {
                ...curBoard.missionGroups,
                [curGroup.id]: { ...curGroup, banked: true, completed: true },
              },
            },
          }
        : curState;

    if (curGroup !== undefined && missionDef !== undefined && env !== undefined) {
      const effects =
        extFrame.pendingRemainingEffects ??
        missionDef.outcomesByLetterCount[String(frame.accumulatedLetters)] ??
        [];
      const exec = executeEffects(effects, nextState, {
        ruleContext: services.context,
        actorRole: curGroup.role,
        actorKind: curGroup.isCamp ? "camp" : "operative_group",
        environId: curGroup.environId,
        planetId: env.planetId,
        groupId: curGroup.id,
        missionCode: curGroup.missionCode,
        ...(curGroup.memberIds[0] !== undefined ? { actorOperativeId: curGroup.memberIds[0] } : {}),
        ...(extFrame.pendingBoundBaseController !== undefined
          ? { boundBaseController: extFrame.pendingBoundBaseController }
          : {}),
        deferPlayerChoices: true,
        ...(choices !== undefined ? { choices } : {}),
      });
      nextState = exec.state;
      const carrySpawn: RebellionSpawnFrame | undefined =
        extFrame.pendingSpawnFrame ??
        exec.pendingFrames.find((f): f is RebellionSpawnFrame => f.kind === "rebellion_spawn");

      // RC2-P2-9: Handle deferred option/target/reward prompts on bank path
      const optionPrompt = exec.sideEffects.find((se) => se.kind === "choose_option_prompt");
      if (optionPrompt !== undefined && optionPrompt.kind === "choose_option_prompt") {
        const promptAlloc = allocateId(nextState, "prompt", "prm_bank_opt");
        const prompt: DecisionPrompt = {
          promptId: promptAlloc.id,
          role: optionPrompt.chooserRole,
          kind: "event.chooseOption",
          context: {
            frameId: frame.frameId,
            environId: curGroup.environId,
            groupId: curGroup.id,
            options: optionPrompt.options,
          },
        };
        return {
          state: promptAlloc.state,
          step: {
            kind: "await",
            frame: {
              ...extFrame,
              bankedState: "banked",
              pendingChoiceKind: "option",
              pendingRemainingEffects: exec.remainingEffects,
              pendingBoundBaseController: exec.boundBaseController,
              pendingRewardPossessionId: undefined,
              pendingTargetRevealScopeId: undefined,
              pendingSpawnFrame: carrySpawn,
              chosenOptionId: undefined,
            } as ExtendedMissionGroupResolutionFrame,
            decision: { mode: "single", prompt },
          },
        };
      }
      const rewardPrompt = exec.sideEffects.find((se) => se.kind === "reward_assign_prompt");
      if (rewardPrompt !== undefined && rewardPrompt.kind === "reward_assign_prompt") {
        const promptAlloc = allocateId(nextState, "prompt", "prm_bank_reward");
        const prompt: DecisionPrompt = {
          promptId: promptAlloc.id,
          role: rewardPrompt.chooserRole,
          kind: "reward.assign",
          context: {
            frameId: frame.frameId,
            environId: curGroup.environId,
            possessionId: rewardPrompt.possessionId,
            eligibleOperativeIds: rewardPrompt.eligibleOperativeIds,
          },
        };
        return {
          state: promptAlloc.state,
          step: {
            kind: "await",
            frame: {
              ...extFrame,
              bankedState: "banked",
              pendingChoiceKind: "reward",
              pendingRewardPossessionId: rewardPrompt.possessionId,
              pendingRemainingEffects: exec.remainingEffects,
              pendingBoundBaseController: exec.boundBaseController,
              pendingTargetRevealScopeId: undefined,
              pendingSpawnFrame: carrySpawn,
              chosenOptionId: undefined,
            } as ExtendedMissionGroupResolutionFrame,
            decision: { mode: "single", prompt },
          },
        };
      }
      const targetPrompt = exec.sideEffects.find((se) => se.kind === "choose_target_prompt");
      if (targetPrompt !== undefined && targetPrompt.kind === "choose_target_prompt") {
        const promptAlloc = allocateId(nextState, "prompt", "prm_bank_target");
        const prompt: DecisionPrompt = {
          promptId: promptAlloc.id,
          role: targetPrompt.chooserRole,
          kind: "missions.chooseTarget",
          context: {
            frameId: frame.frameId,
            environId: curGroup.environId,
            groupId: curGroup.id,
            ...missionTargetFields(targetPrompt, frame.kind, !!board.province),
            eligibleTargetIds: targetPrompt.eligibleTargetIds,
            ...(targetPrompt.requiredCount !== undefined ? { requiredCount: targetPrompt.requiredCount } : {}),
            ...(targetPrompt.subvertOptions !== undefined ? { subvertOptions: targetPrompt.subvertOptions } : {}),
          },
        };
        return {
          state: promptAlloc.state,
          step: {
            kind: "await",
            frame: {
              ...extFrame,
              bankedState: "banked",
              pendingChoiceKind: "target",
              pendingRemainingEffects: exec.remainingEffects,
              pendingBoundBaseController: exec.boundBaseController,
              pendingRewardPossessionId: undefined,
              pendingTargetRevealScopeId: targetPrompt.revealScopeId,
              pendingSpawnFrame: carrySpawn,
              chosenOptionId: undefined,
            } as ExtendedMissionGroupResolutionFrame,
            decision: { mode: "single", prompt },
          },
        };
      }

      const interrupt = missionInterrupt(nextState, carrySpawn);
      if (interrupt) {
        return {
          state: interrupt.state,
          step: {
            kind: "push",
            parent: {
              ...extFrame,
              bankedState: "banked",
              pendingChoiceKind: undefined,
              pendingRewardPossessionId: undefined,
              pendingTargetRevealScopeId: undefined,
              pendingRemainingEffects: undefined,
              pendingBoundBaseController: undefined,
              pendingSpawnFrame: undefined,
              chosenOptionId: undefined,
            } as ExtendedMissionGroupResolutionFrame,
            child: interrupt.child,
          },
        };
      }
    }

    return {
      state: nextState,
      step: {
        kind: "complete",
        result: {
          frameId: frame.frameId,
          kind: "mission_group_resolution",
          status: "completed",
          payload: { groupId: frame.groupId, bankedState: "banked" },
        },
      },
    };
  };

  if (input.kind === "action" && input.action.kind === "item.respond") {
    const res = handleHegemonyIItemRespondAction(
      state,
      group.environId,
      `${frame.frameId}_bank_I`,
      input.role,
      input.action.payload,
      services.context,
    );
    if (res.fault) {
      return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
    }
    if (res.negated) {
      const b2 = requireBoard(res.state);
      const nextState: GameState = {
        ...res.state,
        board: {
          ...b2,
          missionGroups: {
            ...b2.missionGroups,
            [group.id]: { ...group, banked: true, completed: true },
          },
        },
      };
      return {
        state: nextState,
        step: {
          kind: "complete",
          result: {
            frameId: frame.frameId,
            kind: "mission_group_resolution",
            status: "completed",
            payload: { groupId: group.id, bankedState: "banked", negated: true },
          },
        },
      };
    }
    return completeBankWithEffects(res.state);
  }

  if (input.kind === "action" && input.action.kind === "event.chooseOption") {
    const chosenOptionId = input.action.payload["optionId"] as string | undefined;
    return completeBankWithEffects(state, chosenOptionId !== undefined ? { chosenOptionId } : undefined);
  }

  if (input.kind === "action" && input.action.kind === "missions.chooseTarget") {
    if (board.province && !validMissionTarget(state, input.action.payload))
      return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
    const targetId = input.action.payload["targetId"] as string | undefined;
    const unitIds =
      (input.action.payload["unitIds"] as readonly UnitId[] | undefined) ??
      (targetId !== undefined ? [targetId as UnitId] : undefined);
    const operativeIds =
      (input.action.payload["operativeIds"] as readonly OperativeId[] | undefined) ??
      (targetId !== undefined ? [targetId as OperativeId] : undefined);
    const res = completeBankWithEffects(
      expireTemporaryTargetReveal(state, extFrame.pendingTargetRevealScopeId, services.context),
      {
        ...(extFrame.pendingRemainingEffects === undefined && extFrame.chosenOptionId !== undefined
          ? { chosenOptionId: extFrame.chosenOptionId }
          : {}),
        ...(unitIds !== undefined ? { chosenUnitIds: unitIds } : {}),
        ...(operativeIds !== undefined ? { chosenOperativeIds: operativeIds } : {}),
      },
    );
    return res;
  }

  if (input.kind === "action" && input.action.kind === "reward.assign") {
    const recipientId = input.action.payload["recipientOperativeId"] as OperativeId | undefined;
    const posId = extFrame.pendingRewardPossessionId;
    let nextState = state;
    if (recipientId !== undefined && posId !== undefined) {
      const curBoard = requireBoard(nextState);
      const pos = curBoard.possessions[posId];
      if (pos !== undefined && pos.zone === "deck") {
        nextState = {
          ...nextState,
          board: {
            ...curBoard,
            possessions: {
              ...curBoard.possessions,
              [posId]: { ...pos, zone: "owned", ownerOperativeId: recipientId },
            },
          },
        };
      }
    }
    if (extFrame.pendingRemainingEffects !== undefined && extFrame.pendingRemainingEffects.length > 0) {
      return completeBankWithEffects(nextState);
    }
    const interrupt = missionInterrupt(nextState, extFrame.pendingSpawnFrame);
    if (interrupt) {
      return {
        state: interrupt.state,
        step: {
          kind: "push",
          parent: {
            ...extFrame,
            bankedState: "banked",
            pendingChoiceKind: undefined,
            pendingRewardPossessionId: undefined,
            pendingTargetRevealScopeId: undefined,
            pendingRemainingEffects: undefined,
            pendingBoundBaseController: undefined,
            pendingSpawnFrame: undefined,
            chosenOptionId: undefined,
          } as ExtendedMissionGroupResolutionFrame,
          child: interrupt.child,
        },
      };
    }
    return {
      state: nextState,
      step: {
        kind: "complete",
        result: {
          frameId: frame.frameId,
          kind: "mission_group_resolution",
          status: "completed",
          payload: { groupId: group.id, bankedState: "banked" },
        },
      },
    };
  }

  if (input.kind === "action" && input.action.kind === "missions.bankOrContinue") {
    const decision = (input.action.payload["decision"] as "bank" | "continue" | undefined) ?? "bank";
    if (decision === "continue") {
      return {
        state,
        step: {
          kind: "complete",
          result: {
            frameId: frame.frameId,
            kind: "mission_group_resolution",
            status: "completed",
            payload: { groupId: group.id, bankedState: "deferred" },
          },
        },
      };
    }

    // RC2-P2-8: Check Hegemony `I` `item.respond` on bank completion!
    if (!extFrame.hegemonyIRespondDone && isHegemonyINegationEligible(state, group.environId, group)) {
      const promptAlloc = allocateId(state, "prompt", "prm_bank_item_I");
      const prompt: DecisionPrompt = {
        promptId: promptAlloc.id,
        role: "insurgent",
        kind: "item.respond",
        context: {
          frameId: frame.frameId,
          environId: group.environId,
          groupId: group.id,
          missionCode: "I",
          trigger: "on_opponent_mission_success",
          triggerKey: "mission:hegemony_I",
        },
      };
      return {
        state: promptAlloc.state,
        step: {
          kind: "await",
          frame: { ...extFrame, hegemonyIRespondDone: true },
          decision: { mode: "single", prompt },
        },
      };
    }

    return completeBankWithEffects(state);
  }

  return {
    state,
    step: {
      kind: "complete",
      result: { frameId: frame.frameId, kind: "mission_group_resolution", status: "completed", payload: {} },
    },
  };
};

/**
 * 4. `BonusDrawBatchFrame` handler (`bonus_draw_batch`)
 * Resolves a single group's C3 Bonus Draw batch simultaneously, ignoring ALL Action Events,
 * checking only matching mission letters, and pushing `RebellionSpawnFrame` if `R` completes in C3!
 */
export const handleBonusDrawBatchFrame: FrameHandler<"bonus_draw_batch"> = (
  rawState,
  frame,
  services,
  input,
) => {
  if (input.kind === "child_complete" && input.result.kind === "rebellion_spawn") {
    const interrupt = missionInterrupt(rawState);
    if (interrupt) return { state: interrupt.state, step: { kind: "push", parent: frame, child: interrupt.child } };
  }
  let state = pruneMissionGroupsToActiveMembers(rawState, services.context);
  const batch = frame as DiceBatch;
  if (state.board?.province && batch.diceCursor) return resumeBonusEvent(state, batch, services, input);
  if (input.kind === "child_complete") {
    const released = releaseBonusDrawBatch(state, frame.frameId);
    return {
      state: released,
      step: {
        kind: "complete",
        result: {
          frameId: frame.frameId,
          kind: "bonus_draw_batch",
          status: "completed",
          payload: { groupId: frame.groupId, resolvedLetters: frame.resolvedLetters },
        },
      },
    };
  }

  const extFrame = frame as ExtendedBonusDrawBatchFrame;
  const board = requireBoard(state);
  const group = board.missionGroups[frame.groupId];
  if (board.province && frame.location?.kind === "orbit" && group) return resolveOrbitalBatch(state, frame, services.context, group);
  const env = board.environs[frame.environId];
  const envDef = findEnvironDef(services.context.campaign, frame.environId);
  const hasBonusActor =
    group !== undefined && (group.isCamp || hasSurvivingMissionGroupMember(board, group));
  if (group === undefined || env === undefined || envDef === undefined || group.aborted || !hasBonusActor) {
    const released = releaseBonusDrawBatch(state, frame.frameId);
    return {
      state: released,
      step: {
        kind: "complete",
        result: {
          frameId: frame.frameId,
          kind: "bonus_draw_batch",
          status: "completed",
          payload: { groupId: frame.groupId, resolvedLetters: 0 },
        },
      },
    };
  }

  const missionDef = missionForGroup(services.context, group);

  const applyBonusOutcome = (
    curState: GameState,
    totalLetters: number,
    choices?: {
      readonly chosenOptionId?: string;
      readonly chosenUnitIds?: readonly UnitId[];
      readonly chosenOperativeIds?: readonly OperativeId[];
    },
  ): ReturnType<FrameHandler<"bonus_draw_batch">> => {
    let nextState: GameState = {
      ...curState,
      board: {
        ...requireBoard(curState),
        missionGroups: {
          ...requireBoard(curState).missionGroups,
          [group.id]: {
            ...requireBoard(curState).missionGroups[group.id]!,
            accumulatedLetters: totalLetters,
            banked: true,
            completed: true,
          },
        },
      },
    };
    if (missionDef !== undefined) {
      const outcomeEffects =
        extFrame.pendingRemainingEffects ??
        missionDef.outcomesByLetterCount[String(totalLetters)] ??
        [];
      const exec = executeEffects(outcomeEffects, nextState, {
        ruleContext: services.context,
        actorRole: group.role,
        actorKind: group.isCamp ? "camp" : "operative_group",
        environId: frame.environId,
        planetId: env.planetId,
        groupId: group.id,
        missionCode: group.missionCode,
        ...(group.targetOperativeId !== null ? { designatedTargetId: group.targetOperativeId } : {}),
        ...(group.memberIds[0] !== undefined ? { actorOperativeId: group.memberIds[0] } : {}),
        ...(extFrame.pendingBoundBaseController !== undefined
          ? { boundBaseController: extFrame.pendingBoundBaseController }
          : {}),
        deferPlayerChoices: true,
        ...(choices !== undefined ? { choices } : {}),
      });
      nextState = exec.state;

      const carrySpawn: RebellionSpawnFrame | undefined =
        extFrame.pendingSpawnFrame ??
        exec.pendingFrames.find((f): f is RebellionSpawnFrame => f.kind === "rebellion_spawn");
      // RC2-P2-9: Handle deferred choices in bonus draw path
      const optionPrompt = exec.sideEffects.find((se) => se.kind === "choose_option_prompt");
      if (optionPrompt !== undefined && optionPrompt.kind === "choose_option_prompt") {
        const promptAlloc = allocateId(nextState, "prompt", "prm_bonus_opt");
        const prompt: DecisionPrompt = {
          promptId: promptAlloc.id,
          role: optionPrompt.chooserRole,
          kind: "event.chooseOption",
          context: {
            frameId: frame.frameId,
            environId: frame.environId,
            groupId: group.id,
            options: optionPrompt.options,
          },
        };
        return {
          state: promptAlloc.state,
          step: {
            kind: "await",
            frame: {
              ...extFrame,
              resolvedLetters: totalLetters,
              pendingLetters: totalLetters,
              pendingChoiceKind: "option",
              pendingRemainingEffects: exec.remainingEffects,
              pendingBoundBaseController: exec.boundBaseController,
              pendingRewardPossessionId: undefined,
              pendingTargetRevealScopeId: undefined,
              pendingSpawnFrame: carrySpawn,
              chosenOptionId: undefined,
            } as ExtendedBonusDrawBatchFrame,
            decision: { mode: "single", prompt },
          },
        };
      }
      const rewardPrompt = exec.sideEffects.find((se) => se.kind === "reward_assign_prompt");
      if (rewardPrompt !== undefined && rewardPrompt.kind === "reward_assign_prompt") {
        const promptAlloc = allocateId(nextState, "prompt", "prm_bonus_reward");
        const prompt: DecisionPrompt = {
          promptId: promptAlloc.id,
          role: rewardPrompt.chooserRole,
          kind: "reward.assign",
          context: {
            frameId: frame.frameId,
            environId: frame.environId,
            possessionId: rewardPrompt.possessionId,
            eligibleOperativeIds: rewardPrompt.eligibleOperativeIds,
          },
        };
        return {
          state: promptAlloc.state,
          step: {
            kind: "await",
            frame: {
              ...extFrame,
              resolvedLetters: totalLetters,
              pendingLetters: totalLetters,
              pendingChoiceKind: "reward",
              pendingRewardPossessionId: rewardPrompt.possessionId,
              pendingRemainingEffects: exec.remainingEffects,
              pendingBoundBaseController: exec.boundBaseController,
              pendingTargetRevealScopeId: undefined,
              pendingSpawnFrame: carrySpawn,
              chosenOptionId: undefined,
            } as ExtendedBonusDrawBatchFrame,
            decision: { mode: "single", prompt },
          },
        };
      }
      const targetPrompt = exec.sideEffects.find((se) => se.kind === "choose_target_prompt");
      if (targetPrompt !== undefined && targetPrompt.kind === "choose_target_prompt") {
        const promptAlloc = allocateId(nextState, "prompt", "prm_bonus_target");
        const prompt: DecisionPrompt = {
          promptId: promptAlloc.id,
          role: targetPrompt.chooserRole,
          kind: "missions.chooseTarget",
          context: {
            frameId: frame.frameId,
            environId: frame.environId,
            groupId: group.id,
            ...missionTargetFields(targetPrompt, frame.kind, !!board.province),
            eligibleTargetIds: targetPrompt.eligibleTargetIds,
            ...(targetPrompt.requiredCount !== undefined ? { requiredCount: targetPrompt.requiredCount } : {}),
            ...(targetPrompt.subvertOptions !== undefined ? { subvertOptions: targetPrompt.subvertOptions } : {}),
          },
        };
        return {
          state: promptAlloc.state,
          step: {
            kind: "await",
            frame: {
              ...extFrame,
              resolvedLetters: totalLetters,
              pendingLetters: totalLetters,
              pendingChoiceKind: "target",
              pendingRemainingEffects: exec.remainingEffects,
              pendingBoundBaseController: exec.boundBaseController,
              pendingRewardPossessionId: undefined,
              pendingTargetRevealScopeId: targetPrompt.revealScopeId,
              pendingSpawnFrame: carrySpawn,
              chosenOptionId: undefined,
            } as ExtendedBonusDrawBatchFrame,
            decision: { mode: "single", prompt },
          },
        };
      }

      const interrupt = missionInterrupt(nextState, carrySpawn);
      if (interrupt) {
        return {
          state: interrupt.state,
          step: {
            kind: "push",
            parent: {
              ...extFrame,
              resolvedLetters: totalLetters,
              failureEffectStatus: "not_applicable",
              pendingChoiceKind: undefined,
              pendingRewardPossessionId: undefined,
              pendingTargetRevealScopeId: undefined,
              pendingRemainingEffects: undefined,
              pendingBoundBaseController: undefined,
              pendingSpawnFrame: undefined,
              chosenOptionId: undefined,
            } as ExtendedBonusDrawBatchFrame,
            child: interrupt.child,
          },
        };
      }
    }

    const released = releaseBonusDrawBatch(nextState, frame.frameId);
    return {
      state: released,
      step: {
        kind: "complete",
        result: {
          frameId: frame.frameId,
          kind: "bonus_draw_batch",
          status: "completed",
          payload: { groupId: frame.groupId, resolvedLetters: totalLetters },
        },
      },
    };
  };

  if (input.kind === "action" && input.action.kind === "item.respond") {
    const res = handleHegemonyIItemRespondAction(
      state,
      frame.environId,
      `${frame.frameId}_bonus_I`,
      input.role,
      input.action.payload,
      services.context,
    );
    if (res.fault) {
      return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
    }
    const letters = extFrame.pendingLetters ?? frame.resolvedLetters;
    if (res.negated) {
      const b2 = requireBoard(res.state);
      const marked: GameState = {
        ...res.state,
        board: {
          ...b2,
          missionGroups: {
            ...b2.missionGroups,
            [group.id]: { ...b2.missionGroups[group.id]!, banked: true, completed: true },
          },
        },
      };
      const released = releaseBonusDrawBatch(marked, frame.frameId);
      return {
        state: released,
        step: {
          kind: "complete",
          result: {
            frameId: frame.frameId,
            kind: "bonus_draw_batch",
            status: "completed",
            payload: { groupId: frame.groupId, resolvedLetters: letters, negated: true },
          },
        },
      };
    }
    return applyBonusOutcome(res.state, letters);
  }

  if (input.kind === "action" && input.action.kind === "event.chooseOption") {
    const chosenOptionId = input.action.payload["optionId"] as string | undefined;
    return applyBonusOutcome(
      state,
      extFrame.pendingLetters ?? frame.resolvedLetters,
      chosenOptionId !== undefined ? { chosenOptionId } : undefined,
    );
  }

  if (input.kind === "action" && input.action.kind === "missions.chooseTarget") {
    if (board.province && !validMissionTarget(state, input.action.payload))
      return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
    const targetId = input.action.payload["targetId"] as string | undefined;
    const unitIds =
      (input.action.payload["unitIds"] as readonly UnitId[] | undefined) ??
      (targetId !== undefined ? [targetId as UnitId] : undefined);
    const operativeIds =
      (input.action.payload["operativeIds"] as readonly OperativeId[] | undefined) ??
      (targetId !== undefined ? [targetId as OperativeId] : undefined);
    const res = applyBonusOutcome(
      expireTemporaryTargetReveal(state, extFrame.pendingTargetRevealScopeId, services.context),
      extFrame.pendingLetters ?? frame.resolvedLetters,
      {
        ...(extFrame.pendingRemainingEffects === undefined && extFrame.chosenOptionId !== undefined
          ? { chosenOptionId: extFrame.chosenOptionId }
          : {}),
        ...(unitIds !== undefined ? { chosenUnitIds: unitIds } : {}),
        ...(operativeIds !== undefined ? { chosenOperativeIds: operativeIds } : {}),
      },
    );
    return res;
  }

  if (input.kind === "action" && input.action.kind === "reward.assign") {
    const recipientId = input.action.payload["recipientOperativeId"] as OperativeId | undefined;
    const posId = extFrame.pendingRewardPossessionId;
    let nextState = state;
    if (recipientId !== undefined && posId !== undefined) {
      const curBoard = requireBoard(nextState);
      const pos = curBoard.possessions[posId];
      if (pos !== undefined && pos.zone === "deck") {
        nextState = {
          ...nextState,
          board: {
            ...curBoard,
            possessions: {
              ...curBoard.possessions,
              [posId]: { ...pos, zone: "owned", ownerOperativeId: recipientId },
            },
          },
        };
      }
    }
    if (extFrame.pendingRemainingEffects !== undefined && extFrame.pendingRemainingEffects.length > 0) {
      return applyBonusOutcome(nextState, extFrame.pendingLetters ?? frame.resolvedLetters);
    }
    const interrupt = missionInterrupt(nextState, extFrame.pendingSpawnFrame);
    if (interrupt) {
      return {
        state: interrupt.state,
        step: {
          kind: "push",
          parent: {
            ...extFrame,
            resolvedLetters: extFrame.pendingLetters ?? frame.resolvedLetters,
            failureEffectStatus: "not_applicable",
            pendingChoiceKind: undefined,
            pendingRewardPossessionId: undefined,
            pendingTargetRevealScopeId: undefined,
            pendingRemainingEffects: undefined,
            pendingBoundBaseController: undefined,
            pendingSpawnFrame: undefined,
            chosenOptionId: undefined,
          } as ExtendedBonusDrawBatchFrame,
          child: interrupt.child,
        },
      };
    }
    const released = releaseBonusDrawBatch(nextState, frame.frameId);
    return {
      state: released,
      step: {
        kind: "complete",
        result: {
          frameId: frame.frameId,
          kind: "bonus_draw_batch",
          status: "completed",
          payload: { groupId: frame.groupId, resolvedLetters: extFrame.pendingLetters ?? frame.resolvedLetters },
        },
      },
    };
  }

  if (group.completed) {
    const released = releaseBonusDrawBatch(state, frame.frameId);
    return {
      state: released,
      step: {
        kind: "complete",
        result: {
          frameId: frame.frameId,
          kind: "bonus_draw_batch",
          status: "completed",
          payload: { groupId: frame.groupId, resolvedLetters: 0 },
        },
      },
    };
  }

  const planet = board.planets[env.planetId];
  let newLetters = batch.diceLetters ?? 0;

  // RUL-13: Start Rebellion in C3 also requires planet loyalty === -2
  const canCountLetter = !(
    group.missionCode === "R" &&
    group.role === "insurgent" &&
    planet !== undefined &&
    planet.loyalty !== -2
  );

  for (let remaining = batch.diceCount ?? 0; remaining > 0; remaining--) {
    const row = rollMissionRow(state, services.context);
    state = row.state;
    const section = row.card[envDef.actionSection];
    if (canCountLetter) newLetters += section.letters.filter(c => c === group.missionCode).length;
    if (expandedEvent(section.event) && resolveVariants(services.context.ruleset.config).active["VAR-EO-05"]) {
      const cursor: DiceCursor = { kind: "mission_card", frameId: frame.frameId, environId: frame.environId,
        cardId: row.card.id, diceCard: row.card, bonusTargetId: group.id, eventCursor: 0, letterCursor: 0,
        frozenMatchingGroupIds: [], processedTargetIds: [], pendingMultiGroupCompletionIds: [],
        parentSeenEventIds: batch.seenEventIds ?? [], parentResolvedConflictGroups: batch.resolvedConflictGroups ?? [] };
      const pending: DiceBatch = { ...batch, diceCount: remaining - 1, diceLetters: newLetters, diceCursor: cursor };
      return { state, step: { kind: "continue", frame: pending } };
    }
  }
  if (canCountLetter) {
    for (const cardId of frame.reservedCardIds) {
      const cardDef = findActionCardDef(services.context, cardId);
      if (cardDef === undefined) continue;
      const section = cardDef[envDef.actionSection];
      if (section.letters.includes(group.missionCode)) {
        newLetters += 1;
      }
    }
  }

  const totalLetters =
    missionDef !== undefined
      ? Math.min(missionDef.maxLetters, group.accumulatedLetters + newLetters)
      : group.accumulatedLetters + newLetters;

  let nextState: GameState = {
    ...state,
    board: {
      ...board,
      missionGroups: {
        ...board.missionGroups,
        [group.id]: {
          ...group,
          accumulatedLetters: totalLetters,
        },
      },
    },
  };
  if (!extFrame.hegemonyIRespondDone) {
    nextState = appendDomainEvent(nextState, "mission.bonus_draw_resolved", group.role, group.role, {
      environId: frame.environId,
      planetId: env.planetId,
      groupId: group.id,
      missionCode: group.missionCode,
      cardIds: [...frame.reservedCardIds],
      matchedCount: newLetters,
      newTotalLetters: totalLetters,
      blockedByLoyalty: !canCountLetter,
    }).state;
  }

  if (missionDef !== undefined && totalLetters >= resolveEffectiveMissionMinLetters(missionDef, board, group.environId, services.context.campaign)) {
    // RC2-P2-8: Check Hegemony `I` `item.respond` on bonus draw completion!
    if (!extFrame.hegemonyIRespondDone && isHegemonyINegationEligible(nextState, frame.environId, group)) {
      const promptAlloc = allocateId(nextState, "prompt", "prm_bonus_item_I");
      const prompt: DecisionPrompt = {
        promptId: promptAlloc.id,
        role: "insurgent",
        kind: "item.respond",
        context: {
          frameId: frame.frameId,
          environId: frame.environId,
          groupId: group.id,
          missionCode: "I",
          trigger: "on_opponent_mission_success",
          triggerKey: "mission:hegemony_I",
        },
      };
      return {
        state: promptAlloc.state,
        step: {
          kind: "await",
          frame: { ...extFrame, hegemonyIRespondDone: true, resolvedLetters: totalLetters, pendingLetters: totalLetters },
          decision: { mode: "single", prompt },
        },
      };
    }
    return applyBonusOutcome(nextState, totalLetters);
  }

  const released = releaseBonusDrawBatch(nextState, frame.frameId);
  return {
    state: released,
    step: {
      kind: "complete",
      result: {
        frameId: frame.frameId,
        kind: "bonus_draw_batch",
        status: "completed",
        payload: { groupId: frame.groupId, resolvedLetters: totalLetters },
      },
    },
  };
};

/**
 * 5. `MissionCleanupFrame` handler (`mission_cleanup`)
 * Shared cleanup path whether C3 runs or is skipped:
 * - Implements deferred multi-letter groups meeting minimums
 * - Executes unaborted failure rolls (e.g. Assassination)
 * - Restores all cards and performs ONE final Environ reshuffle
 * - Resets Environ `missionPhaseFlags`
 */
export const handleMissionCleanupFrame: FrameHandler<"mission_cleanup"> = (
  rawState,
  frame,
  services,
  input,
) => {
  if (input.kind === "child_complete" && input.result.kind === "rebellion_spawn") {
    const interrupt = missionInterrupt(rawState);
    if (interrupt) return { state: interrupt.state, step: { kind: "push", parent: frame, child: interrupt.child } };
  }
  const state = pruneMissionGroupsToActiveMembers(rawState, services.context);
  if (input.kind === "child_complete") {
    // Continue cleanup after a deferred rebellion spawn completes
    const nextDeferred = input.result.kind === "province_domino_cascade"
      ? frame.deferredCompletionGroupIds : frame.deferredCompletionGroupIds.slice(1);
    return {
      state,
      step: {
        kind: "continue",
        frame: { ...frame, deferredCompletionGroupIds: nextDeferred },
      },
    };
  }

  const extFrame = frame as ExtendedMissionCleanupFrame;
  const board = requireBoard(state);
  const env = board.environs[frame.environId];
  let nextState = state;
  const processed = new Set<EntityId>(extFrame.processedCleanupGroupIds ?? []);

  const dispatchCleanupEffectResult = (
    exec: EffectExecutionResult,
    stateAfterExec: GameState,
    group: MissionGroupState,
    letters: number,
  ): ReturnType<FrameHandler<"mission_cleanup">> => {
    const carrySpawn: RebellionSpawnFrame | undefined =
      extFrame.pendingSpawnFrame ??
      exec.pendingFrames.find((f): f is RebellionSpawnFrame => f.kind === "rebellion_spawn");
    const clearedBase: ExtendedMissionCleanupFrame = {
      ...extFrame,
      processedCleanupGroupIds: [...processed],
      pendingCleanupGroupId: undefined,
      pendingCleanupLetters: undefined,
      pendingChoiceKind: undefined,
      pendingRewardPossessionId: undefined,
      pendingTargetRevealScopeId: undefined,
      pendingRemainingEffects: undefined,
      pendingBoundBaseController: undefined,
      pendingSpawnFrame: undefined,
      chosenOptionId: undefined,
    };
    const nextOpt = exec.sideEffects.find((se) => se.kind === "choose_option_prompt");
    if (nextOpt !== undefined && nextOpt.kind === "choose_option_prompt") {
      const promptAlloc = allocateId(stateAfterExec, "prompt", "prm_clean_opt");
      return {
        state: promptAlloc.state,
        step: {
          kind: "await",
          frame: {
            ...clearedBase,
            pendingCleanupGroupId: group.id,
            pendingCleanupLetters: letters,
            pendingChoiceKind: "option",
            pendingRemainingEffects: exec.remainingEffects,
            pendingBoundBaseController: exec.boundBaseController,
            pendingSpawnFrame: carrySpawn,
          } as ExtendedMissionCleanupFrame,
          decision: {
            mode: "single",
            prompt: {
              promptId: promptAlloc.id,
              role: nextOpt.chooserRole,
              kind: "event.chooseOption",
              context: {
                frameId: frame.frameId,
                environId: frame.environId,
                groupId: group.id,
                options: nextOpt.options,
              },
            },
          },
        },
      };
    }
    const nextReward = exec.sideEffects.find((se) => se.kind === "reward_assign_prompt");
    if (nextReward !== undefined && nextReward.kind === "reward_assign_prompt") {
      const promptAlloc = allocateId(stateAfterExec, "prompt", "prm_clean_reward");
      return {
        state: promptAlloc.state,
        step: {
          kind: "await",
          frame: {
            ...clearedBase,
            pendingCleanupGroupId: group.id,
            pendingCleanupLetters: letters,
            pendingChoiceKind: "reward",
            pendingRewardPossessionId: nextReward.possessionId,
            pendingRemainingEffects: exec.remainingEffects,
            pendingBoundBaseController: exec.boundBaseController,
            pendingSpawnFrame: carrySpawn,
          } as ExtendedMissionCleanupFrame,
          decision: {
            mode: "single",
            prompt: {
              promptId: promptAlloc.id,
              role: nextReward.chooserRole,
              kind: "reward.assign",
              context: {
                frameId: frame.frameId,
                environId: frame.environId,
                possessionId: nextReward.possessionId,
                eligibleOperativeIds: nextReward.eligibleOperativeIds,
              },
            },
          },
        },
      };
    }
    const nextTarget = exec.sideEffects.find((se) => se.kind === "choose_target_prompt");
    if (nextTarget !== undefined && nextTarget.kind === "choose_target_prompt") {
      const promptAlloc = allocateId(stateAfterExec, "prompt", "prm_clean_target");
      return {
        state: promptAlloc.state,
        step: {
          kind: "await",
          frame: {
            ...clearedBase,
            pendingCleanupGroupId: group.id,
            pendingCleanupLetters: letters,
            pendingChoiceKind: "target",
            pendingRemainingEffects: exec.remainingEffects,
            pendingBoundBaseController: exec.boundBaseController,
            pendingTargetRevealScopeId: nextTarget.revealScopeId,
            pendingSpawnFrame: carrySpawn,
          } as ExtendedMissionCleanupFrame,
          decision: {
            mode: "single",
            prompt: {
              promptId: promptAlloc.id,
              role: nextTarget.chooserRole,
              kind: "missions.chooseTarget",
              context: {
                frameId: frame.frameId,
                environId: frame.environId,
                ...(env !== undefined ? { planetId: env.planetId } : {}),
                groupId: group.id,
                missionCode: group.missionCode,
                ...missionTargetFields(nextTarget, frame.kind, !!board.province),
                eligibleTargetIds: nextTarget.eligibleTargetIds,
                ...(nextTarget.requiredCount !== undefined ? { requiredCount: nextTarget.requiredCount } : {}),
                ...(nextTarget.subvertOptions !== undefined ? { subvertOptions: nextTarget.subvertOptions } : {}),
              },
            },
          },
        },
      };
    }
    processed.add(group.id);
    const doneBase: ExtendedMissionCleanupFrame = {
      ...clearedBase,
      processedCleanupGroupIds: [...processed],
    };
    const interrupt = missionInterrupt(stateAfterExec, carrySpawn);
    if (interrupt) {
      return {
        state: interrupt.state,
        step: { kind: "push", parent: doneBase, child: interrupt.child },
      };
    }
    return {
      state: stateAfterExec,
      step: { kind: "continue", frame: doneBase },
    };
  };

  // Handle resumed deferred choices in cleanup (RC2-P2-8, RC2-P2-9, #1, #4, #5)
  if (input.kind === "action" && extFrame.pendingCleanupGroupId !== undefined) {
    const groupId = extFrame.pendingCleanupGroupId;
    const group = board.missionGroups[groupId];
    const letters = extFrame.pendingCleanupLetters ?? group?.accumulatedLetters ?? 1;
    const missionDef = group !== undefined
      ? missionForGroup(services.context, group)
      : undefined;

    if (input.action.kind === "item.respond" && group !== undefined) {
      const res = handleHegemonyIItemRespondAction(
        state,
        frame.environId,
        `${frame.frameId}_cleanup_I_${group.id}`,
        input.role,
        input.action.payload,
        services.context,
      );
      if (res.fault) {
        return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
      }
      nextState = res.state;
      if (res.negated) {
        const b2 = requireBoard(nextState);
        nextState = {
          ...nextState,
          board: {
            ...b2,
            missionGroups: {
              ...b2.missionGroups,
              [group.id]: { ...b2.missionGroups[group.id]!, banked: true, completed: true },
            },
          },
        };
        processed.add(group.id);
        return {
          state: nextState,
          step: {
            kind: "continue",
            frame: { ...extFrame, processedCleanupGroupIds: [...processed], pendingCleanupGroupId: undefined },
          },
        };
      }
      if (missionDef !== undefined && env !== undefined) {
        const b2 = requireBoard(nextState);
        nextState = {
          ...nextState,
          board: {
            ...b2,
            missionGroups: {
              ...b2.missionGroups,
              [group.id]: { ...b2.missionGroups[group.id]!, banked: true, completed: true },
            },
          },
        };
        const effects = missionDef.outcomesByLetterCount[String(letters)] ?? [];
        const exec = executeEffects(effects, nextState, {
          ruleContext: services.context,
          actorRole: group.role,
          actorKind: group.isCamp ? "camp" : "operative_group",
          environId: frame.environId,
          planetId: env.planetId,
          groupId: group.id,
          missionCode: group.missionCode,
          ...(group.memberIds[0] !== undefined ? { actorOperativeId: group.memberIds[0] } : {}),
          deferPlayerChoices: true,
        });
        return dispatchCleanupEffectResult(exec, exec.state, group, letters);
      }
      processed.add(group.id);
      return {
        state: nextState,
        step: {
          kind: "continue",
          frame: {
            ...extFrame,
            processedCleanupGroupIds: [...processed],
            pendingCleanupGroupId: undefined,
            pendingRemainingEffects: undefined,
            pendingBoundBaseController: undefined,
            pendingSpawnFrame: undefined,
          },
        },
      };
    }

    if (input.action.kind === "event.chooseOption" && group !== undefined && missionDef !== undefined && env !== undefined) {
      const chosenOptionId = input.action.payload["optionId"] as string | undefined;
      const effects =
        extFrame.pendingRemainingEffects ??
        missionDef.outcomesByLetterCount[String(letters)] ??
        [];
      const exec = executeEffects(effects, state, {
        ruleContext: services.context,
        actorRole: group.role,
        actorKind: group.isCamp ? "camp" : "operative_group",
        environId: frame.environId,
        planetId: env.planetId,
        groupId: group.id,
        missionCode: group.missionCode,
        ...(group.memberIds[0] !== undefined ? { actorOperativeId: group.memberIds[0] } : {}),
        ...(extFrame.pendingBoundBaseController !== undefined
          ? { boundBaseController: extFrame.pendingBoundBaseController }
          : {}),
        deferPlayerChoices: true,
        ...(chosenOptionId !== undefined ? { choices: { chosenOptionId } } : {}),
      });
      return dispatchCleanupEffectResult(exec, exec.state, group, letters);
    }

    if (input.action.kind === "missions.chooseTarget" && group !== undefined && missionDef !== undefined && env !== undefined) {
      if (board.province && !validMissionTarget(state, input.action.payload))
        return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
      const targetId = input.action.payload["targetId"] as string | undefined;
      const unitIds =
        (input.action.payload["unitIds"] as readonly UnitId[] | undefined) ??
        (targetId !== undefined ? [targetId as UnitId] : undefined);
      const operativeIds =
        (input.action.payload["operativeIds"] as readonly OperativeId[] | undefined) ??
        (targetId !== undefined ? [targetId as OperativeId] : undefined);
      const effects =
        extFrame.pendingRemainingEffects ??
        missionDef.outcomesByLetterCount[String(letters)] ??
        [];
      const exec = executeEffects(effects, state, {
        ruleContext: services.context,
        actorRole: group.role,
        actorKind: group.isCamp ? "camp" : "operative_group",
        environId: frame.environId,
        planetId: env.planetId,
        groupId: group.id,
        missionCode: group.missionCode,
        ...(group.memberIds[0] !== undefined ? { actorOperativeId: group.memberIds[0] } : {}),
        ...(extFrame.pendingBoundBaseController !== undefined
          ? { boundBaseController: extFrame.pendingBoundBaseController }
          : {}),
        deferPlayerChoices: true,
        choices: {
          ...(extFrame.pendingRemainingEffects === undefined && extFrame.chosenOptionId !== undefined
            ? { chosenOptionId: extFrame.chosenOptionId }
            : {}),
          ...(unitIds !== undefined ? { chosenUnitIds: unitIds } : {}),
          ...(operativeIds !== undefined ? { chosenOperativeIds: operativeIds } : {}),
        },
      });
      const afterExpire = expireTemporaryTargetReveal(
        exec.state,
        extFrame.pendingTargetRevealScopeId,
        services.context,
      );
      return dispatchCleanupEffectResult(exec, afterExpire, group, letters);
    }

    if (input.action.kind === "reward.assign" && group !== undefined) {
      const recipientId = input.action.payload["recipientOperativeId"] as OperativeId | undefined;
      const posId = extFrame.pendingRewardPossessionId;
      if (recipientId !== undefined && posId !== undefined) {
        const curBoard = requireBoard(nextState);
        const pos = curBoard.possessions[posId];
        if (pos !== undefined && pos.zone === "deck") {
          nextState = {
            ...nextState,
            board: {
              ...curBoard,
              possessions: {
                ...curBoard.possessions,
                [posId]: { ...pos, zone: "owned", ownerOperativeId: recipientId },
              },
            },
          };
        }
      }
      const tail = extFrame.pendingRemainingEffects;
      if (tail !== undefined && tail.length > 0 && env !== undefined) {
        const exec = executeEffects(tail, nextState, {
          ruleContext: services.context,
          actorRole: group.role,
          actorKind: group.isCamp ? "camp" : "operative_group",
          environId: frame.environId,
          planetId: env.planetId,
          groupId: group.id,
          missionCode: group.missionCode,
          ...(group.memberIds[0] !== undefined ? { actorOperativeId: group.memberIds[0] } : {}),
          ...(extFrame.pendingBoundBaseController !== undefined
            ? { boundBaseController: extFrame.pendingBoundBaseController }
            : {}),
          deferPlayerChoices: true,
        });
        return dispatchCleanupEffectResult(exec, exec.state, group, letters);
      }
      processed.add(group.id);
      const doneBase: ExtendedMissionCleanupFrame = {
        ...extFrame,
        processedCleanupGroupIds: [...processed],
        pendingCleanupGroupId: undefined,
        pendingCleanupLetters: undefined,
        pendingChoiceKind: undefined,
        pendingRewardPossessionId: undefined,
        pendingTargetRevealScopeId: undefined,
        pendingRemainingEffects: undefined,
        pendingBoundBaseController: undefined,
        pendingSpawnFrame: undefined,
        chosenOptionId: undefined,
      };
      const interrupt = missionInterrupt(nextState, extFrame.pendingSpawnFrame);
      if (interrupt) {
        return {
          state: interrupt.state,
          step: { kind: "push", parent: doneBase, child: interrupt.child },
        };
      }
      return {
        state: nextState,
        step: { kind: "continue", frame: doneBase },
      };
    }
  }

  // Actor loss may occur inside another frame. Resume its already-started abort exactly once.
  if (board.province) {
    for (const group of Object.values(board.missionGroups).filter(g => sameMissionLocation(frame, g)).sort(byCreation)) {
      const { pendingAbort, ...rest } = group as MissionGroupState & {
        pendingAbort?: Omit<EffectExecutionResult, "state" | "events">;
      };
      if (!pendingAbort) continue;
      const after = { ...state, board: { ...board, missionGroups: { ...board.missionGroups, [group.id]: rest } } };
      return dispatchCleanupEffectResult({ ...pendingAbort, state: after, events: [] }, after, rest, rest.accumulatedLetters);
    }
  }

  // 1. Implement deferred completions & failure rolls (R-P1-1: surviving members or camp only)
  // If the environ itself is missing, mark orphaned groups completed without executing effects.
  if (env === undefined || frame.location?.kind === "orbit") {
    for (const g of Object.values(board.missionGroups)
      .filter((gr) => sameMissionLocation(frame, gr) && !gr.completed)
      .sort(board.province ? byCreation : legacyGroupOrder)) {
      const curGroup = requireBoard(nextState).missionGroups[g.id];
      if (curGroup !== undefined) {
        nextState = {
          ...nextState,
          board: {
            ...requireBoard(nextState),
            missionGroups: {
              ...requireBoard(nextState).missionGroups,
              [g.id]: { ...curGroup, completed: true },
            },
          },
        };
      }
      processed.add(g.id);
    }
  }
  const envGroups = Object.values(requireBoard(nextState).missionGroups)
    .filter(
      (g) =>
        sameMissionLocation(frame, g) &&
        (board.province ? !g.completed && !g.aborted : isMissionGroupActive(requireBoard(nextState), g)) &&
        !processed.has(g.id),
    )
    .sort(board.province ? byCreation : legacyGroupOrder);

  // Between outcomes, resolve queued shifts before evaluating another group.
  // The last outcome returns to the enclosing mission frame for the same check.
  for (const group of envGroups) {
    const interrupt = missionInterrupt(nextState);
    if (interrupt) return { state: interrupt.state, step: { kind: "push",
      parent: { ...extFrame, processedCleanupGroupIds: [...processed] } as ExtendedMissionCleanupFrame,
      child: interrupt.child } };
    const current = requireBoard(nextState).missionGroups[group.id];
    if (board.province && (!current || !isMissionGroupActive(requireBoard(nextState), current))) continue;
    const missionDef = missionForGroup(services.context, group);
    if (missionDef === undefined || env === undefined) {
      const curGroup = requireBoard(nextState).missionGroups[group.id];
      if (curGroup !== undefined) {
        nextState = {
          ...nextState,
          board: {
            ...requireBoard(nextState),
            missionGroups: {
              ...requireBoard(nextState).missionGroups,
              [group.id]: { ...curGroup, completed: true },
            },
          },
        };
      }
      processed.add(group.id);
      continue;
    }

    if (group.accumulatedLetters >= resolveEffectiveMissionMinLetters(missionDef, board, group.environId, services.context.campaign)) {
      const capped = Math.min(missionDef.maxLetters, group.accumulatedLetters);
      // RC2-P2-8: Hegemony `I` item.respond on deferred cleanup completion
      if (isHegemonyINegationEligible(nextState, frame.environId, group)) {
        const promptAlloc = allocateId(nextState, "prompt", "prm_clean_item_I");
        return {
          state: promptAlloc.state,
          step: {
            kind: "await",
            frame: {
              ...extFrame,
              processedCleanupGroupIds: [...processed],
              pendingCleanupGroupId: group.id,
              pendingCleanupLetters: capped,
              pendingChoiceKind: "hegemony_I",
            },
            decision: {
              mode: "single",
              prompt: {
                promptId: promptAlloc.id,
                role: "insurgent",
                kind: "item.respond",
                context: {
                  frameId: frame.frameId,
                  environId: frame.environId,
                  groupId: group.id,
                  missionCode: "I",
                  trigger: "on_opponent_mission_success",
                  triggerKey: "mission:hegemony_I",
                },
              },
            },
          },
        };
      }

      nextState = {
        ...nextState,
        board: {
          ...requireBoard(nextState),
          missionGroups: {
            ...requireBoard(nextState).missionGroups,
            [group.id]: { ...requireBoard(nextState).missionGroups[group.id]!, banked: true, completed: true },
          },
        },
      };
      const effects = missionDef.outcomesByLetterCount[String(capped)] ?? [];
      const exec = executeEffects(effects, nextState, {
        ruleContext: services.context,
        actorRole: group.role,
        actorKind: group.isCamp ? "camp" : "operative_group",
        environId: frame.environId,
        planetId: env.planetId,
        groupId: group.id,
        missionCode: group.missionCode,
        ...(group.memberIds[0] !== undefined ? { actorOperativeId: group.memberIds[0] } : {}),
        deferPlayerChoices: true,
      });
      nextState = exec.state;
      const hasDeferredPrompt = exec.sideEffects.some(
        (se) =>
          se.kind === "choose_option_prompt" ||
          se.kind === "reward_assign_prompt" ||
          se.kind === "choose_target_prompt",
      );
      const pendingSpawn = exec.pendingFrames.find(
        (f): f is RebellionSpawnFrame => f.kind === "rebellion_spawn",
      );
      if (hasDeferredPrompt || pendingSpawn !== undefined) {
        return dispatchCleanupEffectResult(exec, nextState, group, capped);
      }
      processed.add(group.id);
    } else {
      nextState = finalizeSummonSovereignOutcome(nextState, group.id);
      if (missionDef.onFailureEffects !== undefined && missionDef.onFailureEffects.length > 0) {
        // Unaborted failure roll (e.g. Assassination 0-A failure table)
        const exec = executeEffects(missionDef.onFailureEffects, nextState, {
          ruleContext: services.context,
          actorRole: group.role,
          actorKind: group.isCamp ? "camp" : "operative_group",
          environId: frame.environId,
          planetId: env.planetId,
          groupId: group.id,
          missionCode: group.missionCode,
          ...(group.memberIds[0] !== undefined ? { actorOperativeId: group.memberIds[0] } : {}),
          ...(board.province && { deferPlayerChoices: true }),
        });
        nextState = exec.state;
        if (board.province && (exec.pendingFrames.length || exec.remainingEffects !== undefined)) {
          const b = requireBoard(nextState);
          nextState = { ...nextState, board: { ...b, missionGroups: { ...b.missionGroups,
            [group.id]: { ...b.missionGroups[group.id]!, completed: true } } } };
          return dispatchCleanupEffectResult(exec, nextState, group, group.accumulatedLetters);
        }
      }
      // Mark unresolved group completed in cleanup so the phase driver advances past this environ
      const curGroup = requireBoard(nextState).missionGroups[group.id];
      if (curGroup !== undefined) {
        nextState = {
          ...nextState,
          board: {
            ...requireBoard(nextState),
            missionGroups: {
              ...requireBoard(nextState).missionGroups,
              [group.id]: { ...curGroup, completed: true },
            },
          },
        };
      }
      processed.add(group.id);
    }
  }

  if (board.province) {
    const b = requireBoard(nextState);
    const missionGroups = { ...b.missionGroups };
    for (const g of Object.values(missionGroups)) {
      if (!sameMissionLocation(frame, g) || !("abortShieldActive" in g)) continue;
      const { abortShieldActive: _shield, ...rest } = g;
      missionGroups[g.id] = rest;
    }
    nextState = { ...nextState, board: { ...b, missionGroups } };
  }

  // 2. Restore cards and perform ONE final Environ reshuffle
  if (nextState.actionDeck !== undefined && !(board.province && resolveVariants(services.context.ruleset.config).active["VAR-EO-04"])) {
    nextState = restoreAndReshuffleEnvironDeck(nextState);
  }

  // 3. Reset Environ missionPhaseFlags (including `usedFirstIgnoreEventTagsByGroup`)
  const curBoard = requireBoard(nextState);
  const curEnv = curBoard.environs[frame.environId];
  if (curEnv !== undefined && frame.location?.kind !== "orbit") {
    nextState = {
      ...nextState,
      board: {
        ...curBoard,
        environs: {
          ...curBoard.environs,
          [frame.environId]: {
            ...curEnv,
            missionPhaseFlags: {
              blockEnemySearch: false,
              blockCreatures: false,
              blockBonusDraws: false,
              extraBonusDraws: 0,
              usedFirstIgnoreEventTagsByGroup: {},
            },
          },
        },
      },
    };
  }

  return {
    state: nextState,
    step: {
      kind: "complete",
      result: {
        frameId: frame.frameId,
        kind: "mission_cleanup",
        status: "completed",
        payload: { environId: frame.environId, cardsRestored: true, finalReshuffleDone: true },
      },
    },
  };
};

type DiceCursor = ExtendedMissionCardFrame & { readonly diceCard: ActionCardDef; readonly bonusTargetId?: EntityId };
type ProvinceMissionFrame = MissionEnvironFrame & {
  readonly directOrbitalRescue?: boolean;
  readonly remainingBonusGroupIds?: readonly EntityId[];
  readonly diceCursor?: DiceCursor;
};

function missionMetadata(frame: MissionEnvironFrame, group?: MissionGroupState) {
  const location = group?.location ?? frame.location;
  const missionDefId = group?.missionDefId ?? frame.missionDefId;
  return { ...(location && { location }), ...(missionDefId && { missionDefId }),
    ...(frame.sovereignIds && { sovereignIds: frame.sovereignIds }) };
}

function releaseBonusDrawBatch(state: GameState, key: string) {
  return state.board?.province && !state.actionDeck ? state : releaseCards(state, key);
}

function rollMissionRow(state: GameState, context: RuleContext) {
  const { events, expandedDiceRows } = context.campaign;
  if (events.length !== 30 || expandedDiceRows?.length !== 6) throw new RangeError("Expected 30 cards and six additional rows.");
  const route = { legacyStream: "dice", v3Domain: "action_deck" } as const;
  const first = nextIntRouted(state.rng, 1, 6, route);
  const second = nextIntRouted(first.next, 1, 6, route);
  const index = (first.value - 1) * 6 + second.value - 1;
  const card = events[index] ?? { ...expandedDiceRows[index - 30]!, id: "row_" + (60 + second.value) };
  return { state: { ...state, rng: second.next }, card };
}

// Keep the cursor inside the parent so a suspended dice roll never enters a deck zone.
function resumeDiceRow(state: GameState, frame: ProvinceMissionFrame,
  services: Parameters<FrameHandler>[2], input: Parameters<FrameHandler>[3]): ReturnType<FrameHandler> {
  const { diceCursor, ...parent } = frame;
  const result = handleMissionCardFrame(state, diceCursor!, services, input);
  const { step } = result;
  const save = (cursor: ResolutionFrame): ProvinceMissionFrame => ({ ...parent, diceCursor: cursor as DiceCursor });
  switch (step.kind) {
    case "complete": return handleMissionEnvironFrame(result.state, parent, services, { kind: "child_complete", result: step.result });
    case "push": return { state: result.state, step: { ...step, parent: save(step.parent) } };
    case "await": return { state: result.state, step: { ...step, frame: save(step.frame) } };
    case "continue": return { state: result.state, step: { ...step, frame: save(step.frame) } };
    default: return result;
  }
}

function resolveEventSquad(state: GameState, context: RuleContext, environId: EnvironId, role: Role) {
  const board = requireBoard(state);
  const config = context.ruleset.config;
  const candidates = getUnitsInEnviron(board, environId, role).flatMap(u => {
    const template = context.campaign.units.find(t => t.id === u.templateId);
    if (!template) return [];
    const t = resolveEffectiveUnitTemplate(template, "province");
    return [{ unitId: u.id, creationOrdinal: u.creationOrdinal ?? 0, status: u.status,
      environCombat: t.environCombat, spaceCombat: t.spaceCombat, ...(t.unitClass && { unitClass: t.unitClass }) }];
  });
  const selection = { source: "random_event", candidates, ...(config.tableOverrides && { tableOverrides: config.tableOverrides }) } as const;
  const variants = resolveVariants(config);
  const profile = resolveUnitDependentSquadProfile(selection, variants);
  if (profile.skipped || profile.mode !== "unit_dependent") return { state, profile };
  const roll = nextIntRouted(state.rng, 0, profile.eligibleGeneratorIds.length - 1, { legacyStream: "dice", v3Domain: "combat" });
  return { state: { ...state, rng: roll.next },
    profile: resolveUnitDependentSquadProfile({ ...selection, randomIndex: roll.value }, variants) };
}

function resolveOrbitalBatch(state: GameState, frame: BonusDrawBatchFrame, context: RuleContext,
  group: MissionGroupState): ReturnType<FrameHandler> {
  const location = frame.location;
  if (location?.kind !== "orbit" || group.missionCode !== "J")
    return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
  if (group.aborted || group.completed) return { state: releaseBonusDrawBatch(state, frame.frameId),
    step: { kind: "complete", result: { kind: frame.kind, frameId: frame.frameId, status: "completed", payload: { groupId: group.id } } } };
  const cards = frame.reservedCardIds.map(id => findActionCardDef(context, id));
  const count = (frame as BonusDrawBatchFrame & { diceCount?: number }).diceCount ?? 0;
  for (let i = 0; i < count; i++) {
    const row = rollMissionRow(state, context);
    state = row.state;
    cards.push(row.card);
  }
  const matched = cards.some(card => card && [card.urban, card.special, card.wild].some(s => s.letters.includes("J")));
  const board = requireBoard(state);
  const operatives = { ...board.operatives };
  const transports = { ...board.transports };
  const pilot = group.memberIds.map(id => operatives[id]).find(o =>
    o?.transportId && transports[o.transportId]?.ownerOperativeId === o.id);
  const transport = pilot?.transportId && transports[pilot.transportId];
  const prisoner = Object.values(operatives).filter(o => o.lane === "prisoner" && o.role === group.role &&
    o.environId === null && o.planetId === location.planetId && (!group.targetOperativeId || group.targetOperativeId === o.id))
    .sort(byCreation)[0];
  let mishapDie: number | null = null;
  if (!group.aborted && !group.completed && prisoner && transport) {
    if (matched) {
      operatives[prisoner.id] = { ...prisoner, lane: "mission_stack", guardedById: null,
        transportId: null, environId: null, planetId: location.planetId };
    } else {
      const die = nextIntRouted(state.rng, 1, 6, { legacyStream: "dice", v3Domain: "combat" });
      state = { ...state, rng: die.next };
      mishapDie = die.value;
      if (die.value === 4) transports[transport.id] = { ...transport, damaged: true };
      if (die.value >= 5 || (die.value === 4 && transport.damaged)) {
        transports[transport.id] = { ...transport, zone: "removed", planetId: null, ownerOperativeId: null };
        for (const id of group.memberIds) {
          const op = operatives[id];
          if (op) operatives[id] = { ...op, transportId: null, planetId: die.value === 6 ? null : location.planetId };
        }
      }
    }
    const province = (board as ProvinceBoard).province;
    const planet = province.planets?.[location.planetId];
    const nextProvince = planet ? { ...province, planets: { ...province.planets,
      [location.planetId]: { ...planet, orbitalRescueUsedThisPhase: true } } } : province;
    state = { ...state, board: { ...board, operatives, transports, province: nextProvince,
      missionGroups: { ...board.missionGroups,
      [group.id]: { ...group, completed: true, banked: matched, accumulatedLetters: Number(matched) } } } };
    if (mishapDie === 5 || mishapDie === 6) {
      const outcome: Effect = mishapDie === 5
        ? { kind: "capture_mission_group", requireEnemyPresenceInEnviron: false }
        : { kind: "kill_operatives", scope: "mission_group", count: "all", chooser: "phasing" };
      state = executeEffects([outcome], state, { ruleContext: context, actorRole: group.role,
        groupId: group.id, planetId: location.planetId, missionCode: "J" }).state;
      if (mishapDie === 5) {
        const b = requireBoard(state);
        const captured = { ...b.operatives };
        for (const id of group.memberIds) if (captured[id]?.lane === "prisoner")
          captured[id] = { ...captured[id], guardedById: prisoner.guardedById };
        state = { ...state, board: { ...b, operatives: captured } };
      }
    }
    state = appendDomainEvent(state, "mission.orbital_rescue", group.role, group.role,
      { groupId: group.id, planetId: location.planetId, matched, mishapDie }).state;
  }
  return { state: releaseBonusDrawBatch(state, frame.frameId), step: { kind: "complete",
    result: { kind: frame.kind, frameId: frame.frameId, status: "completed", payload: { groupId: group.id } } } };
}

function legacyGroupOrder(a: MissionGroupState, b: MissionGroupState) {
  return compareOrdinal(a.id, b.id);
}

function sameMissionLocation(frame: MissionCleanupFrame, group: MissionGroupState) {
  if (frame.location?.kind === "orbit") return group.location?.kind === "orbit" && group.location.planetId === frame.location.planetId;
  return group.location?.kind !== "orbit" && group.environId === frame.environId;
}

function validMissionTarget(state: GameState, payload: Readonly<Record<string, unknown>>) {
  const window = state.activeDecisionWindow;
  return window?.mode !== "single" || window.prompt.kind !== "missions.chooseTarget" ||
    validateProvinceMissionTarget(window.prompt.context, payload);
}

/** Validate each target payload against its own frozen prompt, including quota attribution. */
export function validateProvinceMissionTarget(ctx: Readonly<Record<string, unknown>>, payload: Readonly<Record<string, unknown>>) {
  const eligible = ctx["eligibleTargetIds"];
  if (!Array.isArray(eligible)) return false;
  const fields = Object.keys(payload).length;
  const target = payload["targetId"];
  if (ctx["targetKind"] === "domino_targets") {
    if (fields === 1 && payload["pass"] === true) return ctx["canPass"] === true;
    const quotas = ctx["colonyQuotasByPopulation"] as Record<string, number> | undefined;
    const sub = payload["homeworldSubstitution"] as Record<string, unknown> | undefined;
    if (sub && fields === 1) {
      const pops = ctx["homeworldSubstitutionEligiblePopIds"];
      const pop = sub["populationId"];
      return typeof pop === "string" && Array.isArray(pops) && pops.includes(pop) &&
        (quotas?.[pop] ?? 0) > 0 && typeof sub["homeworldPlanetId"] === "string";
    }
    if (fields !== 2 || !eligible.includes(target)) return false;
    const source = payload["quotaSource"];
    if (source === "system") return Number(ctx["systemTargetsRemaining"]) > 0;
    const pop = (source as { populationId?: unknown } | undefined)?.populationId;
    return typeof pop === "string" && (quotas?.[pop] ?? 0) > 0;
  }
  if (fields !== 1) return false;
  if (ctx["targetKind"] === "sovereign_assassination") return typeof target === "string" && eligible.includes(target);
  const ids = payload[ctx["targetKind"] === "unit" ? "unitIds" : "operativeIds"];
  const options = ctx["subvertOptions"];
  if (!Array.isArray(ids)) return options === undefined && ctx["requiredCount"] === 1 && eligible.includes(target);
  if (!ids.length || new Set(ids).size !== ids.length || ids.some(id => !eligible.includes(id))) return false;
  if (Array.isArray(options)) return options.some(o => o.count === ids.length && ids.every(id => o.unitIds.includes(id)));
  return ids.length === ctx["requiredCount"];
}

function missionTargetFields(prompt: Extract<EffectSideEffect, { kind: "choose_target_prompt" }>,
  stage: ResolutionFrame["kind"], province: boolean) {
  if (!province) return { targetKind: prompt.targetKind };
  if ("provinceTargetKind" in prompt && prompt.provinceTargetKind === "sovereign_assassination")
    return { targetKind: prompt.provinceTargetKind, canPass: false, continuationStage: stage };
  return { targetKind: prompt.targetKind, continuationStage: stage,
    ...("targetEffect" in prompt && { targetEffect: prompt.targetEffect }) };
}

function expandedEvent(event: ActionEventDef) {
  return ["no_abort_mission", "gain_ally", "find_possession"].find(tag => event.tags.includes(tag) || event.id === tag);
}

type DiceBatch = BonusDrawBatchFrame & {
  readonly diceCount?: number;
  readonly diceLetters?: number;
  readonly diceCursor?: DiceCursor;
  readonly seenEventIds?: readonly EntityId[];
  readonly resolvedConflictGroups?: readonly string[];
};

function resumeBonusEvent(state: GameState, batch: DiceBatch, services: Parameters<FrameHandler>[2],
  input: Parameters<FrameHandler>[3]): ReturnType<FrameHandler> {
  const { diceCursor, ...parent } = batch;
  const result = handleMissionCardFrame(state, diceCursor!, services, input);
  const { step } = result;
  const save = (cursor: ResolutionFrame): DiceBatch => ({ ...parent, diceCursor: cursor as DiceCursor });
  switch (step.kind) {
    case "complete": {
      const seen = step.result.payload["seenEventId"];
      const conflict = step.result.payload["conflictGroup"];
      const next: DiceBatch = { ...parent,
        ...(typeof seen === "string" && { seenEventIds: [...(batch.seenEventIds ?? []), seen] }),
        ...(typeof conflict === "string" && { resolvedConflictGroups: [...(batch.resolvedConflictGroups ?? []), conflict] }) };
      return { state: result.state, step: { kind: "continue", frame: next } };
    }
    case "push": return { state: result.state, step: { ...step, parent: save(step.parent) } };
    case "await": return { state: result.state, step: { ...step, frame: save(step.frame) } };
    case "continue": return { state: result.state, step: { ...step, frame: save(step.frame) } };
    default: return result;
  }
}
