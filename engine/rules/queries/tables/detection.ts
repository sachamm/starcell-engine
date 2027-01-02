import type { RuleTableMap, RulesetConfig } from "../../../core/config.js";
import type { PdbLevel } from "../../../core/ids.js";

export type ScannerMode = RulesetConfig["corrections"]["scannerVsLevel0Mode"];

export type DetectionOutcomeCode = "U" | "D" | "Dd" | "E";

export interface DetectionCell {
  readonly outcome: DetectionOutcomeCode;
  readonly specialAttack: boolean;
}

export const DETECTION_COLUMNS = [
  "0",
  "1",
  "2",
  "3",
  "4",
  "5-6",
  "7-8",
  "9+",
] as const;

export type DetectionColumnKey = (typeof DETECTION_COLUMNS)[number];

function parseCell(token: string): DetectionCell {
  const specialAttack = token.endsWith("*");
  const outcome = (specialAttack ? token.slice(0, -1) : token) as DetectionOutcomeCode;
  if (outcome !== "U" && outcome !== "D" && outcome !== "Dd" && outcome !== "E") {
    throw new RangeError(`Invalid detection table cell token "${token}".`);
  }
  return Object.freeze({ outcome, specialAttack });
}

/**
 * Official 48-cell Detection Table (rows = die 1..6, cols = 0, 1, 2, 3, 4, 5-6, 7-8, 9+).
 * ERR-02: cell (Evasion 1, Die 1) carries D* special-attack flag.
 */
export const DEFAULT_DETECTION_TABLE: readonly (readonly DetectionCell[])[] = Object.freeze([
  ["Dd", "D*", "U", "U", "U", "U", "U", "U"].map(parseCell),
  ["Dd", "D*", "D*", "D", "U", "U", "U", "U"].map(parseCell),
  ["Dd", "Dd", "D*", "D*", "D", "U", "U", "U"].map(parseCell),
  ["E*", "Dd", "Dd", "D*", "D*", "D", "U", "U"].map(parseCell),
  ["E*", "Dd", "Dd", "Dd", "D*", "D*", "D", "U"].map(parseCell),
  ["E*", "E*", "E*", "Dd", "Dd", "D*", "D*", "D"].map(parseCell),
]);

export function computeTransportEvasion(
  maneuver: number,
  pilotNavigation: number,
  ignorePilotNavCap = false,
): number {
  if (pilotNavigation < 1) {
    throw new RangeError("Pilot must have navigation >= 1 to pilot a transport.");
  }
  if (ignorePilotNavCap) {
    return maneuver + pilotNavigation;
  }
  return Math.min(maneuver, pilotNavigation + 1) + Math.min(pilotNavigation, maneuver + 1);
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

function lookupOverrideCell(
  tableOverrides: Partial<RuleTableMap> | undefined,
  colIndex: number,
  die: number,
): DetectionCell | null {
  const overrides = tableOverrides?.["detection"];
  if (overrides === undefined) {
    return null;
  }
  const colKey = DETECTION_COLUMNS[colIndex]!;
  const flatKey = `${colKey}:${die}`;
  const rawFlat = overrides[flatKey];
  if (typeof rawFlat === "string") {
    return parseCell(rawFlat);
  }
  if (rawFlat !== null && typeof rawFlat === "object") {
    const obj = rawFlat as Record<string, unknown>;
    if (typeof obj["outcome"] === "string") {
      return Object.freeze({
        outcome: obj["outcome"] as DetectionOutcomeCode,
        specialAttack: Boolean(obj["specialAttack"]),
      });
    }
  }
  const colObj = overrides[colKey];
  if (colObj !== null && typeof colObj === "object") {
    const rawNested = (colObj as Record<string, unknown>)[String(die)];
    if (typeof rawNested === "string") {
      return parseCell(rawNested);
    }
  }
  return null;
}

export function lookupDetectionCell(
  colIndex: number,
  die: number,
  tableOverrides?: Partial<RuleTableMap>,
): DetectionCell {
  if (!Number.isInteger(die) || die < 1 || die > 6) {
    throw new RangeError(`Detection die must be an integer in [1, 6], got ${die}.`);
  }
  const clampedCol = Math.max(0, Math.min(DETECTION_COLUMNS.length - 1, colIndex));
  const override = lookupOverrideCell(tableOverrides, clampedCol, die);
  if (override !== null) {
    return override;
  }
  return DEFAULT_DETECTION_TABLE[die - 1]![clampedCol]!;
}

export interface DetectionCheckInput {
  readonly maneuver: number;
  readonly pilotNavigation: number;
  readonly ignorePilotNavCap?: boolean;
  readonly baseLevel: PdbLevel;
  readonly alreadyDetected: boolean;
  readonly effectivePdbDelta?: number; // e.g., -1 from sensor_scanner
  readonly extraColumnShift?: number;
  readonly config?: RulesetConfig;
  readonly scannerMode?: ScannerMode;
}

export interface DetectionCheckProfile {
  readonly skipped: boolean;
  readonly skipReason: string | null;
  readonly consumesRng: boolean;
  readonly baseEvasion: number;
  readonly baseColumnIndex: number;
  readonly finalColumnIndex: number;
  readonly finalColumnKey: DetectionColumnKey;
  readonly effectiveBaseLevel: PdbLevel;
  readonly level0Downgrade: boolean;
  readonly shifts: readonly { readonly label: string; readonly delta: number }[];
}

export function buildDetectionProfile(
  input: DetectionCheckInput,
  scannerMode: ScannerMode = input.scannerMode ?? input.config?.corrections.scannerVsLevel0Mode ?? "faq_down",
): DetectionCheckProfile {
  const baseEvasion = computeTransportEvasion(
    input.maneuver,
    input.pilotNavigation,
    input.ignorePilotNavCap ?? false,
  );
  const baseColumnIndex = evasionToColumnIndex(baseEvasion);
  const shifts: { readonly label: string; readonly delta: number }[] = [];

  const pdbDelta = input.effectivePdbDelta ?? 0;
  let effectiveLevelNumber = input.baseLevel + pdbDelta;
  let scannerShiftRight2 = false;

  if (pdbDelta < 0 && input.baseLevel === 0) {
    if (scannerMode === "faq_down") {
      return Object.freeze({
        skipped: true,
        skipReason: "sensor_scanner_level_0_down",
        consumesRng: false,
        baseEvasion,
        baseColumnIndex,
        finalColumnIndex: baseColumnIndex,
        finalColumnKey: DETECTION_COLUMNS[baseColumnIndex]!,
        effectiveBaseLevel: 0,
        level0Downgrade: true,
        shifts: Object.freeze(shifts),
      });
    }
    effectiveLevelNumber = 0;
    scannerShiftRight2 = true;
  }

  const effectiveBaseLevel = Math.max(0, Math.min(2, effectiveLevelNumber)) as PdbLevel;
  let totalShift = 0;

  if (effectiveBaseLevel === 2) {
    totalShift -= 2;
    shifts.push({ label: "Level 2 defense base", delta: -2 });
  }
  if (input.alreadyDetected) {
    totalShift -= 1;
    shifts.push({ label: "Already detected", delta: -1 });
  }
  if (scannerShiftRight2) {
    totalShift += 2;
    shifts.push({ label: "Sensor scanner vs Level 0 base", delta: 2 });
  }
  if (input.extraColumnShift !== undefined && input.extraColumnShift !== 0) {
    totalShift += input.extraColumnShift;
    shifts.push({ label: "Modifier column shift", delta: input.extraColumnShift });
  }

  const finalColumnIndex = Math.max(
    0,
    Math.min(DETECTION_COLUMNS.length - 1, baseColumnIndex + totalShift),
  );

  return Object.freeze({
    skipped: false,
    skipReason: null,
    consumesRng: true,
    baseEvasion,
    baseColumnIndex,
    finalColumnIndex,
    finalColumnKey: DETECTION_COLUMNS[finalColumnIndex]!,
    effectiveBaseLevel,
    level0Downgrade: effectiveBaseLevel === 0,
    shifts: Object.freeze(shifts),
  });
}

export interface DetectionResolution {
  readonly profile: DetectionCheckProfile;
  readonly rawCell: DetectionCell | null;
  readonly outcome: DetectionOutcomeCode;
  readonly specialAttack: boolean;
}

export function resolveDetectionRoll(
  profile: DetectionCheckProfile,
  die: number,
  tableOverrides?: Partial<RuleTableMap>,
): DetectionResolution {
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

/** Orbital posture changes both the minimum eligible strength and the shift origin. */
export function orbitalDetectionModifiers(
  level: PdbLevel, up: boolean, scanner: boolean, scannerMode: ScannerMode, strength: number,
) {
  const right = scanner && scannerMode === "shift_right_2" && (!up || level === 0);
  const suppressed = !up || (level === 0 && scanner && !right);
  const minimumStrength = suppressed ? (!up && level === 0 && scanner && !right ? 10 : 5) : 0;
  const effectiveLevel = (suppressed ? 0 : Math.max(0, level - Number(scanner))) as PdbLevel;
  return {
    eligible: strength >= minimumStrength,
    minimumStrength,
    effectiveLevel,
    shift: (right ? 2 : 0) - (effectiveLevel === 2 ? 2 : 0)
      - Math.floor(Math.max(0, strength - minimumStrength) / 3),
  };
}
