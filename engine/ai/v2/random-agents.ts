/**
 * Distinct native V2 baseline agents:
 * - `UniformRandomAgentV2`: uniform random legal choice over `LegalActionSpace`.
 * - `AggressiveRandomAgentV2`: weighted offensive/proactive random choice over `LegalActionSpace`.
 *
 * Strictly headless, deterministic, browser/worker-safe:
 * - Zero `node:*`, zero DOM/React, zero host/`GameState` imports.
 * - Uses exclusively keyed `AgentRng` from `ObserveContext` / `AgentDecisionContext`.
 * - Satisfies `continuousPlay === snapshotPlusTail === fullRebuild` (`foldAgentHistory`).
 */

import type { ActionPayload } from "../../core/actions.js";
import { deepCloneJson } from "../../core/canonical.js";
import type { Role } from "../../core/ids.js";
import type { ObservationBatch, ObservationEvent } from "../../core/observation.js";
import type { PublicRules } from "../../rules/forward-model/types.js";
import { hashCanonicalSha256 } from "./rng.js";
import type {
  AgentDecisionContext,
  AgentSnapshot,
  AiProfileConfig,
  DecisionRecord,
  DecisionRequest,
  DecisionResult,
  ObserveContext,
  PlayerAgentV2,
  RoleSetup,
} from "./types.js";

export interface RandomAgentV2Options {
  readonly id?: string;
  readonly role: Role;
  readonly maxEnumerateCandidates?: number;
}

interface RandomAgentV2InternalState {
  rulesHash: string;
  obsSeq: number;
  beliefDigest: string;
  decisionCount: number;
  lastDecisionActionHash: string | null;
}

function isPassLikeActionPayload(action: ActionPayload): boolean {
  const data = action.data;
  if (data === null || typeof data !== "object") {
    return false;
  }
  const d = data as Readonly<Record<string, unknown>>;
  if (d["pass"] === true || d["declare"] === false || d["engage"] === false || d["attack"] === false) {
    return true;
  }
  if (d["choice"] === "pass" || d["choice"] === "stop" || d["choice"] === "bank") {
    return true;
  }
  if (d["action"] === "pass" || d["action"] === "stop" || d["action"] === "none") {
    return true;
  }
  return false;
}

const HIGH_AGGRESSION_ACTION_TYPES = new Set<string>([
  "combat.declare",
  "rebellion.attack",
  "rebellion.purchase",
  "opcombat.engage",
  "search.declare",
  "hq.sweep",
  "space.interceptStationary",
  "space.engage",
  "space.rakeFire",
  "landing.determinedAssault",
  "missions.assign",
  "missions.drawOrStop",
  "missions.bankOrContinue",
  "province.summonSovereign",
]);

function computeAggressiveWeight(action: ActionPayload): number {
  if (isPassLikeActionPayload(action)) {
    return 1;
  }
  if (HIGH_AGGRESSION_ACTION_TYPES.has(action.type)) {
    return 6;
  }
  return 3;
}

abstract class BaseRandomAgentV2 implements PlayerAgentV2 {
  readonly contractVersion = 2 as const;
  readonly id: string;
  readonly role: Role;
  protected readonly agentVersion: string;
  readonly #maxEnumerateCandidates: number;
  #state: RandomAgentV2InternalState;

  protected constructor(
    agentVersion: string,
    defaultIdPrefix: string,
    options: RandomAgentV2Options,
  ) {
    this.agentVersion = agentVersion;
    this.role = options.role;
    this.id = options.id ?? `${defaultIdPrefix}_${options.role}`;
    this.#maxEnumerateCandidates = Math.max(2, Math.trunc(options.maxEnumerateCandidates ?? 256));
    this.#state = {
      rulesHash: "",
      obsSeq: -1,
      beliefDigest: hashCanonicalSha256({
        agentVersion: this.agentVersion,
        id: this.id,
        role: this.role,
      }),
      decisionCount: 0,
      lastDecisionActionHash: null,
    };
  }

  protected abstract selectCandidate(
    candidates: readonly ActionPayload[],
    ctx: AgentDecisionContext,
  ): ActionPayload;

  #applySingleEvent(evt: ObservationEvent, ctx: ObserveContext): void {
    if (evt.seq <= this.#state.obsSeq) {
      return;
    }
    // Fork strictly per individual event seq -> guarantees batch-partition invariance.
    const eventRng = ctx.rngForEvent(evt.seq);
    const sampleRoll = eventRng.nextU32();
    this.#state = {
      ...this.#state,
      obsSeq: evt.seq,
      beliefDigest: hashCanonicalSha256({
        prev: this.#state.beliefDigest,
        seq: evt.seq,
        kind: evt.kind,
        turn: evt.turn,
        phase: evt.phase,
        sampleRoll,
      }),
    };
  }

  #applyDecisionRecord(rec: DecisionRecord): void {
    this.#state = {
      ...this.#state,
      decisionCount: this.#state.decisionCount + 1,
      lastDecisionActionHash: hashCanonicalSha256(rec.action),
    };
  }

  #computeStateHash(s: RandomAgentV2InternalState): string {
    return hashCanonicalSha256({
      agentVersion: this.agentVersion,
      id: this.id,
      role: this.role,
      rulesHash: s.rulesHash,
      obsSeq: s.obsSeq,
      beliefDigest: s.beliefDigest,
      decisionCount: s.decisionCount,
      lastDecisionActionHash: s.lastDecisionActionHash,
    });
  }

  init(publicRules: PublicRules, roleSetup: RoleSetup, _profile: AiProfileConfig): void {
    this.#state = {
      rulesHash: publicRules.rulesHash,
      obsSeq: roleSetup.initialObserved.obsSeq,
      beliefDigest: hashCanonicalSha256({
        agentVersion: this.agentVersion,
        id: this.id,
        role: roleSetup.role,
        campaignId: roleSetup.campaignId,
        scenarioId: roleSetup.scenarioId,
        rulesHash: publicRules.rulesHash,
      }),
      decisionCount: 0,
      lastDecisionActionHash: null,
    };
  }

  observe(batch: ObservationBatch, ctx: ObserveContext): void {
    const sorted = [...batch.events].sort((a, b) => a.seq - b.seq);
    for (const evt of sorted) {
      this.#applySingleEvent(evt, ctx);
    }
    if (batch.toSeq > this.#state.obsSeq) {
      this.#state = { ...this.#state, obsSeq: batch.toSeq };
    }
  }

  async decide(request: DecisionRequest, ctx: AgentDecisionContext): Promise<DecisionResult> {
    const limit = Math.min(this.#maxEnumerateCandidates, Math.max(2, ctx.work.maxSearchNodes));
    const candidates = request.legalActions.enumerate(limit);

    let selected: ActionPayload;
    let workConsumed: number;
    if (candidates.length === 0) {
      selected = deepCloneJson(request.legalActions.sample(ctx.rng));
      workConsumed = 1;
    } else if (candidates.length === 1) {
      selected = deepCloneJson(candidates[0]!);
      workConsumed = 1;
    } else {
      selected = deepCloneJson(this.selectCandidate(candidates, ctx));
      workConsumed = candidates.length;
    }

    ctx.onBestAction?.(selected);
    ctx.traceSink?.({
      agentId: this.id,
      role: this.role,
      promptOrdinal: request.promptOrdinal,
      obsSeq: this.#state.obsSeq,
      kind: request.kind,
      selectedAction: selected,
      workConsumed,
    });

    this.#applyDecisionRecord({
      obsSeq: this.#state.obsSeq,
      promptOrdinal: request.promptOrdinal,
      action: selected,
      workConsumed,
      aborted: ctx.signal.aborted,
      planAfter: null,
    });

    return {
      action: selected,
      workConsumed,
      planAfter: null,
    };
  }

  snapshot(): AgentSnapshot {
    const payload: Readonly<Record<string, unknown>> = deepCloneJson({
      rulesHash: this.#state.rulesHash,
      obsSeq: this.#state.obsSeq,
      beliefDigest: this.#state.beliefDigest,
      decisionCount: this.#state.decisionCount,
      lastDecisionActionHash: this.#state.lastDecisionActionHash,
    });
    return {
      agentVersion: this.agentVersion,
      rulesHash: this.#state.rulesHash,
      obsSeq: this.#state.obsSeq,
      stateHash: this.#computeStateHash(this.#state),
      payload,
    };
  }

  restore(
    snapshot: AgentSnapshot,
    tail: ObservationBatch,
    tailDecisions: readonly DecisionRecord[],
    ctx: ObserveContext,
  ): void {
    if (snapshot.agentVersion !== this.agentVersion) {
      throw new RangeError(
        `AgentSnapshot version mismatch: expected "${this.agentVersion}", got "${snapshot.agentVersion}".`,
      );
    }
    const p = snapshot.payload;
    this.#state = {
      rulesHash: typeof p["rulesHash"] === "string" ? p["rulesHash"] : snapshot.rulesHash,
      obsSeq: typeof p["obsSeq"] === "number" ? p["obsSeq"] : snapshot.obsSeq,
      beliefDigest: typeof p["beliefDigest"] === "string" ? p["beliefDigest"] : "",
      decisionCount: typeof p["decisionCount"] === "number" ? p["decisionCount"] : 0,
      lastDecisionActionHash:
        typeof p["lastDecisionActionHash"] === "string" ? p["lastDecisionActionHash"] : null,
    };

    const sortedEvents = [...tail.events]
      .filter((e) => e.seq > this.#state.obsSeq)
      .sort((a, b) => a.seq - b.seq);
    const sortedDecisions = [...tailDecisions]
      .filter((d) => d.obsSeq >= this.#state.obsSeq)
      .sort((a, b) => a.obsSeq - b.obsSeq || a.promptOrdinal - b.promptOrdinal);

    let eIdx = 0;
    let dIdx = 0;
    while (eIdx < sortedEvents.length || dIdx < sortedDecisions.length) {
      const nextEvt = sortedEvents[eIdx];
      const nextDec = sortedDecisions[dIdx];
      if (nextEvt !== undefined && (nextDec === undefined || nextEvt.seq <= nextDec.obsSeq)) {
        this.#applySingleEvent(nextEvt, ctx);
        eIdx += 1;
      } else if (nextDec !== undefined) {
        this.#applyDecisionRecord(nextDec);
        dIdx += 1;
      }
    }

    if (tail.toSeq > this.#state.obsSeq) {
      this.#state = { ...this.#state, obsSeq: tail.toSeq };
    }
  }
}

/**
 * Native V2 Uniform Random baseline agent (`PlayerAgentV2`).
 */
export class UniformRandomAgentV2 extends BaseRandomAgentV2 {
  constructor(options: RandomAgentV2Options) {
    super("uniform-random-v2", "uniform_random_v2", options);
  }

  protected selectCandidate(
    candidates: readonly ActionPayload[],
    ctx: AgentDecisionContext,
  ): ActionPayload {
    const idx = ctx.rng.nextInt(candidates.length);
    return candidates[idx]!;
  }
}

/**
 * Native V2 Aggressive Random baseline agent (`PlayerAgentV2`).
 * Strongly favors offensive/proactive actions over pass/stop/bank alternatives.
 */
export class AggressiveRandomAgentV2 extends BaseRandomAgentV2 {
  constructor(options: RandomAgentV2Options) {
    super("aggressive-random-v2", "aggressive_random_v2", options);
  }

  protected selectCandidate(
    candidates: readonly ActionPayload[],
    ctx: AgentDecisionContext,
  ): ActionPayload {
    let totalWeight = 0;
    const weights: number[] = [];
    for (const candidate of candidates) {
      const w = computeAggressiveWeight(candidate);
      weights.push(w);
      totalWeight += w;
    }
    let ticket = ctx.rng.nextInt(totalWeight);
    for (let i = 0; i < candidates.length; i += 1) {
      const w = weights[i]!;
      if (ticket < w) {
        return candidates[i]!;
      }
      ticket -= w;
    }
    return candidates[candidates.length - 1]!;
  }
}
