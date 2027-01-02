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

type ObservedPlanet = NonNullable<ObservedState["planets"]>[number];
type ObservedEnviron = ObservedPlanet["environs"][number];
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
    R: 34,
    D: 22,
    C: 18,
    S: 14,
    T: 12,
    I: 11,
    F: 12,
    A: 11,
    B: 9,
    G: 10,
    P: 8,
  },
  rebellionBonus: 32,
  stopRebellionBonus: 0,
  baseControlWeight: 14,
  militaryAdvantageWeight: 10,
  operativePreservationWeight: 14,
  detectionRiskPenalty: 14,
  searchSuccessWeight: 6,
  captureBonus: 5,
  healWeight: 15,
  campSweepWeight: 0,
  bankSafetyBias: 10,
};

export const HEGEMONY_WEIGHT_PROFILE: HeuristicWeightProfile = {
  missionValue: {
    R: 32,
    D: 20,
    C: 16,
    A: 16,
    I: 12,
    F: 10,
    S: 12,
    G: 9,
  },
  rebellionBonus: 0,
  stopRebellionBonus: 32,
  baseControlWeight: 20,
  militaryAdvantageWeight: 15,
  operativePreservationWeight: 10,
  detectionRiskPenalty: 8,
  searchSuccessWeight: 18,
  captureBonus: 14,
  healWeight: 11,
  campSweepWeight: 18,
  bankSafetyBias: 8,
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
    p["done"] === true ||
    p["declare"] === false ||
    p["engage"] === false ||
    p["attack"] === false ||
    p["fire"] === false ||
    p["choice"] === "pass" ||
    p["action"] === "pass" ||
    p["decision"] === "stop" ||
    (Array.isArray(p["assignments"]) && p["assignments"].length === 0)
  );
}

function findObservedEnviron(
  observed: ObservedState,
  environId: EnvironId,
): { readonly planet: ObservedPlanet; readonly environ: ObservedEnviron } | null {
  for (const planet of observed.planets ?? []) {
    for (const environ of planet.environs) {
      if (environ.id === environId) {
        return { planet, environ };
      }
    }
  }
  return null;
}

function findEnvironDefSize(catalog: PublicCatalog, environId: EnvironId): {
  readonly size: number;
  readonly resourceRating: number;
  readonly coupRating: number;
} {
  for (const sys of catalog.systems) {
    for (const p of sys.planets) {
      const e = p.environs.find((x) => x.id === environId);
      if (e !== undefined) {
        return {
          size: e.size,
          resourceRating: e.resourceRating,
          coupRating: e.coupRating ?? 0,
        };
      }
    }
  }
  return { size: 1, resourceRating: 1, coupRating: 0 };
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

  #scoreMissionEnvironUtility(
    planet: ObservedPlanet,
    environ: ObservedEnviron,
    catalog: PublicCatalog,
  ): number {
    const stats = findEnvironDefSize(catalog, environ.id);
    const opponentRole: Role = this.role === "insurgent" ? "hegemony" : "insurgent";
    const enemyMil = this.#estimateEnvironStrength(
      { viewerRole: this.role, planets: [planet] } as unknown as ObservedState,
      environ.id,
      opponentRole,
    );

    if (this.role === "insurgent") {
      if (planet.controlState === "hegemony_controlled" || planet.controlState === "rebellion_stopped") {
        // Huge priority for unrest (-2 => Start Rebellion!) or closest to unrest
        const loyalty = planet.loyalty ?? 0;
        const loyaltyUrgency = loyalty === -2 ? 50 : (2 - loyalty) * 12;
        const baseSafety = planet.pdbStatus === "down" ? 10 : (2 - planet.pdbLevel) * 5;
        return 30 + loyaltyUrgency + stats.size * 4 + stats.coupRating * 3 + baseSafety - enemyMil * 1.5;
      }
      // Already rebellion or insurgent_controlled: Diplomacy/Rebellion won't advance VP
      return 2 + stats.size;
    }

    // Hegemony
    const enemyOpsHere = environ.operatives.filter(
      (o) => o.role === opponentRole && o.lane === "mission_stack",
    ).length;
    if (planet.controlState === "rebellion" || planet.controlState === "insurgent_controlled") {
      // Top priority: Stop Rebellion on insurgent-held/rebellious planets!
      return 55 + stats.size * 5 + stats.resourceRating * 2 + enemyOpsHere * 4;
    }
    // On hegemony_controlled / rebellion_stopped: push loyalty toward +2 patriotic & contest enemy ops
    const loyaltyNeed = (2 - (planet.loyalty ?? 0)) * 10;
    return 20 + loyaltyNeed + stats.size * 4 + enemyOpsHere * 5;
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
      case "setup.placeForces": {
        if (environId === null) return 0;
        const found = findObservedEnviron(observed, environId);
        if (found === null) return 0;
        const stats = findEnvironDefSize(catalog, environId);
        let score = stats.size * 5 + stats.resourceRating * 2;
        if (found.planet.actualController === this.role) {
          score += 25;
        }
        if (this.role === "hegemony") {
          // Hegemony prefers anchoring on vulnerable low-loyalty controlled planet with high size
          score += (2 - (found.planet.loyalty ?? 0)) * 4;
        } else {
          score += stats.coupRating * 3;
        }
        return score;
      }

      case "turn.heal": {
        return isPassAction(action) ? 0 : w.healWeight;
      }

      case "ops.begin_movement": {
        let score = 0;
        if (asString(p["repairBaseId"]) !== null) {
          score += w.baseControlWeight;
        }
        const placements = Array.isArray(p["placements"]) ? p["placements"].length : 0;
        score += placements * 6;
        const reductions = Array.isArray(p["voluntaryReductions"]) ? p["voluntaryReductions"].length : 0;
        score -= reductions * 8;
        return score;
      }

      case "ops.move": {
        // Check if we have any on-map mission_stack operatives yet (Turn 1 from-space entry)
        const hasOnMapOps = (observed.planets ?? []).some((pl) =>
          pl.environs.some((e) =>
            e.operatives.some((o) => o.role === this.role && o.lane === "mission_stack"),
          ),
        );
        const needsSpaceLanding = !hasOnMapOps && observed.turn === 1;

        if (isPassAction(action)) {
          return needsSpaceLanding ? -50 : 20;
        }

        const destEnvId = asString(p["destinationEnvironId"]) ?? environId;
        if (destEnvId === null) return 0;
        const dest = findObservedEnviron(observed, destEnvId);
        if (dest === null) return 0;

        const destUtility = this.#scoreMissionEnvironUtility(dest.planet, dest.environ, catalog);

        if (needsSpaceLanding) {
          // Turn 1 from-space landing: pick the highest-utility landing Environ!
          return destUtility;
        }

        const isInterPlanetTransport = p["mode"] === "transport" && asString(p["originEnvironId"]) !== null;
        if (isInterPlanetTransport) {
          const origEnvId = asString(p["originEnvironId"])!;
          const orig = findObservedEnviron(observed, origEnvId);
          const origUtility =
            orig !== null ? this.#scoreMissionEnvironUtility(orig.planet, orig.environ, catalog) : 0;
          // Fly inter-planet if destination is meaningfully better than origin (beats end_movement=20)
          let score = (destUtility - origUtility) + 18;
          const destPlanetId = asString(p["destinationPlanetId"]) ?? dest.planet.id;
          const transportId = asString(p["transportId"]);
          const pilotId = asString(p["pilotId"]);
          if (queries !== undefined && transportId !== null && pilotId !== null) {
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
              return pD * 0.1 + pDd * 0.4 + pE * 1.5;
            });
            if (danger !== null) {
              score -= danger * w.detectionRiskPenalty;
            }
          }
          return score;
        }

        // Same-planet moves: keep below end_movement (20) so we never loop when units are exhausted
        return Math.min(15, destUtility * 0.15);
      }

      case "reaction.move": {
        if (isPassAction(action)) {
          return 1;
        }
        const destEnvironId = asString(p["destinationEnvironId"]) ?? environId;
        if (destEnvironId !== null) {
          const ownStr = this.#estimateEnvironStrength(observed, destEnvironId, this.role);
          const oppStr = this.#estimateEnvironStrength(observed, destEnvironId, opponentRole);
          const dest = findObservedEnviron(observed, destEnvironId);
          const enemyDetectedOps =
            dest?.environ.operatives.filter(
              (o) => o.role === opponentRole && o.lane === "mission_stack" && o.detected,
            ).length ?? 0;
          return 6 + (ownStr >= oppStr ? 6 : 2) + enemyDetectedOps * 5;
        }
        return 4;
      }

      case "base.fire": {
        if (isPassAction(action)) {
          return 0;
        }
        // L-P2-11: Production `base.fire` payloads are `{ fire: true | false }` without `unitIds`;
        // query `previewDefenseFire` whenever `planetId` is known.
        const unitIds = asStringArray(p["unitIds"]);
        if (queries !== undefined && planetId !== null) {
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
          advantage += 8;
        }
        return wantsAttack ? advantage : -advantage * 0.25;
      }

      case "combat.nameLeader": {
        const leaderId = asString(p["leaderId"]);
        if (leaderId === null) {
          return 0;
        }
        const charDef = catalog.characters.find((c) => c.id === leaderId);
        return (charDef?.leadership ?? 1) * 10 + 2;
      }

      case "search.declare": {
        if (isPassAction(action)) {
          return 0;
        }
        const searchType = p["searchType"] === "military" ? "military" : "operative";
        const searcherIds = asStringArray(p["searcherIds"]);
        const leaderId = asString(p["leaderId"]);
        const declaredItemIds = asStringArray(p["declaredItemIds"]) as readonly PossessionId[];
        const targetGroupId = asString(p["targetGroupId"]) ?? asString(prompt.context["targetGroupId"]);
        // L-P2-11: Production military `search.declare` payloads pass `{ searchType: "military", leaderId }`
        // without `searcherIds`; invoke `previewSearchOdds` with aligned production fields.
        if (
          queries !== undefined &&
          environId !== null &&
          (searchType === "military" || searcherIds.length > 0)
        ) {
          const sp = queries.previewSearchOdds(observed, catalog, {
            environId,
            searchType,
            searcherIds,
            ...(leaderId !== null ? { leaderId: leaderId as OperativeId } : {}),
            ...(declaredItemIds.length > 0 ? { declaredItemIds } : {}),
            ...(targetGroupId !== null ? { targetGroupId } : {}),
          });
          const pFound = extractExactOrMidpoint(sp, (v) => fractionToNumber(v.foundProbability));
          if (pFound !== null) {
            return pFound * w.searchSuccessWeight + (pFound > 0 ? 4 : -2);
          }
        }
        // Military search commits all friendly military in Environ
        if (searchType === "military" && environId !== null) {
          const milStr = this.#estimateEnvironStrength(observed, environId, this.role);
          return milStr > 0 ? w.searchSuccessWeight * 0.75 + milStr : -1;
        }
        return w.searchSuccessWeight * 0.55;
      }

      case "opcombat.engage": {
        if (isPassAction(action)) {
          return 0;
        }
        let score = 8;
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
            return (defAvg - attAvg) * 4 + capProb * w.captureBonus;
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
        // Count our healthy mission_stack operatives in this Environ: stand & fight if strong, break off if weak
        let ownCount = 0;
        let woundedCount = 0;
        if (environId !== null) {
          const found = findObservedEnviron(observed, environId);
          if (found !== null) {
            for (const o of found.environ.operatives) {
              if (o.role === this.role && o.lane === "mission_stack") {
                ownCount += 1;
                if (o.wounds >= 2) woundedCount += 1;
              }
            }
          }
        }
        if (ownCount >= 2 && woundedCount < ownCount) {
          // Strong multi-operative team: stand & fight to win quickly instead of eating +1 col failed break-off penalties
          return attempt === "none" ? 10 : attempt === "inactive_only" ? 6 : 2;
        }
        if (queries !== undefined && environId !== null) {
          const bo = queries.previewBreakOff(observed, catalog, { environId, attempt });
          const val = extractExactOrMidpoint(bo, (v) => {
            const pAct = fractionToNumber(v.activeProbability ?? undefined);
            const pInact = fractionToNumber(v.inactiveProbability ?? undefined);
            return (pAct + pInact * 0.7) * w.operativePreservationWeight - v.failedActivePenaltyShift * 4;
          });
          if (val !== null) {
            return val;
          }
        }
        return attempt === "none" ? 6 : attempt === "inactive_only" ? 5 : 2;
      }

      case "opcombat.resolveDisabled": {
        // Capturing an enemy operative is worth +2 VP vs +1 VP for killing
        return p["choice"] === "capture" ? 12 : 8;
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
          if (environId !== null) {
            const found = findObservedEnviron(observed, environId);
            if (found !== null) {
              const ownOps = found.environ.operatives.filter(
                (o) => o.role === this.role && o.lane === "mission_stack" && !o.disabledThisPhase,
              ).length;
              score += ownOps * 3;
            }
          }
          return score;
        }

        const assignments = Array.isArray(p["assignments"]) ? p["assignments"] : null;
        if (assignments !== null) {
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

        // Composed Environ-selection form from IntentKernel (`{ environId, planetId }`)
        if (environId !== null) {
          const found = findObservedEnviron(observed, environId);
          if (found === null) return -100;
          const ownOps = found.environ.operatives.filter(
            (o) => o.role === this.role && o.lane === "mission_stack" && !o.disabledThisPhase,
          );
          if (ownOps.length === 0) {
            return -100; // Never assign missions to an Environ with 0 eligible operatives!
          }
          let dipSum = 0;
          for (const op of ownOps) {
            const c = catalog.characters.find((x) => x.id === op.id);
            if (c !== undefined) dipSum = Math.max(dipSum, c.diplomacy);
          }
          return this.#scoreMissionEnvironUtility(found.planet, found.environ, catalog) + ownOps.length * 4 + dipSum * 2;
        }
        return 0;
      }

      case "missions.bankOrContinue": {
        const choice = asString(p["decision"]) ?? asString(p["choice"]) ?? asString(p["action"]);
        const isBank = choice === "bank" || p["bank"] === true;
        const groupId = asString(p["groupId"]) ?? asString(prompt.context["groupId"]);
        if (environId !== null) {
          const found = findObservedEnviron(observed, environId);
          if (found !== null && this.role === "insurgent") {
            const loyalty = found.planet.loyalty ?? 0;
            // If 1 shift already hits unrest (-2), bank immediately! If 2+ steps away, push for 2nd letter.
            if (loyalty <= -1) {
              return isBank ? 24 : 2;
            }
            return isBank ? 4 : 14;
          }
        }
        if (queries !== undefined && environId !== null && groupId !== null) {
          const cont = queries.previewContinueMission(observed, catalog, { environId, groupId });
          const bankAdvantage = extractExactOrMidpoint(cont, (v) => {
            if (v.stepsToUnrest <= v.bankedShift && v.drawsRemainingForRebellion > 0) {
              return 24;
            }
            return w.bankSafetyBias;
          });
          if (bankAdvantage !== null) {
            return isBank ? bankAdvantage : 3;
          }
        }
        return isBank ? w.bankSafetyBias : 3;
      }

      case "missions.drawOrStop": {
        const isStop =
          p["decision"] === "stop" || p["choice"] === "stop" || p["stop"] === true;
        return isStop ? 0 : 12;
      }

      case "rebellion.purchase": {
        const unitTemplates = Array.isArray(p["unitTemplateIds"])
          ? (p["unitTemplateIds"] as readonly string[])
          : Array.isArray(p["units"])
            ? (p["units"] as readonly string[])
            : [];
        let combatSum = 0;
        for (const tid of unitTemplates) {
          const tpl = catalog.units.find((u) => u.id === tid);
          combatSum += tpl?.environCombat ?? 1;
        }
        return combatSum * 8 + unitTemplates.length * 3;
      }

      case "item.respond":
      case "search.respond": {
        if (isPassAction(action)) {
          return p["optOut"] === true ? 0.5 : 1;
        }
        if (asString(p["possessionId"]) !== null) {
          return 7;
        }
        const declared = asStringArray(p["declaredItemIds"]);
        return declared.length > 0 ? 6 : 2;
      }

      case "opcombat.allocateWounds": {
        const alloc = p["allocations"];
        if (alloc !== null && typeof alloc === "object" && !Array.isArray(alloc)) {
          const vals = Object.values(alloc as Record<string, number>);
          const maxW = vals.length > 0 ? Math.max(...vals) : 0;
          // Prefer spreading wounds evenly to avoid unnecessary operative kills
          return 10 - maxW * 2;
        }
        return 0;
      }

      case "missions.chooseEnviron": {
        if (environId !== null) {
          const found = findObservedEnviron(observed, environId);
          if (found !== null) {
            return this.#scoreMissionEnvironUtility(found.planet, found.environ, catalog);
          }
        }
        return 0;
      }

      case "turn.replaceTransport": {
        return asString(p["operativeId"]) !== null ? 10 : 0;
      }

      case "reward.assign":
      case "missions.chooseTarget":
      case "event.chooseOption": {
        return isPassAction(action) ? 0 : 6;
      }

      case "setup.assignPossessions":
      case "ops.prisoners":
      case "ops.reorganize":
      case "missions.rearrange": {
        return 2;
      }

      // Safe Province fallback scoring for V1 bridge callers (Tier 1/3 behavior unchanged)
      case "hq.setupSelect": {
        if (environId !== null) {
          const stats = findEnvironDefSize(catalog, environId);
          return stats.size * 3 + stats.coupRating * 2;
        }
        return 4;
      }

      case "hq.initiateRelocation": {
        if (isPassAction(action)) {
          return observed.secretBaseRevealed ? -10 : 8;
        }
        return observed.secretBaseRevealed ? 16 : 2;
      }

      case "hq.sweep": {
        return isPassAction(action) ? 0 : w.searchSuccessWeight * 0.8 + 4;
      }

      case "province.purchaseUnits": {
        if (isPassAction(action)) {
          return 0;
        }
        const purchases = Array.isArray(p["purchases"]) ? p["purchases"].length : 0;
        return purchases > 0 ? 6 + purchases * 3 : 4;
      }

      case "province.upgradePdb": {
        return isPassAction(action) ? 1 : w.baseControlWeight * 0.6;
      }

      case "province.deployReinforcements": {
        if (isPassAction(action)) {
          return -2;
        }
        if (environId !== null) {
          const found = findObservedEnviron(observed, environId);
          if (found !== null) {
            return this.#scoreMissionEnvironUtility(found.planet, found.environ, catalog) * 0.4 + 6;
          }
        }
        return 6;
      }

      case "province.repairPossession": {
        return isPassAction(action) ? 1 : w.operativePreservationWeight * 0.6;
      }

      case "province.summonSovereign": {
        return isPassAction(action) ? 0 : w.baseControlWeight * 0.8;
      }

      case "province.orbitalRescue": {
        return isPassAction(action) ? 0 : w.operativePreservationWeight * 0.9;
      }

      case "space.recoverDrift": {
        return isPassAction(action) ? 0 : 12;
      }

      case "space.nameLeader": {
        const leaderId = asString(p["leaderId"]);
        if (leaderId === null) return 0;
        const charDef = catalog.characters.find((c) => c.id === leaderId);
        return (charDef?.leadership ?? 1) * 8 + 2;
      }

      case "space.move":
      case "space.hyperjump":
      case "space.interceptEntryExit":
      case "space.interceptStationary":
      case "space.declareBattle":
      case "space.fleetDetachAttack":
      case "space.rakeFire":
      case "landing.surfaceMove":
      case "landing.blockadeSelect":
      case "landing.determinedAssault": {
        if (isPassAction(action)) {
          return 1;
        }
        if (environId !== null) {
          const ownStr = this.#estimateEnvironStrength(observed, environId, this.role);
          const oppStr = this.#estimateEnvironStrength(observed, environId, opponentRole);
          return 4 + (ownStr - oppStr) * 2;
        }
        return 4;
      }

      case "space.combatPosture":
      case "space.allocateLosses":
      case "space.reorganizeOrbit":
      case "space.loadTransport":
      case "space.unloadTransport":
      case "space.transferCharacters": {
        return isPassAction(action) ? 1 : 3;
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

  exportState(): AgentMemorySnapshot {
    return this.snapshotMemory();
  }

  importState(snapshot: AgentMemorySnapshot): void {
    this.restoreMemory(snapshot);
  }
}
