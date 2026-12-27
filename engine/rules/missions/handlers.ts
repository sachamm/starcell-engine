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
  ResolutionFrame,
  SearchFrame,
} from "../../core/frames.js";
import type { ActualController, CreatureId, EntityId, EnvironId, LoyaltyLevel, MissionCode, OperativeId, PossessionId, Role, UnitId } from "../../core/ids.js";
import { nextInt } from "../../core/rng.js";
import type { GameState, MissionGroupState } from "../../core/state.js";
import type { FrameHandler, RuleContext } from "../contracts.js";
import { evaluateCondition } from "../effects/conditions.js";
import {
  allocateId,
  appendDomainEvent,
  findCreatureDef,
  findEnvironDef,
  findMissionDef,
  getActualController,
  getOperativesInEnviron,
  getUnitsInEnviron,
  hasSurvivingMissionGroupMember,
  isMissionGroupActive,
  pruneMissionGroupsToActiveMembers,
  requireBoard,
} from "../effects/helpers.js";
import { executeEffects } from "../effects/interpreter.js";
import type { EffectSideEffect } from "../effects/types.js";
import { allowsSameCardRebellion } from "../policies/index.js";
import { expireRevealGrants } from "../politics/state-helpers.js";
import { activatePossessionMode, canActivatePossessionMode } from "../possessions/activation.js";
import { oppositeRole } from "../queries/tables.js";
import {
  discardResolvingCard,
  drawActionCard,
  releaseBonusDrawBatch,
  reserveBonusDrawBatch,
  restoreAndReshuffleEnvironDeck,
} from "./deck.js";
import { buildMissionProfile } from "./profiles.js";

type ExtendedMissionCardFrame = MissionCardFrame & {
  readonly eventFired?: boolean;
  readonly drawnPlanetLoyalty?: LoyaltyLevel;
  readonly pendingEventTargetGroupId?: EntityId | null;
  readonly pendingRewardPossessionId?: PossessionId;
  readonly pendingRewardGroupId?: EntityId;
  readonly pendingTargetStage?: "event" | "letter";
  readonly pendingTargetGroupId?: EntityId;
  readonly pendingTargetLetters?: number;
  readonly pendingTargetRevealScopeId?: EntityId | undefined;
  readonly pendingOptionStage?: "event" | "letter";
  readonly pendingOptionGroupId?: EntityId;
  readonly pendingOptionLetters?: number;
  readonly pendingRemainingEffects?: readonly Effect[] | undefined;
  readonly pendingBoundBaseController?: ActualController | undefined;
};

type ExtendedMissionGroupResolutionFrame = MissionGroupResolutionFrame & {
  readonly hegemonyIRespondDone?: boolean;
  readonly pendingChoiceKind?: "option" | "target" | "reward";
  readonly pendingRewardPossessionId?: PossessionId;
  readonly pendingTargetRevealScopeId?: EntityId | undefined;
  readonly pendingRemainingEffects?: readonly Effect[] | undefined;
  readonly pendingBoundBaseController?: ActualController | undefined;
};

type ExtendedBonusDrawBatchFrame = BonusDrawBatchFrame & {
  readonly hegemonyIRespondDone?: boolean;
  readonly pendingChoiceKind?: "option" | "target" | "reward";
  readonly pendingRewardPossessionId?: PossessionId;
  readonly pendingLetters?: number;
  readonly pendingTargetRevealScopeId?: EntityId | undefined;
  readonly pendingRemainingEffects?: readonly Effect[] | undefined;
  readonly pendingBoundBaseController?: ActualController | undefined;
};

type ExtendedMissionCleanupFrame = MissionCleanupFrame & {
  readonly processedCleanupGroupIds?: readonly EntityId[];
  readonly pendingCleanupGroupId?: EntityId;
  readonly pendingCleanupLetters?: number;
  readonly pendingChoiceKind?: "hegemony_I" | "option" | "target" | "reward";
  readonly pendingRewardPossessionId?: PossessionId;
  readonly pendingTargetRevealScopeId?: EntityId | undefined;
  readonly pendingRemainingEffects?: readonly Effect[] | undefined;
  readonly pendingBoundBaseController?: ActualController | undefined;
};

function expireTemporaryTargetReveal(
  state: GameState,
  scopeId: EntityId | undefined,
  context: RuleContext,
): GameState {
  if (scopeId === undefined) return state;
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
    .filter((g) => g.environId === environId && g.role === role && isMissionGroupActive(board, g))
    .sort((a, b) => compareOrdinal(a.id, b.id));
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

function isPublicItemRespondEligibleForEvent(
  state: GameState,
  eventDef: ActionEventDef,
  environId: EnvironId,
  phasingRole: Role,
): boolean {
  if (phasingRole !== "insurgent") return false;
  const triggerTags = ["creature", "abort_diplomacy"];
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
  const state = pruneMissionGroupsToActiveMembers(rawState);
  const board = requireBoard(state);
  const env = board.environs[frame.environId];
  const envDef = findEnvironDef(services.context.campaign, frame.environId);
  if (env === undefined || envDef === undefined) {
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
    if (input.result.kind === "mission_cleanup") {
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
      const remaining = frame.remainingGroupIds.filter((id) => id !== completedGroupId);
      const nextFrame: MissionEnvironFrame = {
        ...frame,
        remainingGroupIds: remaining,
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
    const drawn = drawActionCard(state);
    if (drawn.cardId === null) {
      return {
        state: drawn.state,
        step: { kind: "continue", frame: { ...frame, stopReason: "completed_limit" } },
      };
    }
    const cardAlloc = allocateId(drawn.state, "frame", "mission_card");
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

  // Handle `missions.bonusOrder` response
  if (input.kind === "action" && input.action.kind === "missions.bonusOrder") {
    const orderedIds = (input.action.payload["groupIds"] as readonly EntityId[] | undefined) ?? frame.remainingGroupIds;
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
        missionCode: group.missionCode,
        role: group.role,
        memberIds: group.memberIds,
        isCamp: group.isCamp,
        declaredItemIds: group.declaredPossessionIds,
      },
      services.context,
    );
    let nextState = state;
    for (const posId of group.declaredPossessionIds) {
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
    const reserved = reserveBonusDrawBatch(batchAlloc.state, batchAlloc.id, profile.bonusDraws);
    const batchFrame: BonusDrawBatchFrame = {
      kind: "bonus_draw_batch",
      frameId: batchAlloc.id,
      environId: frame.environId,
      groupId: nextGroupId,
      reservedCardIds: reserved.reservedCardIds,
      resolvedLetters: 0,
      failureEffectStatus: "pending",
    };
    return {
      state: reserved.state,
      step: {
        kind: "push",
        parent: { ...frame, remainingGroupIds: orderedIds },
        child: batchFrame,
      },
    };
  }

  // Default progression ("enter"):
  // If C2 is still open, prompt `missions.drawOrStop` (or auto-draw card 1)
  const activeGroups = getActiveGroupsInEnviron(state, frame.environId, frame.phasingRole);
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
  const bonusCandidates = activeGroups.filter((g) => !g.isCamp && frame.remainingGroupIds.includes(g.id));
  if (
    frame.bonusEligible &&
    frame.stopReason !== "stopped_early" &&
    !env.missionPhaseFlags.blockBonusDraws &&
    bonusCandidates.length > 0
  ) {
    // Default order: unlockers D/C before R
    const defaultOrder = [...bonusCandidates]
      .sort((a, b) => {
        const aUnlocker = a.missionCode === "D" || a.missionCode === "C" ? 0 : 1;
        const bUnlocker = b.missionCode === "D" || b.missionCode === "C" ? 0 : 1;
        if (aUnlocker !== bUnlocker) return aUnlocker - bUnlocker;
        return compareOrdinal(a.id, b.id);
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
      step: { kind: "await", frame, decision: { mode: "single", prompt } },
    };
  }

  // Otherwise route to shared MissionCleanupFrame
  const cleanupAlloc = allocateId(state, "frame", "mission_cleanup");
  const cleanupFrame: MissionCleanupFrame = {
    kind: "mission_cleanup",
    frameId: cleanupAlloc.id,
    environId: frame.environId,
    deferredCompletionGroupIds: activeGroups.map((g) => g.id),
    outstandingFailureRollGroupIds: [],
    cardsRestored: false,
    finalReshuffleDone: false,
  };
  return {
    state: cleanupAlloc.state,
    step: { kind: "push", parent: frame, child: cleanupFrame },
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
  const state = pruneMissionGroupsToActiveMembers(rawState);
  const extFrame = frame as ExtendedMissionCardFrame;
  const board = requireBoard(state);
  const env = board.environs[frame.environId];
  const envDef = findEnvironDef(services.context.campaign, frame.environId);
  const cardDef = findActionCardDef(services.context, frame.cardId);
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
  const eventDef = section.event;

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

  // Handle `event.chooseOption` (R2-P1-9: events like locals_raid_enemy; RC2-P1-1: mission outcomes like 2-letter Sabotage S!)
  if (input.kind === "action" && input.action.kind === "event.chooseOption") {
    const chosenOptionId = input.action.payload["optionId"] as string | undefined;
    if (extFrame.pendingOptionStage === "letter") {
      const groupId = extFrame.pendingOptionGroupId;
      const group = groupId !== undefined ? board.missionGroups[groupId] : undefined;
      const letters = extFrame.pendingOptionLetters ?? 1;
      let nextState = state;
      if (group !== undefined) {
        const missionDef = findMissionDef(services.context.campaign, group.missionCode, group.role);
        if (missionDef !== undefined) {
          const outcomeEffects =
            extFrame.pendingRemainingEffects ??
            missionDef.outcomesByLetterCount[String(letters)] ??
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
            ...(chosenOptionId !== undefined ? { choices: { chosenOptionId } } : {}),
          });
          nextState = exec.state;
          const targetPrompt = exec.sideEffects.find((se) => se.kind === "choose_target_prompt");
          if (targetPrompt !== undefined && targetPrompt.kind === "choose_target_prompt") {
            const promptAlloc = allocateId(nextState, "prompt", "prm_mis_target");
            const prompt: DecisionPrompt = {
              promptId: promptAlloc.id,
              role: targetPrompt.chooserRole,
              kind: "missions.chooseTarget",
              context: {
                frameId: frame.frameId,
                environId: frame.environId,
                groupId: group.id,
                targetKind: targetPrompt.targetKind,
                eligibleTargetIds: targetPrompt.eligibleTargetIds,
              },
            };
            return {
              state: promptAlloc.state,
              step: {
                kind: "await",
                frame: {
                  ...extFrame,
                  pendingTargetStage: "letter",
                  pendingTargetGroupId: group.id,
                  pendingTargetLetters: letters,
                  pendingRemainingEffects: exec.remainingEffects,
                  pendingBoundBaseController: exec.boundBaseController,
                  pendingTargetRevealScopeId: targetPrompt.revealScopeId,
                  chosenOptionId: undefined,
                },
                decision: { mode: "single", prompt },
              },
            };
          }
          const optPrompt = exec.sideEffects.find((se) => se.kind === "choose_option_prompt");
          if (optPrompt !== undefined && optPrompt.kind === "choose_option_prompt") {
            const promptAlloc = allocateId(nextState, "prompt", "prm_mis_opt");
            const prompt: DecisionPrompt = {
              promptId: promptAlloc.id,
              role: optPrompt.chooserRole,
              kind: "event.chooseOption",
              context: {
                frameId: frame.frameId,
                environId: frame.environId,
                groupId: group.id,
                options: optPrompt.options,
              },
            };
            return {
              state: promptAlloc.state,
              step: {
                kind: "await",
                frame: {
                  ...extFrame,
                  pendingOptionStage: "letter",
                  pendingOptionGroupId: group.id,
                  pendingOptionLetters: letters,
                  pendingRemainingEffects: exec.remainingEffects,
                  pendingBoundBaseController: exec.boundBaseController,
                  pendingTargetRevealScopeId: undefined,
                  chosenOptionId: undefined,
                },
                decision: { mode: "single", prompt },
              },
            };
          }
          const rewardPrompt = exec.sideEffects.find((se) => se.kind === "reward_assign_prompt");
          if (rewardPrompt !== undefined && rewardPrompt.kind === "reward_assign_prompt") {
            const promptAlloc = allocateId(nextState, "prompt", "prm_reward_assign");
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
                  pendingRewardPossessionId: rewardPrompt.possessionId,
                  pendingRewardGroupId: group.id,
                  pendingRemainingEffects: exec.remainingEffects,
                  pendingBoundBaseController: exec.boundBaseController,
                  pendingTargetRevealScopeId: undefined,
                  chosenOptionId: undefined,
                },
                decision: { mode: "single", prompt },
              },
            };
          }
          const spawnFrame = exec.pendingFrames.find((f) => f.kind === "rebellion_spawn");
          if (spawnFrame !== undefined) {
            return {
              state: nextState,
              step: {
                kind: "push",
                parent: {
                  ...extFrame,
                  pendingRemainingEffects: undefined,
                  pendingBoundBaseController: undefined,
                  pendingTargetRevealScopeId: undefined,
                  chosenOptionId: undefined,
                  letterCursor: frame.letterCursor + 1,
                },
                child: spawnFrame,
              },
            };
          }
        }
      }
      return {
        state: nextState,
        step: {
          kind: "continue",
          frame: {
            ...extFrame,
            pendingRemainingEffects: undefined,
            pendingBoundBaseController: undefined,
            pendingTargetRevealScopeId: undefined,
            chosenOptionId: undefined,
            letterCursor: frame.letterCursor + 1,
          },
        },
      };
    }

    const targetGroupId = extFrame.pendingEventTargetGroupId ?? undefined;
    const targetGroup = targetGroupId !== undefined ? board.missionGroups[targetGroupId] : undefined;
    const evalCtx = {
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
      ...(chosenOptionId !== undefined ? { choices: { chosenOptionId } } : {}),
    };
    const res = executeEffects(extFrame.pendingRemainingEffects ?? eventDef.effects, state, evalCtx);
    const chooseOptNext = res.sideEffects.find((se) => se.kind === "choose_option_prompt");
    if (chooseOptNext !== undefined && chooseOptNext.kind === "choose_option_prompt") {
      const promptAlloc = allocateId(res.state, "prompt", "prm_event_opt");
      const prompt: DecisionPrompt = {
        promptId: promptAlloc.id,
        role: chooseOptNext.chooserRole,
        kind: "event.chooseOption",
        context: {
          frameId: frame.frameId,
          environId: frame.environId,
          eventId: eventDef.id,
          options: chooseOptNext.options,
        },
      };
      return {
        state: promptAlloc.state,
        step: {
          kind: "await",
          frame: {
            ...extFrame,
            pendingOptionStage: "event",
            pendingEventTargetGroupId: targetGroup?.id ?? null,
            pendingRemainingEffects: res.remainingEffects,
            pendingBoundBaseController: res.boundBaseController,
            pendingTargetRevealScopeId: undefined,
            chosenOptionId: undefined,
          },
          decision: { mode: "single", prompt },
        },
      };
    }
    const rewardNext = res.sideEffects.find((se) => se.kind === "reward_assign_prompt");
    if (rewardNext !== undefined && rewardNext.kind === "reward_assign_prompt") {
      const promptAlloc = allocateId(res.state, "prompt", "prm_reward_assign");
      const prompt: DecisionPrompt = {
        promptId: promptAlloc.id,
        role: rewardNext.chooserRole,
        kind: "reward.assign",
        context: {
          frameId: frame.frameId,
          environId: frame.environId,
          possessionId: rewardNext.possessionId,
          eligibleOperativeIds: rewardNext.eligibleOperativeIds,
        },
      };
      return {
        state: promptAlloc.state,
        step: {
          kind: "await",
          frame: {
            ...extFrame,
            pendingRewardPossessionId: rewardNext.possessionId,
            pendingRemainingEffects: res.remainingEffects,
            pendingBoundBaseController: res.boundBaseController,
            pendingTargetRevealScopeId: undefined,
            chosenOptionId: undefined,
          },
          decision: { mode: "single", prompt },
        },
      };
    }
    const chooseTarget = res.sideEffects.find((se) => se.kind === "choose_target_prompt");
    if (chooseTarget !== undefined && chooseTarget.kind === "choose_target_prompt") {
      const promptAlloc = allocateId(res.state, "prompt", "prm_evt_target");
      const prompt: DecisionPrompt = {
        promptId: promptAlloc.id,
        role: chooseTarget.chooserRole,
        kind: "missions.chooseTarget",
        context: {
          frameId: frame.frameId,
          environId: frame.environId,
          targetKind: chooseTarget.targetKind,
          eligibleTargetIds: chooseTarget.eligibleTargetIds,
        },
      };
      return {
        state: promptAlloc.state,
        step: {
          kind: "await",
          frame: {
            ...extFrame,
            pendingTargetStage: "event",
            pendingRemainingEffects: res.remainingEffects,
            pendingBoundBaseController: res.boundBaseController,
            pendingTargetRevealScopeId: chooseTarget.revealScopeId,
            chosenOptionId: undefined,
          },
          decision: { mode: "single", prompt },
        },
      };
    }
    return {
      state: res.state,
      step: {
        kind: "continue",
        frame: {
          ...extFrame,
          pendingRemainingEffects: undefined,
          pendingBoundBaseController: undefined,
          pendingTargetRevealScopeId: undefined,
          chosenOptionId: undefined,
          eventCursor: 1,
          eventFired: true,
        },
      },
    };
  }

  // Handle `reward.assign` (R2-P1-9: multi-operative Mission P possession recipient choice)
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
    return {
      state: nextState,
      step: {
        kind: "continue",
        frame: {
          ...extFrame,
          letterCursor: frame.letterCursor + 1,
        },
      },
    };
  }

  // Handle `missions.chooseTarget` (R2-P1-9: non-random target selection for mission outcomes/events)
  if (input.kind === "action" && input.action.kind === "missions.chooseTarget") {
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
        choices,
      });
      const afterExpire = expireTemporaryTargetReveal(
        res.state,
        extFrame.pendingTargetRevealScopeId,
        services.context,
      );
      const nextOpt = res.sideEffects.find((se) => se.kind === "choose_option_prompt");
      if (nextOpt !== undefined && nextOpt.kind === "choose_option_prompt") {
        const promptAlloc = allocateId(afterExpire, "prompt", "prm_event_opt");
        return {
          state: promptAlloc.state,
          step: {
            kind: "await",
            frame: {
              ...extFrame,
              pendingOptionStage: "event",
              pendingRemainingEffects: res.remainingEffects,
              pendingBoundBaseController: res.boundBaseController,
              pendingTargetRevealScopeId: undefined,
              chosenOptionId: undefined,
            },
            decision: {
              mode: "single",
              prompt: {
                promptId: promptAlloc.id,
                role: nextOpt.chooserRole,
                kind: "event.chooseOption",
                context: {
                  frameId: frame.frameId,
                  environId: frame.environId,
                  eventId: eventDef.id,
                  options: nextOpt.options,
                },
              },
            },
          },
        };
      }
      const nextReward = res.sideEffects.find((se) => se.kind === "reward_assign_prompt");
      if (nextReward !== undefined && nextReward.kind === "reward_assign_prompt") {
        const promptAlloc = allocateId(afterExpire, "prompt", "prm_reward_assign");
        return {
          state: promptAlloc.state,
          step: {
            kind: "await",
            frame: {
              ...extFrame,
              pendingRewardPossessionId: nextReward.possessionId,
              pendingRemainingEffects: res.remainingEffects,
              pendingBoundBaseController: res.boundBaseController,
              pendingTargetRevealScopeId: undefined,
              chosenOptionId: undefined,
            },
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
      const nextTarget = res.sideEffects.find((se) => se.kind === "choose_target_prompt");
      if (nextTarget !== undefined && nextTarget.kind === "choose_target_prompt") {
        const promptAlloc = allocateId(afterExpire, "prompt", "prm_evt_target");
        return {
          state: promptAlloc.state,
          step: {
            kind: "await",
            frame: {
              ...extFrame,
              pendingTargetStage: "event",
              pendingRemainingEffects: res.remainingEffects,
              pendingBoundBaseController: res.boundBaseController,
              pendingTargetRevealScopeId: nextTarget.revealScopeId,
              chosenOptionId: undefined,
            },
            decision: {
              mode: "single",
              prompt: {
                promptId: promptAlloc.id,
                role: nextTarget.chooserRole,
                kind: "missions.chooseTarget",
                context: {
                  frameId: frame.frameId,
                  environId: frame.environId,
                  targetKind: nextTarget.targetKind,
                  eligibleTargetIds: nextTarget.eligibleTargetIds,
                },
              },
            },
          },
        };
      }
      return {
        state: afterExpire,
        step: {
          kind: "continue",
          frame: {
            ...extFrame,
            chosenOptionId: undefined,
            pendingTargetRevealScopeId: undefined,
            pendingRemainingEffects: undefined,
            pendingBoundBaseController: undefined,
            eventCursor: 1,
            eventFired: true,
          },
        },
      };
    }

    const groupId = extFrame.pendingTargetGroupId;
    const group = groupId !== undefined ? board.missionGroups[groupId] : undefined;
    const letters = extFrame.pendingTargetLetters ?? 1;
    let nextState = state;
    if (group !== undefined) {
      const missionDef = findMissionDef(services.context.campaign, group.missionCode, group.role);
      if (missionDef !== undefined) {
        const outcomeEffects =
          extFrame.pendingRemainingEffects ??
          missionDef.outcomesByLetterCount[String(letters)] ??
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
          choices,
        });
        nextState = expireTemporaryTargetReveal(
          exec.state,
          extFrame.pendingTargetRevealScopeId,
          services.context,
        );
        const nextOpt = exec.sideEffects.find((se) => se.kind === "choose_option_prompt");
        if (nextOpt !== undefined && nextOpt.kind === "choose_option_prompt") {
          const promptAlloc = allocateId(nextState, "prompt", "prm_mis_opt");
          return {
            state: promptAlloc.state,
            step: {
              kind: "await",
              frame: {
                ...extFrame,
                pendingOptionStage: "letter",
                pendingOptionGroupId: group.id,
                pendingOptionLetters: letters,
                pendingRemainingEffects: exec.remainingEffects,
                pendingBoundBaseController: exec.boundBaseController,
                pendingTargetRevealScopeId: undefined,
                chosenOptionId: undefined,
              },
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
          const promptAlloc = allocateId(nextState, "prompt", "prm_reward_assign");
          return {
            state: promptAlloc.state,
            step: {
              kind: "await",
              frame: {
                ...extFrame,
                pendingRewardPossessionId: nextReward.possessionId,
                pendingRewardGroupId: group.id,
                pendingRemainingEffects: exec.remainingEffects,
                pendingBoundBaseController: exec.boundBaseController,
                pendingTargetRevealScopeId: undefined,
                chosenOptionId: undefined,
              },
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
          const promptAlloc = allocateId(nextState, "prompt", "prm_mis_target");
          return {
            state: promptAlloc.state,
            step: {
              kind: "await",
              frame: {
                ...extFrame,
                pendingTargetStage: "letter",
                pendingTargetGroupId: group.id,
                pendingTargetLetters: letters,
                pendingRemainingEffects: exec.remainingEffects,
                pendingBoundBaseController: exec.boundBaseController,
                pendingTargetRevealScopeId: nextTarget.revealScopeId,
                chosenOptionId: undefined,
              },
              decision: {
                mode: "single",
                prompt: {
                  promptId: promptAlloc.id,
                  role: nextTarget.chooserRole,
                  kind: "missions.chooseTarget",
                  context: {
                    frameId: frame.frameId,
                    environId: frame.environId,
                    groupId: group.id,
                    targetKind: nextTarget.targetKind,
                    eligibleTargetIds: nextTarget.eligibleTargetIds,
                  },
                },
              },
            },
          };
        }
        const spawnFrame = exec.pendingFrames.find((f) => f.kind === "rebellion_spawn");
        if (spawnFrame !== undefined) {
          return {
            state: nextState,
            step: {
              kind: "push",
              parent: {
                ...extFrame,
                chosenOptionId: undefined,
                pendingTargetRevealScopeId: undefined,
                pendingRemainingEffects: undefined,
                pendingBoundBaseController: undefined,
                letterCursor: frame.letterCursor + 1,
              },
              child: spawnFrame,
            },
          };
        }
      }
    } else {
      nextState = expireTemporaryTargetReveal(
        nextState,
        extFrame.pendingTargetRevealScopeId,
        services.context,
      );
    }
    return {
      state: nextState,
      step: {
        kind: "continue",
        frame: {
          ...extFrame,
          chosenOptionId: undefined,
          pendingTargetRevealScopeId: undefined,
          pendingRemainingEffects: undefined,
          pendingBoundBaseController: undefined,
          letterCursor: frame.letterCursor + 1,
        },
      },
    };
  }

  // Handle `event.chooseForce` for RUL-12 auto-found (operatives vs squad)
  if (input.kind === "action" && input.action.kind === "event.chooseForce") {
    const chosenForce = (input.action.payload["force"] as "squad" | "operatives" | undefined) ?? "squad";
    const targetGroupId = frame.processedTargetIds[frame.processedTargetIds.length - 1];
    const targetGroup = targetGroupId !== undefined ? board.missionGroups[targetGroupId] : undefined;
    const combatAlloc = allocateId(state, "frame", "opcombat");
    const defenderIds = targetGroup !== undefined ? [...targetGroup.memberIds] : [];
    const combatFrame: OperativeCombatFrame = {
      kind: "operative_combat",
      frameId: combatAlloc.id,
      source: chosenForce,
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
    return {
      state: combatAlloc.state,
      step: {
        kind: "push",
        parent: { ...extFrame, eventCursor: 1, eventFired: true },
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
      if (eventDef.targetScope === "random_mission_group") {
        const draw = nextInt(nextState.rng, 0, operativeGroups.length - 1, "dice");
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
      };

      const condPassed =
        eventDef.when === undefined || evaluateCondition(eventDef.when, nextState, evalCtx);

      if (condPassed) {
        const res = executeEffects(eventDef.effects, nextState, evalCtx);
        nextState = res.state;

        // R2-P1-9: Check for event.chooseOption or missions.chooseTarget side effects
        const chooseOpt = res.sideEffects.find((se) => se.kind === "choose_option_prompt");
        if (chooseOpt !== undefined && chooseOpt.kind === "choose_option_prompt") {
          const promptAlloc = allocateId(nextState, "prompt", "prm_event_opt");
          const prompt: DecisionPrompt = {
            promptId: promptAlloc.id,
            role: chooseOpt.chooserRole,
            kind: "event.chooseOption",
            context: {
              frameId: frame.frameId,
              environId: frame.environId,
              eventId: eventDef.id,
              options: chooseOpt.options,
            },
          };
          return {
            state: promptAlloc.state,
            step: {
              kind: "await",
              frame: {
                ...extFrame,
                pendingEventTargetGroupId: targetGroup?.id ?? null,
                pendingRemainingEffects: res.remainingEffects,
                pendingBoundBaseController: res.boundBaseController,
              },
              decision: { mode: "single", prompt },
            },
          };
        }

        const chooseTarget = res.sideEffects.find((se) => se.kind === "choose_target_prompt");
        if (chooseTarget !== undefined && chooseTarget.kind === "choose_target_prompt") {
          const promptAlloc = allocateId(nextState, "prompt", "prm_evt_target");
          const prompt: DecisionPrompt = {
            promptId: promptAlloc.id,
            role: chooseTarget.chooserRole,
            kind: "missions.chooseTarget",
            context: {
              frameId: frame.frameId,
              environId: frame.environId,
              targetKind: chooseTarget.targetKind,
              eligibleTargetIds: chooseTarget.eligibleTargetIds,
            },
          };
          return {
            state: promptAlloc.state,
            step: {
              kind: "await",
              frame: {
                ...extFrame,
                pendingEventTargetGroupId: targetGroup?.id ?? null,
                pendingTargetStage: "event",
                pendingRemainingEffects: res.remainingEffects,
                pendingBoundBaseController: res.boundBaseController,
                ...(chooseTarget.revealScopeId !== undefined
                  ? { pendingTargetRevealScopeId: chooseTarget.revealScopeId }
                  : {}),
              },
              decision: { mode: "single", prompt },
            },
          };
        }

        // Check for interrupt side effects (search, found_attack, creature, residents)
        const interruptFrame = buildInterruptFrameFromSideEffects(
          nextState,
          res.sideEffects,
          frame.environId,
          phasingRole,
          targetGroup,
          services.context,
        );
        if (interruptFrame !== null) {
          if (interruptFrame.kind === "choose_force_prompt") {
            return {
              state: interruptFrame.state,
              step: {
                kind: "await",
                frame: {
                  ...extFrame,
                  processedTargetIds:
                    targetGroup !== undefined
                      ? [...frame.processedTargetIds, targetGroup.id]
                      : frame.processedTargetIds,
                },
                decision: { mode: "single", prompt: interruptFrame.prompt },
              },
            };
          }
          return {
            state: interruptFrame.state,
            step: {
              kind: "push",
              parent: { ...extFrame, eventCursor: 1, eventFired: true },
              child: interruptFrame.frame,
            },
          };
        }
        return {
          state: nextState,
          step: { kind: "continue", frame: { ...extFrame, eventCursor: 1, eventFired: true } },
        };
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
    const missionDef = findMissionDef(services.context.campaign, group.missionCode, group.role);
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
      missionDef.multiLetterBehavior === "immediate_single" || nextLetters >= missionDef.maxLetters;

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
      nextState = exec.state;

      // RC2-P1-1: Handle choose_option_prompt returned by deferPlayerChoices (e.g. 2-letter Sabotage S)
      const optionPrompt = exec.sideEffects.find((se) => se.kind === "choose_option_prompt");
      if (optionPrompt !== undefined && optionPrompt.kind === "choose_option_prompt") {
        const promptAlloc = allocateId(nextState, "prompt", "prm_mis_opt");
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
              ...workingFrame,
              pendingOptionStage: "letter",
              pendingOptionGroupId: group.id,
              pendingOptionLetters: nextLetters,
              pendingRemainingEffects: exec.remainingEffects,
              pendingBoundBaseController: exec.boundBaseController,
            },
            decision: { mode: "single", prompt },
          },
        };
      }

      // R2-P1-9: Handle reward.assign or missions.chooseTarget from mission outcome
      const rewardPrompt = exec.sideEffects.find((se) => se.kind === "reward_assign_prompt");
      if (rewardPrompt !== undefined && rewardPrompt.kind === "reward_assign_prompt") {
        const promptAlloc = allocateId(nextState, "prompt", "prm_reward_assign");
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
              ...workingFrame,
              pendingRewardPossessionId: rewardPrompt.possessionId,
              pendingRewardGroupId: group.id,
            },
            decision: { mode: "single", prompt },
          },
        };
      }

      const targetPrompt = exec.sideEffects.find((se) => se.kind === "choose_target_prompt");
      if (targetPrompt !== undefined && targetPrompt.kind === "choose_target_prompt") {
        const promptAlloc = allocateId(nextState, "prompt", "prm_mis_target");
        const prompt: DecisionPrompt = {
          promptId: promptAlloc.id,
          role: targetPrompt.chooserRole,
          kind: "missions.chooseTarget",
          context: {
            frameId: frame.frameId,
            environId: frame.environId,
            groupId: group.id,
            targetKind: targetPrompt.targetKind,
            eligibleTargetIds: targetPrompt.eligibleTargetIds,
          },
        };
        return {
          state: promptAlloc.state,
          step: {
            kind: "await",
            frame: {
              ...workingFrame,
              pendingTargetStage: "letter",
              pendingTargetGroupId: group.id,
              pendingTargetLetters: nextLetters,
              pendingRemainingEffects: exec.remainingEffects,
              pendingBoundBaseController: exec.boundBaseController,
              ...(targetPrompt.revealScopeId !== undefined
                ? { pendingTargetRevealScopeId: targetPrompt.revealScopeId }
                : {}),
            },
            decision: { mode: "single", prompt },
          },
        };
      }

      // If `start_rebellion` emitted RebellionSpawnFrame, push it and resume exact letterCursor + 1!
      const spawnFrame = exec.pendingFrames.find((f) => f.kind === "rebellion_spawn");
      if (spawnFrame !== undefined) {
        return {
          state: nextState,
          step: {
            kind: "push",
            parent: { ...workingFrame, letterCursor: workingFrame.letterCursor + 1 },
            child: spawnFrame,
          },
        };
      }

      return {
        state: nextState,
        step: { kind: "continue", frame: { ...workingFrame, letterCursor: workingFrame.letterCursor + 1 } },
      };
    }

    // Multi-letter mission meeting minLetters (e.g. D/C/S/I/T/F at >=1, Stop R at >=2) -> Bank or Continue
    if (nextLetters >= missionDef.minLetters) {
      const resAlloc = allocateId(nextState, "frame", "mission_group_res");
      const resFrame: MissionGroupResolutionFrame = {
        kind: "mission_group_resolution",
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
  const finishedState = discardResolvingCard(state, frame.cardId);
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
        (g) => !eff.onlyUnsearchedGroup || !g.searchedThisPhase,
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
      const draw = nextInt(state.rng, 0, unsearched.length - 1, "dice");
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

      const alloc = allocateId(state, "frame", "opcombat_found");
      const combatFrame: OperativeCombatFrame = {
        kind: "operative_combat",
        frameId: alloc.id,
        source,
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
      if (creatureId === null && eff.fallbackDroneCount > 0) {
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
        modifiers: { creatureId },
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
  const state = pruneMissionGroupsToActiveMembers(rawState);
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

  if (input.kind === "enter") {
    const promptAlloc = allocateId(state, "prompt", "prm_bank_or_continue");
    const prompt: DecisionPrompt = {
      promptId: promptAlloc.id,
      role: group.role,
      kind: "missions.bankOrContinue",
      context: {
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
      ? findMissionDef(services.context.campaign, curGroup.missionCode, curGroup.role)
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
              pendingTargetRevealScopeId: undefined,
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
            targetKind: targetPrompt.targetKind,
            eligibleTargetIds: targetPrompt.eligibleTargetIds,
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
              pendingTargetRevealScopeId: targetPrompt.revealScopeId,
              chosenOptionId: undefined,
            } as ExtendedMissionGroupResolutionFrame,
            decision: { mode: "single", prompt },
          },
        };
      }

      const spawnFrame = exec.pendingFrames.find((f) => f.kind === "rebellion_spawn");
      if (spawnFrame !== undefined) {
        return {
          state: nextState,
          step: {
            kind: "push",
            parent: { ...extFrame, bankedState: "banked" },
            child: spawnFrame,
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
  const state = pruneMissionGroupsToActiveMembers(rawState);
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

  const missionDef = findMissionDef(services.context.campaign, group.missionCode, group.role);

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
              pendingTargetRevealScopeId: undefined,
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
            targetKind: targetPrompt.targetKind,
            eligibleTargetIds: targetPrompt.eligibleTargetIds,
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
              pendingTargetRevealScopeId: targetPrompt.revealScopeId,
              chosenOptionId: undefined,
            } as ExtendedBonusDrawBatchFrame,
            decision: { mode: "single", prompt },
          },
        };
      }

      const spawnFrame = exec.pendingFrames.find((f) => f.kind === "rebellion_spawn");
      if (spawnFrame !== undefined) {
        return {
          state: nextState,
          step: {
            kind: "push",
            parent: { ...extFrame, resolvedLetters: totalLetters, failureEffectStatus: "not_applicable" },
            child: spawnFrame,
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
  let newLetters = 0;

  // RUL-13: Start Rebellion in C3 also requires planet loyalty === -2
  const canCountLetter = !(
    group.missionCode === "R" &&
    group.role === "insurgent" &&
    planet !== undefined &&
    planet.loyalty !== -2
  );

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

  const nextState: GameState = {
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

  if (missionDef !== undefined && totalLetters >= missionDef.minLetters) {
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
  const state = pruneMissionGroupsToActiveMembers(rawState);
  if (input.kind === "child_complete") {
    // Continue cleanup after a deferred rebellion spawn completes
    const nextDeferred = frame.deferredCompletionGroupIds.slice(1);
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

  // Handle resumed deferred choices in cleanup (RC2-P2-8 & RC2-P2-9)
  if (input.kind === "action" && extFrame.pendingCleanupGroupId !== undefined) {
    const groupId = extFrame.pendingCleanupGroupId;
    const group = board.missionGroups[groupId];
    const letters = extFrame.pendingCleanupLetters ?? group?.accumulatedLetters ?? 1;
    const missionDef = group !== undefined
      ? findMissionDef(services.context.campaign, group.missionCode, group.role)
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
      // Fall through to execute outcome for this group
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
        nextState = exec.state;
        const opt = exec.sideEffects.find((se) => se.kind === "choose_option_prompt");
        if (opt !== undefined && opt.kind === "choose_option_prompt") {
          const promptAlloc = allocateId(nextState, "prompt", "prm_clean_opt");
          return {
            state: promptAlloc.state,
            step: {
              kind: "await",
              frame: {
                ...extFrame,
                pendingChoiceKind: "option",
                pendingRemainingEffects: exec.remainingEffects,
                pendingBoundBaseController: exec.boundBaseController,
                pendingTargetRevealScopeId: undefined,
                chosenOptionId: undefined,
              },
              decision: {
                mode: "single",
                prompt: {
                  promptId: promptAlloc.id,
                  role: opt.chooserRole,
                  kind: "event.chooseOption",
                  context: { frameId: frame.frameId, environId: frame.environId, groupId: group.id, options: opt.options },
                },
              },
            },
          };
        }
        const rewardPrompt = exec.sideEffects.find((se) => se.kind === "reward_assign_prompt");
        if (rewardPrompt !== undefined && rewardPrompt.kind === "reward_assign_prompt") {
          const promptAlloc = allocateId(nextState, "prompt", "prm_clean_reward");
          return {
            state: promptAlloc.state,
            step: {
              kind: "await",
              frame: {
                ...extFrame,
                pendingChoiceKind: "reward",
                pendingRewardPossessionId: rewardPrompt.possessionId,
                pendingRemainingEffects: exec.remainingEffects,
                pendingBoundBaseController: exec.boundBaseController,
                pendingTargetRevealScopeId: undefined,
                chosenOptionId: undefined,
              },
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
          const promptAlloc = allocateId(nextState, "prompt", "prm_clean_target");
          return {
            state: promptAlloc.state,
            step: {
              kind: "await",
              frame: {
                ...extFrame,
                pendingChoiceKind: "target",
                pendingRemainingEffects: exec.remainingEffects,
                pendingBoundBaseController: exec.boundBaseController,
                pendingTargetRevealScopeId: targetPrompt.revealScopeId,
                chosenOptionId: undefined,
              },
              decision: {
                mode: "single",
                prompt: {
                  promptId: promptAlloc.id,
                  role: targetPrompt.chooserRole,
                  kind: "missions.chooseTarget",
                  context: {
                    frameId: frame.frameId,
                    environId: frame.environId,
                    planetId: env.planetId,
                    groupId: group.id,
                    missionCode: group.missionCode,
                    targetKind: targetPrompt.targetKind,
                    eligibleTargetIds: targetPrompt.eligibleTargetIds,
                  },
                },
              },
            },
          };
        }
        const spawnFrame = exec.pendingFrames.find((f) => f.kind === "rebellion_spawn");
        if (spawnFrame !== undefined) {
          processed.add(group.id);
          return {
            state: nextState,
            step: {
              kind: "push",
              parent: {
                ...extFrame,
                processedCleanupGroupIds: [...processed],
                pendingCleanupGroupId: undefined,
                pendingRemainingEffects: undefined,
                pendingBoundBaseController: undefined,
                pendingTargetRevealScopeId: undefined,
                chosenOptionId: undefined,
              },
              child: spawnFrame,
            },
          };
        }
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
      const nextOpt = exec.sideEffects.find((se) => se.kind === "choose_option_prompt");
      if (nextOpt !== undefined && nextOpt.kind === "choose_option_prompt") {
        const promptAlloc = allocateId(exec.state, "prompt", "prm_clean_opt");
        return {
          state: promptAlloc.state,
          step: {
            kind: "await",
            frame: {
              ...extFrame,
              processedCleanupGroupIds: [...processed],
              pendingCleanupGroupId: group.id,
              pendingCleanupLetters: letters,
              pendingChoiceKind: "option",
              pendingRemainingEffects: exec.remainingEffects,
              pendingBoundBaseController: exec.boundBaseController,
              pendingTargetRevealScopeId: undefined,
              chosenOptionId: undefined,
            },
            decision: {
              mode: "single",
              prompt: {
                promptId: promptAlloc.id,
                role: nextOpt.chooserRole,
                kind: "event.chooseOption",
                context: { frameId: frame.frameId, environId: frame.environId, groupId: group.id, options: nextOpt.options },
              },
            },
          },
        };
      }
      const nextReward = exec.sideEffects.find((se) => se.kind === "reward_assign_prompt");
      if (nextReward !== undefined && nextReward.kind === "reward_assign_prompt") {
        const promptAlloc = allocateId(exec.state, "prompt", "prm_clean_reward");
        return {
          state: promptAlloc.state,
          step: {
            kind: "await",
            frame: {
              ...extFrame,
              processedCleanupGroupIds: [...processed],
              pendingCleanupGroupId: group.id,
              pendingCleanupLetters: letters,
              pendingChoiceKind: "reward",
              pendingRewardPossessionId: nextReward.possessionId,
              pendingRemainingEffects: exec.remainingEffects,
              pendingBoundBaseController: exec.boundBaseController,
              pendingTargetRevealScopeId: undefined,
              chosenOptionId: undefined,
            },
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
      const targetPrompt = exec.sideEffects.find((se) => se.kind === "choose_target_prompt");
      if (targetPrompt !== undefined && targetPrompt.kind === "choose_target_prompt") {
        const promptAlloc = allocateId(exec.state, "prompt", "prm_clean_target");
        const prompt: DecisionPrompt = {
          promptId: promptAlloc.id,
          role: targetPrompt.chooserRole,
          kind: "missions.chooseTarget",
          context: {
            frameId: frame.frameId,
            environId: frame.environId,
            planetId: env.planetId,
            groupId: group.id,
            missionCode: group.missionCode,
            targetKind: targetPrompt.targetKind,
            eligibleTargetIds: targetPrompt.eligibleTargetIds,
          },
        };
        return {
          state: promptAlloc.state,
          step: {
            kind: "await",
            frame: {
              ...extFrame,
              processedCleanupGroupIds: [...processed],
              pendingCleanupGroupId: group.id,
              pendingCleanupLetters: letters,
              pendingChoiceKind: "target",
              pendingRemainingEffects: exec.remainingEffects,
              pendingBoundBaseController: exec.boundBaseController,
              pendingTargetRevealScopeId: targetPrompt.revealScopeId,
              chosenOptionId: undefined,
            },
            decision: { mode: "single", prompt },
          },
        };
      }
      const spawnFrame = exec.pendingFrames.find((f) => f.kind === "rebellion_spawn");
      if (spawnFrame !== undefined) {
        processed.add(group.id);
        return {
          state: exec.state,
          step: {
            kind: "push",
            parent: {
              ...extFrame,
              processedCleanupGroupIds: [...processed],
              pendingCleanupGroupId: undefined,
              pendingRemainingEffects: undefined,
              pendingBoundBaseController: undefined,
              chosenOptionId: undefined,
            },
            child: spawnFrame,
          },
        };
      }
      const afterExpire = expireTemporaryTargetReveal(
        exec.state,
        extFrame.pendingTargetRevealScopeId,
        services.context,
      );
      processed.add(group.id);
      return {
        state: afterExpire,
        step: {
          kind: "continue",
          frame: {
            ...extFrame,
            processedCleanupGroupIds: [...processed],
            pendingCleanupGroupId: undefined,
            pendingTargetRevealScopeId: undefined,
            pendingRemainingEffects: undefined,
            pendingBoundBaseController: undefined,
            chosenOptionId: undefined,
          },
        },
      };
    }

    if (input.action.kind === "missions.chooseTarget" && group !== undefined && missionDef !== undefined && env !== undefined) {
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
      const nextOpt = exec.sideEffects.find((se) => se.kind === "choose_option_prompt");
      if (nextOpt !== undefined && nextOpt.kind === "choose_option_prompt") {
        const promptAlloc = allocateId(afterExpire, "prompt", "prm_clean_opt");
        return {
          state: promptAlloc.state,
          step: {
            kind: "await",
            frame: {
              ...extFrame,
              processedCleanupGroupIds: [...processed],
              pendingCleanupGroupId: group.id,
              pendingCleanupLetters: letters,
              pendingChoiceKind: "option",
              pendingRemainingEffects: exec.remainingEffects,
              pendingBoundBaseController: exec.boundBaseController,
              pendingTargetRevealScopeId: undefined,
              chosenOptionId: undefined,
            },
            decision: {
              mode: "single",
              prompt: {
                promptId: promptAlloc.id,
                role: nextOpt.chooserRole,
                kind: "event.chooseOption",
                context: { frameId: frame.frameId, environId: frame.environId, groupId: group.id, options: nextOpt.options },
              },
            },
          },
        };
      }
      const nextReward = exec.sideEffects.find((se) => se.kind === "reward_assign_prompt");
      if (nextReward !== undefined && nextReward.kind === "reward_assign_prompt") {
        const promptAlloc = allocateId(afterExpire, "prompt", "prm_clean_reward");
        return {
          state: promptAlloc.state,
          step: {
            kind: "await",
            frame: {
              ...extFrame,
              processedCleanupGroupIds: [...processed],
              pendingCleanupGroupId: group.id,
              pendingCleanupLetters: letters,
              pendingChoiceKind: "reward",
              pendingRewardPossessionId: nextReward.possessionId,
              pendingRemainingEffects: exec.remainingEffects,
              pendingBoundBaseController: exec.boundBaseController,
              pendingTargetRevealScopeId: undefined,
              chosenOptionId: undefined,
            },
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
        const promptAlloc = allocateId(afterExpire, "prompt", "prm_clean_target");
        return {
          state: promptAlloc.state,
          step: {
            kind: "await",
            frame: {
              ...extFrame,
              processedCleanupGroupIds: [...processed],
              pendingCleanupGroupId: group.id,
              pendingCleanupLetters: letters,
              pendingChoiceKind: "target",
              pendingRemainingEffects: exec.remainingEffects,
              pendingBoundBaseController: exec.boundBaseController,
              pendingTargetRevealScopeId: nextTarget.revealScopeId,
              chosenOptionId: undefined,
            },
            decision: {
              mode: "single",
              prompt: {
                promptId: promptAlloc.id,
                role: nextTarget.chooserRole,
                kind: "missions.chooseTarget",
                context: {
                  frameId: frame.frameId,
                  environId: frame.environId,
                  planetId: env.planetId,
                  groupId: group.id,
                  missionCode: group.missionCode,
                  targetKind: nextTarget.targetKind,
                  eligibleTargetIds: nextTarget.eligibleTargetIds,
                },
              },
            },
          },
        };
      }
      const spawnFrame = exec.pendingFrames.find((f) => f.kind === "rebellion_spawn");
      if (spawnFrame !== undefined) {
        processed.add(group.id);
        return {
          state: afterExpire,
          step: {
            kind: "push",
            parent: {
              ...extFrame,
              processedCleanupGroupIds: [...processed],
              pendingCleanupGroupId: undefined,
              pendingTargetRevealScopeId: undefined,
              pendingRemainingEffects: undefined,
              pendingBoundBaseController: undefined,
              chosenOptionId: undefined,
            },
            child: spawnFrame,
          },
        };
      }
      processed.add(group.id);
      return {
        state: afterExpire,
        step: {
          kind: "continue",
          frame: {
            ...extFrame,
            processedCleanupGroupIds: [...processed],
            pendingCleanupGroupId: undefined,
            pendingTargetRevealScopeId: undefined,
            pendingRemainingEffects: undefined,
            pendingBoundBaseController: undefined,
            chosenOptionId: undefined,
          },
        },
      };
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
      processed.add(group.id);
      return {
        state: nextState,
        step: {
          kind: "continue",
          frame: { ...extFrame, processedCleanupGroupIds: [...processed], pendingCleanupGroupId: undefined },
        },
      };
    }
  }

  // 1. Implement deferred completions & failure rolls (R-P1-1: surviving members or camp only)
  // If the environ itself is missing, mark orphaned groups completed without executing effects.
  if (env === undefined) {
    for (const g of Object.values(board.missionGroups)
      .filter((gr) => gr.environId === frame.environId && !gr.completed)
      .sort((a, b) => compareOrdinal(a.id, b.id))) {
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
        g.environId === frame.environId &&
        isMissionGroupActive(requireBoard(nextState), g) &&
        !processed.has(g.id),
    )
    .sort((a, b) => compareOrdinal(a.id, b.id));

  for (const group of envGroups) {
    const missionDef = findMissionDef(services.context.campaign, group.missionCode, group.role);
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

    if (group.accumulatedLetters >= missionDef.minLetters) {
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

      // RC2-P2-9: Handle deferred option/target/reward prompts in cleanup path
      const optPrompt = exec.sideEffects.find((se) => se.kind === "choose_option_prompt");
      if (optPrompt !== undefined && optPrompt.kind === "choose_option_prompt") {
        const promptAlloc = allocateId(nextState, "prompt", "prm_clean_opt");
        return {
          state: promptAlloc.state,
          step: {
            kind: "await",
            frame: {
              ...extFrame,
              processedCleanupGroupIds: [...processed],
              pendingCleanupGroupId: group.id,
              pendingCleanupLetters: capped,
              pendingChoiceKind: "option",
              pendingRemainingEffects: exec.remainingEffects,
              pendingBoundBaseController: exec.boundBaseController,
            },
            decision: {
              mode: "single",
              prompt: {
                promptId: promptAlloc.id,
                role: optPrompt.chooserRole,
                kind: "event.chooseOption",
                context: { frameId: frame.frameId, environId: frame.environId, groupId: group.id, options: optPrompt.options },
              },
            },
          },
        };
      }
      const rewardPrompt = exec.sideEffects.find((se) => se.kind === "reward_assign_prompt");
      if (rewardPrompt !== undefined && rewardPrompt.kind === "reward_assign_prompt") {
        const promptAlloc = allocateId(nextState, "prompt", "prm_clean_reward");
        return {
          state: promptAlloc.state,
          step: {
            kind: "await",
            frame: {
              ...extFrame,
              processedCleanupGroupIds: [...processed],
              pendingCleanupGroupId: group.id,
              pendingCleanupLetters: capped,
              pendingChoiceKind: "reward",
              pendingRewardPossessionId: rewardPrompt.possessionId,
            },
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
        const promptAlloc = allocateId(nextState, "prompt", "prm_clean_target");
        return {
          state: promptAlloc.state,
          step: {
            kind: "await",
            frame: {
              ...extFrame,
              processedCleanupGroupIds: [...processed],
              pendingCleanupGroupId: group.id,
              pendingCleanupLetters: capped,
              pendingChoiceKind: "target",
              pendingRemainingEffects: exec.remainingEffects,
              pendingBoundBaseController: exec.boundBaseController,
              ...(targetPrompt.revealScopeId !== undefined
                ? { pendingTargetRevealScopeId: targetPrompt.revealScopeId }
                : {}),
            },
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
                  targetKind: targetPrompt.targetKind,
                  eligibleTargetIds: targetPrompt.eligibleTargetIds,
                },
              },
            },
          },
        };
      }
      processed.add(group.id);
    } else {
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
        });
        nextState = exec.state;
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

  // 2. Restore cards and perform ONE final Environ reshuffle
  if (nextState.actionDeck !== undefined) {
    nextState = restoreAndReshuffleEnvironDeck(nextState);
  }

  // 3. Reset Environ missionPhaseFlags (including `usedFirstIgnoreEventTagsByGroup`)
  const curBoard = requireBoard(nextState);
  const curEnv = curBoard.environs[frame.environId];
  if (curEnv !== undefined) {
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
