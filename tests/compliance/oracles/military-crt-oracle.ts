import type { PdbLevel, PdbStatus, Role } from "../../../engine/core/ids.js";

export interface MilitaryCrtCell {
  readonly attackerLoss: number;
  readonly defenderLoss: number;
}

export const MILITARY_CRT_COLUMNS = [
  "1-6",
  "1-5",
  "1-4",
  "1-3",
  "1-2",
  "1-1",
  "2-1",
  "3-1",
  "4-1",
  "5-1",
  "6-1",
] as const;

export type MilitaryCrtColumnKey = (typeof MILITARY_CRT_COLUMNS)[number];

function m(attackerLoss: number, defenderLoss: number): MilitaryCrtCell {
  return { attackerLoss, defenderLoss };
}

/**
 * Independent 66-cell Military Combat Results Table oracle (11 columns x 6 die faces).
 */
export const MILITARY_CRT_ORACLE: Readonly<Record<MilitaryCrtColumnKey, readonly [
  MilitaryCrtCell,
  MilitaryCrtCell,
  MilitaryCrtCell,
  MilitaryCrtCell,
  MilitaryCrtCell,
  MilitaryCrtCell,
]>> = {
  "1-6": [m(8, 0), m(7, 0), m(7, 0), m(6, 0), m(5, 1), m(4, 1)],
  "1-5": [m(7, 0), m(6, 0), m(5, 0), m(5, 0), m(4, 1), m(4, 1)],
  "1-4": [m(6, 0), m(5, 0), m(5, 0), m(4, 1), m(4, 1), m(3, 1)],
  "1-3": [m(5, 0), m(5, 0), m(4, 0), m(3, 1), m(3, 1), m(3, 2)],
  "1-2": [m(5, 0), m(4, 0), m(3, 1), m(3, 1), m(2, 2), m(1, 2)],
  "1-1": [m(4, 0), m(3, 1), m(2, 1), m(2, 2), m(1, 2), m(0, 3)],
  "2-1": [m(3, 1), m(2, 2), m(2, 2), m(1, 3), m(1, 3), m(0, 4)],
  "3-1": [m(3, 2), m(2, 3), m(2, 3), m(1, 3), m(0, 4), m(0, 5)],
  "4-1": [m(2, 2), m(1, 3), m(1, 4), m(1, 4), m(0, 5), m(0, 6)],
  "5-1": [m(2, 3), m(1, 4), m(1, 4), m(0, 5), m(0, 6), m(0, 7)],
  "6-1": [m(1, 4), m(1, 5), m(1, 5), m(0, 6), m(0, 7), m(0, 8)],
};

/**
 * Computes unshifted base column index (clamped to 1-5..5-1, indices 1..9),
 * rounding strictly in the Defender's favor.
 */
export function computeUnshiftedMilitaryColumnIndex(
  attackerStrength: number,
  defenderStrength: number,
): number {
  if (attackerStrength <= 0 || defenderStrength <= 0) {
    throw new RangeError("Military combat requires positive strengths on both sides.");
  }
  if (attackerStrength >= defenderStrength) {
    const ratio = Math.floor(attackerStrength / defenderStrength);
    const clamped = Math.min(5, Math.max(1, ratio));
    return 4 + clamped; // 1-1 => 5, 2-1 => 6, ..., 5-1 => 9
  }
  const ratio = Math.ceil(defenderStrength / attackerStrength);
  const clamped = Math.min(5, Math.max(2, ratio));
  return 6 - clamped; // 1-2 => 4, 1-3 => 3, 1-4 => 2, 1-5 => 1
}

export interface MilitaryCombatOracleQuery {
  readonly attackerRole: Role;
  readonly attackerStrength: number;
  readonly defenderStrength: number;
  readonly attackerLeader?: number;
  readonly defenderLeader?: number;
  readonly insurgentMatchesEnvironType?: boolean;
  readonly isSpecialEnviron?: boolean;
  readonly hegemonyHasLeader?: boolean;
  readonly isImmediateRebellionCombat?: boolean;
  readonly insurgentHasLeader?: boolean;
  readonly attackerDie: 1 | 2 | 3 | 4 | 5 | 6;
  readonly defenderDie: 1 | 2 | 3 | 4 | 5 | 6;
}

export interface MilitaryCombatOracleResult {
  readonly columnKey: MilitaryCrtColumnKey;
  readonly defenderLoss: number;
  readonly attackerLoss: number;
}

export function evaluateMilitaryCombatOracle(
  query: MilitaryCombatOracleQuery,
  overrides?: Readonly<Record<string, MilitaryCrtCell>>,
): MilitaryCombatOracleResult {
  const baseIdx = computeUnshiftedMilitaryColumnIndex(query.attackerStrength, query.defenderStrength);
  let shift = (query.attackerLeader ?? 0) - (query.defenderLeader ?? 0);

  const insurgentSign = query.attackerRole === "insurgent" ? 1 : -1;
  if (query.insurgentMatchesEnvironType) {
    shift += insurgentSign;
  }
  if (query.isSpecialEnviron && !query.hegemonyHasLeader) {
    shift += insurgentSign;
  }
  if (query.isImmediateRebellionCombat && !query.insurgentHasLeader) {
    shift += 1; // Always right in immediate rebellion combat (Insurgent is Attacker)
  }

  const finalIdx = Math.max(0, Math.min(MILITARY_CRT_COLUMNS.length - 1, baseIdx + shift));
  const columnKey = MILITARY_CRT_COLUMNS[finalIdx]!;

  const attRollCell =
    overrides?.[`${columnKey}:${query.attackerDie}`] ??
    MILITARY_CRT_ORACLE[columnKey][query.attackerDie - 1]!;
  const defRollCell =
    overrides?.[`${columnKey}:${query.defenderDie}`] ??
    MILITARY_CRT_ORACLE[columnKey][query.defenderDie - 1]!;

  return {
    columnKey,
    defenderLoss: attRollCell.defenderLoss,
    attackerLoss: defRollCell.attackerLoss,
  };
}

export interface DefenseBaseFireOracleResult {
  readonly columnKey: "1-1" | "3-1";
  readonly movingUnitLoss: number;
  readonly rawBaseDamage: number;
  readonly nextPdbStatus: PdbStatus;
  readonly nextPdbLevel: PdbLevel;
}

export function evaluateDefenseBaseFireOracle(
  pdbLevel: 1 | 2,
  baseDie: 1 | 2 | 3 | 4 | 5 | 6,
  returnDie: 1 | 2 | 3 | 4 | 5 | 6,
  overrides?: Readonly<Record<string, MilitaryCrtCell>>,
): DefenseBaseFireOracleResult {
  const columnKey: "1-1" | "3-1" = pdbLevel === 2 ? "3-1" : "1-1";
  const baseCell =
    overrides?.[`${columnKey}:${baseDie}`] ?? MILITARY_CRT_ORACLE[columnKey][baseDie - 1]!;
  const returnCell =
    overrides?.[`${columnKey}:${returnDie}`] ?? MILITARY_CRT_ORACLE[columnKey][returnDie - 1]!;

  const rawBaseDamage = returnCell.attackerLoss;
  let nextPdbStatus: PdbStatus = "up";
  let nextPdbLevel: PdbLevel = pdbLevel;

  if (rawBaseDamage >= 3) {
    nextPdbStatus = "down";
    nextPdbLevel = Math.max(0, pdbLevel - 1) as PdbLevel;
  } else if (rawBaseDamage === 2) {
    nextPdbStatus = "down";
  }

  return {
    columnKey,
    movingUnitLoss: baseCell.defenderLoss,
    rawBaseDamage,
    nextPdbStatus,
    nextPdbLevel,
  };
}
