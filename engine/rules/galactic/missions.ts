/**
 * Tier 3 Galactic Missions (`docs/RULES_SPEC_T3.md` §7):
 * 1. `galactic.questionPrisoner` (Q, hegemony, environ_size, intelligence)
 * 2. `galactic.chooseIntelReward` (I galactic, role-split: Hegemony automatic HQ exclusions vs Insurgent 3-way reward)
 * 3. `galactic.resourceTheft` (H, insurgent, alternate_draw, intelligence, 199 cap)
 * 4. `galactic.orbitalStrike` (J, insurgent/hegemony, direct_check, spaceLeadership/navigation)
 * 5. `galactic.specialQuest` (Q quest, insurgent, environ_size, progression flags & rewards)
 */

import { compareOrdinal } from "../../core/canonical.js";
import type { EntityId, EnvironId, MissionCode, OperativeId, PlanetId, Role, UnitId } from "../../core/ids.js";
import { rollDieRouted } from "../../core/rng-adapter.js";
import { appendPresentationBeat, makePatch } from "./beats.js";
import { clampRoleResources } from "./economy.js";
import {
  clearDanglingQuestioningReferences,
  eliminateGalacticUnitWithReveal,
  type EliminatedUnitDisclosure,
  expireGalacticOperativeStatModifiers,
  getEffectiveGalacticOperativeStat,
  propagateGalacticMissionStackDetection,
  recomputeGalacticPlanetsControl,
  syncGalacticPossessionsOwnership,
  syncPendingQuestioningResolution,
} from "./events.js";
import { applyHegemonyHqIntelGain } from "./hq-fixed.js";
import type {
  ChooseIntelRewardAction,
  GalacticOperativeState,
  GalacticState,
  GalacticStepResult,
  GalacticUnitState,
  GalacticValidationResult,
  OrbitalStrikeAction,
  PendingOrbitalStrikeState,
  PendingSpecialQuestState,
  QuestionPrisonerAction,
  ResourceTheftAction,
  SpecialQuestAction,
} from "./types.js";

// ============================================================================
// 1. Question Prisoner (`galactic.questionPrisoner`)
// ============================================================================

function isHegemonyPlayerTurn(state: GalacticState): boolean {
  return (
    state.activeRole === "hegemony" &&
    (state.stage === "pt2_hegemony" || state.stage === "pt4_hegemony")
  );
}

function isGalacticMissionWindow(state: GalacticState): boolean {
  return state.subPhase === "missions" || state.subPhase === "mission";
}

/**
 * Checks whether an operative (guard or prisoner) is excluded from other missions
 * due to active prisoner questioning.
 */
export function isOperativeExcludedByQuestioning(
  state: GalacticState,
  operativeId: OperativeId,
): boolean {
  const op = Object.hasOwn(state.operatives, operativeId)
    ? state.operatives[operativeId]
    : undefined;
  if (op === undefined) {
    return false;
  }
  if (op.questioningPrisonerId !== null) {
    return true;
  }
  // Any prisoner actively being questioned or any guard guarding that prisoner is excluded.
  for (const other of Object.values(state.operatives)) {
    if (other.questioningPrisonerId === operativeId) {
      return true;
    }
    if (
      other.questioningPrisonerId !== null &&
      Object.hasOwn(state.operatives, other.questioningPrisonerId) &&
      state.operatives[other.questioningPrisonerId]?.guardedByOperativeId === operativeId
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Checks whether a prisoner is blocked from healing due to questioning disturbance.
 */
export function isPrisonerHealingBlocked(
  state: GalacticState,
  prisonerId: OperativeId,
): boolean {
  const prisoner = Object.hasOwn(state.operatives, prisonerId)
    ? state.operatives[prisonerId]
    : undefined;
  if (prisoner === undefined) {
    return false;
  }
  return prisoner.disturbedThisTurn || Boolean(prisoner.healingConsumedThisTurn);
}

export function isMissionCodeNegatedInEnviron(
  state: GalacticState,
  environId: EnvironId | null | undefined,
  code: MissionCode,
): boolean {
  if (environId === null || environId === undefined || !Object.hasOwn(state.environs, environId)) {
    return false;
  }
  const negated = state.environs[environId]?.missionPhaseFlags?.negatedMissionCodes;
  return negated !== undefined && negated.includes(code);
}

/**
 * Shared mission operative eligibility check (rejects eliminated, prisoner, reserve,
 * military_stack, disabled, or operatives excluded by active prisoner questioning).
 */
export function validateOperativeAvailableForMission(
  state: GalacticState,
  operativeId: OperativeId,
  expectedRole: Role,
): GalacticValidationResult {
  const op = Object.hasOwn(state.operatives, operativeId)
    ? state.operatives[operativeId]
    : undefined;
  if (
    op === undefined ||
    op.role !== expectedRole ||
    op.lane !== "mission_stack"
  ) {
    return {
      valid: false,
      reason: `Operative "${operativeId}" must be an active ${expectedRole} operative in the mission_stack lane.`,
    };
  }
  if (op.disabled) {
    return {
      valid: false,
      reason: `Operative "${operativeId}" is disabled and cannot perform missions.`,
    };
  }
  if (isOperativeExcludedByQuestioning(state, operativeId)) {
    return {
      valid: false,
      reason: `Operative "${operativeId}" is excluded from other missions due to active prisoner questioning.`,
    };
  }
  return { valid: true };
}

/**
 * Marks a successful Question Prisoner mission completion so `mode: "resolve"` can consume it
 * once to award automatic Hegemony HQ intel.
 */
export function resolveQuestionPrisonerMissionCompletion(
  state: GalacticState,
  params: { readonly interrogatorId: OperativeId; readonly prisonerId: OperativeId },
): GalacticStepResult {
  if (!isHegemonyPlayerTurn(state) || !isGalacticMissionWindow(state)) {
    throw new Error(
      "Question Prisoner mission completion is only permitted during Hegemony's mission phase (PT2 or PT4).",
    );
  }
  const interrogator = Object.hasOwn(state.operatives, params.interrogatorId)
    ? state.operatives[params.interrogatorId]
    : undefined;
  const prisoner = Object.hasOwn(state.operatives, params.prisonerId)
    ? state.operatives[params.prisonerId]
    : undefined;
  if (
    interrogator === undefined ||
    interrogator.role !== "hegemony" ||
    interrogator.lane !== "mission_stack" ||
    interrogator.disabled
  ) {
    throw new Error(`Interrogator "${params.interrogatorId}" must be an active Hegemony operative in the mission_stack lane.`);
  }
  if (prisoner === undefined || prisoner.role !== "insurgent" || prisoner.lane !== "prisoner") {
    throw new Error(`Target "${params.prisonerId}" must be an Insurgent prisoner.`);
  }
  if (interrogator.environId === null || interrogator.environId !== prisoner.environId) {
    throw new Error("Question Prisoner requires interrogator and prisoner in the same environ.");
  }
  if (isMissionCodeNegatedInEnviron(state, interrogator.environId, "Q")) {
    throw new Error(`Mission code "Q" is negated in environ "${interrogator.environId}".`);
  }
  if (interrogator.questioningPrisonerId !== prisoner.id) {
    throw new Error(
      `No active questioning relationship between "${interrogator.id}" and prisoner "${prisoner.id}".`,
    );
  }
  const nextState: GalacticState = {
    ...state,
    // A completed interrogation disturbs the prisoner for the rest of the Player Turn, so no
    // later restart/suspend cycle may offer healing again.
    operatives: {
      ...state.operatives,
      [prisoner.id]: { ...prisoner, disturbedThisTurn: true, healingConsumedThisTurn: true },
    },
    pendingQuestioningResolution: Object.freeze({
      interrogatorId: interrogator.id,
      prisonerId: prisoner.id,
    }),
  };
  const { state: withBeat, beat } = appendPresentationBeat(nextState, {
    kind: "galactic.question_prisoner_mission_completed",
    actorRole: "hegemony",
    procedureRoot: "galactic.missions",
    summary: `Question Prisoner mission succeeded for "${interrogator.id}" questioning "${prisoner.id}".`,
    detail: {
      interrogatorId: interrogator.id,
      prisonerId: prisoner.id,
    },
  });
  return { state: withBeat, beats: [beat] };
}

export function validateQuestionPrisoner(
  state: GalacticState,
  action: QuestionPrisonerAction,
): GalacticValidationResult {
  // The mode arrives from a client: never let a missing or unknown one reach a handler branch.
  if (
    action.mode !== "start" &&
    action.mode !== "resolve" &&
    action.mode !== "suspend_and_heal_choice"
  ) {
    return { valid: false, reason: "Question Prisoner requires a recognized mode." };
  }
  if (action.mode === "start" && (!isHegemonyPlayerTurn(state) || !isGalacticMissionWindow(state))) {
    return {
      valid: false,
      reason:
        "Starting Question Prisoner is only permitted during Hegemony's mission phase (PT2 or PT4).",
    };
  }
  if (
    action.mode === "resolve" &&
    (!isHegemonyPlayerTurn(state) || !isGalacticMissionWindow(state))
  ) {
    return {
      valid: false,
      reason:
        "Resolving Question Prisoner is only permitted during Hegemony's mission phase (PT2 or PT4).",
    };
  }
  if (action.mode === "suspend_and_heal_choice" && !isHegemonyPlayerTurn(state)) {
    return {
      valid: false,
      reason:
        "Suspending Question Prisoner is only permitted during a Hegemony Player Turn (PT2 or PT4).",
    };
  }
  const interrogator = Object.hasOwn(state.operatives, action.interrogatorId)
    ? state.operatives[action.interrogatorId]
    : undefined;
  const prisoner = Object.hasOwn(state.operatives, action.prisonerId)
    ? state.operatives[action.prisonerId]
    : undefined;
  if (
    interrogator === undefined ||
    interrogator.role !== "hegemony" ||
    interrogator.lane !== "mission_stack" ||
    interrogator.disabled
  ) {
    return {
      valid: false,
      reason: `Interrogator "${action.interrogatorId}" must be an active Hegemony operative in the mission_stack lane.`,
    };
  }
  if (prisoner === undefined || prisoner.role !== "insurgent" || prisoner.lane !== "prisoner") {
    return { valid: false, reason: `Target "${action.prisonerId}" must be an Insurgent prisoner.` };
  }
  if (interrogator.environId === null || interrogator.environId !== prisoner.environId) {
    return {
      valid: false,
      reason: "Question Prisoner requires interrogator and prisoner in the same environ.",
    };
  }
  if (
    (action.mode === "start" || action.mode === "resolve") &&
    isMissionCodeNegatedInEnviron(state, interrogator.environId, "Q")
  ) {
    return {
      valid: false,
      reason: `Mission code "Q" is negated in environ "${interrogator.environId}".`,
    };
  }
  if (action.mode === "start") {
    if (isOperativeExcludedByQuestioning(state, interrogator.id)) {
      return {
        valid: false,
        reason: `Interrogator "${interrogator.id}" is already committed to another questioning assignment.`,
      };
    }
    const alreadyQuestionedBy = Object.values(state.operatives).find(
      (op) => op.questioningPrisonerId === prisoner.id,
    );
    if (alreadyQuestionedBy !== undefined) {
      return {
        valid: false,
        reason: `Prisoner "${prisoner.id}" is already being questioned by "${alreadyQuestionedBy.id}".`,
      };
    }
  } else {
    if (interrogator.questioningPrisonerId !== prisoner.id) {
      return {
        valid: false,
        reason: `No active questioning relationship between "${interrogator.id}" and prisoner "${prisoner.id}".`,
      };
    }
  }
  if (action.mode === "suspend_and_heal_choice" && action.allowPrisonerHealing === undefined) {
    return {
      valid: false,
      reason: "Suspended questioning requires explicit owner-controlled allowPrisonerHealing decision.",
    };
  }
  if (
    action.mode === "resolve" &&
    (state.pendingQuestioningResolution === null ||
      state.pendingQuestioningResolution.interrogatorId !== action.interrogatorId ||
      state.pendingQuestioningResolution.prisonerId !== action.prisonerId)
  ) {
    return {
      valid: false,
      reason:
        "Resolving Question Prisoner for HQ intel requires a pending successful Question Prisoner mission completion.",
    };
  }
  return { valid: true };
}

export function applyQuestionPrisoner(
  state: GalacticState,
  action: QuestionPrisonerAction,
): GalacticStepResult {
  const validation = validateQuestionPrisoner(state, action);
  if (!validation.valid) {
    throw new Error(validation.reason);
  }

  const interrogator = state.operatives[action.interrogatorId]!;
  const prisoner = state.operatives[action.prisonerId]!;

  if (action.mode === "start") {
    // Excludes guards/prisoners from other missions and disturbs prisoner (blocking healing).
    const pendingMatches =
      state.pendingQuestioningResolution !== null &&
      state.pendingQuestioningResolution.interrogatorId === interrogator.id &&
      state.pendingQuestioningResolution.prisonerId === prisoner.id;
    const nextState: GalacticState = {
      ...state,
      pendingQuestioningResolution: pendingMatches ? null : state.pendingQuestioningResolution,
      operatives: {
        ...state.operatives,
        [interrogator.id]: {
          ...interrogator,
          questioningPrisonerId: prisoner.id,
        },
        [prisoner.id]: {
          ...prisoner,
          disturbedThisTurn: true,
          suspendedQuestioningHealingPending: false,
        },
      },
    };
    const { state: withBeat, beat } = appendPresentationBeat(nextState, {
      kind: "galactic.question_prisoner_started",
      actorRole: "hegemony",
      procedureRoot: "galactic.missions",
      summary: `Hegemony operative "${interrogator.id}" began questioning prisoner "${prisoner.id}" (healing blocked; guards/prisoner excluded from other missions).`,
      detail: {
        interrogatorId: interrogator.id,
        prisonerId: prisoner.id,
        disturbedThisTurn: true,
      },
    });
    return { state: withBeat, beats: [beat] };
  }

  if (action.mode === "suspend_and_heal_choice") {
    const allowHeal = Boolean(action.allowPrisonerHealing);
    const canHealThisTurn = allowHeal && !prisoner.healingConsumedThisTurn;
    const healedWounds = canHealThisTurn ? Math.max(0, prisoner.wounds - 1) : prisoner.wounds;
    const pendingMatches =
      state.pendingQuestioningResolution !== null &&
      state.pendingQuestioningResolution.interrogatorId === interrogator.id &&
      state.pendingQuestioningResolution.prisonerId === prisoner.id;
    const nextState: GalacticState = {
      ...state,
      pendingQuestioningResolution: pendingMatches ? null : state.pendingQuestioningResolution,
      operatives: {
        ...state.operatives,
        [interrogator.id]: {
          ...interrogator,
          questioningPrisonerId: null,
        },
        [prisoner.id]: {
          ...prisoner,
          wounds: healedWounds,
          disturbedThisTurn: !canHealThisTurn,
          healingConsumedThisTurn: true,
          suspendedQuestioningHealingPending: false,
        },
      },
    };
    const { state: withBeat, beat } = appendPresentationBeat(nextState, {
      kind: "galactic.question_prisoner_suspended",
      actorRole: "hegemony",
      procedureRoot: "galactic.missions",
      summary: canHealThisTurn
        ? `Questioning suspended: owner permitted prisoner "${prisoner.id}" to heal.`
        : allowHeal
          ? `Questioning suspended: prisoner "${prisoner.id}" already consumed this turn's healing opportunity.`
          : `Questioning suspended: owner withheld healing for prisoner "${prisoner.id}".`,
      detail: {
        interrogatorId: interrogator.id,
        prisonerId: prisoner.id,
        allowPrisonerHealing: allowHeal,
        healed: canHealThisTurn,
        resultingWounds: healedWounds,
      },
    });
    return { state: withBeat, beats: [beat] };
  }

  // mode === "resolve": completes questioning, consumes pending completion, keeps prisoner disturbed,
  // and yields Hegemony HQ intel gain.
  let nextState: GalacticState = {
    ...state,
    pendingQuestioningResolution: null,
    operatives: {
      ...state.operatives,
      [interrogator.id]: {
        ...interrogator,
        questioningPrisonerId: null,
      },
      [prisoner.id]: {
        ...prisoner,
        disturbedThisTurn: true,
        healingConsumedThisTurn: true,
      },
    },
  };

  const intelResult = applyHegemonyHqIntelGain(nextState);
  nextState = intelResult.state;

  const { state: withBeat, beat } = appendPresentationBeat(nextState, {
    kind: "galactic.question_prisoner_resolved",
    actorRole: "hegemony",
    procedureRoot: "galactic.missions",
    summary: `Question Prisoner resolved on "${prisoner.id}": yielded Hegemony HQ intel gain.`,
    detail: {
      interrogatorId: interrogator.id,
      prisonerId: prisoner.id,
      hqIntelDetail: intelResult.detail ?? {},
    },
  });

  return {
    state: withBeat,
    beats: [...intelResult.beats, beat],
    ...(intelResult.detail !== undefined ? { detail: intelResult.detail } : {}),
  };
}

// ============================================================================
// 2. Galactic Intelligence (`galactic.chooseIntelReward` — role-split)
// ============================================================================

/**
 * Checks whether at least one of the 3 Insurgent Galactic Intelligence rewards is currently available.
 */
export function hasAvailableInsurgentIntelReward(state: GalacticState): boolean {
  const hasUnrevealedSecret = Object.values(state.planetarySecrets).some(
    (s) => !s.permanentlyRemoved && !s.revealed,
  );
  if (hasUnrevealedSecret) return true;

  const hasNextAssignment =
    state.strategicAssignments.queueOrder[state.strategicAssignments.nextIndex] !== undefined;
  if (hasNextAssignment) return true;

  const hasHiddenHegemonyStack = Object.values(state.units).some(
    (u) =>
      u.role === "hegemony" &&
      u.status === "on_map" &&
      (!u.revealed || u.revealedUntilTurnEnd === true),
  );
  return hasHiddenHegemonyStack;
}

/**
 * Resolves a completed Galactic Intelligence (`I`) mission with strict role-split:
 * - Hegemony: host-automatic 2-planet HQ exclusions (NEVER opens `galactic.chooseIntelReward`).
 * - Insurgent: opens `pendingIntelRewardRole = "insurgent"` only when at least one of the 3 rewards
 *   is legal; otherwise resolves cleanly with a no-reward beat so the FSM never deadlocks.
 * The completion is bound to the operative that earned it, so negation in its environ blocks it
 * and later cancellations only reach rewards earned in their own scope.
 */
export function resolveGalacticIntelligenceCompletion(
  state: GalacticState,
  completingRole: Role,
  params: { readonly operativeId: OperativeId },
): GalacticStepResult {
  const opCheck = validateOperativeAvailableForMission(state, params.operativeId, completingRole);
  if (!opCheck.valid) {
    throw new Error(opCheck.reason);
  }
  const { environId, planetId } = state.operatives[params.operativeId]!;
  if (environId === null) {
    throw new Error(`Operative "${params.operativeId}" is not in an environ.`);
  }
  if (isMissionCodeNegatedInEnviron(state, environId, "I")) {
    throw new Error(`Mission code "I" is negated in environ "${environId}".`);
  }
  if (completingRole === "hegemony") {
    return applyHegemonyHqIntelGain(state);
  }

  if (!hasAvailableInsurgentIntelReward(state)) {
    const { state: withBeat, beat } = appendPresentationBeat(state, {
      kind: "galactic.intel_no_reward_available",
      actorRole: "insurgent",
      procedureRoot: "galactic.missions",
      summary:
        "Insurgent completed Galactic Intelligence, but no unrevealed secret, assignment card, or hidden Hegemony stack remains.",
      detail: { role: "insurgent", rewardAvailable: false },
    });
    return { state: withBeat, beats: [beat], detail: { rewardAvailable: false } };
  }

  const nextState: GalacticState = {
    ...state,
    pendingIntelRewardRole: "insurgent",
    pendingIntelRewardOrigin: Object.freeze({
      operativeId: params.operativeId,
      environId,
      planetId,
    }),
  };
  const { state: withBeat, beat } = appendPresentationBeat(nextState, {
    kind: "galactic.intel_reward_pending",
    actorRole: "insurgent",
    procedureRoot: "galactic.missions",
    summary: "Insurgent completed Galactic Intelligence and may choose 1 of 3 intelligence rewards.",
    detail: { role: "insurgent", rewardAvailable: true },
  });
  return { state: withBeat, beats: [beat], detail: { rewardAvailable: true } };
}

export function validateChooseIntelReward(
  state: GalacticState,
  action: ChooseIntelRewardAction,
): GalacticValidationResult {
  if (state.pendingIntelRewardRole !== "insurgent") {
    return {
      valid: false,
      reason:
        "galactic.chooseIntelReward is exclusively available to Insurgent after completing Galactic Intelligence (Hegemony receives automatic HQ exclusions).",
    };
  }

  if (action.reward.kind === "inspect_secret") {
    const secret = Object.hasOwn(state.planetarySecrets, action.reward.planetId)
      ? state.planetarySecrets[action.reward.planetId]
      : undefined;
    if (secret === undefined || secret.permanentlyRemoved || secret.revealed) {
      return {
        valid: false,
        reason: `Planet "${action.reward.planetId}" does not have an unrevealed Planetary Secret to inspect.`,
      };
    }
    return { valid: true };
  }

  if (action.reward.kind === "peek_next_assignment") {
    const nextCardId =
      state.strategicAssignments.queueOrder[state.strategicAssignments.nextIndex];
    if (nextCardId === undefined) {
      return {
        valid: false,
        reason: "No unrevealed Strategic Assignment card remains in the queue to peek.",
      };
    }
    return { valid: true };
  }

  // reveal_hegemony_stack
  const rewardEnvironId = action.reward.environId;
  const hiddenUnits = Object.values(state.units).filter(
    (u) =>
      u.role === "hegemony" &&
      u.status === "on_map" &&
      u.environId === rewardEnvironId &&
      (!u.revealed || u.revealedUntilTurnEnd === true),
  );
  if (hiddenUnits.length === 0) {
    return {
      valid: false,
      reason: `No hidden Hegemony military stack exists in environ "${rewardEnvironId}".`,
    };
  }
  return { valid: true };
}

export function applyChooseIntelReward(
  state: GalacticState,
  action: ChooseIntelRewardAction,
): GalacticStepResult {
  const validation = validateChooseIntelReward(state, action);
  if (!validation.valid) {
    throw new Error(validation.reason);
  }

  if (action.reward.kind === "inspect_secret") {
    const secret = state.planetarySecrets[action.reward.planetId]!;
    const nextState: GalacticState = {
      ...state,
      pendingIntelRewardRole: null,
      pendingIntelRewardOrigin: null,
      planetarySecrets: {
        ...state.planetarySecrets,
        [action.reward.planetId]: Object.freeze({
          ...secret,
          inspectedByRoles: Array.from(new Set<Role>([...secret.inspectedByRoles, "insurgent"])),
        }),
      },
    };
    const { state: withBeat, beat } = appendPresentationBeat(nextState, {
      kind: "galactic.intel_secret_inspected",
      actorRole: "insurgent",
      procedureRoot: "galactic.missions",
      summary: `Insurgent privately inspected unrevealed Planetary Secret on "${action.reward.planetId}".`,
      detail: {
        planetId: action.reward.planetId,
        privateToRole: "insurgent",
      },
    });
    return { state: withBeat, beats: [beat], detail: { inspectedSecretId: secret.secretId } };
  }

  if (action.reward.kind === "peek_next_assignment") {
    const nextCardId =
      state.strategicAssignments.queueOrder[state.strategicAssignments.nextIndex]!;
    const nextState: GalacticState = {
      ...state,
      pendingIntelRewardRole: null,
      pendingIntelRewardOrigin: null,
      strategicAssignments: {
        ...state.strategicAssignments,
        // Strictly exposes ONLY the single next unrevealed card to Insurgent (role-private).
        insurgentPeekedCardId: nextCardId,
      },
    };
    const { state: withBeat, beat } = appendPresentationBeat(nextState, {
      kind: "galactic.intel_assignment_peeked",
      actorRole: "insurgent",
      procedureRoot: "galactic.missions",
      summary: "Insurgent privately peeked at the next unrevealed Strategic Assignment card.",
      detail: {
        privateToRole: "insurgent",
        peekedCardId: nextCardId,
      },
    });
    return { state: withBeat, beats: [beat], detail: { peekedCardId: nextCardId } };
  }

  // reveal_hegemony_stack
  const updatedUnits: Record<UnitId, GalacticUnitState> = { ...state.units };
  const revealedIds: UnitId[] = [];
  for (const uid of Object.keys(state.units).sort(compareOrdinal)) {
    const unit = state.units[uid]!;
    if (
      unit.role === "hegemony" &&
      unit.status === "on_map" &&
      unit.environId === action.reward.environId &&
      (!unit.revealed || unit.revealedUntilTurnEnd === true)
    ) {
      updatedUnits[unit.id] = { ...unit, revealed: true, revealedUntilTurnEnd: false };
      revealedIds.push(unit.id);
    }
  }

  const nextState: GalacticState = {
    ...state,
    pendingIntelRewardRole: null,
    pendingIntelRewardOrigin: null,
    units: updatedUnits,
  };
  const { state: withBeat, beat } = appendPresentationBeat(nextState, {
    kind: "galactic.intel_stack_revealed",
    actorRole: "insurgent",
    procedureRoot: "galactic.missions",
    summary: `Insurgent revealed ${revealedIds.length} hidden Hegemony unit(s) in "${action.reward.environId}".`,
    detail: {
      environId: action.reward.environId,
      revealedUnitIds: revealedIds,
    },
    patches: [makePatch("units_revealed", revealedIds)],
  });
  return { state: withBeat, beats: [beat], detail: { revealedUnitIds: revealedIds } };
}

// ============================================================================
// 3. Resource Theft (`galactic.resourceTheft`, 199 cap)
// ============================================================================

/**
 * Marks a successful Insurgent Resource Theft mission as pending reward resolution.
 */
export function resolveResourceTheftMissionCompletion(
  state: GalacticState,
  params: { readonly operativeId: OperativeId; readonly targetPlanetId: PlanetId },
): GalacticStepResult {
  const opCheck = validateOperativeAvailableForMission(state, params.operativeId, "insurgent");
  if (!opCheck.valid) {
    throw new Error(opCheck.reason);
  }
  const opEnvironId = state.operatives[params.operativeId]?.environId;
  if (isMissionCodeNegatedInEnviron(state, opEnvironId, "H")) {
    throw new Error(`Mission code "H" is negated in environ "${opEnvironId}".`);
  }
  const planet = Object.hasOwn(state.planets, params.targetPlanetId)
    ? state.planets[params.targetPlanetId]
    : undefined;
  if (planet === undefined || planet.politicalState === "destroyed") {
    throw new Error(`Target planet "${params.targetPlanetId}" is invalid or destroyed.`);
  }
  const nextState: GalacticState = {
    ...state,
    pendingResourceTheft: Object.freeze({
      operativeId: params.operativeId,
      targetPlanetId: params.targetPlanetId,
    }),
  };
  const { state: withBeat, beat } = appendPresentationBeat(nextState, {
    kind: "galactic.resource_theft_pending",
    actorRole: "insurgent",
    procedureRoot: "galactic.missions",
    summary: `Insurgent Resource Theft ready to resolve on "${params.targetPlanetId}".`,
    detail: {
      operativeId: params.operativeId,
      targetPlanetId: params.targetPlanetId,
    },
  });
  return { state: withBeat, beats: [beat] };
}

export function validateResourceTheft(
  state: GalacticState,
  action: ResourceTheftAction,
): GalacticValidationResult {
  if (state.pendingResourceTheft === null) {
    return {
      valid: false,
      reason: "galactic.resourceTheft requires a pending successful Resource Theft mission resolution.",
    };
  }
  if (
    state.pendingResourceTheft.operativeId !== action.operativeId ||
    state.pendingResourceTheft.targetPlanetId !== action.targetPlanetId
  ) {
    return {
      valid: false,
      reason: `Resource Theft action must match pending resolution (${state.pendingResourceTheft.operativeId} on "${state.pendingResourceTheft.targetPlanetId}").`,
    };
  }
  if (action.skip === true) {
    return { valid: true };
  }
  const opCheck = validateOperativeAvailableForMission(state, action.operativeId, "insurgent");
  if (!opCheck.valid) {
    return opCheck;
  }
  const opEnvironId = state.operatives[action.operativeId]?.environId;
  if (isMissionCodeNegatedInEnviron(state, opEnvironId, "H")) {
    return {
      valid: false,
      reason: `Mission code "H" is negated in environ "${opEnvironId}".`,
    };
  }
  const planet = Object.hasOwn(state.planets, action.targetPlanetId)
    ? state.planets[action.targetPlanetId]
    : undefined;
  if (planet === undefined || planet.politicalState === "destroyed") {
    return { valid: false, reason: `Target planet "${action.targetPlanetId}" is invalid or destroyed.` };
  }
  return { valid: true };
}

export function applyResourceTheft(
  state: GalacticState,
  action: ResourceTheftAction,
): GalacticStepResult {
  const validation = validateResourceTheft(state, action);
  if (!validation.valid) {
    throw new Error(validation.reason);
  }

  if (action.skip === true) {
    const nextState: GalacticState = {
      ...state,
      pendingResourceTheft: null,
    };
    const { state: withBeat, beat } = appendPresentationBeat(nextState, {
      kind: "galactic.resource_theft_skipped",
      actorRole: "insurgent",
      procedureRoot: "galactic.missions",
      summary: `Insurgent skipped Resource Theft on "${action.targetPlanetId}".`,
      detail: {
        operativeId: action.operativeId,
        targetPlanetId: action.targetPlanetId,
        skipped: true,
      },
    });
    return { state: withBeat, beats: [beat] };
  }

  const planet = state.planets[action.targetPlanetId]!;
  // Authoritative theft yield derived from target planet's taxValue.
  const authoritativeYield = Math.max(0, Math.floor(planet.taxValue));
  const deduct = Boolean(action.deductFromHegemony);
  const actualStolen = deduct
    ? Math.min(authoritativeYield, state.resources.hegemony)
    : authoritativeYield;

  const nextInsurgent = clampRoleResources(
    state,
    "insurgent",
    state.resources.insurgent + actualStolen,
  );
  const nextHegemony = deduct
    ? clampRoleResources(state, "hegemony", state.resources.hegemony - actualStolen)
    : state.resources.hegemony;

  const nextState: GalacticState = {
    ...state,
    pendingResourceTheft: null,
    resources: {
      hegemony: nextHegemony,
      insurgent: nextInsurgent,
    },
  };

  const { state: withBeat, beat } = appendPresentationBeat(nextState, {
    kind: "galactic.resource_theft_resolved",
    actorRole: "insurgent",
    procedureRoot: "galactic.missions",
    summary: `Insurgent Resource Theft on "${action.targetPlanetId}" accrued ${actualStolen} resource(s).`,
    detail: {
      operativeId: action.operativeId,
      targetPlanetId: action.targetPlanetId,
      amountStolen: actualStolen,
      resultingHegemonyResources: nextHegemony,
    },
  });

  return { state: withBeat, beats: [beat] };
}

// ============================================================================
// 4. Orbital Strike (`galactic.orbitalStrike`)
// ============================================================================

export function computeOrbitalStrikeDifficulty(state: GalacticState, targetPlanetId: string): number {
  const planet = Object.hasOwn(state.planets, targetPlanetId)
    ? state.planets[targetPlanetId]
    : undefined;
  const pdbDefense =
    planet !== undefined && planet.pdbStatus === "up"
      ? Math.max(0, Math.min(2, planet.pdbLevel + (planet.effectivePdbLevelDelta ?? 0)))
      : 0;
  return 6 + pdbDefense;
}

/**
 * Authorizes a single Orbital Strike mission attempt to be resolved by `galactic.orbitalStrike`.
 */
export function authorizeOrbitalStrikeAttempt(
  state: GalacticState,
  params: PendingOrbitalStrikeState,
): GalacticStepResult {
  const syncedState = expireGalacticOperativeStatModifiers(state);
  const opCheck = validateOperativeAvailableForMission(
    syncedState,
    params.operativeId,
    params.actorRole,
  );
  if (!opCheck.valid) {
    throw new Error(opCheck.reason);
  }
  const planet = Object.hasOwn(syncedState.planets, params.targetPlanetId)
    ? syncedState.planets[params.targetPlanetId]
    : undefined;
  const environ = Object.hasOwn(syncedState.environs, params.targetEnvironId)
    ? syncedState.environs[params.targetEnvironId]
    : undefined;
  if (planet === undefined || planet.politicalState === "destroyed") {
    throw new Error(`Target planet "${params.targetPlanetId}" is invalid or destroyed.`);
  }
  if (environ === undefined || environ.planetId !== planet.id) {
    throw new Error(
      `Target environ "${params.targetEnvironId}" does not belong to "${params.targetPlanetId}".`,
    );
  }
  const opEnvironId = syncedState.operatives[params.operativeId]?.environId;
  if (
    isMissionCodeNegatedInEnviron(syncedState, params.targetEnvironId, "J") ||
    isMissionCodeNegatedInEnviron(syncedState, opEnvironId, "J")
  ) {
    throw new Error(`Mission code "J" is negated in this environ.`);
  }
  const nextState: GalacticState = {
    ...syncedState,
    pendingOrbitalStrike: Object.freeze({ ...params }),
  };
  const { state: withBeat, beat } = appendPresentationBeat(nextState, {
    kind: "galactic.orbital_strike_authorized",
    actorRole: params.actorRole,
    procedureRoot: "galactic.missions",
    summary: `Authorized Orbital Strike attempt by "${params.operativeId}" on "${params.targetEnvironId}".`,
    detail: {
      actorRole: params.actorRole,
      operativeId: params.operativeId,
      targetPlanetId: params.targetPlanetId,
      targetEnvironId: params.targetEnvironId,
    },
  });
  return { state: withBeat, beats: [beat] };
}

export function validateOrbitalStrike(
  state: GalacticState,
  action: OrbitalStrikeAction,
): GalacticValidationResult {
  if (
    state.pendingOrbitalStrike === null ||
    state.pendingOrbitalStrike.actorRole !== action.actorRole ||
    state.pendingOrbitalStrike.operativeId !== action.operativeId ||
    state.pendingOrbitalStrike.targetPlanetId !== action.targetPlanetId ||
    state.pendingOrbitalStrike.targetEnvironId !== action.targetEnvironId
  ) {
    return {
      valid: false,
      reason: "galactic.orbitalStrike requires an authorized Orbital Strike mission attempt.",
    };
  }
  if (action.abort === true) {
    return { valid: true };
  }
  const opCheck = validateOperativeAvailableForMission(state, action.operativeId, action.actorRole);
  if (!opCheck.valid) {
    return opCheck;
  }
  const planet = Object.hasOwn(state.planets, action.targetPlanetId)
    ? state.planets[action.targetPlanetId]
    : undefined;
  const environ = Object.hasOwn(state.environs, action.targetEnvironId)
    ? state.environs[action.targetEnvironId]
    : undefined;
  if (planet === undefined || planet.politicalState === "destroyed") {
    return { valid: false, reason: `Target planet "${action.targetPlanetId}" is invalid or destroyed.` };
  }
  if (environ === undefined || environ.planetId !== planet.id) {
    return { valid: false, reason: `Target environ "${action.targetEnvironId}" does not belong to "${action.targetPlanetId}".` };
  }
  const opEnvironId = state.operatives[action.operativeId]?.environId;
  if (
    isMissionCodeNegatedInEnviron(state, action.targetEnvironId, "J") ||
    isMissionCodeNegatedInEnviron(state, opEnvironId, "J")
  ) {
    return {
      valid: false,
      reason: `Mission code "J" is negated in this environ.`,
    };
  }
  return { valid: true };
}

/**
 * Trusted/internal orbital strike resolver allowing deterministic die injection for unit tests,
 * while computing difficulty authoritatively from planet PDB state.
 */
export function resolveOrbitalStrikeWithRoll(
  state: GalacticState,
  action: OrbitalStrikeAction,
  forcedRoll?: number,
): GalacticStepResult {
  const syncedState = expireGalacticOperativeStatModifiers(state);
  const validation = validateOrbitalStrike(syncedState, action);
  if (!validation.valid) {
    throw new Error(validation.reason);
  }

  if (action.abort === true) {
    const nextState: GalacticState = {
      ...syncedState,
      pendingOrbitalStrike: null,
    };
    const { state: withBeat, beat } = appendPresentationBeat(nextState, {
      kind: "galactic.orbital_strike_aborted",
      actorRole: action.actorRole,
      procedureRoot: "galactic.missions",
      summary: `${action.actorRole} aborted Orbital Strike on "${action.targetEnvironId}".`,
      detail: {
        actorRole: action.actorRole,
        operativeId: action.operativeId,
        targetPlanetId: action.targetPlanetId,
        targetEnvironId: action.targetEnvironId,
        aborted: true,
      },
    });
    return { state: withBeat, beats: [beat], detail: { aborted: true } };
  }

  const op = syncedState.operatives[action.operativeId]!;
  const attrValue = getEffectiveGalacticOperativeStat(
    op,
    action.attributeUsed === "spaceLeadership" ? "spaceLeadership" : "navigation",
    { missionCode: "J" },
  );
  const difficulty = computeOrbitalStrikeDifficulty(syncedState, action.targetPlanetId);

  let roll: number;
  let nextRng = syncedState.rng;
  if (forcedRoll !== undefined) {
    roll = forcedRoll;
  } else {
    const drawn = rollDieRouted(syncedState.rng, 6, { legacyStream: "dice", v3Domain: "combat" });
    roll = drawn.value;
    nextRng = drawn.next;
  }

  const total = roll + attrValue;
  const targetEnviron = syncedState.environs[action.targetEnvironId]!;
  const updatedUnits: Record<UnitId, GalacticUnitState> = { ...syncedState.units };
  let outcomeBand: "full_success" | "partial_suppression" | "zero_success_counterfire";
  let eliminatedUnitId: UnitId | null = null;
  let eliminatedUnitDisclosure: EliminatedUnitDisclosure | null = null;
  let updatedOp = op;
  let updatedEnviron = targetEnviron;

  let counterfireEliminated = false;
  let counterfireTriggered = false;

  if (total >= difficulty) {
    outcomeBand = "full_success";
    updatedEnviron = { ...targetEnviron, suppressed: true, suppressedUntilTurn: syncedState.turn };
    const enemyUnitId = Object.keys(syncedState.units)
      .sort(compareOrdinal)
      .find((uid) => {
        const u = syncedState.units[uid]!;
        return (
          u.status === "on_map" &&
          u.environId === action.targetEnvironId &&
          u.role !== action.actorRole
        );
      });
    const enemyUnit = enemyUnitId !== undefined ? syncedState.units[enemyUnitId] : undefined;
    if (enemyUnit !== undefined) {
      const eliminated = eliminateGalacticUnitWithReveal(syncedState, enemyUnit);
      updatedUnits[enemyUnit.id] = eliminated.unit;
      eliminatedUnitId = enemyUnit.id;
      eliminatedUnitDisclosure = eliminated.disclosure;
    }
  } else if (total >= difficulty - 2) {
    outcomeBand = "partial_suppression";
    updatedEnviron = { ...targetEnviron, suppressed: true, suppressedUntilTurn: syncedState.turn };
  } else {
    outcomeBand = "zero_success_counterfire";
    counterfireTriggered = true;
    const nextWounds = op.wounds + 1;
    const eliminated = nextWounds >= getEffectiveGalacticOperativeStat(op, "endurance");
    counterfireEliminated = eliminated;
    updatedOp = {
      ...op,
      wounds: nextWounds,
      detected: true,
      lane: eliminated ? "eliminated" : op.lane,
      planetId: eliminated ? null : op.planetId,
      environId: eliminated ? null : op.environId,
    };
  }

  let nextOperatives: Record<OperativeId, GalacticOperativeState> = {
    ...syncedState.operatives,
    [op.id]: updatedOp,
  };
  if (counterfireTriggered) {
    // Counterfire exposes the striker's stack whether or not the striker survives, so propagate
    // from the environ the strike was launched from.
    nextOperatives = propagateGalacticMissionStackDetection(nextOperatives, op.environId, op.role);
    if (counterfireEliminated) {
      nextOperatives = clearDanglingQuestioningReferences(nextOperatives);
    }
  }

  const nextPlanets =
    eliminatedUnitId !== null
      ? recomputeGalacticPlanetsControl(syncedState.planets, updatedUnits, syncedState.ruleset, [
          action.targetPlanetId,
        ])
      : syncedState.planets;

  const nextPossessions = counterfireEliminated
    ? syncGalacticPossessionsOwnership(syncedState, nextOperatives)
    : undefined;
  const nextState: GalacticState = {
    ...syncedState,
    pendingOrbitalStrike: null,
    rng: nextRng,
    planets: nextPlanets,
    units: updatedUnits,
    environs: {
      ...syncedState.environs,
      [targetEnviron.id]: updatedEnviron,
    },
    operatives: nextOperatives,
    ...(nextPossessions !== undefined ? { possessions: nextPossessions } : {}),
    ...(counterfireEliminated
      ? {
          pendingQuestioningResolution: syncPendingQuestioningResolution(
            syncedState,
            nextOperatives,
          ),
        }
      : {}),
  };

  const { state: withBeat, beat } = appendPresentationBeat(nextState, {
    kind: "galactic.orbital_strike_resolved",
    actorRole: action.actorRole,
    procedureRoot: "galactic.missions",
    summary: `Orbital Strike on "${action.targetEnvironId}" resolved as ${outcomeBand} (roll ${roll} + ${attrValue} = ${total} vs ${difficulty}).`,
    detail: {
      outcomeBand,
      roll,
      attrValue,
      total,
      difficulty,
      eliminatedUnitId,
      eliminatedUnit: eliminatedUnitDisclosure,
      operativeExposed: updatedOp.detected,
      operativeWounds: updatedOp.wounds,
    },
    patches:
      eliminatedUnitDisclosure !== null
        ? [makePatch("unit_eliminated", [eliminatedUnitDisclosure.unitId])]
        : [],
  });

  return {
    state: withBeat,
    beats: [beat],
    detail: {
      outcomeBand,
      total,
      difficulty,
      eliminatedUnitId,
      eliminatedUnit: eliminatedUnitDisclosure,
    },
  };
}

/**
 * Public Orbital Strike handler: always uses host RNG and authoritative difficulty.
 */
export function applyOrbitalStrike(
  state: GalacticState,
  action: OrbitalStrikeAction,
): GalacticStepResult {
  return resolveOrbitalStrikeWithRoll(state, action);
}

// ============================================================================
// 5. Special Quest (`galactic.specialQuest`)
// ============================================================================

/** Quest flags are campaign-authored names, so inherited object properties must never match. */
function hasQuestFlag(state: GalacticState, flag: string): boolean {
  return (
    Object.hasOwn(state.questProgress.flags, flag) && state.questProgress.flags[flag] === true
  );
}

/**
 * Marks a successful Special Quest mission completion so `galactic.specialQuest` can consume it
 * once to apply progression flags and rewards.
 */
export function resolveSpecialQuestMissionCompletion(
  state: GalacticState,
  params: PendingSpecialQuestState,
): GalacticStepResult {
  const opCheck = validateOperativeAvailableForMission(state, params.operativeId, "insurgent");
  if (!opCheck.valid) {
    throw new Error(opCheck.reason);
  }
  const questOpEnvId = state.operatives[params.operativeId]?.environId;
  if (isMissionCodeNegatedInEnviron(state, questOpEnvId, "Q")) {
    throw new Error(`Mission code "Q" is negated in environ "${questOpEnvId}".`);
  }
  const planet = Object.hasOwn(state.planets, params.targetPlanetId)
    ? state.planets[params.targetPlanetId]
    : undefined;
  if (planet === undefined || planet.politicalState === "destroyed") {
    throw new Error(`Target planet "${params.targetPlanetId}" is invalid or destroyed.`);
  }
  const catalog = state.questCatalog;
  if (catalog === undefined || !Object.hasOwn(catalog, params.questId)) {
    throw new Error(`Unknown Special Quest "${params.questId}".`);
  }
  if (state.questProgress.completedQuestIds.includes(params.questId)) {
    throw new Error(`Special Quest "${params.questId}" has already been completed.`);
  }
  const questDef = catalog[params.questId]!;
  for (const reqFlag of questDef.requiredFlags ?? []) {
    if (!hasQuestFlag(state, reqFlag)) {
      throw new Error(
        `Special Quest "${params.questId}" missing required progression flag "${reqFlag}".`,
      );
    }
  }
  const nextState: GalacticState = {
    ...state,
    pendingSpecialQuest: Object.freeze({ ...params }),
  };
  const { state: withBeat, beat } = appendPresentationBeat(nextState, {
    kind: "galactic.special_quest_pending",
    actorRole: "insurgent",
    procedureRoot: "galactic.missions",
    summary: `Special Quest "${params.questId}" mission succeeded on "${params.targetPlanetId}".`,
    detail: {
      questId: params.questId,
      operativeId: params.operativeId,
      targetPlanetId: params.targetPlanetId,
    },
  });
  return { state: withBeat, beats: [beat] };
}

export function validateSpecialQuest(
  state: GalacticState,
  action: SpecialQuestAction,
): GalacticValidationResult {
  if (
    state.pendingSpecialQuest === null ||
    state.pendingSpecialQuest.questId !== action.questId ||
    state.pendingSpecialQuest.operativeId !== action.operativeId ||
    state.pendingSpecialQuest.targetPlanetId !== action.targetPlanetId
  ) {
    return {
      valid: false,
      reason: "galactic.specialQuest requires a pending successful Special Quest mission completion.",
    };
  }
  if (action.defer === true) {
    return { valid: true };
  }
  const opCheck = validateOperativeAvailableForMission(state, action.operativeId, "insurgent");
  if (!opCheck.valid) {
    return opCheck;
  }
  const questOpEnvId = state.operatives[action.operativeId]?.environId;
  if (isMissionCodeNegatedInEnviron(state, questOpEnvId, "Q")) {
    return {
      valid: false,
      reason: `Mission code "Q" is negated in environ "${questOpEnvId}".`,
    };
  }
  const planet = Object.hasOwn(state.planets, action.targetPlanetId)
    ? state.planets[action.targetPlanetId]
    : undefined;
  if (planet === undefined || planet.politicalState === "destroyed") {
    return { valid: false, reason: `Target planet "${action.targetPlanetId}" is invalid or destroyed.` };
  }
  const catalog = state.questCatalog;
  if (catalog === undefined || !Object.hasOwn(catalog, action.questId)) {
    return { valid: false, reason: `Unknown Special Quest "${action.questId}".` };
  }
  if (state.questProgress.completedQuestIds.includes(action.questId)) {
    return { valid: false, reason: `Special Quest "${action.questId}" has already been completed.` };
  }
  const questDef = catalog[action.questId]!;
  for (const reqFlag of questDef.requiredFlags ?? []) {
    if (!hasQuestFlag(state, reqFlag)) {
      return {
        valid: false,
        reason: `Special Quest "${action.questId}" missing required progression flag "${reqFlag}".`,
      };
    }
  }
  return { valid: true };
}

export function applySpecialQuest(
  state: GalacticState,
  action: SpecialQuestAction,
): GalacticStepResult {
  const validation = validateSpecialQuest(state, action);
  if (!validation.valid) {
    throw new Error(validation.reason);
  }

  if (action.defer === true) {
    const nextState: GalacticState = {
      ...state,
      pendingSpecialQuest: null,
    };
    const { state: withBeat, beat } = appendPresentationBeat(nextState, {
      kind: "galactic.special_quest_deferred",
      actorRole: "insurgent",
      procedureRoot: "galactic.missions",
      summary: `Insurgent deferred Special Quest "${action.questId}" on "${action.targetPlanetId}".`,
      detail: {
        questId: action.questId,
        operativeId: action.operativeId,
        targetPlanetId: action.targetPlanetId,
        deferred: true,
      },
    });
    return { state: withBeat, beats: [beat] };
  }

  const questDef = state.questCatalog![action.questId]!;
  // `Object.fromEntries` defines own properties even for names such as `__proto__`.
  const nextFlags: Readonly<Record<string, boolean>> = Object.fromEntries([
    ...Object.entries(state.questProgress.flags),
    ...(questDef.setFlags ?? []).map((flag) => [flag, true] as const),
  ]);

  const rewardResources = Math.max(0, questDef.rewardResources ?? 0);
  const nextInsurgentResources = clampRoleResources(
    state,
    "insurgent",
    state.resources.insurgent + rewardResources,
  );

  const nextState: GalacticState = {
    ...state,
    pendingSpecialQuest: null,
    resources: {
      ...state.resources,
      insurgent: nextInsurgentResources,
    },
    questProgress: {
      completedQuestIds: [...state.questProgress.completedQuestIds, action.questId],
      flags: nextFlags,
    },
  };

  const { state: withBeat, beat } = appendPresentationBeat(nextState, {
    kind: "galactic.special_quest_resolved",
    actorRole: "insurgent",
    procedureRoot: "galactic.missions",
    summary: `Insurgent completed Special Quest "${action.questId}" on "${action.targetPlanetId}".`,
    detail: {
      questId: action.questId,
      operativeId: action.operativeId,
      targetPlanetId: action.targetPlanetId,
      choiceId: action.choiceId ?? null,
      setFlags: questDef.setFlags ?? [],
      rewardResources,
    },
  });

  return { state: withBeat, beats: [beat] };
}
