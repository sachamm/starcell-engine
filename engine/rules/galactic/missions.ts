/**
 * Tier 3 Galactic Missions (`docs/RULES_SPEC_T3.md` §7):
 * 1. `galactic.questionPrisoner` (Q, hegemony, environ_size, intelligence)
 * 2. `galactic.chooseIntelReward` (I galactic, role-split: Hegemony automatic HQ exclusions vs Insurgent 3-way reward)
 * 3. `galactic.resourceTheft` (H, insurgent, alternate_draw, intelligence, 199 cap)
 * 4. `galactic.orbitalStrike` (J, insurgent/hegemony, direct_check, spaceLeadership/navigation)
 * 5. `galactic.specialQuest` (Q quest, insurgent, environ_size, progression flags & rewards)
 */

import type { EntityId, OperativeId, Role, UnitId } from "../../core/ids.js";
import { rollDie } from "../../core/rng.js";
import { appendPresentationBeat, makePatch } from "./beats.js";
import { clampRoleResources } from "./economy.js";
import { applyHegemonyHqIntelGain } from "./hq-fixed.js";
import type {
  ChooseIntelRewardAction,
  GalacticState,
  GalacticStepResult,
  GalacticUnitState,
  GalacticValidationResult,
  OrbitalStrikeAction,
  QuestionPrisonerAction,
  ResourceTheftAction,
  SpecialQuestAction,
} from "./types.js";

// ============================================================================
// 1. Question Prisoner (`galactic.questionPrisoner`)
// ============================================================================

/**
 * Checks whether an operative (guard or prisoner) is excluded from other missions
 * due to active prisoner questioning.
 */
export function isOperativeExcludedByQuestioning(
  state: GalacticState,
  operativeId: OperativeId,
): boolean {
  const op = state.operatives[operativeId];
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
  const prisoner = state.operatives[prisonerId];
  if (prisoner === undefined) {
    return false;
  }
  return prisoner.disturbedThisTurn;
}

export function validateQuestionPrisoner(
  state: GalacticState,
  action: QuestionPrisonerAction,
): GalacticValidationResult {
  const interrogator = state.operatives[action.interrogatorId];
  const prisoner = state.operatives[action.prisonerId];
  if (interrogator === undefined || interrogator.role !== "hegemony" || interrogator.lane === "eliminated") {
    return { valid: false, reason: `Interrogator "${action.interrogatorId}" must be an active Hegemony operative.` };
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
  if (action.mode === "suspend_and_heal_choice" && action.allowPrisonerHealing === undefined) {
    return {
      valid: false,
      reason: "Suspended questioning requires explicit owner-controlled allowPrisonerHealing decision.",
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
    const nextState: GalacticState = {
      ...state,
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
    const healedWounds = allowHeal ? Math.max(0, prisoner.wounds - 1) : prisoner.wounds;
    const nextState: GalacticState = {
      ...state,
      operatives: {
        ...state.operatives,
        [interrogator.id]: {
          ...interrogator,
          questioningPrisonerId: null,
        },
        [prisoner.id]: {
          ...prisoner,
          wounds: healedWounds,
          disturbedThisTurn: !allowHeal,
          suspendedQuestioningHealingPending: false,
        },
      },
    };
    const { state: withBeat, beat } = appendPresentationBeat(nextState, {
      kind: "galactic.question_prisoner_suspended",
      actorRole: "hegemony",
      procedureRoot: "galactic.missions",
      summary: allowHeal
        ? `Questioning suspended: owner permitted prisoner "${prisoner.id}" to heal.`
        : `Questioning suspended: owner withheld healing for prisoner "${prisoner.id}".`,
      detail: {
        interrogatorId: interrogator.id,
        prisonerId: prisoner.id,
        allowPrisonerHealing: allowHeal,
        resultingWounds: healedWounds,
      },
    });
    return { state: withBeat, beats: [beat] };
  }

  // mode === "resolve": completes questioning, keeps prisoner disturbed, yields Hegemony HQ intel gain.
  let nextState: GalacticState = {
    ...state,
    operatives: {
      ...state.operatives,
      [interrogator.id]: {
        ...interrogator,
        questioningPrisonerId: null,
      },
      [prisoner.id]: {
        ...prisoner,
        disturbedThisTurn: true,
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
 * Resolves a completed Galactic Intelligence (`I`) mission with strict role-split:
 * - Hegemony: host-automatic 2-planet HQ exclusions (NEVER opens `galactic.chooseIntelReward`).
 * - Insurgent: opens `pendingIntelRewardRole = "insurgent"` for 3-way `galactic.chooseIntelReward`.
 */
export function resolveGalacticIntelligenceCompletion(
  state: GalacticState,
  completingRole: Role,
): GalacticStepResult {
  if (completingRole === "hegemony") {
    return applyHegemonyHqIntelGain(state);
  }

  const nextState: GalacticState = {
    ...state,
    pendingIntelRewardRole: "insurgent",
  };
  const { state: withBeat, beat } = appendPresentationBeat(nextState, {
    kind: "galactic.intel_reward_pending",
    actorRole: "insurgent",
    procedureRoot: "galactic.missions",
    summary: "Insurgent completed Galactic Intelligence and may choose 1 of 3 intelligence rewards.",
    detail: { role: "insurgent" },
  });
  return { state: withBeat, beats: [beat] };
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
    const secret = state.planetarySecrets[action.reward.planetId];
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
      !u.revealed,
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
  for (const unit of Object.values(state.units)) {
    if (
      unit.role === "hegemony" &&
      unit.status === "on_map" &&
      unit.environId === action.reward.environId &&
      !unit.revealed
    ) {
      updatedUnits[unit.id] = { ...unit, revealed: true };
      revealedIds.push(unit.id);
    }
  }

  const nextState: GalacticState = {
    ...state,
    pendingIntelRewardRole: null,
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

export function validateResourceTheft(
  state: GalacticState,
  action: ResourceTheftAction,
): GalacticValidationResult {
  const op = state.operatives[action.operativeId];
  if (op === undefined || op.role !== "insurgent" || op.lane === "eliminated" || op.lane === "prisoner") {
    return { valid: false, reason: `Operative "${action.operativeId}" must be an active Insurgent operative.` };
  }
  const planet = state.planets[action.targetPlanetId];
  if (planet === undefined || planet.politicalState === "destroyed") {
    return { valid: false, reason: `Target planet "${action.targetPlanetId}" is invalid or destroyed.` };
  }
  if (!Number.isInteger(action.amountStolen) || action.amountStolen < 0) {
    return { valid: false, reason: "amountStolen must be a non-negative integer." };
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

  const deduct = Boolean(action.deductFromHegemony);
  const actualStolen = deduct
    ? Math.min(action.amountStolen, state.resources.hegemony)
    : action.amountStolen;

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
    resources: {
      hegemony: nextHegemony,
      insurgent: nextInsurgent,
    },
  };

  const { state: withBeat, beat } = appendPresentationBeat(nextState, {
    kind: "galactic.resource_theft_resolved",
    actorRole: "insurgent",
    procedureRoot: "galactic.missions",
    summary: `Insurgent Resource Theft on "${action.targetPlanetId}" accrued ${actualStolen} resource(s) (capped at ${nextInsurgent}).`,
    detail: {
      operativeId: action.operativeId,
      targetPlanetId: action.targetPlanetId,
      amountStolen: actualStolen,
      resultingInsurgentResources: nextInsurgent,
      resultingHegemonyResources: nextHegemony,
    },
  });

  return { state: withBeat, beats: [beat] };
}

// ============================================================================
// 4. Orbital Strike (`galactic.orbitalStrike`)
// ============================================================================

export function validateOrbitalStrike(
  state: GalacticState,
  action: OrbitalStrikeAction,
): GalacticValidationResult {
  const op = state.operatives[action.operativeId];
  if (op === undefined || op.role !== action.actorRole || op.lane === "eliminated" || op.lane === "prisoner") {
    return { valid: false, reason: `Operative "${action.operativeId}" must be an active ${action.actorRole} operative.` };
  }
  const planet = state.planets[action.targetPlanetId];
  const environ = state.environs[action.targetEnvironId];
  if (planet === undefined || planet.politicalState === "destroyed") {
    return { valid: false, reason: `Target planet "${action.targetPlanetId}" is invalid or destroyed.` };
  }
  if (environ === undefined || environ.planetId !== planet.id) {
    return { valid: false, reason: `Target environ "${action.targetEnvironId}" does not belong to "${action.targetPlanetId}".` };
  }
  return { valid: true };
}

/**
 * Resolves Orbital Strike (`J`, `direct_check`, `spaceLeadership` / `navigation`):
 * - `total >= difficulty` -> full/partial success: damages/suppresses target environ & enemy unit.
 * - `total < difficulty && total >= difficulty - 2` -> partial success: suppression without unit elimination.
 * - `total < difficulty - 2` -> zero-success: counterfire wound + operative exposure (`detected = true`).
 */
export function applyOrbitalStrike(
  state: GalacticState,
  action: OrbitalStrikeAction,
): GalacticStepResult {
  const validation = validateOrbitalStrike(state, action);
  if (!validation.valid) {
    throw new Error(validation.reason);
  }

  const op = state.operatives[action.operativeId]!;
  const attrValue =
    action.attributeUsed === "spaceLeadership" ? op.spaceLeadership : op.navigation;

  let roll: number;
  let nextRng = state.rng;
  if (action.forcedRoll !== undefined) {
    roll = action.forcedRoll;
  } else {
    const drawn = rollDie(state.rng, 6, "dice");
    roll = drawn.value;
    nextRng = drawn.next;
  }

  const total = roll + attrValue;
  const targetEnviron = state.environs[action.targetEnvironId]!;
  const updatedUnits: Record<UnitId, GalacticUnitState> = { ...state.units };
  let outcomeBand: "full_success" | "partial_suppression" | "zero_success_counterfire";
  let eliminatedUnitId: UnitId | null = null;
  let updatedOp = op;
  let updatedEnviron = targetEnviron;

  if (total >= action.difficulty) {
    outcomeBand = "full_success";
    updatedEnviron = { ...targetEnviron, suppressed: true };
    const enemyUnit = Object.values(state.units).find(
      (u) =>
        u.status === "on_map" &&
        u.environId === action.targetEnvironId &&
        u.role !== action.actorRole,
    );
    if (enemyUnit !== undefined) {
      updatedUnits[enemyUnit.id] = {
        ...enemyUnit,
        status: "eliminated",
        provinceId: null,
        planetId: null,
        environId: null,
      };
      eliminatedUnitId = enemyUnit.id;
    }
  } else if (total >= action.difficulty - 2) {
    outcomeBand = "partial_suppression";
    updatedEnviron = { ...targetEnviron, suppressed: true };
  } else {
    outcomeBand = "zero_success_counterfire";
    const nextWounds = op.wounds + 1;
    const eliminated = nextWounds >= op.maxEndurance;
    updatedOp = {
      ...op,
      wounds: nextWounds,
      detected: true,
      lane: eliminated ? "eliminated" : op.lane,
    };
  }

  const nextState: GalacticState = {
    ...state,
    rng: nextRng,
    units: updatedUnits,
    environs: {
      ...state.environs,
      [targetEnviron.id]: updatedEnviron,
    },
    operatives: {
      ...state.operatives,
      [op.id]: updatedOp,
    },
  };

  const { state: withBeat, beat } = appendPresentationBeat(nextState, {
    kind: "galactic.orbital_strike_resolved",
    actorRole: action.actorRole,
    procedureRoot: "galactic.missions",
    summary: `Orbital Strike on "${action.targetEnvironId}" resolved as ${outcomeBand} (roll ${roll} + ${attrValue} = ${total} vs ${action.difficulty}).`,
    detail: {
      outcomeBand,
      roll,
      attrValue,
      total,
      difficulty: action.difficulty,
      eliminatedUnitId,
      operativeExposed: updatedOp.detected,
      operativeWounds: updatedOp.wounds,
    },
  });

  return { state: withBeat, beats: [beat], detail: { outcomeBand, total, eliminatedUnitId } };
}

// ============================================================================
// 5. Special Quest (`galactic.specialQuest`)
// ============================================================================

export function validateSpecialQuest(
  state: GalacticState,
  action: SpecialQuestAction,
): GalacticValidationResult {
  const op = state.operatives[action.operativeId];
  if (op === undefined || op.role !== "insurgent" || op.lane === "eliminated" || op.lane === "prisoner") {
    return { valid: false, reason: `Operative "${action.operativeId}" must be an active Insurgent operative.` };
  }
  const planet = state.planets[action.targetPlanetId];
  if (planet === undefined || planet.politicalState === "destroyed") {
    return { valid: false, reason: `Target planet "${action.targetPlanetId}" is invalid or destroyed.` };
  }
  if (state.questProgress.completedQuestIds.includes(action.questId)) {
    return { valid: false, reason: `Special Quest "${action.questId}" has already been completed.` };
  }
  for (const reqFlag of action.requiredFlags ?? []) {
    if (!state.questProgress.flags[reqFlag]) {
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

  const nextFlags: Record<string, boolean> = { ...state.questProgress.flags };
  for (const flag of action.setFlags ?? []) {
    nextFlags[flag] = true;
  }

  const rewardResources = Math.max(0, action.rewardResources ?? 0);
  const nextInsurgentResources = clampRoleResources(
    state,
    "insurgent",
    state.resources.insurgent + rewardResources,
  );

  const nextState: GalacticState = {
    ...state,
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
      setFlags: action.setFlags ?? [],
      rewardResources,
      resultingInsurgentResources: nextInsurgentResources,
    },
  });

  return { state: withBeat, beats: [beat] };
}
