import type { PromptId, Role } from "./ids.js";

/**
 * Tier 1 Star System DecisionKind subset (39 kinds, Phase 1 v5 §5.3).
 * Hotseat-only decision kinds are explicitly excluded.
 */
export const TIER1_DECISION_KINDS = [
  "setup.placeForces",
  "setup.assignPossessions",
  "turn.heal",
  "ops.begin_movement",
  "ops.prisoners",
  "ops.move",
  "ops.reorganize",
  "stack.overflow",
  "loss.allocateTransit",
  "loss.allocate",
  "reaction.move",
  "base.detect",
  "base.fire",
  "combat.order",
  "combat.declare",
  "combat.nameLeader",
  "search.declare",
  "search.respond",
  "opcombat.engage",
  "opcombat.posture",
  "opcombat.allocateWounds",
  "opcombat.resolveDisabled",
  "item.respond",
  "custody.assignGuard",
  "custody.reassignTransport",
  "missions.rearrange",
  "missions.assign",
  "reward.assign",
  "camp.sweep",
  "event.chooseForce",
  "event.chooseOption",
  "missions.chooseEnviron",
  "missions.drawOrStop",
  "missions.bankOrContinue",
  "missions.bonusOrder",
  "missions.chooseTarget",
  "rebellion.purchase",
  "rebellion.attack",
  "turn.replaceTransport",
] as const;

export type Tier1DecisionKind = (typeof TIER1_DECISION_KINDS)[number];

/**
 * Tier 2 Province & Relocatable Hidden HQ DecisionKind subset (27 kinds, Milestone 2A).
 */
export const TIER2_DECISION_KINDS = [
  "province.purchaseUnits",
  "province.upgradePdb",
  "province.deployReinforcements",
  "space.move",
  "space.hyperjump",
  "space.recoverDrift",
  "space.interceptEntryExit",
  "space.interceptStationary",
  "space.declareBattle",
  "space.nameLeader",
  "space.combatPosture",
  "space.allocateLosses",
  "space.fleetDetachAttack",
  "space.rakeFire",
  "space.reorganizeOrbit",
  "space.loadTransport",
  "space.unloadTransport",
  "space.transferCharacters",
  "landing.surfaceMove",
  "landing.blockadeSelect",
  "landing.determinedAssault",
  "province.repairPossession",
  "province.summonSovereign",
  "province.orbitalRescue",
  "hq.setupSelect",
  "hq.initiateRelocation",
  "hq.sweep",
] as const;

export type Tier2DecisionKind = (typeof TIER2_DECISION_KINDS)[number];

/**
 * Tier 3 Galactic DecisionKind subset (18 kinds, Milestone 2B).
 */
export const TIER3_DECISION_KINDS = [
  "galactic.setupPlaceSecrets",
  "galactic.setupArrangeAssignments",
  "galactic.setupDeploy",
  "galactic.declareTaxation",
  "galactic.payUpkeep",
  "galactic.purchaseUnits",
  "galactic.adjustPdbPosture",
  "galactic.revealAssignment",
  "galactic.reconstructAssignments",
  "galactic.emergencyMove",
  "galactic.revealSecret",
  "galactic.archiveRemoveTrap",
  "galactic.declareAtrocity",
  "galactic.questionPrisoner",
  "galactic.chooseIntelReward",
  "galactic.orbitalStrike",
  "galactic.resourceTheft",
  "galactic.specialQuest",
] as const;

export type Tier3DecisionKind = (typeof TIER3_DECISION_KINDS)[number];

/**
 * Exhaustive unified DecisionKind union across all 3 tiers (39 T1 + 27 T2 + 18 T3 = 84 kinds).
 * Hotseat-only decision kinds are explicitly excluded.
 */
export const ALL_DECISION_KINDS = [
  ...TIER1_DECISION_KINDS,
  ...TIER2_DECISION_KINDS,
  ...TIER3_DECISION_KINDS,
] as const;

export type DecisionKind = (typeof ALL_DECISION_KINDS)[number];

/**
 * Authoritative pending decision prompt owned by a single seat.
 */
export interface DecisionPrompt {
  readonly promptId: PromptId;
  readonly role: Role;
  readonly kind: DecisionKind;
  readonly context: Readonly<Record<string, unknown>>;
}

/**
 * Seat-visible prompt projected into ObservedState.
 */
export interface VisiblePrompt {
  readonly draftResumeKey?: string;
  readonly promptId: PromptId;
  readonly role: Role;
  readonly kind: DecisionKind;
  readonly context: Readonly<Record<string, unknown>>;
}

/**
 * DecisionWindow supports either a single-seat decision or a private simultaneous
 * barrier across both seats (e.g., `loss.allocate` per RUL-21).
 */
export type DecisionWindow =
  | {
      readonly mode: "single";
      readonly prompt: DecisionPrompt;
    }
  | {
      readonly mode: "simultaneous";
      readonly barrierId: string;
      readonly prompts: readonly DecisionPrompt[];
    };

/**
 * Legacy Phase 0 pending decision shape (maintained for backwards compatibility
 * with baseline tests until WS-2 replaces host/projection).
 */
export interface PendingDecision {
  readonly role: Role;
  readonly kind: string;
  readonly promptId: string;
}
