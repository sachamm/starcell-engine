import type { RuleTableMap } from "../../core/config.js";
import type { PdbLevel, PdbStatus } from "../../core/ids.js";
import {
  computeTransportEvasion,
  DETECTION_COLUMNS,
  type DetectionCell,
  type DetectionColumnKey,
  type DetectionOutcomeCode,
  evasionToColumnIndex,
  lookupDetectionCell,
} from "../tables/detection.js";

export interface OrbitalUnitContribution {
  readonly unitId: string;
  readonly spaceCombat: number;
  readonly isIntercepting: boolean;
}

export interface OrbitalDetectionInput {
  readonly maneuver: number;
  readonly pilotNavigation: number;
  readonly ignorePilotNavCap?: boolean;
  readonly pdbLevel: PdbLevel | null;
  readonly pdbStatus: PdbStatus | "absent";
  readonly alreadyDetected: boolean;
  /** Scanner `-1` PDB shift (e.g., `-1` when sensor scanner is active). */
  readonly scannerPdbShift?: number;
  readonly orbitalUnits: readonly OrbitalUnitContribution[];
  readonly extraColumnShift?: number;
}

export type OrbitalDetectionPosture =
  | "pdb_level_1_or_2_up"
  | "pdb_level_0_up"
  | "pdb_down_or_absent"
  | "doubly_suppressed";

export interface OrbitalDetectionProfile {
  readonly posture: OrbitalDetectionPosture;
  readonly skipped: boolean;
  readonly skipReason: string | null;
  readonly consumesRng: boolean;
  readonly eligibleOrbitalStrength: number;
  readonly excludedInterceptorStrength: number;
  readonly orbitalShiftLeft: number;
  readonly level0Downgrade: boolean;
  readonly baseEvasion: number;
  readonly baseColumnIndex: number;
  readonly finalColumnIndex: number;
  readonly finalColumnKey: DetectionColumnKey;
  readonly shifts: readonly { readonly label: string; readonly delta: number }[];
}

export interface OrbitalDetectionResolution {
  readonly profile: OrbitalDetectionProfile;
  readonly rawCell: DetectionCell | null;
  readonly outcome: DetectionOutcomeCode;
  readonly specialAttack: boolean;
}

/**
 * Computes eligible orbital detection strength, strictly excluding intercepting units
 * (RULES_SPEC_T2 §2.2 & ERR-05).
 */
export function computeEligibleOrbitalDetectionStrength(
  orbitalUnits: readonly OrbitalUnitContribution[],
): {
  readonly eligibleStrength: number;
  readonly excludedInterceptorStrength: number;
} {
  let eligibleStrength = 0;
  let excludedInterceptorStrength = 0;
  for (const unit of orbitalUnits) {
    if (unit.spaceCombat <= 0) continue;
    if (unit.isIntercepting) {
      excludedInterceptorStrength += unit.spaceCombat;
    } else {
      eligibleStrength += unit.spaceCombat;
    }
  }
  return Object.freeze({ eligibleStrength, excludedInterceptorStrength });
}

/**
 * Exact Orbital Detection Posture & Strength Rules (RULES_SPEC_T2 §2.2 / ERR-05):
 *
 * 1. Operational Level 1-2 PDB (`up`):
 *    - Retains exceptional `Dd` / `E` outcomes.
 *    - Level 2 grants `-2` column shift; scanner `-1` drops Level 2 -> Level 1, Level 1 -> Level 0 `up`.
 * 2. Operational Level 0 PDB (`up`):
 *    - Downgrades `Dd`/`E` to `D`.
 *    - `+1` leftward shift (`-1` col index) per complete `3` eligible orbital strength (`2 -> 3` first shift).
 *    - Scanner `-1` turns Level 0 `up` into effectively `down` (`5` needed).
 * 3. `down` or absent PDB:
 *    - Requires `5` eligible orbital strength for equivalent Level 0 detection (`Dd`/`E` -> `D`).
 *    - `+1` leftward shift per additional complete `3` eligible orbital strength (`5/8/11`; `7` = `+0` shift).
 *    - Scanner `-1` on Level 0 `down` (or `down`/absent) turns it into **doubly suppressed**.
 * 4. Doubly Suppressed (Level 0 `down` + scanner `-1`):
 *    - Requires `10` eligible orbital strength for equivalent Level 0 detection (`Dd`/`E` -> `D`).
 *    - `+1` leftward shift per additional complete `3` eligible orbital strength (`10/13/16`; `12 -> 13` first shift).
 * 5. Intercepting orbital units are strictly excluded from orbital detection strength.
 */
export function buildOrbitalDetectionProfile(
  input: OrbitalDetectionInput,
): OrbitalDetectionProfile {
  const baseEvasion = computeTransportEvasion(
    input.maneuver,
    input.pilotNavigation,
    input.ignorePilotNavCap ?? false,
  );
  const baseColumnIndex = evasionToColumnIndex(baseEvasion);
  const { eligibleStrength, excludedInterceptorStrength } =
    computeEligibleOrbitalDetectionStrength(input.orbitalUnits);

  const scannerShift = input.scannerPdbShift ?? 0;
  const hasScannerPenalty = scannerShift < 0;

  let posture: OrbitalDetectionPosture;
  let effectivePdbLevel: PdbLevel | null = input.pdbLevel;

  if (input.pdbStatus === "up" && input.pdbLevel !== null) {
    const shiftedLevel = input.pdbLevel + scannerShift;
    if (shiftedLevel >= 1) {
      posture = "pdb_level_1_or_2_up";
      effectivePdbLevel = Math.min(2, shiftedLevel) as PdbLevel;
    } else if (shiftedLevel === 0) {
      posture = "pdb_level_0_up";
      effectivePdbLevel = 0;
    } else {
      // Level 0 `up` with scanner `-1` -> effectively `down` (5 needed)
      posture = "pdb_down_or_absent";
      effectivePdbLevel = 0;
    }
  } else {
    // PDB is `down` or `absent`
    // R-P2-13: Restrict `doubly_suppressed` strictly to Level 0 `down` or absent PDB (`pdbLevel === 0 || pdbLevel === null`)
    if (hasScannerPenalty && (input.pdbLevel === 0 || input.pdbLevel === null)) {
      posture = "doubly_suppressed";
    } else {
      posture = "pdb_down_or_absent";
    }
    effectivePdbLevel = 0;
  }

  const shifts: { readonly label: string; readonly delta: number }[] = [];
  let totalShift = 0;
  let orbitalShiftLeft = 0;
  let level0Downgrade = false;

  if (posture === "pdb_level_1_or_2_up") {
    level0Downgrade = false;
    if (effectivePdbLevel === 2) {
      totalShift -= 2;
      shifts.push({ label: "Operational Level 2 PDB", delta: -2 });
    }
    // Complete groups of 3 eligible orbital strength also shift leftward
    orbitalShiftLeft = Math.floor(eligibleStrength / 3);
    if (orbitalShiftLeft > 0) {
      totalShift -= orbitalShiftLeft;
      shifts.push({
        label: `Orbital detection strength (${eligibleStrength})`,
        delta: -orbitalShiftLeft,
      });
    }
  } else if (posture === "pdb_level_0_up") {
    level0Downgrade = true;
    orbitalShiftLeft = Math.floor(eligibleStrength / 3);
    if (orbitalShiftLeft > 0) {
      totalShift -= orbitalShiftLeft;
      shifts.push({
        label: `Orbital detection strength (${eligibleStrength} vs L0 up)`,
        delta: -orbitalShiftLeft,
      });
    }
  } else if (posture === "pdb_down_or_absent") {
    level0Downgrade = true;
    if (eligibleStrength < 5) {
      return Object.freeze({
        posture,
        skipped: true,
        skipReason: `Insufficient orbital strength (${eligibleStrength} < 5 required when PDB is down/absent)`,
        consumesRng: false,
        eligibleOrbitalStrength: eligibleStrength,
        excludedInterceptorStrength,
        orbitalShiftLeft: 0,
        level0Downgrade: true,
        baseEvasion,
        baseColumnIndex,
        finalColumnIndex: baseColumnIndex,
        finalColumnKey: DETECTION_COLUMNS[baseColumnIndex]!,
        shifts: Object.freeze([]),
      });
    }
    orbitalShiftLeft = Math.floor((eligibleStrength - 5) / 3);
    if (orbitalShiftLeft > 0) {
      totalShift -= orbitalShiftLeft;
      shifts.push({
        label: `Orbital detection strength (${eligibleStrength} vs down/absent threshold 5)`,
        delta: -orbitalShiftLeft,
      });
    }
  } else {
    // doubly_suppressed: 10 required for L0 detection, +1 leftward shift per additional complete 3 (13, 16, ...)
    level0Downgrade = true;
    if (eligibleStrength < 10) {
      return Object.freeze({
        posture,
        skipped: true,
        skipReason: `Insufficient orbital strength (${eligibleStrength} < 10 required when doubly suppressed)`,
        consumesRng: false,
        eligibleOrbitalStrength: eligibleStrength,
        excludedInterceptorStrength,
        orbitalShiftLeft: 0,
        level0Downgrade: true,
        baseEvasion,
        baseColumnIndex,
        finalColumnIndex: baseColumnIndex,
        finalColumnKey: DETECTION_COLUMNS[baseColumnIndex]!,
        shifts: Object.freeze([]),
      });
    }
    orbitalShiftLeft = Math.floor((eligibleStrength - 10) / 3);
    if (orbitalShiftLeft > 0) {
      totalShift -= orbitalShiftLeft;
      shifts.push({
        label: `Orbital detection strength (${eligibleStrength} vs doubly suppressed threshold 10)`,
        delta: -orbitalShiftLeft,
      });
    }
  }

  if (input.alreadyDetected) {
    totalShift -= 1;
    shifts.push({ label: "Already detected", delta: -1 });
  }
  if (input.extraColumnShift !== undefined && input.extraColumnShift !== 0) {
    totalShift += input.extraColumnShift;
    shifts.push({ label: "Extra column shift", delta: input.extraColumnShift });
  }

  const finalColumnIndex = Math.max(
    0,
    Math.min(DETECTION_COLUMNS.length - 1, baseColumnIndex + totalShift),
  );

  return Object.freeze({
    posture,
    skipped: false,
    skipReason: null,
    consumesRng: true,
    eligibleOrbitalStrength: eligibleStrength,
    excludedInterceptorStrength,
    orbitalShiftLeft,
    level0Downgrade,
    baseEvasion,
    baseColumnIndex,
    finalColumnIndex,
    finalColumnKey: DETECTION_COLUMNS[finalColumnIndex]!,
    shifts: Object.freeze(shifts),
  });
}

export function resolveOrbitalDetectionRoll(
  profile: OrbitalDetectionProfile,
  die: number,
  tableOverrides?: Partial<RuleTableMap>,
): OrbitalDetectionResolution {
  if (profile.skipped) {
    return Object.freeze({
      profile,
      rawCell: null,
      outcome: "U",
      specialAttack: false,
    });
  }
  const rawCell = lookupDetectionCell(profile.finalColumnIndex, die, tableOverrides);
  let outcome = rawCell.outcome;
  if (profile.level0Downgrade && (outcome === "Dd" || outcome === "E")) {
    outcome = "D";
  }
  return Object.freeze({
    profile,
    rawCell,
    outcome,
    specialAttack: rawCell.specialAttack,
  });
}
