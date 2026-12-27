/**
 * Phase 3.0 `PlayerAgentV2` contract, `WorkBudget`, `ObserveContext`, `AgentDecisionContext`,
 * `DecisionRequest`, `DecisionResult`, `DecisionRecord`, `AgentSnapshot`, and deterministic
 * full-rebuild fold helper (`foldAgentHistory`).
 *
 * Strictly browser-safe & AI-safe: zero `node:*`, zero authoritative `GameState` or host RNG.
 */

import type { ActionPayload } from "../../core/actions.js";
import type { DecisionKind, VisiblePrompt } from "../../core/decisions.js";
import type { Role } from "../../core/ids.js";
import type { ObservationBatch, ObservationEvent, ObservedStateV2 } from "../../core/observation.js";
import type { ObservedState } from "../../core/projection/types.js";
import type { LegalActionSpace, PublicRules } from "../../rules/forward-model/types.js";
import type { LegalActionSet } from "../../rules/legal/types.js";
import { deriveBeliefEventRng, deriveDecisionRng, type AgentRng } from "./rng.js";

export interface WorkBudget {
  readonly maxBeliefParticles: number;
  readonly maxSearchWorlds: number;
  readonly maxSearchNodes: number;
  readonly maxRollouts: number;
  readonly maxSimSteps: number;
  readonly beamWidth: number;
}

export const DEFAULT_WORK_BUDGETS: Readonly<
  Record<"novice" | "standard" | "veteran" | "expert", WorkBudget>
> = {
  novice: {
    maxBeliefParticles: 256,
    maxSearchWorlds: 0,
    maxSearchNodes: 64,
    maxRollouts: 0,
    maxSimSteps: 0,
    beamWidth: 1,
  },
  standard: {
    maxBeliefParticles: 512,
    maxSearchWorlds: 8,
    maxSearchNodes: 250,
    maxRollouts: 120,
    maxSimSteps: 300,
    beamWidth: 8,
  },
  veteran: {
    maxBeliefParticles: 1024,
    maxSearchWorlds: 24,
    maxSearchNodes: 700,
    maxRollouts: 350,
    maxSimSteps: 900,
    beamWidth: 16,
  },
  expert: {
    maxBeliefParticles: 2048,
    maxSearchWorlds: 48,
    maxSearchNodes: 1400,
    maxRollouts: 700,
    maxSimSteps: 2000,
    beamWidth: 32,
  },
};

export interface ObserveContext {
  readonly rngForEvent: (eventSeq: number) => AgentRng;
  readonly work: Pick<WorkBudget, "maxBeliefParticles">;
}

export interface TurnPlan {
  readonly planVersion: number;
  readonly steps: readonly ActionPayload[];
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface AiDecisionTrace {
  readonly agentId: string;
  readonly role: Role;
  readonly promptOrdinal: number;
  readonly obsSeq: number;
  readonly kind: DecisionKind;
  readonly selectedAction: ActionPayload;
  readonly workConsumed: number;
  readonly notes?: Readonly<Record<string, unknown>>;
}

/**
 * Pure ES2023 cooperative cancellation signal (structurally compatible with DOM/Node `AbortSignal`
 * while compiling cleanly under `tsconfig.sim.json` with zero DOM/Node globals).
 */
export interface AbortSignalLike {
  readonly aborted: boolean;
  readonly reason?: unknown;
}

export interface AgentDecisionContext {
  readonly rng: AgentRng;
  readonly work: WorkBudget;
  readonly signal: AbortSignalLike;
  readonly onBestAction?: (action: ActionPayload) => void;
  readonly traceSink?: (trace: AiDecisionTrace) => void;
}

export interface RoleSetup {
  readonly role: Role;
  readonly campaignId: string;
  readonly scenarioId: string;
  readonly initialObserved: ObservedStateV2;
  /** Strictly role-private setup facts (NEVER raw unsplit HostSetup). */
  readonly privateSetup?: Readonly<Record<string, unknown>>;
}

export interface AiProfileConfig {
  readonly difficulty: "novice" | "standard" | "veteran" | "expert";
  readonly budget: WorkBudget;
  readonly params?: Readonly<Record<string, unknown>>;
}

/**
 * Agent-visible decision request.
 * Notice: opaque `decisionToken` is intentionally EXCLUDED from `DecisionRequest`
 * so AI reasoning and `AgentRng` can never observe or depend on it.
 */
export interface DecisionRequest {
  readonly promptOrdinal: number;
  readonly kind: DecisionKind;
  readonly deadlinePhase: string;
  readonly context: Readonly<Record<string, unknown>>;
  readonly legalActions: LegalActionSpace;
  readonly observed: ObservedStateV2;
  /** Optional Phase 1 V1 bridge inputs for `adaptV1Agent`. */
  readonly legacyPrompt?: VisiblePrompt;
  readonly legacyLegal?: LegalActionSet;
  readonly legacyObserved?: ObservedState;
}

export interface DecisionResult {
  readonly action: ActionPayload;
  readonly workConsumed: number;
  readonly planAfter: TurnPlan | null;
}

export interface DecisionRecord {
  readonly obsSeq: number;
  readonly promptOrdinal: number;
  readonly action: ActionPayload;
  readonly workConsumed: number;
  readonly aborted: boolean;
  readonly planAfter: TurnPlan | null;
}

export interface AgentSnapshot {
  readonly agentVersion: string;
  readonly rulesHash: string;
  readonly obsSeq: number;
  readonly stateHash: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface PlayerAgentV2 {
  readonly contractVersion: 2;
  readonly id: string;
  readonly role: Role;
  init(publicRules: PublicRules, roleSetup: RoleSetup, profile: AiProfileConfig): void;
  observe(batch: ObservationBatch, ctx: ObserveContext): void;
  decide(request: DecisionRequest, ctx: AgentDecisionContext): Promise<DecisionResult>;
  snapshot(): AgentSnapshot;
  restore(
    snapshot: AgentSnapshot,
    tail: ObservationBatch,
    tailDecisions: readonly DecisionRecord[],
    ctx: ObserveContext,
  ): void;
}

/**
 * Constructs a standard `ObserveContext` with per-event keyed `AgentRng` derivation.
 */
export function createObserveContext(
  agentSeed: string,
  maxBeliefParticles: number,
  sampleIndex = 0,
): ObserveContext {
  return {
    rngForEvent: (eventSeq: number) => deriveBeliefEventRng(agentSeed, eventSeq, sampleIndex),
    work: { maxBeliefParticles },
  };
}

/**
 * Constructs a standard `AgentDecisionContext` with decision-domain keyed `AgentRng`.
 */
export function createDecisionContext(
  agentSeed: string,
  roleObsSeq: number,
  promptOrdinal: number,
  work: WorkBudget,
  options?: {
    readonly sampleIndex?: number;
    readonly signal?: AbortSignalLike;
    readonly onBestAction?: (action: ActionPayload) => void;
    readonly traceSink?: (trace: AiDecisionTrace) => void;
  },
): AgentDecisionContext {
  const defaultSignal: AbortSignalLike = { aborted: false };
  return {
    rng: deriveDecisionRng(agentSeed, roleObsSeq, promptOrdinal, options?.sampleIndex ?? 0),
    work,
    signal: options?.signal ?? defaultSignal,
    ...(options?.onBestAction !== undefined ? { onBestAction: options.onBestAction } : {}),
    ...(options?.traceSink !== undefined ? { traceSink: options.traceSink } : {}),
  };
}

/**
 * Deterministic full rebuild: initializes `agent` and folds all `observations` and
 * `decisionRecords` ordered by `obsSeq`. Used to verify:
 * `continuousPlay === snapshotPlusTail === fullRebuild`.
 */
export function foldAgentHistory(
  agent: PlayerAgentV2,
  publicRules: PublicRules,
  roleSetup: RoleSetup,
  profile: AiProfileConfig,
  observations: readonly ObservationEvent[],
  latestSnapshot: ObservedStateV2,
  decisionRecords: readonly DecisionRecord[],
  ctx: ObserveContext,
): AgentSnapshot {
  agent.init(publicRules, roleSetup, profile);
  const initialSnap = agent.snapshot();
  const fromSeq = observations.length > 0 ? observations[0]!.seq : 0;
  const toSeq = observations.length > 0 ? observations[observations.length - 1]!.seq : 0;
  agent.restore(
    initialSnap,
    {
      role: agent.role,
      fromSeq,
      toSeq,
      events: observations,
      snapshot: latestSnapshot,
    },
    decisionRecords,
    ctx,
  );
  return agent.snapshot();
}

export type { AgentRng, LegalActionSpace, PublicRules };
