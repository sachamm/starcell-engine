/**
 * Pure, browser-safe contract/spec evaluators for Tier 1, Tier 2 & Tier 3 Campaign
 * Errata rulings (`ERR-04`, `ERR-05`, `ERR-06`, `ERR-07`, `ERR-08`, `ERR-09`,
 * `ERR-13`, `ERR-16`, `ERR-18`, `ERR-19`, `ERR-21`, `ERR-22`) and typed errata
 * identifier registry (`ERR-01` .. `ERR-22`).
 */

import type {
  EntityId,
  LoyaltyLevel,
  PdbLevel,
  PdbStatus,
  PlanetControlState,
  Role,
} from "../../core/ids.js";

export type ErrataId =
  | "ERR-01"
  | "ERR-02"
  | "ERR-03"
  | "ERR-04"
  | "ERR-05"
  | "ERR-06"
  | "ERR-07"
  | "ERR-08"
  | "ERR-09"
  | "ERR-10"
  | "ERR-11"
  | "ERR-12"
  | "ERR-13"
  | "ERR-14"
  | "ERR-15"
  | "ERR-16"
  | "ERR-17"
  | "ERR-18"
  | "ERR-19"
  | "ERR-20"
  | "ERR-21"
  | "ERR-22";

export const ALL_ERRATA_IDS: readonly ErrataId[] = Object.freeze([
  "ERR-01",
  "ERR-02",
  "ERR-03",
  "ERR-04",
  "ERR-05",
  "ERR-06",
  "ERR-07",
  "ERR-08",
  "ERR-09",
  "ERR-10",
  "ERR-11",
  "ERR-12",
  "ERR-13",
  "ERR-14",
  "ERR-15",
  "ERR-16",
  "ERR-17",
  "ERR-18",
  "ERR-19",
  "ERR-20",
  "ERR-21",
  "ERR-22",
]);

// ---------------------------------------------------------------------------
// ERR-04 — Space character transfer eligibility
// ---------------------------------------------------------------------------

export interface SpaceCharacterTransferInput {
  readonly characterId: EntityId;
  readonly targetMilitaryUnitId: EntityId;
  readonly turnStartStackedUnitIds: readonly EntityId[];
}

export interface SpaceCharacterTransferResult {
  readonly allowed: boolean;
  readonly reason: "stacked_at_turn_start" | "not_stacked_at_turn_start";
}

/**
 * `ERR-04`: Characters in space may transfer to and accompany only military
 * units with which they began the current turn stacked (`space.transferCharacters`).
 */
export function evaluateSpaceCharacterTransfer(
  input: SpaceCharacterTransferInput,
): SpaceCharacterTransferResult {
  const allowed = input.turnStartStackedUnitIds.includes(input.targetMilitaryUnitId);
  return Object.freeze({
    allowed,
    reason: allowed ? "stacked_at_turn_start" : "not_stacked_at_turn_start",
  });
}

// ---------------------------------------------------------------------------
// ERR-05 & ERR-16 — Orbital detection posture/strength & Scanner double-suppression
// ---------------------------------------------------------------------------

export interface OrbitalDetectionUnit {
  readonly unitId: EntityId;
  readonly spaceStrength: number;
  readonly isIntercepting: boolean;
}

export interface OrbitalDetectionContractInput {
  readonly pdbLevel: PdbLevel | null; // null = absent PDB
  readonly pdbStatus: PdbStatus | null;
  readonly scannerActive: boolean;
  readonly orbitalUnits: readonly OrbitalDetectionUnit[];
}

export interface OrbitalDetectionContractResult {
  readonly detectionEligible: boolean;
  readonly eligibleOrbitalStrength: number;
  readonly excludedInterceptorStrength: number;
  readonly requiredStrengthThreshold: number;
  readonly leftwardColumnShifts: number;
  readonly retainsExceptionalOutcomes: boolean;
  readonly doublySuppressed: boolean;
}

/**
 * `ERR-05` & `ERR-16`:
 * - Level 1–2 `up` (effective level >= 1 after scanner -1): retains exceptional
 *   outcomes (`Dd`/`E`), no minimum orbital strength required.
 * - Level 0 `up` (effective level 0 `up`, e.g. L0 `up` without scanner or L1 `up`
 *   with scanner): downgrades exceptional outcomes to `D`; `+1` leftward shift per
 *   complete `3` eligible orbital strength (`3, 6, 9, ...`).
 * - `down` or absent PDB (or L0 `up` with scanner): requires `5` eligible orbital
 *   strength for Level 0 detection (`D` downgrade) and `+1` leftward shift per
 *   additional complete `3` strength (`5` -> 0, `8` -> 1, `11` -> 2).
 * - Scanner against Level 0 `down` (or absent): **doubly suppressed** — requires
 *   `10` eligible orbital strength for Level 0 detection and `13` for first shift
 *   (`10` -> 0, `13` -> 1).
 * - Intercepting orbital units are strictly excluded from detection strength.
 */
export function evaluateOrbitalDetectionPosture(
  input: OrbitalDetectionContractInput,
): OrbitalDetectionContractResult {
  let eligibleOrbitalStrength = 0;
  let excludedInterceptorStrength = 0;
  for (const unit of input.orbitalUnits) {
    if (unit.isIntercepting) {
      excludedInterceptorStrength += Math.max(0, unit.spaceStrength);
    } else {
      eligibleOrbitalStrength += Math.max(0, unit.spaceStrength);
    }
  }

  const hasOperationalPdb = input.pdbLevel !== null && input.pdbStatus === "up";

  if (hasOperationalPdb) {
    const rawLevel = input.pdbLevel;
    if (input.scannerActive) {
      if (rawLevel >= 2) {
        // Level 2 up -> effective Level 1 up
        return Object.freeze({
          detectionEligible: true,
          eligibleOrbitalStrength,
          excludedInterceptorStrength,
          requiredStrengthThreshold: 0,
          leftwardColumnShifts: Math.floor(eligibleOrbitalStrength / 3),
          retainsExceptionalOutcomes: true,
          doublySuppressed: false,
        });
      }
      if (rawLevel === 1) {
        // Level 1 up -> effective Level 0 up
        return Object.freeze({
          detectionEligible: true,
          eligibleOrbitalStrength,
          excludedInterceptorStrength,
          requiredStrengthThreshold: 0,
          leftwardColumnShifts: Math.floor(eligibleOrbitalStrength / 3),
          retainsExceptionalOutcomes: false,
          doublySuppressed: false,
        });
      }
      // Level 0 up + scanner -> effectively down (5 threshold, +1 per additional 3)
      const eligible = eligibleOrbitalStrength >= 5;
      return Object.freeze({
        detectionEligible: eligible,
        eligibleOrbitalStrength,
        excludedInterceptorStrength,
        requiredStrengthThreshold: 5,
        leftwardColumnShifts: eligible ? Math.floor((eligibleOrbitalStrength - 5) / 3) : 0,
        retainsExceptionalOutcomes: false,
        doublySuppressed: false,
      });
    }

    // No scanner, operational PDB
    return Object.freeze({
      detectionEligible: true,
      eligibleOrbitalStrength,
      excludedInterceptorStrength,
      requiredStrengthThreshold: 0,
      leftwardColumnShifts: Math.floor(eligibleOrbitalStrength / 3),
      retainsExceptionalOutcomes: rawLevel >= 1,
      doublySuppressed: false,
    });
  }

  // PDB is down or absent
  const isLevel0DownWithScanner =
    input.scannerActive && (input.pdbLevel === 0 || input.pdbLevel === null);
  const threshold = isLevel0DownWithScanner ? 10 : 5;
  const eligible = eligibleOrbitalStrength >= threshold;

  return Object.freeze({
    detectionEligible: eligible,
    eligibleOrbitalStrength,
    excludedInterceptorStrength,
    requiredStrengthThreshold: threshold,
    leftwardColumnShifts: eligible ? Math.floor((eligibleOrbitalStrength - threshold) / 3) : 0,
    retainsExceptionalOutcomes: false,
    doublySuppressed: isLevel0DownWithScanner,
  });
}

// ---------------------------------------------------------------------------
// ERR-06 — Orbital secret intelligence timing
// ---------------------------------------------------------------------------

export type TurnPhaseWindow =
  | "interplanetary_movement"
  | "character_movement"
  | "surface_movement"
  | "opposing_search_start"
  | "active_missions"
  | "control_checkpoint";

export interface OrbitalSecretIntelTimingResult {
  readonly allowed: boolean;
  readonly reason:
    | "allowed_at_insurgent_opposing_search_start"
    | "forbidden_mid_movement_or_wrong_phase"
    | "forbidden_non_insurgent_turn";
}

/**
 * `ERR-06`: Orbital secret intelligence (objects and traits) resolves strictly
 * post-movement at the start of the Opposing Search phase during the Insurgent
 * Player Turn — never mid-movement.
 */
export function evaluateOrbitalSecretIntelTiming(
  activeTurnRole: Role,
  phaseWindow: TurnPhaseWindow,
): OrbitalSecretIntelTimingResult {
  if (activeTurnRole !== "insurgent") {
    return Object.freeze({
      allowed: false,
      reason: "forbidden_non_insurgent_turn",
    });
  }
  if (phaseWindow !== "opposing_search_start") {
    return Object.freeze({
      allowed: false,
      reason: "forbidden_mid_movement_or_wrong_phase",
    });
  }
  return Object.freeze({
    allowed: true,
    reason: "allowed_at_insurgent_opposing_search_start",
  });
}

// ---------------------------------------------------------------------------
// ERR-18 — Provincial Capital loss PDB posture lockout
// ---------------------------------------------------------------------------

export interface ProvincePdbPostureLockoutResult {
  readonly postureChangeAllowed: boolean;
  readonly reason: "capital_held" | "provincial_capital_lost_lockout";
}

/**
 * `ERR-18`: Loss of a province's Provincial Capital locks out all PDB posture
 * changes across that province until recaptured.
 */
export function evaluateProvincePdbPostureLockout(
  provincialCapitalHeldByOwner: boolean,
): ProvincePdbPostureLockoutResult {
  if (!provincialCapitalHeldByOwner) {
    return Object.freeze({
      postureChangeAllowed: false,
      reason: "provincial_capital_lost_lockout",
    });
  }
  return Object.freeze({
    postureChangeAllowed: true,
    reason: "capital_held",
  });
}

// ---------------------------------------------------------------------------
// ERR-19 — Unpaid elite upkeep veteran downgrade before permanent removal
// ---------------------------------------------------------------------------

export interface UnpaidEliteUpkeepInput {
  readonly unpaidEliteUnitIds: readonly EntityId[];
  readonly availableVeteranPoolIds: readonly EntityId[];
}

export interface UnpaidEliteUpkeepResult {
  readonly downgradedToVeterans: readonly {
    readonly eliteUnitId: EntityId;
    readonly replacementVeteranId: EntityId;
  }[];
  readonly permanentlyRemovedEliteIds: readonly EntityId[];
  readonly remainingVeteranPoolIds: readonly EntityId[];
}

/**
 * `ERR-19`: Unpaid elite units during Galactic upkeep are replaced by available
 * veteran units from the force pool first and permanently removed only when no
 * veteran unit is available.
 */
export function resolveUnpaidEliteUpkeep(
  input: UnpaidEliteUpkeepInput,
): UnpaidEliteUpkeepResult {
  const pool = [...input.availableVeteranPoolIds];
  const downgradedToVeterans: {
    readonly eliteUnitId: EntityId;
    readonly replacementVeteranId: EntityId;
  }[] = [];
  const permanentlyRemovedEliteIds: EntityId[] = [];

  for (const eliteUnitId of input.unpaidEliteUnitIds) {
    const replacementVeteranId = pool.shift();
    if (replacementVeteranId !== undefined) {
      downgradedToVeterans.push(Object.freeze({ eliteUnitId, replacementVeteranId }));
    } else {
      permanentlyRemovedEliteIds.push(eliteUnitId);
    }
  }

  return Object.freeze({
    downgradedToVeterans: Object.freeze(downgradedToVeterans),
    permanentlyRemovedEliteIds: Object.freeze(permanentlyRemovedEliteIds),
    remainingVeteranPoolIds: Object.freeze(pool),
  });
}

// ---------------------------------------------------------------------------
// ERR-22 — Mandatory permanent removal of archive-discovered trap secrets
// ---------------------------------------------------------------------------

export interface ArchiveTrapRemovalInput {
  readonly secretId: EntityId;
  readonly secretType: "trap" | "cache" | "native_ally" | "archive_intel" | "hazard" | "special_site";
  readonly discoveredViaArchive: boolean;
}

export interface ArchiveTrapRemovalResult {
  readonly mandatoryPermanentRemoval: boolean;
  readonly passAllowed: boolean;
  readonly disposition: "permanently_removed" | "retained";
}

/**
 * `ERR-22`: Archive-discovered trap Planetary Secrets undergo mandatory total
 * permanent removal (`galactic.archiveRemoveTrap`, `passAllowed: false`).
 */
export function evaluateArchiveTrapRemoval(
  input: ArchiveTrapRemovalInput,
): ArchiveTrapRemovalResult {
  if (input.discoveredViaArchive && input.secretType === "trap") {
    return Object.freeze({
      mandatoryPermanentRemoval: true,
      passAllowed: false,
      disposition: "permanently_removed",
    });
  }
  return Object.freeze({
    mandatoryPermanentRemoval: false,
    passAllowed: true,
    disposition: "retained",
  });
}

// ---------------------------------------------------------------------------
// ERR-07 — Uncontested departure clears detectionState to undetected
// ---------------------------------------------------------------------------

export interface UncontestedDepartureInput {
  readonly wasDetectedBeforeDeparture: boolean;
  readonly opponentEligibleToDetectAtOrigin: boolean;
}

export interface UncontestedDepartureResult {
  readonly detectedAfterDeparture: boolean;
  readonly clearedToUndetected: boolean;
}

/**
 * `ERR-07`: Uncontested departure from a planet where the opposing side is
 * ineligible to conduct detection clears `detectionState` to `undetected`.
 */
export function evaluateUncontestedDepartureDetection(
  input: UncontestedDepartureInput,
): UncontestedDepartureResult {
  if (!input.opponentEligibleToDetectAtOrigin) {
    return Object.freeze({
      detectedAfterDeparture: false,
      clearedToUndetected: input.wasDetectedBeforeDeparture,
    });
  }
  return Object.freeze({
    detectedAfterDeparture: input.wasDetectedBeforeDeparture,
    clearedToUndetected: false,
  });
}

// ---------------------------------------------------------------------------
// ERR-08 — specialist_ambush mutual wipeout on military OR character search
// ---------------------------------------------------------------------------

export type SpecialistAmbushContext =
  | "military_search"
  | "character_search"
  | "random_event_squad"
  | "hq_sweep";

export interface SpecialistAmbushTriggerInput {
  readonly context: SpecialistAmbushContext;
  readonly searchSucceeded: boolean;
  readonly foundOpposingOperatives: boolean;
  readonly hasSpecialistAmbushInEnviron: boolean;
}

export interface SpecialistAmbushTriggerResult {
  readonly triggersMutualWipeout: boolean;
  readonly reason:
    | "mutual_wipeout_on_search"
    | "excluded_context"
    | "no_specialist_or_no_found_operatives";
}

/**
 * `ERR-08`: All-in military search reveals and commits all friendly military units
 * in the environ; `specialist_ambush` detachments trigger immediate mutual wipeout
 * with all found opposing operatives on **any successful military or character
 * search** finding opposing operatives in the specialist's environ (NOT restricted
 * to character search alone; explicitly excluding random-event squad generation
 * and HQ-only sweeps).
 */
export function evaluateSpecialistAmbushTrigger(
  input: SpecialistAmbushTriggerInput,
): SpecialistAmbushTriggerResult {
  if (input.context !== "military_search" && input.context !== "character_search") {
    return Object.freeze({
      triggersMutualWipeout: false,
      reason: "excluded_context",
    });
  }
  if (
    !input.searchSucceeded ||
    !input.foundOpposingOperatives ||
    !input.hasSpecialistAmbushInEnviron
  ) {
    return Object.freeze({
      triggersMutualWipeout: false,
      reason: "no_specialist_or_no_found_operatives",
    });
  }
  return Object.freeze({
    triggersMutualWipeout: true,
    reason: "mutual_wipeout_on_search",
  });
}

// ---------------------------------------------------------------------------
// ERR-09 — Aborted Diplomacy/Coup & Sovereign Summoning rebellion guard
// ---------------------------------------------------------------------------

export type RebellionGuardMissionKind = "diplomacy" | "coup" | "sovereign_summon";
export type RebellionGuardOutcome = "succeeded" | "aborted" | "failed";

export interface MissionRebellionGuardInput {
  readonly missionKind: RebellionGuardMissionKind;
  readonly outcome: RebellionGuardOutcome;
  readonly summoningRole?: Role;
  readonly planetLoyalty?: LoyaltyLevel;
  readonly planetControlState?: PlanetControlState;
  readonly varEo10Active: boolean;
}

export interface MissionRebellionGuardResult {
  readonly canTriggerRebellion: boolean;
  readonly reason:
    | "aborted_or_failed_protected"
    | "standard_sovereign_summon_protected"
    | "var_eo_10_successful_unrest_summon"
    | "var_eo_10_not_insurgent_unrest"
    | "successful_diplomacy_or_coup_unrestricted";
}

/**
 * `ERR-09`: Aborted Diplomacy/Coup missions and standard or aborted/failed
 * Sovereign Summoning missions NEVER trigger rebellion. Under `VAR-EO-10`, a
 * **successful** Insurgent Sovereign Summoning on an Unrest (`-2`) planet in an
 * active loyalty state (`hegemony_controlled` or `rebellion_stopped`) is the
 * sole sovereign-summon exception that triggers Rebellion, while aborted and
 * failed summons remain strictly protected.
 */
export function evaluateMissionRebellionGuard(
  input: MissionRebellionGuardInput,
): MissionRebellionGuardResult {
  if (input.outcome !== "succeeded") {
    return Object.freeze({
      canTriggerRebellion: false,
      reason: "aborted_or_failed_protected",
    });
  }

  if (input.missionKind === "diplomacy" || input.missionKind === "coup") {
    return Object.freeze({
      canTriggerRebellion: true,
      reason: "successful_diplomacy_or_coup_unrestricted",
    });
  }

  // missionKind === "sovereign_summon" && outcome === "succeeded"
  if (!input.varEo10Active) {
    return Object.freeze({
      canTriggerRebellion: false,
      reason: "standard_sovereign_summon_protected",
    });
  }

  const activeLoyaltyTrack =
    input.planetControlState === "hegemony_controlled" ||
    input.planetControlState === "rebellion_stopped";
  if (
    input.summoningRole === "insurgent" &&
    input.planetLoyalty === -2 &&
    activeLoyaltyTrack
  ) {
    return Object.freeze({
      canTriggerRebellion: true,
      reason: "var_eo_10_successful_unrest_summon",
    });
  }

  return Object.freeze({
    canTriggerRebellion: false,
    reason: "var_eo_10_not_insurgent_unrest",
  });
}

// ---------------------------------------------------------------------------
// ERR-13 — Voluntary PDB level reduction by controlling owner
// ---------------------------------------------------------------------------

export interface VoluntaryPdbReductionInput {
  readonly actorRole: Role;
  readonly planetActualController: Role | "neither";
  readonly currentPdbLevel: PdbLevel;
  readonly targetPdbLevel: PdbLevel;
  readonly inMovementOrAdminWindow: boolean;
}

export interface VoluntaryPdbReductionResult {
  readonly allowed: boolean;
  readonly resultingPdbLevel: PdbLevel;
  readonly reason:
    | "reduced"
    | "not_controller"
    | "wrong_phase_window"
    | "target_not_lower_than_current";
}

/**
 * `ERR-13`: Owners may voluntarily reduce their own PDB level during their
 * movement/administration window.
 */
export function evaluateVoluntaryPdbReduction(
  input: VoluntaryPdbReductionInput,
): VoluntaryPdbReductionResult {
  if (!input.inMovementOrAdminWindow) {
    return Object.freeze({
      allowed: false,
      resultingPdbLevel: input.currentPdbLevel,
      reason: "wrong_phase_window",
    });
  }
  if (input.planetActualController !== input.actorRole) {
    return Object.freeze({
      allowed: false,
      resultingPdbLevel: input.currentPdbLevel,
      reason: "not_controller",
    });
  }
  if (input.targetPdbLevel >= input.currentPdbLevel) {
    return Object.freeze({
      allowed: false,
      resultingPdbLevel: input.currentPdbLevel,
      reason: "target_not_lower_than_current",
    });
  }
  return Object.freeze({
    allowed: true,
    resultingPdbLevel: input.targetPdbLevel,
    reason: "reduced",
  });
}

// ---------------------------------------------------------------------------
// ERR-21 — Defeated unique creatures never recur and dispatch declared fallback
// ---------------------------------------------------------------------------

export interface UniqueCreatureEncounterInput {
  readonly creatureId: EntityId;
  readonly oncePerGame: boolean;
  readonly defeatedUniqueCreatureIds: readonly EntityId[];
  readonly declaredFallback:
    | { readonly kind: "sentry"; readonly sentryProfileId: EntityId }
    | { readonly kind: "no_encounter" };
}

export interface UniqueCreatureEncounterResult {
  readonly encounterKind: "creature" | "sentry_fallback" | "no_encounter";
  readonly activeEntityId: EntityId | null;
}

/**
 * `ERR-21`: Defeated unique creatures (`oncePerGame: true`) never recur;
 * subsequent creature encounters in that environ cleanly execute the event's
 * declared fallback (sentry profile or no-encounter/redraw).
 */
export function resolveUniqueCreatureEncounter(
  input: UniqueCreatureEncounterInput,
): UniqueCreatureEncounterResult {
  if (input.oncePerGame && input.defeatedUniqueCreatureIds.includes(input.creatureId)) {
    if (input.declaredFallback.kind === "sentry") {
      return Object.freeze({
        encounterKind: "sentry_fallback",
        activeEntityId: input.declaredFallback.sentryProfileId,
      });
    }
    return Object.freeze({
      encounterKind: "no_encounter",
      activeEntityId: null,
    });
  }
  return Object.freeze({
    encounterKind: "creature",
    activeEntityId: input.creatureId,
  });
}
