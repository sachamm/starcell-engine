import type { RuleTableMap } from "../../core/config.js";
import type { PdbLevel, PdbStatus } from "../../core/ids.js";
import {
  orbitalDetectionModifiers,
  type ScannerMode,
  computeTransportEvasion,
  DETECTION_COLUMNS,
  type DetectionCell,
  type DetectionColumnKey,
  type DetectionOutcomeCode,
  evasionToColumnIndex,
  lookupDetectionCell,
} from "./tables/detection.js";

export interface OrbitalUnitContribution {
  readonly unitClass?: string;
  readonly status?: string;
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
  readonly scannerMode?: ScannerMode;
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
    if (unit.spaceCombat <= 0 || unit.unitClass === "specialist_ambush" || unit.status === "loaded_cargo") continue;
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

  const mods = orbitalDetectionModifiers(input.pdbLevel ?? 0, input.pdbStatus === "up" && input.pdbLevel !== null,
    (input.scannerPdbShift ?? 0) < 0, input.scannerMode ?? "faq_down", eligibleStrength);
  const posture: OrbitalDetectionPosture = mods.minimumStrength === 10 ? "doubly_suppressed" :
    mods.minimumStrength === 5 ? "pdb_down_or_absent" : mods.effectiveLevel === 0 ? "pdb_level_0_up" : "pdb_level_1_or_2_up";
  const level0Downgrade = mods.effectiveLevel === 0;
  const orbitalShiftLeft = Math.floor(Math.max(0, eligibleStrength - mods.minimumStrength) / 3);
  if (!mods.eligible) return {
    posture, skipped: true, skipReason: "Insufficient orbital strength for threshold " + mods.minimumStrength,
    consumesRng: false, eligibleOrbitalStrength: eligibleStrength, excludedInterceptorStrength, orbitalShiftLeft,
    level0Downgrade, baseEvasion, baseColumnIndex, finalColumnIndex: baseColumnIndex,
    finalColumnKey: DETECTION_COLUMNS[baseColumnIndex]!, shifts: [],
  };
  const shifts = [{ label: "Orbital strength and scanner posture", delta: mods.shift }];
  let totalShift = mods.shift;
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
    specialAttack: rawCell.specialAttack && profile.eligibleOrbitalStrength >= 1 && outcome !== "E",
  });
}
