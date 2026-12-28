/**
 * Typed definitions, legal prompt builders, validators, and handlers for all
 * 18 Tier 3 Galactic `DecisionKind`s (`docs/RULES_SPEC_T3.md` §6.2).
 */

import type { Role } from "../../core/ids.js";
import { appendPresentationBeat } from "./beats.js";
import { expireGalacticOperativeStatModifiers } from "./events.js";
import {
  applyAdjustPdbPosture,
  applyDeclareTaxation,
  applyPayUpkeep,
  applyPurchaseUnits,
  hasTaxableScheduledProvince,
  validateAdjustPdbPosture,
  validateDeclareTaxation,
  validatePayUpkeep,
  validatePurchaseUnits,
} from "./economy.js";
import { applySetupDeploy, validateSetupDeploy } from "./fsm.js";
import {
  applyChooseIntelReward,
  applyOrbitalStrike,
  applyQuestionPrisoner,
  applyResourceTheft,
  applySpecialQuest,
  validateChooseIntelReward,
  validateOrbitalStrike,
  validateQuestionPrisoner,
  validateResourceTheft,
  validateSpecialQuest,
} from "./missions.js";
import {
  applyArchiveRemoveTrap,
  applyArrangeAssignments,
  applyDeclareAtrocity,
  applyEmergencyMove,
  applyPlaceSecrets,
  applyReconstructAssignments,
  applyRevealAssignment,
  applyRevealSecret,
  type AssignmentEventAnswer,
  prepareRevealAssignment,
  getSeatVisibleSecretChoiceOptions,
  validateArchiveRemoveTrap,
  validateArrangeAssignments,
  validateDeclareAtrocity,
  validateEmergencyMove,
  validatePlaceSecrets,
  validateReconstructAssignments,
  validateRevealAssignment,
  validateRevealSecret,
} from "./secrets-assignments-atrocities.js";
import type {
  GalacticAction,
  GalacticDecisionKind,
  GalacticDecisionPrompt,
  GalacticState,
  GalacticStepResult,
  GalacticValidationResult,
} from "./types.js";
import { GALACTIC_DECISION_KINDS } from "./types.js";
import { evaluateGalacticVictory } from "./victory.js";

export interface GalacticDecisionSpec<K extends GalacticDecisionKind = GalacticDecisionKind> {
  readonly kind: K;
  readonly subsystem: string;
  readonly defaultRole: Role | "active";
  readonly mandatory: boolean;
  readonly passLabel: string | null;
  validate(
    state: GalacticState,
    action: Extract<GalacticAction, { readonly kind: K }>,
  ): GalacticValidationResult;
  handle(
    state: GalacticState,
    action: Extract<GalacticAction, { readonly kind: K }>,
  ): GalacticStepResult;
}

export type GalacticDecisionRegistry = {
  readonly [K in GalacticDecisionKind]: GalacticDecisionSpec<K>;
};

export const GALACTIC_DECISION_REGISTRY: GalacticDecisionRegistry = Object.freeze({
  "galactic.setupPlaceSecrets": {
    kind: "galactic.setupPlaceSecrets",
    subsystem: "galactic_setup",
    defaultRole: "insurgent",
    mandatory: true,
    passLabel: null,
    validate: validatePlaceSecrets,
    handle: applyPlaceSecrets,
  },
  "galactic.setupArrangeAssignments": {
    kind: "galactic.setupArrangeAssignments",
    subsystem: "galactic_setup",
    defaultRole: "hegemony",
    mandatory: true,
    passLabel: null,
    validate: validateArrangeAssignments,
    handle: applyArrangeAssignments,
  },
  "galactic.setupDeploy": {
    kind: "galactic.setupDeploy",
    subsystem: "galactic_setup",
    defaultRole: "active",
    mandatory: true,
    passLabel: null,
    validate: validateSetupDeploy,
    handle: applySetupDeploy,
  },
  "galactic.declareTaxation": {
    kind: "galactic.declareTaxation",
    subsystem: "galactic_economy",
    defaultRole: "hegemony",
    mandatory: true,
    passLabel: null,
    validate: validateDeclareTaxation,
    handle: applyDeclareTaxation,
  },
  "galactic.payUpkeep": {
    kind: "galactic.payUpkeep",
    subsystem: "galactic_economy",
    defaultRole: "hegemony",
    mandatory: true,
    passLabel: null,
    validate: validatePayUpkeep,
    handle: applyPayUpkeep,
  },
  "galactic.purchaseUnits": {
    kind: "galactic.purchaseUnits",
    subsystem: "galactic_economy",
    defaultRole: "active",
    mandatory: false,
    passLabel: "Skip Purchases",
    validate: validatePurchaseUnits,
    handle: applyPurchaseUnits,
  },
  "galactic.adjustPdbPosture": {
    kind: "galactic.adjustPdbPosture",
    subsystem: "galactic_economy",
    defaultRole: "active",
    mandatory: false,
    passLabel: "Keep Current PDB Posture",
    validate: validateAdjustPdbPosture,
    handle: applyAdjustPdbPosture,
  },
  "galactic.revealAssignment": {
    kind: "galactic.revealAssignment",
    subsystem: "strategic_assignments",
    defaultRole: "hegemony",
    mandatory: true,
    passLabel: null,
    validate: validateRevealAssignment,
    handle: applyRevealAssignment,
  },
  "galactic.reconstructAssignments": {
    kind: "galactic.reconstructAssignments",
    subsystem: "strategic_assignments",
    defaultRole: "hegemony",
    mandatory: true,
    passLabel: null,
    validate: validateReconstructAssignments,
    handle: applyReconstructAssignments,
  },
  "galactic.emergencyMove": {
    kind: "galactic.emergencyMove",
    subsystem: "strategic_assignments",
    defaultRole: "hegemony",
    mandatory: false,
    passLabel: "Decline Emergency Move",
    validate: validateEmergencyMove,
    handle: applyEmergencyMove,
  },
  "galactic.revealSecret": {
    kind: "galactic.revealSecret",
    subsystem: "planetary_secrets",
    defaultRole: "insurgent",
    mandatory: true,
    passLabel: null,
    validate: validateRevealSecret,
    handle: applyRevealSecret,
  },
  "galactic.archiveRemoveTrap": {
    kind: "galactic.archiveRemoveTrap",
    subsystem: "planetary_secrets",
    defaultRole: "insurgent",
    mandatory: true,
    passLabel: null,
    validate: validateArchiveRemoveTrap,
    handle: applyArchiveRemoveTrap,
  },
  "galactic.declareAtrocity": {
    kind: "galactic.declareAtrocity",
    subsystem: "atrocities",
    defaultRole: "active",
    mandatory: false,
    passLabel: "Decline Atrocity",
    validate: validateDeclareAtrocity,
    handle: applyDeclareAtrocity,
  },
  "galactic.questionPrisoner": {
    kind: "galactic.questionPrisoner",
    subsystem: "galactic_missions",
    defaultRole: "hegemony",
    mandatory: false,
    passLabel: "Skip Questioning",
    validate: validateQuestionPrisoner,
    handle: applyQuestionPrisoner,
  },
  "galactic.chooseIntelReward": {
    kind: "galactic.chooseIntelReward",
    subsystem: "galactic_missions",
    defaultRole: "insurgent",
    mandatory: true,
    passLabel: null,
    validate: validateChooseIntelReward,
    handle: applyChooseIntelReward,
  },
  "galactic.orbitalStrike": {
    kind: "galactic.orbitalStrike",
    subsystem: "galactic_missions",
    defaultRole: "active",
    mandatory: false,
    passLabel: "Abort Strike",
    validate: validateOrbitalStrike,
    handle: applyOrbitalStrike,
  },
  "galactic.resourceTheft": {
    kind: "galactic.resourceTheft",
    subsystem: "galactic_missions",
    defaultRole: "insurgent",
    mandatory: false,
    passLabel: "Skip Resource Theft",
    validate: validateResourceTheft,
    handle: applyResourceTheft,
  },
  "galactic.specialQuest": {
    kind: "galactic.specialQuest",
    subsystem: "galactic_missions",
    defaultRole: "insurgent",
    mandatory: false,
    passLabel: "Defer Quest",
    validate: validateSpecialQuest,
    handle: applySpecialQuest,
  },
});

function bindAuthoritativeSeatAction(
  state: GalacticState,
  action: GalacticAction,
  submittingRole?: Role,
  assignmentAnswers: readonly AssignmentEventAnswer[] = [],
):
  | { readonly ok: true; readonly action: GalacticAction }
  | { readonly ok: false; readonly reason: string } {
  if (!Object.hasOwn(GALACTIC_DECISION_REGISTRY, action.kind)) {
    return { ok: false, reason: "Unknown Galactic action kind." };
  }
  if (submittingRole === undefined) {
    return { ok: true, action };
  }
  const pendingSecret = state.pendingSecretResolution ?? null;
  if (pendingSecret !== null) {
    if (
      action.kind !== "galactic.revealSecret" ||
      submittingRole !== pendingSecret.choice.chooserRole
    ) {
      return {
        ok: false,
        reason: "A pending Planetary Secret decision must be resolved first.",
      };
    }
    return { ok: true, action: { ...action, chooserRole: submittingRole } };
  }
  if (action.kind === "galactic.revealSecret") {
    if (submittingRole !== "insurgent") {
      return { ok: false, reason: "Only the Insurgent may reveal a Planetary Secret." };
    }
    return { ok: true, action: { ...action, chooserRole: submittingRole } };
  }
  if (action.kind === "galactic.declareAtrocity") {
    const deciderRole = state.atrocityOpportunity.deciderRole;
    if (deciderRole !== undefined && submittingRole !== deciderRole) {
      return {
        ok: false,
        reason: `Only ${deciderRole} may declare or decline this Atrocity opportunity.`,
      };
    }
    return { ok: true, action: { ...action, actorRole: submittingRole } };
  }
  const activePrompt = buildGalacticPrompt(state, "auth");
  const { defaultRole } = GALACTIC_DECISION_REGISTRY[action.kind];
  const entitledRole = activePrompt?.kind === action.kind
    ? activePrompt.role
    : action.kind === "galactic.orbitalStrike"
      ? state.pendingOrbitalStrike?.actorRole
      : defaultRole === "active" ? state.activeRole : defaultRole;
  if (entitledRole !== submittingRole) {
    return {
      ok: false,
      reason: `Action "${action.kind}" is bound to the ${entitledRole ?? "pending"} seat, not ${submittingRole}.`,
    };
  }
  if (action.kind === "galactic.revealAssignment") {
    const prepared = prepareRevealAssignment(state, action, assignmentAnswers);
    return prepared.valid
      ? { ok: true, action: prepared.action }
      : { ok: false, reason: prepared.reason };
  }
  return { ok: true, action };
}

/** The host supplies assignmentAnswers separately from the revealing seat's payload.
 * Omit submittingRole only for trusted internal actions or replay of validated maps. */
export function validateGalacticAction(
  state: GalacticState,
  action: GalacticAction,
  submittingRole?: Role,
  assignmentAnswers: readonly AssignmentEventAnswer[] = [],
): GalacticValidationResult {
  const syncedState = expireGalacticOperativeStatModifiers(state);
  // Terminal-state guard: reject all actions after game over.
  if (syncedState.outcome !== null || syncedState.stage === "game_over") {
    return { valid: false, reason: "Match has already ended; no further actions are permitted." };
  }

  const bound = bindAuthoritativeSeatAction(syncedState, action, submittingRole, assignmentAnswers);
  if (!bound.ok) {
    return { valid: false, reason: bound.reason };
  }
  const boundAction = bound.action;

  // Mandatory pending-decision guards with deterministic precedence: an open secret first, then
  // archive trap removal, then intel reward selection, so they never deadlock.
  if ((syncedState.pendingSecretResolution ?? null) !== null) {
    if (boundAction.kind !== "galactic.revealSecret") {
      return {
        valid: false,
        reason: "A pending Planetary Secret decision must be resolved first.",
      };
    }
  } else if (syncedState.pendingArchiveTrapPlanetId !== null) {
    if (boundAction.kind !== "galactic.archiveRemoveTrap") {
      return {
        valid: false,
        reason: `Mandatory archive trap removal on "${syncedState.pendingArchiveTrapPlanetId}" must be resolved first.`,
      };
    }
  } else if (
    syncedState.pendingIntelRewardRole !== null &&
    boundAction.kind !== "galactic.chooseIntelReward"
  ) {
    return {
      valid: false,
      reason: "Pending Galactic Intelligence reward choice must be resolved first.",
    };
  }

  // Resource Administration sub-stage ordering guard.
  if (syncedState.stage === "resource_administration") {
    if (
      syncedState.resourceAdminSubStage === "taxation" &&
      syncedState.turn > 1 &&
      boundAction.kind === "galactic.payUpkeep"
    ) {
      return {
        valid: false,
        reason: "Scheduled taxation must be declared (or skipped when legally unavailable) before upkeep.",
      };
    }
  }

  const spec = GALACTIC_DECISION_REGISTRY[boundAction.kind] as GalacticDecisionSpec<
    typeof boundAction.kind
  >;
  return spec.validate(syncedState, boundAction as never);
}

/** Same host authentication boundary as validateGalacticAction. */
export function applyGalacticAction(
  state: GalacticState,
  action: GalacticAction,
  submittingRole?: Role,
  assignmentAnswers: readonly AssignmentEventAnswer[] = [],
): GalacticStepResult {
  const syncedState = expireGalacticOperativeStatModifiers(state);
  const bound = bindAuthoritativeSeatAction(syncedState, action, submittingRole, assignmentAnswers);
  if (!bound.ok) {
    throw new Error(bound.reason);
  }
  const boundAction = bound.action;
  // The bound action already contains host-validated assignment replay maps.
  const preCheck = validateGalacticAction(syncedState, boundAction);
  if (!preCheck.valid) {
    throw new Error(preCheck.reason);
  }
  const spec = GALACTIC_DECISION_REGISTRY[boundAction.kind] as GalacticDecisionSpec<
    typeof boundAction.kind
  >;
  const result = spec.handle(syncedState, boundAction as never);

  // Evaluate immediate victory predicates right after authoritative state transitions.
  if (result.state.outcome === null && result.state.stage !== "game_over") {
    const immediateOutcome = evaluateGalacticVictory(result.state, "immediate");
    if (immediateOutcome !== null) {
      const terminalState: GalacticState = {
        ...result.state,
        stage: "game_over",
        outcome: immediateOutcome,
      };
      const beatRes = appendPresentationBeat(terminalState, {
        kind: "galactic.victory_achieved",
        actorRole: immediateOutcome.winner === "none" ? null : immediateOutcome.winner,
        procedureRoot: "galactic.victory",
        summary: `${immediateOutcome.winner} won immediately via "${immediateOutcome.reason}" on Turn ${immediateOutcome.turn}.`,
        detail: {
          winner: immediateOutcome.winner,
          reason: immediateOutcome.reason,
          insurgentTerritorialVp: immediateOutcome.insurgentTerritorialVp,
          territorialThreshold: immediateOutcome.territorialThreshold,
        },
      });
      return {
        state: beatRes.state,
        beats: [...result.beats, beatRes.beat],
        ...(result.detail !== undefined ? { detail: result.detail } : {}),
      };
    }
  }

  return result;
}

/**
 * Builds the canonical legal prompt for the current GalacticState stage, if a
 * Tier 3 decision is currently required.
 */
export function buildGalacticPrompt(
  state: GalacticState,
  promptId: string,
): GalacticDecisionPrompt | null {
  if (state.outcome !== null || state.stage === "game_over") {
    return null;
  }

  const pendingSecret = state.pendingSecretResolution ?? null;
  if (pendingSecret !== null) {
    const { choice } = pendingSecret;
    return Object.freeze({
      promptId,
      role: choice.chooserRole,
      kind: "galactic.revealSecret",
      passLabel: null,
      context: Object.freeze({
        planetId: pendingSecret.planetId,
        choiceKind: choice.kind,
        requiredCount: choice.requiredCount,
        ...(choice.allowedCounts !== undefined ? { allowedCounts: choice.allowedCounts } : {}),
        // Never the raw feasible IDs: they would identify concealed units to the other seat.
        options: Object.freeze(getSeatVisibleSecretChoiceOptions(state, choice)),
      }),
    });
  }

  if (state.pendingArchiveTrapPlanetId !== null) {
    return Object.freeze({
      promptId,
      role: "insurgent",
      kind: "galactic.archiveRemoveTrap",
      passLabel: null,
      context: Object.freeze({ planetId: state.pendingArchiveTrapPlanetId }),
    });
  }

  if (state.pendingIntelRewardRole === "insurgent") {
    return Object.freeze({
      promptId,
      role: "insurgent",
      kind: "galactic.chooseIntelReward",
      passLabel: null,
      context: Object.freeze({ role: "insurgent" }),
    });
  }

  if (state.pendingResourceTheft !== null) {
    return Object.freeze({
      promptId,
      role: "insurgent",
      kind: "galactic.resourceTheft",
      passLabel: "Skip Resource Theft",
      context: Object.freeze({
        operativeId: state.pendingResourceTheft.operativeId,
        targetPlanetId: state.pendingResourceTheft.targetPlanetId,
      }),
    });
  }

  if (state.pendingQuestioningResolution !== null) {
    return Object.freeze({
      promptId,
      role: "hegemony",
      kind: "galactic.questionPrisoner",
      passLabel: "Skip Questioning",
      context: Object.freeze({
        interrogatorId: state.pendingQuestioningResolution.interrogatorId,
        prisonerId: state.pendingQuestioningResolution.prisonerId,
        mode: "resolve",
      }),
    });
  }

  if (state.pendingOrbitalStrike !== null) {
    return Object.freeze({
      promptId,
      role: state.pendingOrbitalStrike.actorRole,
      kind: "galactic.orbitalStrike",
      passLabel: "Abort Strike",
      context: Object.freeze({
        operativeId: state.pendingOrbitalStrike.operativeId,
        targetPlanetId: state.pendingOrbitalStrike.targetPlanetId,
        targetEnvironId: state.pendingOrbitalStrike.targetEnvironId,
      }),
    });
  }

  if (state.pendingSpecialQuest !== null) {
    return Object.freeze({
      promptId,
      role: "insurgent",
      kind: "galactic.specialQuest",
      passLabel: "Defer Quest",
      context: Object.freeze({
        questId: state.pendingSpecialQuest.questId,
        operativeId: state.pendingSpecialQuest.operativeId,
        targetPlanetId: state.pendingSpecialQuest.targetPlanetId,
      }),
    });
  }

  const opportunity = state.atrocityOpportunity;
  if (
    opportunity.active &&
    !opportunity.usedThisOpportunity &&
    opportunity.deciderRole !== undefined
  ) {
    return Object.freeze({
      promptId,
      role: opportunity.deciderRole,
      kind: "galactic.declareAtrocity",
      passLabel: "Decline Atrocity",
      context: Object.freeze({
        planetId: opportunity.planetId,
        environId: opportunity.environId,
      }),
    });
  }

  if (state.stage === "setup") {
    if (state.setupStage === "setup_place_secrets") {
      return Object.freeze({
        promptId,
        role: "insurgent",
        kind: "galactic.setupPlaceSecrets",
        passLabel: null,
        context: Object.freeze({ setupStage: state.setupStage }),
      });
    }
    if (state.setupStage === "setup_arrange_assignments") {
      return Object.freeze({
        promptId,
        role: "hegemony",
        kind: "galactic.setupArrangeAssignments",
        passLabel: null,
        context: Object.freeze({
          setupStage: state.setupStage,
          cardCount: Object.keys(state.strategicAssignments.catalog).length,
        }),
      });
    }
    if (
      state.setupStage === "setup_deploy_hegemony" ||
      state.setupStage === "setup_deploy_insurgent"
    ) {
      const role: Role = state.setupStage === "setup_deploy_hegemony" ? "hegemony" : "insurgent";
      return Object.freeze({
        promptId,
        role,
        kind: "galactic.setupDeploy",
        passLabel: null,
        context: Object.freeze({ setupStage: state.setupStage, role }),
      });
    }
    return null;
  }

  if (state.stage === "resource_administration") {
    if (state.resourceAdminSubStage === "taxation" && hasTaxableScheduledProvince(state)) {
      return Object.freeze({
        promptId,
        role: "hegemony",
        kind: "galactic.declareTaxation",
        passLabel: null,
        context: Object.freeze({ turn: state.turn }),
      });
    }
    if (state.resourceAdminSubStage === "upkeep") {
      return Object.freeze({
        promptId,
        role: "hegemony",
        kind: "galactic.payUpkeep",
        passLabel: null,
        context: Object.freeze({ turn: state.turn, resources: state.resources.hegemony }),
      });
    }
    if (state.resourceAdminSubStage === "purchase") {
      const nextRole: Role = !state.purchaseCompletedByRole.hegemony ? "hegemony" : "insurgent";
      return Object.freeze({
        promptId,
        role: nextRole,
        kind: "galactic.purchaseUnits",
        passLabel: "Skip Purchases",
        context: Object.freeze({ turn: state.turn, role: nextRole }),
      });
    }
    if (state.resourceAdminSubStage === "pdb_posture") {
      const nextRole: Role = !state.pdbPostureCompletedByRole.hegemony ? "hegemony" : "insurgent";
      return Object.freeze({
        promptId,
        role: nextRole,
        kind: "galactic.adjustPdbPosture",
        passLabel: "Keep Current PDB Posture",
        context: Object.freeze({ turn: state.turn, role: nextRole }),
      });
    }
  }

  if (state.stage === "strategic_assignment") {
    const noCards = Object.keys(state.strategicAssignments.catalog).length === 0;
    const shouldLift =
      noCards ||
      (state.hq.disclosedOnTurn !== null && state.turn > state.hq.disclosedOnTurn);
    const exhausted =
      !shouldLift &&
      state.strategicAssignments.nextIndex >= state.strategicAssignments.queueOrder.length;
    return Object.freeze({
      promptId,
      role: "hegemony",
      kind: exhausted ? "galactic.reconstructAssignments" : "galactic.revealAssignment",
      passLabel: null,
      context: Object.freeze({
        turn: state.turn,
        exhausted,
        willLiftRestrictions: shouldLift,
      }),
    });
  }

  return null;
}

export { GALACTIC_DECISION_KINDS };
