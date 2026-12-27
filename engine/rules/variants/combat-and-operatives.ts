/**
 * Pure behavioral evaluators for Extended Overhaul combat & operative variants:
 * - `VAR-EO-01` `permanentOperativeEliminationWithCappedSubs`
 * - `VAR-EO-02` `largeBattleCasualtyScaling`
 * - `VAR-EO-03` `unitDependentSquadGeneration`
 */

import type { RuleTableMap } from "../../core/config.js";
import type { OperativeId } from "../../core/ids.js";
import {
  lookupMilitaryCrtCell,
  type MilitaryCrtCell,
} from "../tables/military-crt.js";
import {
  lookupSquadProfile,
  type SquadProfile,
} from "../tables/squad.js";
import type { ResolvedVariants } from "./resolver.js";

// ---------------------------------------------------------------------------
// VAR-EO-01 — permanentOperativeEliminationWithCappedSubs
// ---------------------------------------------------------------------------

export interface OperativeEliminationInput {
  readonly eliminatedOperativeId: OperativeId;
  readonly permanentlyEliminatedIds: readonly OperativeId[];
  readonly availableSubstituteIds: readonly OperativeId[];
  readonly substitutesUsedSoFar: number;
  readonly maxSubstitutes: number;
}

export interface OperativeEliminationResult {
  readonly permanentlyRemoved: boolean;
  readonly nextPermanentlyEliminatedIds: readonly OperativeId[];
  readonly replacementOperativeId: OperativeId | null;
  readonly nextSubstitutesUsed: number;
  readonly substitutesRemaining: number;
  readonly capReached: boolean;
}

/**
 * `VAR-EO-01` (`permanentOperativeEliminationWithCappedSubs`):
 * When active, eliminated operatives are permanently removed from the match
 * and replaced deterministically from `availableSubstituteIds` only up to
 * `maxSubstitutes`. When inactive, operatives are not permanently locked out
 * by a substitute cap.
 */
export function resolveOperativeEliminationReplacement(
  input: OperativeEliminationInput,
  resolved: ResolvedVariants,
): OperativeEliminationResult {
  if (!Number.isInteger(input.maxSubstitutes) || input.maxSubstitutes < 0) {
    throw new RangeError(`maxSubstitutes must be a non-negative integer, got ${input.maxSubstitutes}.`);
  }
  if (!Number.isInteger(input.substitutesUsedSoFar) || input.substitutesUsedSoFar < 0) {
    throw new RangeError(
      `substitutesUsedSoFar must be a non-negative integer, got ${input.substitutesUsedSoFar}.`,
    );
  }

  const nextGraveyard = Array.from(
    new Set([...input.permanentlyEliminatedIds, input.eliminatedOperativeId]),
  ).sort();

  if (!resolved.active["VAR-EO-01"]) {
    const nextSub = input.availableSubstituteIds.find(
      (id) => !nextGraveyard.includes(id),
    ) ?? null;
    return Object.freeze({
      permanentlyRemoved: false,
      nextPermanentlyEliminatedIds: Object.freeze([...input.permanentlyEliminatedIds]),
      replacementOperativeId: nextSub,
      nextSubstitutesUsed: input.substitutesUsedSoFar,
      substitutesRemaining: Number.POSITIVE_INFINITY,
      capReached: false,
    });
  }

  const remainingBefore = Math.max(0, input.maxSubstitutes - input.substitutesUsedSoFar);
  const eligibleSubs = input.availableSubstituteIds
    .filter((id) => !nextGraveyard.includes(id))
    .sort();

  if (remainingBefore <= 0 || eligibleSubs.length === 0) {
    return Object.freeze({
      permanentlyRemoved: true,
      nextPermanentlyEliminatedIds: Object.freeze(nextGraveyard),
      replacementOperativeId: null,
      nextSubstitutesUsed: input.substitutesUsedSoFar,
      substitutesRemaining: remainingBefore,
      capReached: remainingBefore <= 0,
    });
  }

  const chosen = eligibleSubs[0]!;
  const nextUsed = input.substitutesUsedSoFar + 1;
  const remainingAfter = Math.max(0, input.maxSubstitutes - nextUsed);

  return Object.freeze({
    permanentlyRemoved: true,
    nextPermanentlyEliminatedIds: Object.freeze(nextGraveyard),
    replacementOperativeId: chosen,
    nextSubstitutesUsed: nextUsed,
    substitutesRemaining: remainingAfter,
    capReached: remainingAfter <= 0,
  });
}

// ---------------------------------------------------------------------------
// VAR-EO-02 — largeBattleCasualtyScaling
// ---------------------------------------------------------------------------

export interface LargeBattleCasualtyInput {
  readonly columnIndex: number;
  readonly die: number;
  readonly attackerStrength: number;
  readonly defenderStrength: number;
  readonly tableOverrides?: Partial<RuleTableMap>;
}

export interface LargeBattleCasualtyTier {
  readonly tier: "standard" | "large" | "massive" | "colossal";
  readonly minTotalStrength: number;
  readonly multiplier: number;
}

export const LARGE_BATTLE_SCALING_TIERS: readonly LargeBattleCasualtyTier[] = Object.freeze([
  Object.freeze({ tier: "standard", minTotalStrength: 0, multiplier: 1 }),
  Object.freeze({ tier: "large", minTotalStrength: 20, multiplier: 1.5 }),
  Object.freeze({ tier: "massive", minTotalStrength: 35, multiplier: 2 }),
  Object.freeze({ tier: "colossal", minTotalStrength: 50, multiplier: 3 }),
]);

export interface LargeBattleCasualtyResult {
  readonly baseCell: MilitaryCrtCell;
  readonly totalParticipatingStrength: number;
  readonly scalingTier: LargeBattleCasualtyTier["tier"];
  readonly multiplier: number;
  readonly attackerLoss: number;
  readonly defenderLoss: number;
}

function selectLargeBattleTier(totalStrength: number): LargeBattleCasualtyTier {
  let selected = LARGE_BATTLE_SCALING_TIERS[0]!;
  for (const tier of LARGE_BATTLE_SCALING_TIERS) {
    if (totalStrength >= tier.minTotalStrength) {
      selected = tier;
    }
  }
  return selected;
}

/**
 * `VAR-EO-02` (`largeBattleCasualtyScaling`):
 * Applies scaled casualty multipliers when total participating military combat
 * strength meets or exceeds the large-battle thresholds (20 / 35 / 50).
 * Losses round up (`Math.ceil`) for fractional tiers while preserving 0 losses as 0.
 */
export function evaluateLargeBattleCasualtyScaling(
  input: LargeBattleCasualtyInput,
  resolved: ResolvedVariants,
): LargeBattleCasualtyResult {
  if (input.attackerStrength <= 0 || input.defenderStrength <= 0) {
    throw new RangeError("Military combat requires positive strength on both sides.");
  }
  const baseCell = lookupMilitaryCrtCell(
    input.columnIndex,
    input.die,
    input.tableOverrides,
  );
  const totalParticipatingStrength = input.attackerStrength + input.defenderStrength;

  if (!resolved.active["VAR-EO-02"]) {
    return Object.freeze({
      baseCell,
      totalParticipatingStrength,
      scalingTier: "standard",
      multiplier: 1,
      attackerLoss: baseCell.attackerLoss,
      defenderLoss: baseCell.defenderLoss,
    });
  }

  const tier = selectLargeBattleTier(totalParticipatingStrength);
  const scale = (loss: number): number => (loss === 0 ? 0 : Math.ceil(loss * tier.multiplier));

  return Object.freeze({
    baseCell,
    totalParticipatingStrength,
    scalingTier: tier.tier,
    multiplier: tier.multiplier,
    attackerLoss: scale(baseCell.attackerLoss),
    defenderLoss: scale(baseCell.defenderLoss),
  });
}

// ---------------------------------------------------------------------------
// VAR-EO-03 — unitDependentSquadGeneration
// ---------------------------------------------------------------------------

export type SourceMilitaryUnitClass =
  | "militia"
  | "patrol"
  | "line"
  | "elite"
  | "insurgent_garrison"
  | "insurgent_mobile";

export interface UnitDependentSquadInput {
  readonly militaryStrength: number;
  readonly sourceUnitClass: SourceMilitaryUnitClass;
  readonly hasLeader: boolean;
  readonly tableOverrides?: Partial<RuleTableMap>;
}

export interface UnitDependentSquadResult {
  readonly mode: "baseline_strength_chart" | "unit_dependent";
  readonly sourceUnitClass: SourceMilitaryUnitClass;
  readonly combat: number;
  readonly endurance: number;
  readonly hasLeaderBonus: boolean;
  readonly baselineProfile: SquadProfile;
}

export const UNIT_CLASS_SQUAD_MODIFIERS: Readonly<
  Record<SourceMilitaryUnitClass, { readonly combatDelta: number; readonly enduranceDelta: number }>
> = Object.freeze({
  militia: Object.freeze({ combatDelta: -2, enduranceDelta: -1 }),
  patrol: Object.freeze({ combatDelta: -1, enduranceDelta: 0 }),
  line: Object.freeze({ combatDelta: 0, enduranceDelta: 0 }),
  elite: Object.freeze({ combatDelta: 2, enduranceDelta: 2 }),
  insurgent_garrison: Object.freeze({ combatDelta: -1, enduranceDelta: 0 }),
  insurgent_mobile: Object.freeze({ combatDelta: 1, enduranceDelta: 1 }),
});

/**
 * `VAR-EO-03` (`unitDependentSquadGeneration`):
 * Generates post-elimination squad attack profiles dynamically from the destroyed
 * source military unit class (`militia`, `patrol`, `line`, `elite`, `insurgent_garrison`,
 * `insurgent_mobile`) rather than a fixed strength-only baseline squad.
 */
export function resolveUnitDependentSquadProfile(
  input: UnitDependentSquadInput,
  resolved: ResolvedVariants,
): UnitDependentSquadResult {
  const baselineProfile = lookupSquadProfile(
    input.militaryStrength,
    input.hasLeader,
    input.tableOverrides,
  );

  if (!resolved.active["VAR-EO-03"]) {
    return Object.freeze({
      mode: "baseline_strength_chart",
      sourceUnitClass: input.sourceUnitClass,
      combat: baselineProfile.combat,
      endurance: baselineProfile.endurance,
      hasLeaderBonus: baselineProfile.hasLeaderBonus,
      baselineProfile,
    });
  }

  const mod = UNIT_CLASS_SQUAD_MODIFIERS[input.sourceUnitClass];
  return Object.freeze({
    mode: "unit_dependent",
    sourceUnitClass: input.sourceUnitClass,
    combat: Math.max(1, baselineProfile.combat + mod.combatDelta),
    endurance: Math.max(1, baselineProfile.endurance + mod.enduranceDelta),
    hasLeaderBonus: baselineProfile.hasLeaderBonus,
    baselineProfile,
  });
}
