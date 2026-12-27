/**
 * Pure behavioral evaluators for Extended Overhaul space & orbital variants:
 * - `VAR-EO-06` `alternateLandingBlockadeEligibility`
 * - `VAR-EO-07` `shipOffenseInDefensiveEncounters`
 * - `VAR-EO-08` `unifiedOrbitalBattlesAndPdbParticipation`
 */

import type { EntityId, PdbLevel, PdbStatus } from "../../core/ids.js";
import type { ResolvedVariants } from "./resolver.js";

// ---------------------------------------------------------------------------
// VAR-EO-06 — alternateLandingBlockadeEligibility
// ---------------------------------------------------------------------------

export type OrbitalShipClass =
  | "capital_warship"
  | "cruiser"
  | "patrol_frigate"
  | "interceptor"
  | "transport_carrier";

export interface OrbitalShipEntry {
  readonly unitId: EntityId;
  readonly shipClass: OrbitalShipClass;
  readonly spaceCombat: number;
  readonly damaged: boolean;
}

export interface LandingBlockadeInput {
  readonly defendingOrbitalShips: readonly OrbitalShipEntry[];
  readonly landingUnitCount: number;
}

export interface LandingBlockadeResult {
  readonly mode: "standard" | "alternate_ship_classes";
  readonly eligibleBlockadingShipIds: readonly EntityId[];
  readonly maxUnitsBlocked: number;
  readonly moverSelectsBlockedUnits: true;
}

const STANDARD_BLOCKADE_CLASSES = new Set<OrbitalShipClass>([
  "capital_warship",
  "cruiser",
  "patrol_frigate",
  "interceptor",
]);

const ALTERNATE_BLOCKADE_CLASSES = new Set<OrbitalShipClass>([
  "capital_warship",
  "cruiser",
  "patrol_frigate",
]);

/**
 * `VAR-EO-06` (`alternateLandingBlockadeEligibility`):
 * Modifies which orbital ship classes qualify to impose `1-for-1` orbital
 * landing blockades (excluding light interceptors and damaged vessels under
 * the alternate profile, while always preserving mover-chosen blocked units).
 */
export function evaluateLandingBlockadeEligibility(
  input: LandingBlockadeInput,
  resolved: ResolvedVariants,
): LandingBlockadeResult {
  const alternate = resolved.active["VAR-EO-06"];
  const eligibleIds: EntityId[] = [];

  for (const ship of input.defendingOrbitalShips) {
    if (alternate) {
      if (
        ALTERNATE_BLOCKADE_CLASSES.has(ship.shipClass) &&
        !ship.damaged &&
        ship.spaceCombat >= 2
      ) {
        eligibleIds.push(ship.unitId);
      }
    } else if (STANDARD_BLOCKADE_CLASSES.has(ship.shipClass) && ship.spaceCombat >= 1) {
      eligibleIds.push(ship.unitId);
    }
  }

  eligibleIds.sort();
  const maxUnitsBlocked = Math.min(Math.max(0, input.landingUnitCount), eligibleIds.length);

  return Object.freeze({
    mode: alternate ? "alternate_ship_classes" : "standard",
    eligibleBlockadingShipIds: Object.freeze(eligibleIds),
    maxUnitsBlocked,
    moverSelectsBlockedUnits: true,
  });
}

// ---------------------------------------------------------------------------
// VAR-EO-07 — shipOffenseInDefensiveEncounters
// ---------------------------------------------------------------------------

export interface DefensiveShipOffenseInput {
  readonly encounterKind: "defensive_orbital" | "defensive_detection" | "offensive_orbital";
  readonly transportOffenseRating: number;
  readonly transportShieldsRating: number;
  readonly transportDamaged: boolean;
  readonly pilotNavigation: number;
}

export interface DefensiveShipOffenseResult {
  readonly offenseContributes: boolean;
  readonly effectiveOffenseContribution: number;
  readonly effectiveDefenseTotal: number;
}

/**
 * `VAR-EO-07` (`shipOffenseInDefensiveEncounters`):
 * Allows personal transport offensive ratings to contribute during defensive
 * orbital and detection encounters when piloted (`pilotNavigation >= 1`) and
 * undamaged. Under standard rules, transport offense does not contribute in
 * defensive encounters.
 */
export function computeDefensiveEncounterShipOffense(
  input: DefensiveShipOffenseInput,
  resolved: ResolvedVariants,
): DefensiveShipOffenseResult {
  const baseOffense = Math.max(0, input.transportOffenseRating);
  const baseShields = Math.max(0, input.transportShieldsRating);
  const operable = !input.transportDamaged && input.pilotNavigation >= 1;

  if (input.encounterKind === "offensive_orbital") {
    const contrib = operable ? baseOffense : 0;
    return Object.freeze({
      offenseContributes: contrib > 0,
      effectiveOffenseContribution: contrib,
      effectiveDefenseTotal: baseShields + contrib,
    });
  }

  if (!resolved.active["VAR-EO-07"] || !operable || baseOffense === 0) {
    return Object.freeze({
      offenseContributes: false,
      effectiveOffenseContribution: 0,
      effectiveDefenseTotal: baseShields,
    });
  }

  return Object.freeze({
    offenseContributes: true,
    effectiveOffenseContribution: baseOffense,
    effectiveDefenseTotal: baseShields + baseOffense,
  });
}

// ---------------------------------------------------------------------------
// VAR-EO-08 — unifiedOrbitalBattlesAndPdbParticipation
// ---------------------------------------------------------------------------

export interface UnifiedOrbitalBattleInput {
  readonly attackingSpaceStrength: number;
  readonly defendingSpaceStrength: number;
  readonly entryExitInterceptorStrength: number;
  readonly stationaryInterceptorStrength: number;
  readonly defenderPdbLevel: PdbLevel;
  readonly defenderPdbStatus: PdbStatus;
}

export interface UnifiedOrbitalBattleResult {
  readonly mode: "separate_interception_stacks" | "unified_orbital_battle";
  readonly suppressesSeparateInterceptionStacks: boolean;
  readonly battleCount: number;
  readonly pdbParticipates: boolean;
  readonly pdbStrengthContribution: number;
  readonly combinedAttackerStrength: number;
  readonly combinedDefenderStrength: number;
}

function pdbOrbitalStrength(level: PdbLevel, status: PdbStatus): number {
  if (status !== "up" || level === 0) {
    return 0;
  }
  return level === 2 ? 6 : 3;
}

/**
 * `VAR-EO-08` (`unifiedOrbitalBattlesAndPdbParticipation`):
 * Supersedes separate `space.interceptEntryExit` / `space.interceptStationary`
 * battle sequences with a single unified orbital battle per orbit that includes
 * operational PDB (`up`, level 1–2) participation strength.
 */
export function resolveUnifiedOrbitalBattle(
  input: UnifiedOrbitalBattleInput,
  resolved: ResolvedVariants,
): UnifiedOrbitalBattleResult {
  if (!resolved.active["VAR-EO-08"]) {
    const separateBattles =
      (input.entryExitInterceptorStrength > 0 ? 1 : 0) +
      (input.stationaryInterceptorStrength > 0 ? 1 : 0) +
      (input.defendingSpaceStrength > 0 ? 1 : 0);

    return Object.freeze({
      mode: "separate_interception_stacks",
      suppressesSeparateInterceptionStacks: false,
      battleCount: separateBattles,
      pdbParticipates: false,
      pdbStrengthContribution: 0,
      combinedAttackerStrength: input.attackingSpaceStrength,
      combinedDefenderStrength:
        input.defendingSpaceStrength +
        input.entryExitInterceptorStrength +
        input.stationaryInterceptorStrength,
    });
  }

  const pdbStrength = pdbOrbitalStrength(input.defenderPdbLevel, input.defenderPdbStatus);
  const combinedDefenderStrength =
    input.defendingSpaceStrength +
    input.entryExitInterceptorStrength +
    input.stationaryInterceptorStrength +
    pdbStrength;

  return Object.freeze({
    mode: "unified_orbital_battle",
    suppressesSeparateInterceptionStacks: true,
    battleCount: input.attackingSpaceStrength > 0 && combinedDefenderStrength > 0 ? 1 : 0,
    pdbParticipates: pdbStrength > 0,
    pdbStrengthContribution: pdbStrength,
    combinedAttackerStrength: input.attackingSpaceStrength,
    combinedDefenderStrength,
  });
}
