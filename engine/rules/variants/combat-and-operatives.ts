/**
 * Pure behavioral evaluators for Extended Overhaul combat & operative variants:
 * - `VAR-EO-01` `permanentOperativeEliminationWithCappedSubs`
 * - `VAR-EO-02` `largeBattleCasualtyScaling`
 * - `VAR-EO-03` `unitDependentSquadGeneration`
 */

import type { RuleTableMap } from "../../core/config.js";
import type { EntityId, OperativeId, Role } from "../../core/ids.js";
import {
  lookupMilitaryCrtCell,
  type MilitaryCrtCell,
} from "../tables/military-crt.js";
import {
  lookupSquadProfile,
  lookupUnitSquadProfile,
  type SquadProfile,
} from "../tables/squad.js";
import type { ResolvedVariants } from "./resolver.js";

// ---------------------------------------------------------------------------
// VAR-EO-01 — permanentOperativeEliminationWithCappedSubs
// ---------------------------------------------------------------------------

export interface SubstituteRoleCaps {
  readonly maxTotalOperatives: number;
  readonly maxConcurrentSubstitutes: number;
}

export type SubstituteCapsByRole = Readonly<Record<Role, SubstituteRoleCaps>>;

export const DEFAULT_SUBSTITUTE_CAPS_BY_ROLE: SubstituteCapsByRole = Object.freeze({
  insurgent: Object.freeze({ maxTotalOperatives: 20, maxConcurrentSubstitutes: 5 }),
  hegemony: Object.freeze({ maxTotalOperatives: 12, maxConcurrentSubstitutes: 3 }),
});

export type OperativeLivingLane =
  | "reserve"
  | "on_map"
  | "in_transit"
  | "in_orbit"
  | "in_drift"
  | "prisoner";

export type OperativeCountableLane = OperativeLivingLane | "eliminated";

const LIVING_LANE_SET = new Set<string>([
  "reserve",
  "on_map",
  "in_transit",
  "in_orbit",
  "in_drift",
  "prisoner",
]);

/**
 * Exact `VAR-EO-01` living-operative counting predicate:
 * counts `reserve + on_map + in_transit + in_orbit + in_drift + prisoner`,
 * excluding `eliminated` operatives and unrecruited substitutes.
 */
export function isLivingOperativeLane(lane: OperativeCountableLane): lane is OperativeLivingLane {
  return LIVING_LANE_SET.has(lane);
}

export type SubstituteRecruitmentSource = "mission_G" | "gain_ally" | "other";

export interface SubstituteOperativeRosterEntry {
  readonly operativeId: OperativeId;
  readonly role: Role;
  readonly lane: OperativeCountableLane;
  readonly isSubstitute: boolean;
}

export interface SubstitutePoolEvaluationInput {
  readonly role: Role;
  readonly recruitmentSource: SubstituteRecruitmentSource;
  readonly roster: readonly SubstituteOperativeRosterEntry[];
  readonly totalEliminatedForRole: number;
  readonly totalSubstitutesRecruitedForRole: number;
  readonly substituteTemplateIds: readonly EntityId[];
  readonly substituteCapsByRole?: SubstituteCapsByRole;
}

export interface SubstitutePoolEvaluationResult {
  readonly variantActive: boolean;
  readonly role: Role;
  readonly effectiveCaps: SubstituteRoleCaps;
  readonly livingOperativesCount: number;
  readonly livingSubstitutesCount: number;
  readonly availableSubstitutes: number;
  readonly canRecruitSubstitute: boolean;
  readonly ordinaryReserveBlocked: false;
  readonly reason:
    | "variant_inactive"
    | "invalid_recruitment_source"
    | "no_substitute_templates"
    | "no_unlocked_substitutes"
    | "total_operative_cap_reached"
    | "concurrent_substitute_cap_reached"
    | "eligible";
}

/**
 * `VAR-EO-01` (`permanentOperativeEliminationWithCappedSubs`):
 * Evaluates recruitable substitute pool eligibility for a role.
 * - Eliminated operatives die permanently and unlock a substitute in the
 *   recruitable reserve pool (NOT an automatic immediate swap):
 *   `availableSubstitutes(role) = max(0, totalEliminatedForRole - totalSubstitutesRecruitedForRole)`.
 * - Substitutes enter play ONLY via a successful `G` mission or `gain_ally` event.
 * - `maxTotalOperatives` counts currently living operatives of that role
 *   (`reserve + on_map + in_transit + in_orbit + in_drift + prisoner`).
 * - `maxConcurrentSubstitutes` counts living substitutes simultaneously in play;
 *   dead substitutes free their concurrent slot and never block ordinary reserve recruitment.
 */
export function evaluateSubstitutePoolEligibility(
  input: SubstitutePoolEvaluationInput,
  resolved: ResolvedVariants,
): SubstitutePoolEvaluationResult {
  if (!Number.isInteger(input.totalEliminatedForRole) || input.totalEliminatedForRole < 0) {
    throw new RangeError(
      `totalEliminatedForRole must be a non-negative integer, got ${input.totalEliminatedForRole}.`,
    );
  }
  if (
    !Number.isInteger(input.totalSubstitutesRecruitedForRole) ||
    input.totalSubstitutesRecruitedForRole < 0
  ) {
    throw new RangeError(
      `totalSubstitutesRecruitedForRole must be a non-negative integer, got ${input.totalSubstitutesRecruitedForRole}.`,
    );
  }

  const caps = (input.substituteCapsByRole ?? DEFAULT_SUBSTITUTE_CAPS_BY_ROLE)[input.role];
  if (!Number.isInteger(caps.maxTotalOperatives) || caps.maxTotalOperatives < 0) {
    throw new RangeError(`maxTotalOperatives must be a non-negative integer.`);
  }
  if (!Number.isInteger(caps.maxConcurrentSubstitutes) || caps.maxConcurrentSubstitutes < 0) {
    throw new RangeError(`maxConcurrentSubstitutes must be a non-negative integer.`);
  }

  let livingOperativesCount = 0;
  let livingSubstitutesCount = 0;
  for (const op of input.roster) {
    if (op.role !== input.role) {
      continue;
    }
    if (isLivingOperativeLane(op.lane)) {
      livingOperativesCount += 1;
      if (op.isSubstitute) {
        livingSubstitutesCount += 1;
      }
    }
  }

  const availableSubstitutes = Math.max(
    0,
    input.totalEliminatedForRole - input.totalSubstitutesRecruitedForRole,
  );

  if (!resolved.active["VAR-EO-01"]) {
    return Object.freeze({
      variantActive: false,
      role: input.role,
      effectiveCaps: caps,
      livingOperativesCount,
      livingSubstitutesCount,
      availableSubstitutes: 0,
      canRecruitSubstitute: false,
      ordinaryReserveBlocked: false,
      reason: "variant_inactive",
    });
  }

  if (input.recruitmentSource !== "mission_G" && input.recruitmentSource !== "gain_ally") {
    return Object.freeze({
      variantActive: true,
      role: input.role,
      effectiveCaps: caps,
      livingOperativesCount,
      livingSubstitutesCount,
      availableSubstitutes,
      canRecruitSubstitute: false,
      ordinaryReserveBlocked: false,
      reason: "invalid_recruitment_source",
    });
  }

  if (input.substituteTemplateIds.length === 0) {
    return Object.freeze({
      variantActive: true,
      role: input.role,
      effectiveCaps: caps,
      livingOperativesCount,
      livingSubstitutesCount,
      availableSubstitutes,
      canRecruitSubstitute: false,
      ordinaryReserveBlocked: false,
      reason: "no_substitute_templates",
    });
  }

  if (availableSubstitutes <= 0) {
    return Object.freeze({
      variantActive: true,
      role: input.role,
      effectiveCaps: caps,
      livingOperativesCount,
      livingSubstitutesCount,
      availableSubstitutes,
      canRecruitSubstitute: false,
      ordinaryReserveBlocked: false,
      reason: "no_unlocked_substitutes",
    });
  }

  if (livingOperativesCount >= caps.maxTotalOperatives) {
    return Object.freeze({
      variantActive: true,
      role: input.role,
      effectiveCaps: caps,
      livingOperativesCount,
      livingSubstitutesCount,
      availableSubstitutes,
      canRecruitSubstitute: false,
      ordinaryReserveBlocked: false,
      reason: "total_operative_cap_reached",
    });
  }

  if (livingSubstitutesCount >= caps.maxConcurrentSubstitutes) {
    return Object.freeze({
      variantActive: true,
      role: input.role,
      effectiveCaps: caps,
      livingOperativesCount,
      livingSubstitutesCount,
      availableSubstitutes,
      canRecruitSubstitute: false,
      ordinaryReserveBlocked: false,
      reason: "concurrent_substitute_cap_reached",
    });
  }

  return Object.freeze({
    variantActive: true,
    role: input.role,
    effectiveCaps: caps,
    livingOperativesCount,
    livingSubstitutesCount,
    availableSubstitutes,
    canRecruitSubstitute: true,
    ordinaryReserveBlocked: false,
    reason: "eligible",
  });
}

export interface OperativeEliminationUnlockInput {
  readonly eliminatedOperativeId: OperativeId;
  readonly role: Role;
  readonly wasSubstitute: boolean;
  readonly totalEliminatedBefore: number;
  readonly totalSubstitutesRecruitedSoFar: number;
  readonly retiredSubstituteCountBefore: number;
}

export interface OperativeEliminationUnlockResult {
  readonly permanentlyRemoved: boolean;
  readonly automaticImmediateSwap: false;
  readonly unlockedInReservePool: boolean;
  readonly nextTotalEliminatedForRole: number;
  readonly nextRetiredSubstituteCountForRole: number;
  readonly nextAvailableSubstitutes: number;
  readonly freesConcurrentSubstituteSlot: boolean;
}

/**
 * Resolves the state deltas when an operative is eliminated under `VAR-EO-01`:
 * permanently removes the operative, atomically increments `retiredSubstituteCountByRole`
 * when a substitute dies (freeing its concurrent slot), and unlocks 1 substitute in
 * the recruitable reserve pool without performing an automatic immediate swap.
 */
export function resolveOperativeEliminationUnlock(
  input: OperativeEliminationUnlockInput,
  resolved: ResolvedVariants,
): OperativeEliminationUnlockResult {
  const nextTotalEliminatedForRole = input.totalEliminatedBefore + 1;
  if (!resolved.active["VAR-EO-01"]) {
    return Object.freeze({
      permanentlyRemoved: false,
      automaticImmediateSwap: false,
      unlockedInReservePool: false,
      nextTotalEliminatedForRole,
      nextRetiredSubstituteCountForRole: input.retiredSubstituteCountBefore,
      nextAvailableSubstitutes: 0,
      freesConcurrentSubstituteSlot: false,
    });
  }

  const nextRetiredSubstituteCountForRole =
    input.retiredSubstituteCountBefore + (input.wasSubstitute ? 1 : 0);
  const nextAvailableSubstitutes = Math.max(
    0,
    nextTotalEliminatedForRole - input.totalSubstitutesRecruitedSoFar,
  );

  return Object.freeze({
    permanentlyRemoved: true,
    automaticImmediateSwap: false,
    unlockedInReservePool: true,
    nextTotalEliminatedForRole,
    nextRetiredSubstituteCountForRole,
    nextAvailableSubstitutes,
    freesConcurrentSubstituteSlot: input.wasSubstitute,
  });
}

// ---------------------------------------------------------------------------
// VAR-EO-02 — largeBattleCasualtyScaling
// ---------------------------------------------------------------------------

export type BattleDomainKind = "environ" | "space";

export interface LargeBattleCasualtyInput {
  readonly columnIndex: number;
  readonly die: number;
  readonly attackerStrength: number;
  readonly defenderStrength: number;
  readonly battleKind?: BattleDomainKind;
  readonly determinedAssault?: boolean;
  readonly tableOverrides?: Partial<RuleTableMap>;
}

export interface LargeBattleCasualtyTier {
  readonly tier: "standard" | "large" | "massive";
  readonly minTotalStrength: number;
  readonly multiplier: 1 | 2 | 3;
}

export const LARGE_BATTLE_SCALING_TIERS: readonly LargeBattleCasualtyTier[] = Object.freeze([
  Object.freeze({ tier: "standard", minTotalStrength: 0, multiplier: 1 }),
  Object.freeze({ tier: "large", minTotalStrength: 20, multiplier: 2 }),
  Object.freeze({ tier: "massive", minTotalStrength: 40, multiplier: 3 }),
]);

export interface LargeBattleMultiplierResult {
  readonly scalingTier: LargeBattleCasualtyTier["tier"];
  readonly scalingMultiplier: 1 | 2 | 3;
  readonly determinedAssaultMultiplier: 1 | 2;
  readonly effectiveMultiplier: number;
}

export interface LargeBattleCasualtyResult {
  readonly battleKind: BattleDomainKind;
  readonly baseCell: MilitaryCrtCell;
  readonly totalParticipatingStrength: number;
  readonly scalingTier: LargeBattleCasualtyTier["tier"];
  readonly scalingMultiplier: 1 | 2 | 3;
  readonly determinedAssaultMultiplier: 1 | 2;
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
 * Computes the normative `VAR-EO-02` casualty multiplier (`2×` at `>= 20`,
 * `3×` at `>= 40`), multiplicative with Determined Assault (`2×` -> `4×` / `6×`).
 */
export function getLargeBattleCasualtyMultiplier(
  totalParticipatingStrength: number,
  resolved: ResolvedVariants,
  determinedAssault = false,
): LargeBattleMultiplierResult {
  const determinedAssaultMultiplier: 1 | 2 = determinedAssault ? 2 : 1;
  if (!resolved.active["VAR-EO-02"]) {
    return Object.freeze({
      scalingTier: "standard",
      scalingMultiplier: 1,
      determinedAssaultMultiplier,
      effectiveMultiplier: determinedAssaultMultiplier,
    });
  }
  const tier = selectLargeBattleTier(totalParticipatingStrength);
  return Object.freeze({
    scalingTier: tier.tier,
    scalingMultiplier: tier.multiplier,
    determinedAssaultMultiplier,
    effectiveMultiplier: tier.multiplier * determinedAssaultMultiplier,
  });
}

/**
 * `VAR-EO-02` (`largeBattleCasualtyScaling`):
 * Applies `2×` casualty scaling at total participating strength `>= 20` and
 * `3×` at `>= 40` in both Environ and space combat, multiplicative with
 * Determined Assault (`4×` / `6×`). Preserves `0` losses as `0`.
 */
export function evaluateLargeBattleCasualtyScaling(
  input: LargeBattleCasualtyInput,
  resolved: ResolvedVariants,
): LargeBattleCasualtyResult {
  if (input.attackerStrength <= 0 || input.defenderStrength <= 0) {
    throw new RangeError("Military combat requires positive strength on both sides.");
  }
  const battleKind: BattleDomainKind = input.battleKind ?? "environ";
  const baseCell = lookupMilitaryCrtCell(
    input.columnIndex,
    input.die,
    input.tableOverrides,
  );
  const totalParticipatingStrength = input.attackerStrength + input.defenderStrength;
  const mult = getLargeBattleCasualtyMultiplier(
    totalParticipatingStrength,
    resolved,
    input.determinedAssault ?? false,
  );

  const scale = (loss: number): number => (loss === 0 ? 0 : loss * mult.effectiveMultiplier);

  return Object.freeze({
    battleKind,
    baseCell,
    totalParticipatingStrength,
    scalingTier: mult.scalingTier,
    scalingMultiplier: mult.scalingMultiplier,
    determinedAssaultMultiplier: mult.determinedAssaultMultiplier,
    multiplier: mult.effectiveMultiplier,
    attackerLoss: scale(baseCell.attackerLoss),
    defenderLoss: scale(baseCell.defenderLoss),
  });
}

// ---------------------------------------------------------------------------
// VAR-EO-03 — unitDependentSquadGeneration
// ---------------------------------------------------------------------------

export type SquadGenerationSource = "search" | "random_event" | "post_elimination";

export interface SquadGeneratorCandidate {
  readonly unitId: EntityId;
  readonly environCombat: number;
  readonly spaceCombat: number;
  readonly unitClass?: string;
  readonly status?: string;
  readonly hasStackedLeader?: boolean;
  readonly creationOrdinal: number;
}

export interface UnitDependentSquadSelectionInput {
  readonly source: SquadGenerationSource;
  readonly candidates: readonly SquadGeneratorCandidate[];
  /**
   * Used only when `source === "random_event"` (caller supplies a uniform RNG
   * draw in `[0, eligibleGeneratorIds.length - 1]` on the `"combat"` domain).
   * Defaults to `0` when omitted.
   */
  readonly randomIndex?: number;
  /**
   * When `true` (strict Province launch validation), throws on an unlisted
   * `(E-S)` profile for an eligible ordinary generator instead of falling back
   * to the baseline strength chart.
   */
  readonly strictProvinceValidation?: boolean;
  readonly hegemonyHasElite?: boolean;
  readonly tableOverrides?: Partial<RuleTableMap>;
}

export interface UnitDependentSquadResult {
  readonly mode: "baseline_strength_chart" | "unit_dependent";
  readonly source: SquadGenerationSource;
  readonly skipped: boolean;
  readonly reason: "ok" | "no_eligible_generators";
  readonly selectedUnitId: EntityId | null;
  readonly eligibleGeneratorIds: readonly EntityId[];
  readonly combat: number;
  readonly endurance: number;
  readonly hasLeaderBonus: boolean;
  readonly usedUnlistedProfileFallback: boolean;
  readonly baselineProfile: SquadProfile | null;
}

interface EvaluatedGenerator {
  readonly candidate: SquadGeneratorCandidate;
  readonly combat: number;
  readonly endurance: number;
  readonly hasLeaderBonus: boolean;
  readonly usedUnlistedProfileFallback: boolean;
}

function isEligibleOrdinarySquadGenerator(candidate: SquadGeneratorCandidate): boolean {
  if (candidate.unitClass === "specialist_ambush") {
    return false;
  }
  if (candidate.status === "loaded_cargo") {
    return false;
  }
  return candidate.environCombat > 0;
}

function evaluateSingleGenerator(
  candidate: SquadGeneratorCandidate,
  source: SquadGenerationSource,
  strictProvinceValidation: boolean,
  tableOverrides?: Partial<RuleTableMap>,
): EvaluatedGenerator {
  // Leader +2 Endurance applies on search and post-elimination ONLY — NEVER on random events.
  const applyLeaderBonus = source !== "random_event" && candidate.hasStackedLeader === true;
  const profile = lookupUnitSquadProfile(
    candidate.environCombat,
    candidate.spaceCombat,
    applyLeaderBonus,
  );
  if (profile !== null) {
    return {
      candidate,
      combat: profile.combat,
      endurance: profile.endurance,
      hasLeaderBonus: applyLeaderBonus,
      usedUnlistedProfileFallback: false,
    };
  }
  if (strictProvinceValidation) {
    throw new RangeError(
      `Unlisted (E-S) squad profile "${candidate.environCombat}-${candidate.spaceCombat}" for generator unit "${candidate.unitId}".`,
    );
  }
  // Tier 1/3 deterministic fallback to baseline squad chart (without +2 elite bonus under VAR-EO-03)
  const fallback = lookupSquadProfile(
    candidate.environCombat,
    applyLeaderBonus,
    tableOverrides,
    false,
  );
  return {
    candidate,
    combat: fallback.combat,
    endurance: fallback.endurance,
    hasLeaderBonus: applyLeaderBonus,
    usedUnlistedProfileFallback: true,
  };
}

/**
 * Deterministic 4-step generator ranking for `VAR-EO-03` search and
 * post-elimination squad attacks:
 * 1. Highest squad `combat`
 * 2. Highest squad `endurance` (including `+2` stacked leader bonus)
 * 3. Highest unit `environCombat`
 * 4. Lowest runtime `creationOrdinal` (ID-renaming invariant)
 */
function compareRankedGenerators(a: EvaluatedGenerator, b: EvaluatedGenerator): number {
  if (a.combat !== b.combat) return b.combat - a.combat;
  if (a.endurance !== b.endurance) return b.endurance - a.endurance;
  if (a.candidate.environCombat !== b.candidate.environCombat) {
    return b.candidate.environCombat - a.candidate.environCombat;
  }
  return a.candidate.creationOrdinal - b.candidate.creationOrdinal;
}

/**
 * `VAR-EO-03` (`unitDependentSquadGeneration`):
 * Replaces the standard squad chart and `+2` elite bonus with the profile-keyed
 * `(E-S)` squad table across:
 * - `"search"`: best eligible ordinary friendly unit present (4-step deterministic ranking)
 * - `"random_event"`: uniformly random eligible ordinary generator (NO leader `+2`; skipped with 0 RNG if empty)
 * - `"post_elimination"`: best surviving eligible opposing military unit (4-step deterministic ranking; skipped if 0 survive)
 *
 * Always excludes `specialist_ambush` and `loaded_cargo` from ordinary squad generation.
 */
export function resolveUnitDependentSquadProfile(
  input: UnitDependentSquadSelectionInput,
  resolved: ResolvedVariants,
): UnitDependentSquadResult {
  const eligibleCandidates = input.candidates
    .filter(isEligibleOrdinarySquadGenerator)
    .sort((a, b) => a.creationOrdinal - b.creationOrdinal);

  const eligibleGeneratorIds = Object.freeze(eligibleCandidates.map((c) => c.unitId));

  if (eligibleCandidates.length === 0) {
    return Object.freeze({
      mode: resolved.active["VAR-EO-03"] ? "unit_dependent" : "baseline_strength_chart",
      source: input.source,
      skipped: true,
      reason: "no_eligible_generators",
      selectedUnitId: null,
      eligibleGeneratorIds,
      combat: 0,
      endurance: 0,
      hasLeaderBonus: false,
      usedUnlistedProfileFallback: false,
      baselineProfile: null,
    });
  }

  if (!resolved.active["VAR-EO-03"]) {
    const totalStrength = eligibleCandidates.reduce((sum, c) => sum + c.environCombat, 0);
    const hasLeader =
      input.source !== "random_event" &&
      eligibleCandidates.some((c) => c.hasStackedLeader === true);
    const baselineProfile = lookupSquadProfile(
      totalStrength,
      hasLeader,
      input.tableOverrides,
      input.hegemonyHasElite === true,
    );
    return Object.freeze({
      mode: "baseline_strength_chart",
      source: input.source,
      skipped: false,
      reason: "ok",
      selectedUnitId: eligibleCandidates[0]!.unitId,
      eligibleGeneratorIds,
      combat: baselineProfile.combat,
      endurance: baselineProfile.endurance,
      hasLeaderBonus: baselineProfile.hasLeaderBonus,
      usedUnlistedProfileFallback: false,
      baselineProfile,
    });
  }

  const strict = input.strictProvinceValidation === true;
  const evaluated = eligibleCandidates.map((c) =>
    evaluateSingleGenerator(c, input.source, strict, input.tableOverrides),
  );

  let chosen: EvaluatedGenerator;
  if (input.source === "random_event") {
    const idx = input.randomIndex ?? 0;
    if (!Number.isInteger(idx) || idx < 0 || idx >= evaluated.length) {
      throw new RangeError(
        `randomIndex must be an integer in [0, ${evaluated.length - 1}], got ${idx}.`,
      );
    }
    chosen = evaluated[idx]!;
  } else {
    const ranked = [...evaluated].sort(compareRankedGenerators);
    chosen = ranked[0]!;
  }

  return Object.freeze({
    mode: "unit_dependent",
    source: input.source,
    skipped: false,
    reason: "ok",
    selectedUnitId: chosen.candidate.unitId,
    eligibleGeneratorIds,
    combat: chosen.combat,
    endurance: chosen.endurance,
    hasLeaderBonus: chosen.hasLeaderBonus,
    usedUnlistedProfileFallback: chosen.usedUnlistedProfileFallback,
    baselineProfile: null,
  });
}

/**
 * `specialist_ambush` triggers immediate mutual wipeout strictly on successful
 * military or character search finding opposing operatives in the specialist's
 * environ — never on random-event squad generation or post-elimination/HQ-only sweeps.
 */
export function isSpecialistAmbushMutualWipeout(
  source: SquadGenerationSource | "hq_sweep",
  hasSpecialistAmbush: boolean,
  foundOpposingOperatives: boolean,
): boolean {
  return source === "search" && hasSpecialistAmbush && foundOpposingOperatives;
}
