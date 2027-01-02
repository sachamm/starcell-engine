import type { HqSiteCandidate } from "./types.js";
import { DEFAULT_HQ_CONCEALMENT_MODIFIER } from "../queries/hq-config.js";
export * from "../queries/hq-config.js";

/**
 * Setup eligibility for `hq.setupSelect`:
 * Excludes forbidden systems, population homeworlds, active secret-bearing planets,
 * and environs marked ineligible.
 */
export function isEnvironHqEligibleForSetup(site: HqSiteCandidate): boolean {
  return isEnvironPubliclyHqEligibleForSweep(site) && !site.occupiedByHegemonyMilitary;
}

function isStaticSite(site: HqSiteCandidate): boolean {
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
  return isEnvironHqEligibleForSetup(site);
}

/**
 * Public legality for `hq.sweep`:
 * Legal in ANY publicly HQ-eligible environ regardless of detected characters or HQ presence
 * (zero legality oracle).
 */
export function isEnvironPubliclyHqEligibleForSweep(site: HqSiteCandidate): boolean {
  return isStaticSite(site);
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
