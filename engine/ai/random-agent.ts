import type { ActionPayload } from "../core/actions.js";
import { deepCloneJson } from "../core/canonical.js";
import type { GameAction, ObservedState, Role } from "../core/client.js";
import {
  type AgentDecisionInput,
  type AgentMemorySnapshot,
  enumerateCandidateActions,
  type StarSystemAgent,
} from "./agent.js";
import { deepFreeze } from "./freeze.js";
import {
  type AgentIntSampler,
  type AgentRngState,
  createAgentRng,
  nextAgentInt,
  restoreAgentRng,
  snapshotAgentRng,
} from "./rng.js";

export type RandomAgentPolicy = "uniform" | "aggressive" | "chaotic";

export interface RandomLegalAgentOptions {
  readonly id?: string;
  readonly role: Role;
  readonly policy?: RandomAgentPolicy;
  readonly seed?: string | number;
  readonly sampler?: AgentIntSampler;
  readonly freezeInputs?: boolean;
}

function isPassLikeAction(action: GameAction): boolean {
  const payload = action.payload;
  if (payload["pass"] === true || payload["declare"] === false || payload["engage"] === false) {
    return true;
  }
  if (payload["choice"] === "pass" || payload["choice"] === "stop" || payload["choice"] === "bank") {
    return true;
  }
  if (payload["action"] === "pass" || payload["action"] === "stop" || payload["action"] === "none") {
    return true;
  }
  if (payload["attack"] === false) {
    return true;
  }
  return false;
}

function computePolicyWeight(policy: RandomAgentPolicy, action: GameAction): number {
  if (policy === "uniform") {
    return 1;
  }

  const passLike = isPassLikeAction(action);
  if (policy === "aggressive") {
    if (passLike) {
      return 1;
    }
    if (
      action.kind === "combat.declare" ||
      action.kind === "rebellion.attack" ||
      action.kind === "opcombat.engage" ||
      action.kind === "search.declare" ||
      action.kind === "missions.assign" ||
      action.kind === "missions.drawOrStop" ||
      action.kind === "missions.bankOrContinue"
    ) {
      return 6;
    }
    return 3;
  }

  // "chaotic": strongly favors unusual / high-variance branches (break-off, item use, continue, capture, voluntary shifts)
  const payload = action.payload;
  let weight = passLike ? 1 : 3;
  if (payload["objective"] === "capture" || payload["mode"] === "firefight") {
    weight += 3;
  }
  if (payload["breakOff"] === "all" || payload["breakOff"] === "inactive_only") {
    weight += 3;
  }
  if (payload["choice"] === "continue" || payload["action"] === "continue") {
    weight += 4;
  }
  if (Array.isArray(payload["declaredItemIds"]) && payload["declaredItemIds"].length > 0) {
    weight += 4;
  }
  if (action.kind === "item.respond" && !passLike) {
    weight += 5;
  }
  return weight;
}

/**
 * Dual-side random legal baseline agent (`uniform`, `aggressive`, `chaotic`).
 * Uses an independent deterministic PRNG (or injected sampler) and never inspects hidden state.
 */
export class RandomLegalAgent implements StarSystemAgent {
  readonly id: string;
  readonly role: Role;
  readonly policy: RandomAgentPolicy;
  readonly policyVersion: string;
  readonly #freezeInputs: boolean;
  readonly #sampler: AgentIntSampler | undefined;
  #rng: AgentRngState;

  constructor(options: RandomLegalAgentOptions) {
    this.role = options.role;
    this.policy = options.policy ?? "uniform";
    this.id = options.id ?? `random_${this.policy}_${this.role}`;
    this.policyVersion = `random-legal-${this.policy}-v1`;
    this.#freezeInputs = options.freezeInputs ?? true;
    this.#sampler = options.sampler;
    this.#rng = createAgentRng(options.seed ?? `${this.id}_seed_v1`);
  }

  #sampleInt(maxExclusive: number): number {
    if (this.#sampler !== undefined) {
      const idx = this.#sampler(maxExclusive);
      if (!Number.isInteger(idx) || idx < 0 || idx >= maxExclusive) {
        throw new RangeError(`Injected sampler returned out-of-range index ${idx} for maxExclusive=${maxExclusive}.`);
      }
      return idx;
    }
    const draw = nextAgentInt(this.#rng, maxExclusive);
    this.#rng = draw.next;
    return draw.value;
  }

  chooseAction(
    _observed: ObservedState,
    legalActions: readonly ActionPayload[],
  ): ActionPayload {
    if (legalActions.length === 0) {
      throw new RangeError("RandomLegalAgent received empty legalActions.");
    }
    // L-P2-11: Freeze cloned action candidates actually consumed by the agent
    // (never discard unused frozen clones and never freeze caller-owned inputs in place).
    const candidates = this.#freezeInputs
      ? deepFreeze(legalActions.map((action) => deepCloneJson(action)))
      : legalActions;
    const idx = this.#sampleInt(candidates.length);
    return deepCloneJson(candidates[idx]!);
  }

  selectDecision(input: AgentDecisionInput): GameAction {
    const prompt = this.#freezeInputs ? deepFreeze(deepCloneJson(input.prompt)) : input.prompt;
    const rawCandidates = enumerateCandidateActions(input.legal);
    const candidates = this.#freezeInputs
      ? deepFreeze(rawCandidates.map((candidate) => deepCloneJson(candidate)))
      : rawCandidates;

    if (candidates.length === 0) {
      throw new RangeError(`RandomLegalAgent received zero legal candidates for prompt "${prompt.kind}".`);
    }
    if (candidates.length === 1) {
      return deepCloneJson(candidates[0]!);
    }

    if (this.policy === "uniform") {
      const idx = this.#sampleInt(candidates.length);
      return deepCloneJson(candidates[idx]!);
    }

    let totalWeight = 0;
    const weights: number[] = [];
    for (const candidate of candidates) {
      const w = computePolicyWeight(this.policy, candidate);
      weights.push(w);
      totalWeight += w;
    }

    let ticket = this.#sampleInt(totalWeight);
    for (let i = 0; i < candidates.length; i += 1) {
      const w = weights[i]!;
      if (ticket < w) {
        return deepCloneJson(candidates[i]!);
      }
      ticket -= w;
    }

    return deepCloneJson(candidates[candidates.length - 1]!);
  }

  snapshotMemory(): AgentMemorySnapshot {
    return {
      policyVersion: this.policyVersion,
      agentId: this.id,
      role: this.role,
      rng: snapshotAgentRng(this.#rng),
    };
  }

  restoreMemory(snapshot: AgentMemorySnapshot): void {
    if (snapshot.role !== this.role) {
      throw new RangeError(`Cannot restore memory for role "${snapshot.role}" into "${this.role}" agent.`);
    }
    if (snapshot.policyVersion !== this.policyVersion) {
      throw new RangeError(
        `Cannot restore memory with policyVersion "${snapshot.policyVersion}" into "${this.policyVersion}".`,
      );
    }
    this.#rng = restoreAgentRng(snapshot.rng);
  }

  exportState(): AgentMemorySnapshot {
    return this.snapshotMemory();
  }

  importState(snapshot: AgentMemorySnapshot): void {
    this.restoreMemory(snapshot);
  }
}
