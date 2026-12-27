/**
 * Pure behavioral evaluators for Extended Overhaul mission, event & secret variants:
 * - `VAR-EO-04` `diceBasedMissionResolution`
 * - `VAR-EO-05` `expandedMissionEventsAndAbortShield`
 * - `VAR-EO-11` `revisedSecretsAndEvents`
 */

import type { MissionCode } from "../../core/ids.js";
import type { ResolvedVariants } from "./resolver.js";

// ---------------------------------------------------------------------------
// VAR-EO-04 — diceBasedMissionResolution
// ---------------------------------------------------------------------------

export type MissionCheckAttribute =
  | "diplomacy"
  | "intelligence"
  | "navigation"
  | "leadership"
  | "spaceLeadership"
  | "combat";

export interface DiceMissionCheckInput {
  readonly missionCode: MissionCode;
  readonly checkAttribute: MissionCheckAttribute;
  readonly attributeRating: number;
  readonly modifiers?: number;
  readonly die: number;
}

export interface DiceMissionCheckResult {
  readonly mode: "card_deck" | "dice_table";
  readonly suppressesBonusDraws: boolean;
  readonly checkAttribute: MissionCheckAttribute;
  readonly netRating: number;
  readonly successThreshold: number;
  readonly succeeded: boolean;
  readonly bonusLettersEarned: number;
}

function ratingToDiceThreshold(netRating: number): number {
  if (netRating <= 0) return 1;
  if (netRating === 1) return 2;
  if (netRating === 2) return 3;
  if (netRating <= 4) return 4;
  if (netRating <= 6) return 5;
  return 6;
}

/**
 * `VAR-EO-04` (`diceBasedMissionResolution`):
 * Replaces standard Action Deck C3 bonus draws (`missions.bonusOrder`) with
 * direct dice-table mission resolution using each mission's `checkAttribute`.
 * Rolling <= `successThreshold` succeeds; rolling 1 on a threshold >= 4 yields
 * 2 bonus letters instead of 1.
 */
export function resolveDiceBasedMissionCheck(
  input: DiceMissionCheckInput,
  resolved: ResolvedVariants,
): DiceMissionCheckResult {
  if (!Number.isInteger(input.die) || input.die < 1 || input.die > 6) {
    throw new RangeError(`Mission check die must be an integer in [1, 6], got ${input.die}.`);
  }
  const netRating = input.attributeRating + (input.modifiers ?? 0);
  const successThreshold = ratingToDiceThreshold(netRating);

  if (!resolved.active["VAR-EO-04"]) {
    return Object.freeze({
      mode: "card_deck",
      suppressesBonusDraws: false,
      checkAttribute: input.checkAttribute,
      netRating,
      successThreshold,
      succeeded: false,
      bonusLettersEarned: 0,
    });
  }

  const succeeded = input.die <= successThreshold;
  const bonusLettersEarned = !succeeded
    ? 0
    : input.die === 1 && successThreshold >= 4
      ? 2
      : 1;

  return Object.freeze({
    mode: "dice_table",
    suppressesBonusDraws: true,
    checkAttribute: input.checkAttribute,
    netRating,
    successThreshold,
    succeeded,
    bonusLettersEarned,
  });
}

// ---------------------------------------------------------------------------
// VAR-EO-05 — expandedMissionEventsAndAbortShield
// ---------------------------------------------------------------------------

export type MissionEventTriggerKind =
  | "standard_event"
  | "abort_trigger"
  | "expanded_complication"
  | "expanded_opportunity";

export interface MissionEventAndAbortShieldInput {
  readonly eventTrigger: MissionEventTriggerKind;
  readonly groupQualifiesForAbortShield: boolean;
  readonly abortShieldAlreadyConsumed: boolean;
}

export interface MissionEventAndAbortShieldResult {
  readonly missionAborted: boolean;
  readonly abortShieldConsumed: boolean;
  readonly abortShieldAbsorbedTrigger: boolean;
  readonly expandedBranchActive: boolean;
  readonly resolvedOutcome:
    | "standard_resolution"
    | "mission_aborted"
    | "abort_absorbed_by_shield"
    | "expanded_complication_resolved"
    | "expanded_opportunity_resolved";
}

/**
 * `VAR-EO-05` (`expandedMissionEventsAndAbortShield`):
 * Enables expanded mission event branches and an abort-shield mechanic that
 * protects qualifying mission groups from their first abort trigger.
 */
export function evaluateMissionEventAndAbortShield(
  input: MissionEventAndAbortShieldInput,
  resolved: ResolvedVariants,
): MissionEventAndAbortShieldResult {
  const active = resolved.active["VAR-EO-05"];

  if (!active) {
    if (input.eventTrigger === "abort_trigger") {
      return Object.freeze({
        missionAborted: true,
        abortShieldConsumed: input.abortShieldAlreadyConsumed,
        abortShieldAbsorbedTrigger: false,
        expandedBranchActive: false,
        resolvedOutcome: "mission_aborted",
      });
    }
    return Object.freeze({
      missionAborted: false,
      abortShieldConsumed: input.abortShieldAlreadyConsumed,
      abortShieldAbsorbedTrigger: false,
      expandedBranchActive: false,
      resolvedOutcome: "standard_resolution",
    });
  }

  if (input.eventTrigger === "abort_trigger") {
    if (input.groupQualifiesForAbortShield && !input.abortShieldAlreadyConsumed) {
      return Object.freeze({
        missionAborted: false,
        abortShieldConsumed: true,
        abortShieldAbsorbedTrigger: true,
        expandedBranchActive: true,
        resolvedOutcome: "abort_absorbed_by_shield",
      });
    }
    return Object.freeze({
      missionAborted: true,
      abortShieldConsumed: input.abortShieldAlreadyConsumed,
      abortShieldAbsorbedTrigger: false,
      expandedBranchActive: true,
      resolvedOutcome: "mission_aborted",
    });
  }

  if (input.eventTrigger === "expanded_complication") {
    return Object.freeze({
      missionAborted: false,
      abortShieldConsumed: input.abortShieldAlreadyConsumed,
      abortShieldAbsorbedTrigger: false,
      expandedBranchActive: true,
      resolvedOutcome: "expanded_complication_resolved",
    });
  }

  if (input.eventTrigger === "expanded_opportunity") {
    return Object.freeze({
      missionAborted: false,
      abortShieldConsumed: input.abortShieldAlreadyConsumed,
      abortShieldAbsorbedTrigger: false,
      expandedBranchActive: true,
      resolvedOutcome: "expanded_opportunity_resolved",
    });
  }

  return Object.freeze({
    missionAborted: false,
    abortShieldConsumed: input.abortShieldAlreadyConsumed,
    abortShieldAbsorbedTrigger: false,
    expandedBranchActive: true,
    resolvedOutcome: "standard_resolution",
  });
}

// ---------------------------------------------------------------------------
// VAR-EO-11 — revisedSecretsAndEvents
// ---------------------------------------------------------------------------

export type PlanetarySecretType =
  | "trap"
  | "cache"
  | "native_ally"
  | "archive_intel"
  | "hazard"
  | "special_site";

export type GalacticEventCategory =
  | "economic_shift"
  | "political_upheaval"
  | "military_surge"
  | "navigation_anomaly";

export interface RevisedSecretResolutionInput {
  readonly kind: "planetary_secret";
  readonly secretType: PlanetarySecretType;
  readonly baseResourceDelta: number;
  readonly baseLoyaltyDelta: number;
}

export interface RevisedGalacticEventResolutionInput {
  readonly kind: "galactic_event";
  readonly eventCategory: GalacticEventCategory;
  readonly baseDuration: "immediate" | "until_game_turn_end" | "permanent";
  readonly baseIntensity: number;
}

export type RevisedSecretOrEventInput =
  | RevisedSecretResolutionInput
  | RevisedGalacticEventResolutionInput;

export interface RevisedSecretOrEventResult {
  readonly tableProfile: "standard" | "revised_overhaul";
  readonly resourceDelta: number;
  readonly loyaltyDelta: number;
  readonly intensity: number;
  readonly duration: "immediate" | "until_game_turn_end" | "permanent";
  readonly grantsArchiveTrapRemovalOption: boolean;
}

/**
 * `VAR-EO-11` (`revisedSecretsAndEvents`):
 * Activates revised Planetary Secret and Galactic Event effect resolution tables
 * (moderating extreme swing outcomes while preserving mandatory archive trap removal).
 */
export function resolveRevisedSecretOrGalacticEvent(
  input: RevisedSecretOrEventInput,
  resolved: ResolvedVariants,
): RevisedSecretOrEventResult {
  const revised = resolved.active["VAR-EO-11"];

  if (input.kind === "planetary_secret") {
    if (!revised) {
      return Object.freeze({
        tableProfile: "standard",
        resourceDelta: input.baseResourceDelta,
        loyaltyDelta: input.baseLoyaltyDelta,
        intensity: 1,
        duration: "immediate",
        grantsArchiveTrapRemovalOption: input.secretType === "trap",
      });
    }

    const resourceDelta =
      input.secretType === "cache"
        ? Math.max(1, Math.ceil(input.baseResourceDelta * 0.75))
        : input.secretType === "trap"
          ? Math.min(0, Math.trunc(input.baseResourceDelta / 2))
          : input.baseResourceDelta;

    const loyaltyDelta =
      input.secretType === "native_ally"
        ? input.baseLoyaltyDelta - 1
        : input.baseLoyaltyDelta;

    return Object.freeze({
      tableProfile: "revised_overhaul",
      resourceDelta,
      loyaltyDelta,
      intensity: 1,
      duration: "immediate",
      grantsArchiveTrapRemovalOption: input.secretType === "trap",
    });
  }

  // Galactic Event
  if (!revised) {
    return Object.freeze({
      tableProfile: "standard",
      resourceDelta: 0,
      loyaltyDelta: 0,
      intensity: input.baseIntensity,
      duration: input.baseDuration,
      grantsArchiveTrapRemovalOption: false,
    });
  }

  const revisedDuration =
    input.baseDuration === "permanent" && input.eventCategory === "navigation_anomaly"
      ? "until_game_turn_end"
      : input.baseDuration;

  const revisedIntensity =
    input.eventCategory === "economic_shift" || input.eventCategory === "political_upheaval"
      ? Math.max(1, Math.min(input.baseIntensity, 2))
      : input.baseIntensity;

  return Object.freeze({
    tableProfile: "revised_overhaul",
    resourceDelta: 0,
    loyaltyDelta: 0,
    intensity: revisedIntensity,
    duration: revisedDuration,
    grantsArchiveTrapRemovalOption: false,
  });
}
