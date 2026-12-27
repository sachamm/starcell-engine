import type { PdbLevel } from "../../../engine/core/ids.js";

export type DetectionOutcomeCode = "U" | "D" | "Dd" | "E";

export interface DetectionCell {
  readonly code: DetectionOutcomeCode;
  readonly star: boolean;
}

export const DETECTION_COLUMNS = ["0", "1", "2", "3", "4", "5-6", "7-8", "9+"] as const;
export type DetectionColumnKey = (typeof DETECTION_COLUMNS)[number];

function c(code: DetectionOutcomeCode, star = false): DetectionCell {
  return { code, star };
}

/**
 * Independent 48-cell Detection Table oracle (8 columns x 6 die faces).
 * Includes ERR-02: (Evasion 1, Die 1) => D* (star flag preserved for Phase 2).
 */
export const DETECTION_TABLE_ORACLE: Readonly<Record<DetectionColumnKey, readonly [
  DetectionCell,
  DetectionCell,
  DetectionCell,
  DetectionCell,
  DetectionCell,
  DetectionCell,
]>> = {
  "0": [c("Dd"), c("Dd"), c("Dd"), c("E", true), c("E", true), c("E", true)],
  "1": [c("D", true), c("D", true), c("Dd"), c("Dd"), c("Dd"), c("E", true)],
  "2": [c("U"), c("D", true), c("D", true), c("Dd"), c("Dd"), c("E", true)],
  "3": [c("U"), c("D"), c("D", true), c("D", true), c("Dd"), c("Dd")],
  "4": [c("U"), c("U"), c("D"), c("D", true), c("D", true), c("Dd")],
  "5-6": [c("U"), c("U"), c("U"), c("D"), c("D", true), c("D", true)],
  "7-8": [c("U"), c("U"), c("U"), c("U"), c("D"), c("D", true)],
  "9+": [c("U"), c("U"), c("U"), c("U"), c("U"), c("D")],
};

export function computeEvasionValue(
  maneuver: number,
  pilotNavigation: number,
  ignorePilotNavCap = false,
): number {
  if (!Number.isInteger(pilotNavigation) || pilotNavigation < 1) {
    throw new RangeError("Pilot must have Navigation >= 1 (ERR-13).");
  }
  if (ignorePilotNavCap) {
    return maneuver + pilotNavigation;
  }
  const effManeuver = Math.min(maneuver, pilotNavigation + 1);
  const effNav = Math.min(pilotNavigation, maneuver + 1);
  return effManeuver + effNav;
}

export function evasionToColumnIndex(evasion: number): number {
  if (evasion <= 0) return 0;
  if (evasion === 1) return 1;
  if (evasion === 2) return 2;
  if (evasion === 3) return 3;
  if (evasion === 4) return 4;
  if (evasion <= 6) return 5;
  if (evasion <= 8) return 6;
  return 7;
}

export interface DetectionQuery {
  readonly evasion: number;
  readonly die: 1 | 2 | 3 | 4 | 5 | 6;
  readonly pdbLevel: PdbLevel;
  readonly alreadyDetected?: boolean;
  readonly hasScanner?: boolean;
  readonly scannerVsLevel0Mode?: "faq_down" | "shift_right_2";
}

export interface DetectionResolution {
  readonly skipped: boolean;
  readonly columnKey: DetectionColumnKey | null;
  readonly rawCell: DetectionCell | null;
  readonly finalCode: DetectionOutcomeCode | null;
  readonly star: boolean;
}

export function evaluateDetectionOracle(
  query: DetectionQuery,
  overrides?: Readonly<Record<string, DetectionCell>>,
): DetectionResolution {
  const scannerMode = query.scannerVsLevel0Mode ?? "faq_down";
  let effectivePdbLevel: number = query.pdbLevel;
  let shift = 0;

  if (query.hasScanner) {
    if (query.pdbLevel === 0) {
      if (scannerMode === "faq_down") {
        // ERR-16 / RUL-01: Level 0 Up becomes effectively Down -> no Detection roll
        return {
          skipped: true,
          columnKey: null,
          rawCell: null,
          finalCode: null,
          star: false,
        };
      }
      shift += 2;
    } else {
      effectivePdbLevel = query.pdbLevel - 1;
    }
  }

  if (effectivePdbLevel === 2) {
    shift -= 2;
  }
  if (query.alreadyDetected) {
    shift -= 1;
  }

  const baseIdx = evasionToColumnIndex(query.evasion);
  const finalIdx = Math.max(0, Math.min(DETECTION_COLUMNS.length - 1, baseIdx + shift));
  const columnKey = DETECTION_COLUMNS[finalIdx]!;
  const overrideKey = `${columnKey}:${query.die}`;
  const rawCell = overrides?.[overrideKey] ?? DETECTION_TABLE_ORACLE[columnKey][query.die - 1]!;

  let finalCode = rawCell.code;
  if (effectivePdbLevel === 0 && (finalCode === "Dd" || finalCode === "E")) {
    finalCode = "D";
  }

  return {
    skipped: false,
    columnKey,
    rawCell,
    finalCode,
    star: rawCell.star,
  };
}
