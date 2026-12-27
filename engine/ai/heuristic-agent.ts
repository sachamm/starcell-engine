import type { ActionPayload } from "../core/actions.js";
import { deepCloneJson } from "../core/canonical.js";
import type {
  GameAction,
  ObservedState,
  Preview,
  PublicCatalog,
  Role,
  VisiblePrompt,
} from "../core/client.js";
import type { EnvironId, MissionCode, OperativeId, PlanetId, PossessionId, TransportId } from "../core/ids.js";
import type { Fraction, RulesQuerySet } from "../rules/queries/types.js";
import {
  type AgentDecisionInput,
  type AgentMemorySnapshot,
  enumerateCandidateActions,
  type StarSystemAgent,
} from "./agent.js";
import { ConcealedStackBeliefTracker } from "./belief.js";
import { deepFreeze } from "./freeze.js";
import {
  type AgentRngState,
  createAgentRng,
  nextAgentFloat,
  restoreAgentRng,
  snapshotAgentRng,
} from "./rng.js";

export interface HeuristicWeightProfile {
  readonly missionValue: Readonly<Partial<Record<MissionCode, number>>>;
  readonly rebellionBonus: number;
  readonly stopRebellionBonus: number;
  readonly baseControlWeight: number;
  readonly militaryAdvantageWeight: number;
  readonly operativePreservationWeight: number;
  readonly detectionRiskPenalty: number;
  readonly searchSuccessWeight: number;
  readonly captureBonus: number;
  readonly healWeight: number;
  readonly campSweepWeight: number;
  readonly bankSafetyBias: number;
}

export const INSURGENT_WEIGHT_PROFILE: HeuristicWeightProfile = {
  missionValue: {
    R: 30,
    D: 18,
    C: 16,
    S: 14,
    T: 12,
    I: 10,
    F: 12,
    A: 11,
    B: 9,
    G: 10,
    P: 8,
  },
  rebellionBonus: 26,
  stopRebellionBonus: 0,
  baseControlWeight: 12,
  militaryAdvantageWeight: 10,
  operativePreservationWeight: 14,
  detectionRiskPenalty: 16,
  searchSuccessWeight: 6,
  captureBonus: 5,
  healWeight: 15,
  campSweepWeight: 0,
  bankSafetyBias: 8,
};

export const HEGEMONY_WEIGHT_PROFILE: HeuristicWeightProfile = {
  missionValue: {
    R: 28,
    D: 16,
    C: 14,
    A: 15,
    I: 11,
    F: 10,
    S: 12,
    G: 9,
  },
  rebellionBonus: 0,
  stopRebellionBonus: 28,
  baseControlWeight: 18,
  militaryAdvantageWeight: 14,
  operativePreservationWeight: 10,
  detectionRiskPenalty: 8,
  searchSuccessWeight: 16,
  captureBonus: 12,
  healWeight: 11,
  campSweepWeight: 18,
  bankSafetyBias: 6,
};

export interface StarSystemHeuristicAgentOptions {
  readonly id?: string;
  readonly role: Role;
  readonly seed?: string | number;
  readonly weights?: Partial<HeuristicWeightProfile>;
  readonly tieBreakNoise?: number;
  readonly freezeInputs?: boolean;
}

function fractionToNumber(f: Fraction | undefined): number {
  if (f === undefined || f.denominator <= 0) {
    return 0;
  }
  return f.numerator / f.denominator;
}

function extractExactOrMidpoint<T>(preview: Preview<T>, toNumber: (v: T) => number): number | null {
  if (preview.kind === "exact") {
    return toNumber(preview.value);
  }
  if (preview.kind === "bounded") {
    return (toNumber(preview.lower) + toNumber(preview.upper)) / 2;
  }
  return null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function asStringArray(value: unknown): readonly string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((v): v is string => typeof v === "string");
}

function isPassAction(action: GameAction): boolean {
  const p = action.payload;
  return (
    p["pass"] === true ||
    p["declare"] === false ||
    p["engage"] === false ||
    p["attack"] === false ||
    p["choice"] === "pass" ||
    p["action"] === "pass"
  );
}

/**
 * Dual-side 1-ply ObservedState-only heuristic planner for Star System play.
 *
 * - Consumes strictly ObservedState, VisiblePrompt, LegalActionSet, PublicCatalog,
 *   and optional injected RulesQuerySet.
 * - Maintains a public ConcealedStackBeliefTracker over concealed opponent stacks.
 * - Deep-freezes inputs by default to prevent accidental mutation.
 * - Uses an independent deterministic agent RNG for tie-breaking.
 */
export class StarSystemHeuristicAgent implements StarSystemAgent {
  readonly id: string;
  readonly role: Role;
  readonly policyVersion = "star-system-heuristic-v1";
  readonly #weights: HeuristicWeightProfile;
  readonly #tieBreakNoise: number;
  readonly #freezeInputs: boolean;
  readonly #belief: ConcealedStackBeliefTracker;
  #rng: AgentRngState;

  constructor(options: StarSystemHeuristicAgentOptions) {
    this.role = options.role;
    this.id = options.id ?? `heuristic_${this.role}`;
    const base = options.role === "insurgent" ? INSURGENT_WEIGHT_PROFILE : HEGEMONY_WEIGHT_PROFILE;
    this.#weights = {
      ...base,
      ...options.weights,
      missionValue: {
        ...base.missionValue,
        ...(options.weights?.missionValue ?? {}),
      },
    };
    this.#tieBreakNoise = options.tieBreakNoise ?? 1e-4;
    this.#freezeInputs = options.freezeInputs ?? true;
    this.#belief = new ConcealedStackBeliefTracker(this.role);
    this.#rng = createAgentRng(options.seed ?? `${this.id}_seed_v1`);
  }

  getBeliefTracker(): ConcealedStackBeliefTracker {
    return this.#belief;
  }

  chooseAction(
    observed: ObservedState,
    legalActions: readonly ActionPayload[],
  ): ActionPayload {
    if (this.#freezeInputs) {
      deepFreeze(deepCloneJson(observed));
    }
    if (legalActions.length === 0) {
      throw new RangeError("StarSystemHeuristicAgent received empty legalActions.");
    }
    // Simple deterministic score for Phase 0 ActionPayload compatibility
    let best = legalActions[0]!;
    let bestScore = Number.NEGATIVE_INFINITY;
    for (const action of legalActions) {
      let score = action.type.includes("pass") ? 0 : 1;
      const draw = nextAgentFloat(this.#rng);
      this.#rng = draw.next;
      score += draw.value * this.#tieBreakNoise;
      if (score > bestScore) {
        bestScore = score;
        best = action;
      }
    }
    return deepCloneJson(best);
  }

  selectDecision(input: AgentDecisionInput): GameAction {
    const observed = this.#freezeInputs ? deepFreeze(deepCloneJson(input.observed)) : input.observed;
    const prompt = this.#freezeInputs ? deepFreeze(deepCloneJson(input.prompt)) : input.prompt;
    const catalog = this.#freezeInputs ? deepFreeze(deepCloneJson(input.catalog)) : input.catalog;

    this.#belief.update(observed, catalog);

    const candidates = enumerateCandidateActions(input.legal);
    if (candidates.length === 0) {
      throw new RangeError(`StarSystemHeuristicAgent received zero legal candidates for prompt "${prompt.kind}".`);
    }
    if (candidates.length === 1) {
      return deepCloneJson(candidates[0]!);
    }

    let bestAction = candidates[0]!;
    let bestScore = Number.NEGATIVE_INFINITY;

    for (const candidate of candidates) {
      let score = this.#scoreCandidate(
        candidate,
        observed,
        prompt,
        catalog,
        input.queries,
      );
      if (this.#tieBreakNoise > 0) {
        const draw = nextAgentFloat(this.#rng);
        this.#rng = draw.next;
        score += draw.value * this.#tieBreakNoise;
      }
      if (score > bestScore) {
        bestScore = score;
        bestAction = candidate;
      }
    }

    return deepCloneJson(bestAction);
  }

  #estimateEnvironStrength(
    observed: ObservedState,
    environId: EnvironId,
    role: Role,
  ): number {
    for (const planet of observed.planets ?? []) {
      for (const env of planet.environs) {
        if (env.id !== environId) {
          continue;
        }
        let revealed = 0;
        for (const entry of env.military) {
          if (entry.kind === "revealed_unit" && entry.role === role) {
            revealed += entry.environCombat;
          }
        }
        const concealed =
          role !== this.role ? (this.#belief.estimateStackStrength(environId)?.expectedStrength ?? 0) : 0;
        return revealed + concealed;
      }
    }
    return 0;
  }

  #scoreCandidate(
    action: GameAction,
    observed: ObservedState,
    prompt: VisiblePrompt,
    catalog: PublicCatalog,
    queries: RulesQuerySet | undefined,
  ): number {
    const p = action.payload;
    const w = this.#weights;
    const opponentRole: Role = this.role === "insurgent" ? "hegemony" : "insurgent";
    const environId = asString(p["environId"]) ?? asString(prompt.context["environId"]);
    const planetId = asString(p["planetId"]) ?? asString(prompt.context["planetId"]);

    switch (action.kind) {
      case "turn.heal": {
        return isPassAction(action) ? 0 : w.healWeight;
      }

      case "ops.begin_movement": {
        let score = 0;
        if (asString(p["repairBaseId"]) !== null) {
          score += w.baseControlWeight;
        }
        const placements = Array.isArray(p["placements"]) ? p["placements"].length : 0;
        score += placements * 4;
        const reductions = Array.isArray(p["voluntaryReductions"]) ? p["voluntaryReductions"].length : 0;
        score -= reductions * 5;
        return score;
      }

      case "ops.move":
      case "reaction.move": {
        if (isPassAction(action)) {
          return 0.5;
        }
        let score = 3;
        const destPlanetId = asString(p["destinationPlanetId"]) ?? planetId;
        const transportId = asString(p["transportId"]);
        const pilotId = asString(p["pilotId"]);
        if (queries !== undefined && destPlanetId !== null && transportId !== null && pilotId !== null) {
          const declaredItemIds = asStringArray(p["declaredItemIds"]) as readonly PossessionId[];
          const detPreview = queries.previewDetectionOdds(observed, catalog, {
            planetId: destPlanetId as PlanetId,
            transportId: transportId as TransportId,
            pilotId: pilotId as OperativeId,
            ...(declaredItemIds.length > 0 ? { declaredItemIds } : {}),
          });
          const danger = extractExactOrMidpoint(detPreview, (v) => {
            const pD = fractionToNumber(v.outcomes.D);
            const pDd = fractionToNumber(v.outcomes.Dd);
            const pE = fractionToNumber(v.outcomes.E);
            return pD * 0.25 + pDd * 0.7 + pE * 2.0;
          });
          if (danger !== null) {
            score -= danger * w.detectionRiskPenalty;
          }
        }
        const destEnvironId = asString(p["destinationEnvironId"]) ?? environId;
        if (destEnvironId !== null) {
          const ownStr = this.#estimateEnvironStrength(observed, destEnvironId, this.role);
          const oppStr = this.#estimateEnvironStrength(observed, destEnvironId, opponentRole);
          if (action.kind === "reaction.move") {
            score += ownStr >= oppStr ? 5 : 2;
          }
        }
        return score;
      }

      case "base.fire": {
        if (isPassAction(action)) {
          return 0;
        }
        const unitIds = asStringArray(p["unitIds"]);
        if (queries !== undefined && planetId !== null && unitIds.length > 0) {
          const df = queries.previewDefenseFire(observed, catalog, {
            planetId: planetId as PlanetId,
            unitIds,
          });
          const val = extractExactOrMidpoint(df, (v) => {
            const avgLoss = (v.expectedUnitLossRange[0] + v.expectedUnitLossRange[1]) / 2;
            const downRisk = fractionToNumber(v.baseDownProbability);
            const dropRisk = fractionToNumber(v.baseLevelDropProbability);
            return avgLoss * 4 - downRisk * 3 - dropRisk * 6;
          });
          if (val !== null) {
            return val;
          }
        }
        return 4;
      }

      case "combat.declare":
      case "rebellion.attack": {
        const wantsAttack = !isPassAction(action);
        let advantage = 0;
        if (queries !== undefined && environId !== null) {
          const mc = queries.previewMilitaryCombat(observed, catalog, {
            environId,
            attackerRole: this.role,
            isRebellionCombat: action.kind === "rebellion.attack",
          });
          const expectedDelta = extractExactOrMidpoint(mc, (v) => {
            const attAvg = (v.attackerLossRange[0] + v.attackerLossRange[1]) / 2;
            const defAvg = (v.defenderLossRange[0] + v.defenderLossRange[1]) / 2;
            return defAvg - attAvg - (v.postEliminationSquadRisk ? 1.5 : 0);
          });
          if (expectedDelta !== null) {
            advantage = expectedDelta * w.militaryAdvantageWeight;
          }
        } else if (environId !== null) {
          const ownStr = this.#estimateEnvironStrength(observed, environId, this.role);
          const oppStr = this.#estimateEnvironStrength(observed, environId, opponentRole);
          advantage = (ownStr - oppStr) * (w.militaryAdvantageWeight * 0.5);
        }
        if (action.kind === "rebellion.attack") {
          advantage += 4; // +1 column right bonus when no leader
        }
        return wantsAttack ? advantage : -advantage * 0.25;
      }

      case "search.declare": {
        if (isPassAction(action)) {
          return 0;
        }
        const searchType = p["searchType"] === "military" ? "military" : "operative";
        const searcherIds = asStringArray(p["searcherIds"]);
        if (queries !== undefined && environId !== null && searcherIds.length > 0) {
          const sp = queries.previewSearchOdds(observed, catalog, {
            environId,
            searchType,
            searcherIds,
          });
          const pFound = extractExactOrMidpoint(sp, (v) => fractionToNumber(v.foundProbability));
          if (pFound !== null) {
            return pFound * w.searchSuccessWeight;
          }
        }
        return w.searchSuccessWeight * 0.5;
      }

      case "opcombat.engage": {
        if (isPassAction(action)) {
          return 0;
        }
        let score = 6;
        if (p["objective"] === "capture") {
          score += w.captureBonus * 0.4;
        }
        if (queries !== undefined && environId !== null) {
          const mode = p["mode"] === "firefight" ? "firefight" : "hand_to_hand";
          const objective = p["objective"] === "capture" ? "capture" : "kill";
          const op = queries.previewOperativeCombatRound(observed, catalog, {
            environId,
            mode,
            objective,
            activeDefenderIds: asStringArray(p["activeDefenderIds"]),
          });
          const val = extractExactOrMidpoint(op, (v) => {
            const attAvg = (v.attackerWoundRange[0] + v.attackerWoundRange[1]) / 2;
            const defAvg = (v.defenderWoundRange[0] + v.defenderWoundRange[1]) / 2;
            const capProb = fractionToNumber(v.captureProbability);
            return (defAvg - attAvg) * 3 + capProb * w.captureBonus;
          });
          if (val !== null) {
            return val;
          }
        }
        return score;
      }

      case "opcombat.posture": {
        const attempt =
          p["breakOff"] === "all"
            ? "all"
            : p["breakOff"] === "inactive_only"
              ? "inactive_only"
              : "none";
        if (queries !== undefined && environId !== null) {
          const bo = queries.previewBreakOff(observed, catalog, { environId, attempt });
          const val = extractExactOrMidpoint(bo, (v) => {
            const pAct = fractionToNumber(v.activeProbability ?? undefined);
            const pInact = fractionToNumber(v.inactiveProbability ?? undefined);
            return (pAct + pInact * 0.7) * w.operativePreservationWeight - v.failedActivePenaltyShift * 2;
          });
          if (val !== null) {
            return val;
          }
        }
        return attempt === "inactive_only" ? 4 : attempt === "all" ? 3 : 2;
      }

      case "camp.sweep": {
        return isPassAction(action) ? 0 : w.campSweepWeight;
      }

      case "missions.assign": {
        if (isPassAction(action)) {
          return 0;
        }
        const missionCode = asString(p["missionCode"]) as MissionCode | null;
        if (missionCode !== null) {
          let score = w.missionValue[missionCode] ?? 6;
          if (missionCode === "R") {
            score += this.role === "insurgent" ? w.rebellionBonus : w.stopRebellionBonus;
          }
          return score;
        }
        const assignments = Array.isArray(p["assignments"]) ? p["assignments"] : [];
        let total = 0;
        for (const item of assignments) {
          if (item !== null && typeof item === "object") {
            const code = asString((item as Record<string, unknown>)["missionCode"]) as MissionCode | null;
            if (code !== null) {
              total += w.missionValue[code] ?? 6;
            }
          }
        }
        return total;
      }

      case "missions.bankOrContinue": {
        const choice = asString(p["choice"]) ?? asString(p["action"]);
        const isBank = choice === "bank" || p["bank"] === true;
        const groupId = asString(p["groupId"]) ?? asString(prompt.context["groupId"]);
        if (queries !== undefined && environId !== null && groupId !== null) {
          const cont = queries.previewContinueMission(observed, catalog, { environId, groupId });
          const bankAdvantage = extractExactOrMidpoint(cont, (v) => {
            if (v.stepsToUnrest <= v.bankedShift && v.drawsRemainingForRebellion > 0) {
              return 20; // Bank immediately to unlock Start Rebellion
            }
            return w.bankSafetyBias;
          });
          if (bankAdvantage !== null) {
            return isBank ? bankAdvantage : 2;
          }
        }
        return isBank ? w.bankSafetyBias : 3;
      }

      case "missions.drawOrStop": {
        const isStop = p["choice"] === "stop" || p["stop"] === true;
        return isStop ? 1 : 6;
      }

      case "rebellion.purchase": {
        const purchases = Array.isArray(p["units"]) ? p["units"].length : 1;
        return purchases * 5;
      }

      case "item.respond":
      case "search.respond": {
        if (isPassAction(action)) {
          return 1;
        }
        const declared = asStringArray(p["declaredItemIds"]);
        return declared.length > 0 ? 5 : 2;
      }

      default: {
        return isPassAction(action) ? 0 : 2;
      }
    }
  }

  snapshotMemory(): AgentMemorySnapshot {
    return {
      policyVersion: this.policyVersion,
      agentId: this.id,
      role: this.role,
      rng: snapshotAgentRng(this.#rng),
      belief: this.#belief.snapshot(),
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
    if (snapshot.belief !== undefined) {
      this.#belief.restore(snapshot.belief);
    } else {
      this.#belief.clear();
    }
  }
}
