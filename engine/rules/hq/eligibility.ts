import type { RulesetConfig } from "../../core/config.js";
import type { HqSiteCandidate, HqTier } from "./types.js";

export const DEFAULT_HQ_CONCEALMENT_MODIFIER = 2;

export const HQ_RELOCATION_COST_BY_TIER: Readonly<Record<HqTier, number>> = Object.freeze({
  province: 2,
  galactic: 4,
});

export const HQ_COOLDOWN_DEFAULTS_BY_TIER: Readonly<
  Record<HqTier, { readonly normal: number; readonly interrupted: number }>
> = Object.freeze({
  province: Object.freeze({ normal: 4, interrupted: 2 }),
  galactic: Object.freeze({ normal: 8, interrupted: 4 }),
});

export function getHqRelocationCost(tier: HqTier): number {
  return HQ_RELOCATION_COST_BY_TIER[tier];
}

export function getHqCooldownConfig(
  tier: HqTier,
  config?: Partial<
    Pick<
      RulesetConfig,
      | "hqConcealmentModifier"
      | "hqRelocationCooldownPlayerTurns"
      | "hqRelocationInterruptionCooldownPlayerTurns"
    >
  >,
): {
  readonly concealmentModifier: number;
  readonly normalCooldown: number;
  readonly interruptedCooldown: number;
} {
  const defaults = HQ_COOLDOWN_DEFAULTS_BY_TIER[tier];
  return Object.freeze({
    concealmentModifier:
      config?.hqConcealmentModifier ?? DEFAULT_HQ_CONCEALMENT_MODIFIER,
    normalCooldown:
      config?.hqRelocationCooldownPlayerTurns ?? defaults.normal,
    interruptedCooldown:
      config?.hqRelocationInterruptionCooldownPlayerTurns ?? defaults.interrupted,
  });
}

/**
 * Setup eligibility for `hq.setupSelect`:
 * Excludes forbidden systems, population homeworlds, active secret-bearing planets,
 * and environs marked ineligible.
 */
export function isEnvironHqEligibleForSetup(site: HqSiteCandidate): boolean {
  if (!site.isHqEligible) return false;
  if (site.hqForbiddenSystem) return false;
  if (site.isPopulationHomeworld) return false;
  if (site.hasActiveSecret) return false;
  return true;
}

/**
 * Relocation destination eligibility for `hq.initiateRelocation` and destination recheck:
 * Any HQ-eligible environ unoccupied by Hegemony military units.
 * Prior HQ sweeps do NOT bar an environ.
 */
export function isEnvironHqEligibleForRelocation(site: HqSiteCandidate): boolean {
  if (!isEnvironHqEligibleForSetup(site)) return false;
  if (site.occupiedByHegemonyMilitary) return false;
  return true;
}

/**
 * Public legality for `hq.sweep`:
 * Legal in ANY publicly HQ-eligible environ regardless of detected characters or HQ presence
 * (zero legality oracle).
 */
export function isEnvironPubliclyHqEligibleForSweep(site: HqSiteCandidate): boolean {
  return isEnvironHqEligibleForSetup(site);
}

/**
 * Personal transport + pilot check for HQ relocation:
 * Requires >= 1 friendly personal transport piloted by its owner with navigation >= 1,
 * and transport not damaged.
 */
export function canPilotRelocateHq(params: {
  readonly pilotNavigation: number;
  readonly pilotOwnsTransport: boolean;
  readonly transportDamaged: boolean;
}): boolean {
  if (!params.pilotOwnsTransport) return false;
  if (params.transportDamaged) return false;
  return params.pilotNavigation >= 1;
}

/**
 * Exact HQ Sweep effective hiding formula (RULES_SPEC_T2 §4.3):
 * EffectiveHiding = environ.hidingCapacity + hqConcealmentModifier (default +2).
 */
export function computeHqEffectiveHiding(
  environHidingCapacity: number,
  hqConcealmentModifier: number = DEFAULT_HQ_CONCEALMENT_MODIFIER,
): number {
  return environHidingCapacity + hqConcealmentModifier;
}
