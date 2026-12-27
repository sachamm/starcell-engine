/**
 * Pure behavioral evaluators for Optional Balance variants (`VAR-OB-01` .. `VAR-OB-05`).
 */

import type {
  EntityId,
  LoyaltyLevel,
  PdbStatus,
  PlanetControlState,
  PlanetId,
} from "../../core/ids.js";
import type { MilitaryPresenceKind } from "../../core/planet-control.js";
import type { ResolvedVariants } from "./resolver.js";

// ---------------------------------------------------------------------------
// VAR-OB-01 — persistInspectedMobileVisibility
// ---------------------------------------------------------------------------

export type VisibilityResetTrigger =
  | "none"
  | "move"
  | "reorganize"
  | "turn_end"
  | "combat_resolution"
  | "explicit_conceal";

export interface MobileVisibilityInput {
  readonly isMobileUnit: boolean;
  readonly wasRevealedBeforeEvent: boolean;
  readonly inspectedByOpponent: boolean;
  readonly trigger: VisibilityResetTrigger;
}

export interface MobileVisibilityDecision {
  readonly remainsRevealed: boolean;
  readonly reason:
    | "not_previously_revealed"
    | "immobile_unit_unchanged"
    | "standard_reconceal_on_move"
    | "persisted_inspected_mobile_across_move"
    | "explicit_reset_fired"
    | "no_reset_trigger";
}

/**
 * `VAR-OB-01` (`persistInspectedMobileVisibility`):
 * Under standard rules, a revealed mobile unit reconceals immediately on `"move"`.
 * With `VAR-OB-01` active, an inspected mobile military unit retains revealed
 * visibility across `"move"` until an explicit reset rule (`"reorganize"`,
 * `"turn_end"`, `"combat_resolution"`, or `"explicit_conceal"`) fires.
 */
export function evaluateMobileVisibilityAfterMove(
  input: MobileVisibilityInput,
  resolved: ResolvedVariants,
): MobileVisibilityDecision {
  if (!input.wasRevealedBeforeEvent) {
    return Object.freeze({
      remainsRevealed: false,
      reason: "not_previously_revealed",
    });
  }
  if (!input.isMobileUnit) {
    if (input.trigger === "explicit_conceal") {
      return Object.freeze({
        remainsRevealed: false,
        reason: "explicit_reset_fired",
      });
    }
    return Object.freeze({
      remainsRevealed: true,
      reason: "immobile_unit_unchanged",
    });
  }
  if (input.trigger === "none") {
    return Object.freeze({
      remainsRevealed: true,
      reason: "no_reset_trigger",
    });
  }
  if (input.trigger === "move") {
    if (resolved.active["VAR-OB-01"] && input.inspectedByOpponent) {
      return Object.freeze({
        remainsRevealed: true,
        reason: "persisted_inspected_mobile_across_move",
      });
    }
    return Object.freeze({
      remainsRevealed: false,
      reason: "standard_reconceal_on_move",
    });
  }
  // Explicit reset trigger ("reorganize" | "turn_end" | "combat_resolution" | "explicit_conceal")
  return Object.freeze({
    remainsRevealed: false,
    reason: "explicit_reset_fired",
  });
}

// ---------------------------------------------------------------------------
// VAR-OB-02 — alternateControlConversion
// ---------------------------------------------------------------------------

export interface ControlConversionInput {
  readonly controlState: PlanetControlState;
  readonly pdbStatus: PdbStatus;
  readonly militaryPresence: MilitaryPresenceKind;
}

export interface ControlConversionDecision {
  readonly convertsToInsurgentControlled: boolean;
  readonly nextControlState: PlanetControlState;
  readonly reason:
    | "not_in_rebellion"
    | "standard_converted_with_pdb_up"
    | "standard_blocked_pdb_down"
    | "standard_blocked_hegemony_present"
    | "alternate_converted_insurgent_only"
    | "alternate_blocked_requires_insurgent_only";
}

/**
 * `VAR-OB-02` (`alternateControlConversion`):
 * End-of-Hegemony-Player-Turn conversion checkpoint (`rebellion` -> `insurgent_controlled`).
 * - Standard: requires `pdbStatus === "up"` AND `militaryPresence` in `{"insurgent_only", "zero"}`.
 * - `VAR-OB-02`: requires `militaryPresence === "insurgent_only"` and removes the PDB `"up"`
 *   prerequisite (`insurgent_only` + PDB `down` converts; `zero` + PDB `up` does NOT convert;
 *   `both` or `hegemony_only` does NOT convert).
 */
export function evaluateControlConversion(
  input: ControlConversionInput,
  resolved: ResolvedVariants,
): ControlConversionDecision {
  if (input.controlState !== "rebellion") {
    return Object.freeze({
      convertsToInsurgentControlled: false,
      nextControlState: input.controlState,
      reason: "not_in_rebellion",
    });
  }

  if (resolved.active["VAR-OB-02"]) {
    if (input.militaryPresence === "insurgent_only") {
      return Object.freeze({
        convertsToInsurgentControlled: true,
        nextControlState: "insurgent_controlled",
        reason: "alternate_converted_insurgent_only",
      });
    }
    return Object.freeze({
      convertsToInsurgentControlled: false,
      nextControlState: "rebellion",
      reason: "alternate_blocked_requires_insurgent_only",
    });
  }

  // Standard rules
  if (input.pdbStatus !== "up") {
    return Object.freeze({
      convertsToInsurgentControlled: false,
      nextControlState: "rebellion",
      reason: "standard_blocked_pdb_down",
    });
  }
  if (input.militaryPresence === "insurgent_only" || input.militaryPresence === "zero") {
    return Object.freeze({
      convertsToInsurgentControlled: true,
      nextControlState: "insurgent_controlled",
      reason: "standard_converted_with_pdb_up",
    });
  }
  return Object.freeze({
    convertsToInsurgentControlled: false,
    nextControlState: "rebellion",
    reason: "standard_blocked_hegemony_present",
  });
}

// ---------------------------------------------------------------------------
// VAR-OB-03 — rebellionPropagationEligibility
// ---------------------------------------------------------------------------

export interface RebellionPropagationCandidate {
  readonly planetId: PlanetId;
  readonly starFaringPopulations: readonly EntityId[];
  readonly isPrimaryNeighbor: boolean;
  readonly isSecondaryStarFaringWorld: boolean;
  readonly loyalty: LoyaltyLevel;
  readonly controlState: PlanetControlState;
  readonly isProvincialCapital: boolean;
}

export interface RebellionPropagationInput {
  readonly sourcePlanetId: PlanetId;
  readonly sharedPopulationId: EntityId;
  readonly candidates: readonly RebellionPropagationCandidate[];
}

export interface RebellionPropagationResult {
  readonly eligiblePlanetIds: readonly PlanetId[];
  readonly expandedSecondaryPlanetIds: readonly PlanetId[];
  readonly excludedPlanetIds: readonly PlanetId[];
}

/**
 * `VAR-OB-03` (`rebellionPropagationEligibility`):
 * Evaluates which star-faring worlds qualify for rebellion propagation during
 * Province domino resolution.
 * - Standard: only primary qualifying worlds (sharing the population, not already in
 *   rebellion/insurgent_controlled, not capital-protected, loyalty <= 0).
 * - `VAR-OB-03`: additionally includes qualifying secondary star-faring worlds
 *   (sharing the population, loyalty <= 0, non-capital, not already in rebellion/insurgent_controlled).
 */
export function evaluateRebellionPropagationEligibility(
  input: RebellionPropagationInput,
  resolved: ResolvedVariants,
): RebellionPropagationResult {
  const expandSecondary = resolved.active["VAR-OB-03"];
  const eligibleSet = new Set<PlanetId>();
  const expandedSecondary: PlanetId[] = [];
  const excluded: PlanetId[] = [];

  for (const candidate of input.candidates) {
    if (candidate.planetId === input.sourcePlanetId) {
      continue;
    }
    const sharesPop = candidate.starFaringPopulations.includes(input.sharedPopulationId);
    const validState =
      candidate.controlState === "hegemony_controlled" ||
      candidate.controlState === "rebellion_stopped";
    const loyaltyEligible = candidate.loyalty <= 0;
    const capitalProtected = candidate.isProvincialCapital;

    if (!sharesPop || !validState || !loyaltyEligible || capitalProtected) {
      excluded.push(candidate.planetId);
      continue;
    }

    if (candidate.isPrimaryNeighbor) {
      eligibleSet.add(candidate.planetId);
    } else if (expandSecondary && candidate.isSecondaryStarFaringWorld) {
      if (!eligibleSet.has(candidate.planetId)) {
        eligibleSet.add(candidate.planetId);
        expandedSecondary.push(candidate.planetId);
      }
    } else {
      excluded.push(candidate.planetId);
    }
  }

  return Object.freeze({
    eligiblePlanetIds: Object.freeze([...eligibleSet].sort()),
    expandedSecondaryPlanetIds: Object.freeze([...expandedSecondary].sort()),
    excludedPlanetIds: Object.freeze([...new Set(excluded)].sort()),
  });
}

// ---------------------------------------------------------------------------
// VAR-OB-04 — restrictEmergencyCrossProvinceMove
// ---------------------------------------------------------------------------

export interface EmergencyCrossProvinceMoveInput {
  readonly originProvinceId: EntityId;
  readonly destinationProvinceId: EntityId;
  readonly activeAssignmentProvinceIds: readonly [EntityId, EntityId];
  readonly destinationIsProvincialCapital: boolean;
  readonly destinationIsStarFaringHomeworld: boolean;
  readonly destinationIsCentralSeat: boolean;
  readonly hqDisclosedPriorGameTurn: boolean;
}

export interface EmergencyCrossProvinceMoveResult {
  readonly allowed: boolean;
  readonly reason:
    | "hq_disclosure_lifted_restrictions"
    | "within_active_assignment"
    | "same_province_local_move"
    | "standard_emergency_move_allowed"
    | "restricted_permitted_strategic_world"
    | "restricted_non_permitted_world";
}

/**
 * `VAR-OB-04` (`restrictEmergencyCrossProvinceMove`):
 * Restricts `galactic.emergencyMove` cross-province movement strictly to
 * rule-permitted worlds (provincial capital, star-faring homeworld, or central
 * government seat) outside the active Strategic Assignment's two named provinces.
 */
export function evaluateEmergencyCrossProvinceMove(
  input: EmergencyCrossProvinceMoveInput,
  resolved: ResolvedVariants,
): EmergencyCrossProvinceMoveResult {
  if (input.hqDisclosedPriorGameTurn) {
    return Object.freeze({
      allowed: true,
      reason: "hq_disclosure_lifted_restrictions",
    });
  }

  if (input.originProvinceId === input.destinationProvinceId) {
    return Object.freeze({
      allowed: true,
      reason: "same_province_local_move",
    });
  }

  const destinationInAssignment = input.activeAssignmentProvinceIds.includes(
    input.destinationProvinceId,
  );
  if (destinationInAssignment) {
    return Object.freeze({
      allowed: true,
      reason: "within_active_assignment",
    });
  }

  if (!resolved.active["VAR-OB-04"]) {
    return Object.freeze({
      allowed: true,
      reason: "standard_emergency_move_allowed",
    });
  }

  const isRulePermittedWorld =
    input.destinationIsProvincialCapital ||
    input.destinationIsStarFaringHomeworld ||
    input.destinationIsCentralSeat;

  if (isRulePermittedWorld) {
    return Object.freeze({
      allowed: true,
      reason: "restricted_permitted_strategic_world",
    });
  }

  return Object.freeze({
    allowed: false,
    reason: "restricted_non_permitted_world",
  });
}

// ---------------------------------------------------------------------------
// VAR-OB-05 — disableExposedHqInstantDefeat
// ---------------------------------------------------------------------------

export interface ExposedHqDefeatInput {
  readonly hqRevealed: boolean;
  readonly insurgentControlledPlanetCount: number;
}

export interface ExposedHqDefeatResult {
  readonly predicateActive: boolean;
  readonly triggered: boolean;
  readonly winner: "hegemony" | null;
  readonly permittedPublicInferenceBEnabled: boolean;
  readonly beliefOverlayContributionEnabled: boolean;
  readonly suppressedBy: "VAR-OB-05" | "VAR-EO-14" | null;
}

/**
 * `VAR-OB-05` (`disableExposedHqInstantDefeat`, superseded by `VAR-EO-14`):
 * Removes the `instant_exposed_hq_zero_planets` victory predicate from evaluation
 * across all surfaces and suppresses Permitted Public Inference (b) and its
 * belief-overlay contribution.
 */
export function evaluateExposedHqInstantDefeat(
  input: ExposedHqDefeatInput,
  resolved: ResolvedVariants,
): ExposedHqDefeatResult {
  if (resolved.hqMode === "disabled") {
    return Object.freeze({
      predicateActive: false,
      triggered: false,
      winner: null,
      permittedPublicInferenceBEnabled: false,
      beliefOverlayContributionEnabled: false,
      suppressedBy: null,
    });
  }

  if (resolved.suppressions.suppressExposedHqInstantDefeat) {
    const suppressedBy = resolved.active["VAR-EO-14"] ? "VAR-EO-14" : "VAR-OB-05";
    return Object.freeze({
      predicateActive: false,
      triggered: false,
      winner: null,
      permittedPublicInferenceBEnabled: false,
      beliefOverlayContributionEnabled: false,
      suppressedBy,
    });
  }

  const triggered = input.hqRevealed && input.insurgentControlledPlanetCount === 0;
  return Object.freeze({
    predicateActive: true,
    triggered,
    winner: triggered ? "hegemony" : null,
    permittedPublicInferenceBEnabled: true,
    beliefOverlayContributionEnabled: true,
    suppressedBy: null,
  });
}
