/**
 * Pure behavioral evaluators for Extended Overhaul politics, economy, atrocity & endgame variants:
 * - `VAR-EO-09` `alternateHomeworldPropagation`
 * - `VAR-EO-10` `expandedSovereignActivationAndPolitics`
 * - `VAR-EO-12` `distributedMilitiaRecruitment`
 * - `VAR-EO-13` `revisedAtrocityTargetingAndDestruction`
 * - `VAR-EO-14` `graduatedEndgameWithoutInstantVictory`
 */

import type {
  EntityId,
  EnvironId,
  LoyaltyLevel,
  PlanetControlState,
  PlanetId,
  Role,
} from "../../core/ids.js";
import type { ResolvedVariants } from "./resolver.js";

// ---------------------------------------------------------------------------
// VAR-EO-09 — alternateHomeworldPropagation
// ---------------------------------------------------------------------------

export interface HomeworldDominoNode {
  readonly planetId: PlanetId;
  readonly starFaringPopulations: readonly EntityId[];
  readonly isHomeworldForPopulations: readonly EntityId[];
  readonly isProvincialCapital: boolean;
}

export interface HomeworldPropagationInput {
  readonly sourcePlanetId: PlanetId;
  readonly populationId: EntityId;
  readonly nodes: readonly HomeworldDominoNode[];
}

export interface HomeworldPropagationResult {
  readonly mode: "standard" | "alternate_homeworld";
  readonly targetPlanetIds: readonly PlanetId[];
  readonly homeworldOriginAmplified: boolean;
}

/**
 * `VAR-EO-09` (`alternateHomeworldPropagation`):
 * Modifies star-faring domino propagation edges originating from or targeting
 * `populationHomeworlds`.
 * - Standard: a homeworld propagates to all non-capital colony worlds sharing its
 *   population; a non-homeworld colony does NOT propagate back into the homeworld.
 * - `VAR-EO-09`: allows bidirectional propagation to/from the population's homeworld
 *   (still respecting capital protection and deduplication) and marks homeworld-origin
 *   cascades as amplified.
 */
export function evaluateHomeworldPropagation(
  input: HomeworldPropagationInput,
  resolved: ResolvedVariants,
): HomeworldPropagationResult {
  const alternate = resolved.active["VAR-EO-09"];
  const sourceNode = input.nodes.find((n) => n.planetId === input.sourcePlanetId);
  if (
    sourceNode === undefined ||
    !sourceNode.starFaringPopulations.includes(input.populationId)
  ) {
    return Object.freeze({
      mode: alternate ? "alternate_homeworld" : "standard",
      targetPlanetIds: Object.freeze([]),
      homeworldOriginAmplified: false,
    });
  }

  const sourceIsHomeworld = sourceNode.isHomeworldForPopulations.includes(input.populationId);
  const targets = new Set<PlanetId>();

  for (const node of input.nodes) {
    if (node.planetId === input.sourcePlanetId) {
      continue;
    }
    if (node.isProvincialCapital) {
      continue;
    }
    if (!node.starFaringPopulations.includes(input.populationId)) {
      continue;
    }
    const targetIsHomeworld = node.isHomeworldForPopulations.includes(input.populationId);

    if (!alternate) {
      // Standard: colony does not propagate back into the population's homeworld
      if (targetIsHomeworld && !sourceIsHomeworld) {
        continue;
      }
      targets.add(node.planetId);
    } else {
      // VAR-EO-09: bidirectional homeworld <-> colony propagation enabled
      targets.add(node.planetId);
    }
  }

  return Object.freeze({
    mode: alternate ? "alternate_homeworld" : "standard",
    targetPlanetIds: Object.freeze([...targets].sort()),
    homeworldOriginAmplified: alternate && sourceIsHomeworld,
  });
}

// ---------------------------------------------------------------------------
// VAR-EO-10 — expandedSovereignActivationAndPolitics
// ---------------------------------------------------------------------------

export interface SovereignActivationInput {
  readonly summoningRole: Role;
  readonly planetControlState: PlanetControlState;
  readonly planetLoyalty: LoyaltyLevel;
  readonly regionalThresholdMet: boolean;
  readonly sovereignAlreadyActive: boolean;
}

export interface SovereignActivationResult {
  readonly mode: "standard" | "expanded_sovereign";
  readonly activationEligible: boolean;
  readonly immediateLoyaltyShift: number;
  readonly triggersRebellion: false;
  readonly preActivationAssassinationVisible: boolean;
}

/**
 * `VAR-EO-10` (`expandedSovereignActivationAndPolitics`):
 * Expands Sovereign activation control-state eligibility (allowing activation on
 * contested/rebellion_stopped planets in addition to standard controlled states),
 * amplifies the immediate political loyalty shift (always without triggering
 * rebellion, preserving ERR-09), and makes pre-activation assassination targets
 * publicly visible.
 */
export function evaluateSovereignActivationAndPolitics(
  input: SovereignActivationInput,
  resolved: ResolvedVariants,
): SovereignActivationResult {
  const expanded = resolved.active["VAR-EO-10"];

  if (input.sovereignAlreadyActive || !input.regionalThresholdMet) {
    return Object.freeze({
      mode: expanded ? "expanded_sovereign" : "standard",
      activationEligible: false,
      immediateLoyaltyShift: 0,
      triggersRebellion: false,
      preActivationAssassinationVisible: expanded && !input.sovereignAlreadyActive,
    });
  }

  const standardEligible =
    (input.summoningRole === "insurgent" &&
      (input.planetControlState === "insurgent_controlled" ||
        input.planetControlState === "rebellion")) ||
    (input.summoningRole === "hegemony" &&
      input.planetControlState === "hegemony_controlled");

  const expandedEligible =
    standardEligible || input.planetControlState === "rebellion_stopped";

  const activationEligible = expanded ? expandedEligible : standardEligible;
  const dir = input.summoningRole === "hegemony" ? 1 : -1;
  const magnitude = !activationEligible ? 0 : expanded ? 2 : 1;
  const immediateLoyaltyShift = magnitude === 0 ? 0 : dir * magnitude;

  return Object.freeze({
    mode: expanded ? "expanded_sovereign" : "standard",
    activationEligible,
    immediateLoyaltyShift,
    triggersRebellion: false,
    preActivationAssassinationVisible: expanded,
  });
}

// ---------------------------------------------------------------------------
// VAR-EO-12 — distributedMilitiaRecruitment
// ---------------------------------------------------------------------------

export interface MilitiaPlacementRequest {
  readonly environId: EnvironId;
  readonly count: number;
}

export interface DistributedMilitiaInput {
  readonly economySource: "province_fp" | "galactic_rp";
  readonly eligibleFriendlyEnvironIds: readonly EnvironId[];
  readonly designatedCapitalEnvironId: EnvironId | null;
  readonly placements: readonly MilitiaPlacementRequest[];
  readonly maxPerEnviron: number;
}

export interface DistributedMilitiaResult {
  readonly mode: "centralized" | "distributed_militia";
  readonly allowed: boolean;
  readonly totalUnitsPlaced: number;
  readonly invalidEnvironIds: readonly EnvironId[];
  readonly reason:
    | "ok"
    | "standard_requires_single_designated_environ"
    | "ineligible_environ"
    | "exceeds_per_environ_cap"
    | "empty_placement"
    | "invalid_placement_count";
}

/**
 * `VAR-EO-12` (`distributedMilitiaRecruitment`):
 * Enables distributed militia deployment across eligible friendly environs for
 * both Province FP (`province.purchaseUnits`) and Galactic Resource
 * (`galactic.purchaseUnits`) purchases.
 */
export function evaluateDistributedMilitiaRecruitment(
  input: DistributedMilitiaInput,
  resolved: ResolvedVariants,
): DistributedMilitiaResult {
  const distributed = resolved.active["VAR-EO-12"];

  if (!Number.isInteger(input.maxPerEnviron) || input.maxPerEnviron < 1) {
    return Object.freeze({
      mode: distributed ? "distributed_militia" : "centralized",
      allowed: false,
      totalUnitsPlaced: 0,
      invalidEnvironIds: Object.freeze([]),
      reason: "invalid_placement_count",
    });
  }

  for (const p of input.placements) {
    if (!Number.isInteger(p.count) || p.count < 0) {
      return Object.freeze({
        mode: distributed ? "distributed_militia" : "centralized",
        allowed: false,
        totalUnitsPlaced: 0,
        invalidEnvironIds: Object.freeze([p.environId]),
        reason: "invalid_placement_count",
      });
    }
  }

  const eligibleSet = new Set(input.eligibleFriendlyEnvironIds);
  const nonZero = input.placements.filter((p) => p.count > 0);
  const totalUnitsPlaced = nonZero.reduce((sum, p) => sum + p.count, 0);

  if (nonZero.length === 0) {
    return Object.freeze({
      mode: distributed ? "distributed_militia" : "centralized",
      allowed: false,
      totalUnitsPlaced: 0,
      invalidEnvironIds: Object.freeze([]),
      reason: "empty_placement",
    });
  }

  const invalidEnvironIds = nonZero
    .map((p) => p.environId)
    .filter((id) => !eligibleSet.has(id));

  if (invalidEnvironIds.length > 0) {
    return Object.freeze({
      mode: distributed ? "distributed_militia" : "centralized",
      allowed: false,
      totalUnitsPlaced: 0,
      invalidEnvironIds: Object.freeze([...new Set(invalidEnvironIds)].sort()),
      reason: "ineligible_environ",
    });
  }

  if (!distributed) {
    const distinctEnvirons = new Set(nonZero.map((p) => p.environId));
    const matchesDesignated =
      input.designatedCapitalEnvironId === null ||
      (distinctEnvirons.size === 1 && distinctEnvirons.has(input.designatedCapitalEnvironId));

    if (distinctEnvirons.size > 1 || !matchesDesignated) {
      return Object.freeze({
        mode: "centralized",
        allowed: false,
        totalUnitsPlaced: 0,
        invalidEnvironIds: Object.freeze(
          [...distinctEnvirons]
            .filter((id) => id !== input.designatedCapitalEnvironId)
            .sort(),
        ),
        reason: "standard_requires_single_designated_environ",
      });
    }

    return Object.freeze({
      mode: "centralized",
      allowed: true,
      totalUnitsPlaced,
      invalidEnvironIds: Object.freeze([]),
      reason: "ok",
    });
  }

  // Distributed mode: check per-environ cap
  const countsByEnviron = new Map<EnvironId, number>();
  for (const p of nonZero) {
    countsByEnviron.set(p.environId, (countsByEnviron.get(p.environId) ?? 0) + p.count);
  }
  const overCap = [...countsByEnviron.entries()]
    .filter(([, count]) => count > input.maxPerEnviron)
    .map(([id]) => id);

  if (overCap.length > 0) {
    return Object.freeze({
      mode: "distributed_militia",
      allowed: false,
      totalUnitsPlaced: 0,
      invalidEnvironIds: Object.freeze(overCap.sort()),
      reason: "exceeds_per_environ_cap",
    });
  }

  return Object.freeze({
    mode: "distributed_militia",
    allowed: true,
    totalUnitsPlaced,
    invalidEnvironIds: Object.freeze([]),
    reason: "ok",
  });
}

// ---------------------------------------------------------------------------
// VAR-EO-13 — revisedAtrocityTargetingAndDestruction
// ---------------------------------------------------------------------------

export type AtrocityCapability = "devastate_environ" | "destroy_planet";

export interface AtrocityEvaluationInput {
  readonly capability: AtrocityCapability;
  readonly targetIsInsurgentControlledOrRebellion: boolean;
  readonly targetContainsRevealedHq: boolean;
  readonly targetIsCentralSeat: boolean;
  readonly priorAtrocitiesThisMatch: number;
}

export interface AtrocityEvaluationResult {
  readonly mode: "standard" | "revised_atrocity";
  readonly targetEligible: boolean;
  readonly provinceLoyaltyBacklash: number;
  readonly planetDestroyed: boolean;
  readonly territorialVpAfter: "zero" | "unchanged";
  readonly reason:
    | "eligible"
    | "central_seat_protected"
    | "ineligible_target_under_revised_rules";
}

/**
 * `VAR-EO-13` (`revisedAtrocityTargetingAndDestruction`):
 * Applies revised target eligibility (protecting the Central Seat and requiring
 * active insurgency/rebellion or revealed HQ for `destroy_planet`), escalates
 * loyalty backlash with cumulative atrocities, and preserves irreversible
 * `0` territorial VP on planet destruction.
 */
export function evaluateRevisedAtrocity(
  input: AtrocityEvaluationInput,
  resolved: ResolvedVariants,
): AtrocityEvaluationResult {
  const revised = resolved.active["VAR-EO-13"];

  if (!revised) {
    return Object.freeze({
      mode: "standard",
      targetEligible: true,
      provinceLoyaltyBacklash: input.capability === "destroy_planet" ? -2 : -1,
      planetDestroyed: input.capability === "destroy_planet",
      territorialVpAfter: input.capability === "destroy_planet" ? "zero" : "unchanged",
      reason: "eligible",
    });
  }

  if (input.targetIsCentralSeat && input.capability === "destroy_planet") {
    return Object.freeze({
      mode: "revised_atrocity",
      targetEligible: false,
      provinceLoyaltyBacklash: 0,
      planetDestroyed: false,
      territorialVpAfter: "unchanged",
      reason: "central_seat_protected",
    });
  }

  if (
    input.capability === "destroy_planet" &&
    !input.targetIsInsurgentControlledOrRebellion &&
    !input.targetContainsRevealedHq
  ) {
    return Object.freeze({
      mode: "revised_atrocity",
      targetEligible: false,
      provinceLoyaltyBacklash: 0,
      planetDestroyed: false,
      territorialVpAfter: "unchanged",
      reason: "ineligible_target_under_revised_rules",
    });
  }

  const baseBacklash = input.capability === "destroy_planet" ? -2 : -1;
  const escalation = Math.min(2, Math.max(0, input.priorAtrocitiesThisMatch));
  const provinceLoyaltyBacklash = baseBacklash - escalation;

  return Object.freeze({
    mode: "revised_atrocity",
    targetEligible: true,
    provinceLoyaltyBacklash,
    planetDestroyed: input.capability === "destroy_planet",
    territorialVpAfter: input.capability === "destroy_planet" ? "zero" : "unchanged",
    reason: "eligible",
  });
}

// ---------------------------------------------------------------------------
// VAR-EO-14 — graduatedEndgameWithoutInstantVictory
// ---------------------------------------------------------------------------

export type GraduatedEndgameTier =
  | "decisive_insurgent"
  | "substantive_insurgent"
  | "marginal_insurgent"
  | "draw"
  | "marginal_hegemony"
  | "substantive_hegemony"
  | "decisive_hegemony";

export interface GraduatedEndgameInput {
  readonly insurgentTerritorialVp: number;
  readonly gameTurn: number;
  readonly turnLimit: number;
  readonly allInsurgentOperativesNeutralized: boolean;
  readonly hqRevealed: boolean;
  readonly insurgentControlledPlanetCount: number;
  readonly territorialVictoryThreshold?: number;
}

export interface GraduatedEndgameResult {
  readonly mode: "standard_instant_predicates" | "graduated_endgame";
  readonly gameEnded: boolean;
  readonly winner: Role | "draw" | null;
  readonly terminalReason:
    | "ongoing"
    | "instant_all_operatives_neutralized"
    | "instant_exposed_hq_zero_planets"
    | "insurgent_territorial_threshold"
    | "turn_deadline_hegemony"
    | "graduated_endgame_ladder";
  readonly ladderTier: GraduatedEndgameTier | null;
  readonly instantVictoriesSuppressed: boolean;
  readonly permittedPublicInferenceBEnabled: boolean;
}

export function classifyGraduatedVpLadder(insurgentVp: number): {
  readonly tier: GraduatedEndgameTier;
  readonly winner: Role | "draw";
} {
  if (insurgentVp >= 30) return Object.freeze({ tier: "decisive_insurgent", winner: "insurgent" });
  if (insurgentVp >= 26) return Object.freeze({ tier: "substantive_insurgent", winner: "insurgent" });
  if (insurgentVp >= 21) return Object.freeze({ tier: "marginal_insurgent", winner: "insurgent" });
  if (insurgentVp >= 16) return Object.freeze({ tier: "draw", winner: "draw" });
  if (insurgentVp >= 11) return Object.freeze({ tier: "marginal_hegemony", winner: "hegemony" });
  if (insurgentVp >= 6) return Object.freeze({ tier: "substantive_hegemony", winner: "hegemony" });
  return Object.freeze({ tier: "decisive_hegemony", winner: "hegemony" });
}

/**
 * `VAR-EO-14` (`graduatedEndgameWithoutInstantVictory`, supersedes `VAR-OB-05`):
 * Disables all instant-victory predicates (including exposed-HQ conjunction and
 * operative neutralization), suppresses Permitted Public Inference (b), and
 * evaluates outcome strictly at turn deadline via the graduated endgame VP ladder.
 */
export function evaluateGraduatedEndgame(
  input: GraduatedEndgameInput,
  resolved: ResolvedVariants,
): GraduatedEndgameResult {
  const threshold = input.territorialVictoryThreshold ?? 26;

  if (resolved.active["VAR-EO-14"]) {
    if (input.gameTurn < input.turnLimit) {
      return Object.freeze({
        mode: "graduated_endgame",
        gameEnded: false,
        winner: null,
        terminalReason: "ongoing",
        ladderTier: null,
        instantVictoriesSuppressed: true,
        permittedPublicInferenceBEnabled: false,
      });
    }
    const ladder = classifyGraduatedVpLadder(input.insurgentTerritorialVp);
    return Object.freeze({
      mode: "graduated_endgame",
      gameEnded: true,
      winner: ladder.winner,
      terminalReason: "graduated_endgame_ladder",
      ladderTier: ladder.tier,
      instantVictoriesSuppressed: true,
      permittedPublicInferenceBEnabled: false,
    });
  }

  // Standard Galactic precedence (respecting hqMode and VAR-OB-05 suppression of exposed-HQ conjunction)
  const hqEnabled = resolved.hqMode !== "disabled";
  const inferenceBEnabled = hqEnabled && !resolved.suppressions.suppressPermittedPublicInferenceB;

  if (input.allInsurgentOperativesNeutralized) {
    return Object.freeze({
      mode: "standard_instant_predicates",
      gameEnded: true,
      winner: "hegemony",
      terminalReason: "instant_all_operatives_neutralized",
      ladderTier: null,
      instantVictoriesSuppressed: false,
      permittedPublicInferenceBEnabled: inferenceBEnabled,
    });
  }

  if (
    hqEnabled &&
    !resolved.suppressions.suppressExposedHqInstantDefeat &&
    input.hqRevealed &&
    input.insurgentControlledPlanetCount === 0
  ) {
    return Object.freeze({
      mode: "standard_instant_predicates",
      gameEnded: true,
      winner: "hegemony",
      terminalReason: "instant_exposed_hq_zero_planets",
      ladderTier: null,
      instantVictoriesSuppressed: false,
      permittedPublicInferenceBEnabled: inferenceBEnabled,
    });
  }

  if (input.insurgentTerritorialVp >= threshold) {
    return Object.freeze({
      mode: "standard_instant_predicates",
      gameEnded: true,
      winner: "insurgent",
      terminalReason: "insurgent_territorial_threshold",
      ladderTier: null,
      instantVictoriesSuppressed: false,
      permittedPublicInferenceBEnabled: inferenceBEnabled,
    });
  }

  if (input.gameTurn >= input.turnLimit) {
    return Object.freeze({
      mode: "standard_instant_predicates",
      gameEnded: true,
      winner: "hegemony",
      terminalReason: "turn_deadline_hegemony",
      ladderTier: null,
      instantVictoriesSuppressed: false,
      permittedPublicInferenceBEnabled: inferenceBEnabled,
    });
  }

  return Object.freeze({
    mode: "standard_instant_predicates",
    gameEnded: false,
    winner: null,
    terminalReason: "ongoing",
    ladderTier: null,
    instantVictoriesSuppressed: false,
    permittedPublicInferenceBEnabled: inferenceBEnabled,
  });
}
