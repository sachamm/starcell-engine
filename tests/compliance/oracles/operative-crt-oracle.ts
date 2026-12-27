import type { CombatMode, CombatObjective } from "../../../engine/core/ids.js";

export interface OperativeCrtCell {
  readonly attackerWounds: number;
  readonly defenderWounds: number;
  readonly attackerStar: boolean;
  readonly defenderStar: boolean;
}

export interface BreakOffThresholds {
  readonly active: number;
  readonly inactive: number;
}

export const OPERATIVE_CRT_COLUMNS = [
  "<=-7",
  "-6..-4",
  "-3..-2",
  "-1",
  "0",
  "+1",
  "+2..+3",
  "+4..+6",
  "+7..+10",
  ">=+11",
] as const;

export type OperativeCrtColumnKey = (typeof OPERATIVE_CRT_COLUMNS)[number];

function o(
  attackerWounds: number,
  defenderWounds: number,
  attackerStar = false,
  defenderStar = false,
): OperativeCrtCell {
  return { attackerWounds, defenderWounds, attackerStar, defenderStar };
}

/**
 * Independent 20-cell Break-Off Table oracle (10 columns x 2 rows: Active & Inactive).
 */
export const OPERATIVE_BREAK_OFF_ORACLE: Readonly<Record<OperativeCrtColumnKey, BreakOffThresholds>> = {
  "<=-7": { active: 4, inactive: 6 },
  "-6..-4": { active: 4, inactive: 6 },
  "-3..-2": { active: 3, inactive: 5 },
  "-1": { active: 3, inactive: 5 },
  "0": { active: 3, inactive: 4 },
  "+1": { active: 2, inactive: 4 },
  "+2..+3": { active: 2, inactive: 4 },
  "+4..+6": { active: 2, inactive: 3 },
  "+7..+10": { active: 2, inactive: 3 },
  ">=+11": { active: 1, inactive: 3 },
};

// Independent 60-cell Operative Combat Results Table oracle (10 columns x 6 die faces).
// Includes ERR-03 exact capture marks on +7..+10: 1/1*, 1*/2, 0/2*, 0/3, 0/3*, 0/3.
export const OPERATIVE_CRT_ORACLE: Readonly<Record<OperativeCrtColumnKey, readonly [
  OperativeCrtCell,
  OperativeCrtCell,
  OperativeCrtCell,
  OperativeCrtCell,
  OperativeCrtCell,
  OperativeCrtCell,
]>> = {
  "<=-7": [o(4, 0), o(4, 0), o(3, 0), o(3, 0), o(2, 0), o(2, 1)],
  "-6..-4": [o(3, 0), o(3, 0), o(3, 0, true, false), o(2, 0), o(2, 0), o(1, 1)],
  "-3..-2": [o(3, 0), o(2, 0), o(2, 0), o(2, 0, true, false), o(1, 1), o(0, 1)],
  "-1": [o(2, 0), o(2, 0, true, false), o(2, 0), o(1, 1, false, true), o(1, 1), o(0, 1)],
  "0": [o(2, 0), o(2, 0, true, false), o(1, 0, false, true), o(1, 1), o(0, 1), o(0, 2)],
  "+1": [o(2, 0, true, false), o(1, 0), o(1, 1), o(1, 1, false, true), o(0, 1), o(0, 2)],
  "+2..+3": [o(2, 0), o(1, 1, true, false), o(1, 1), o(0, 1, false, true), o(0, 2, false, true), o(0, 2)],
  "+4..+6": [o(1, 1), o(1, 1, true, false), o(1, 1, false, true), o(0, 2, false, true), o(0, 2, true, false), o(0, 3)],
  "+7..+10": [
    o(1, 1, false, true),
    o(1, 2, true, false),
    o(0, 2, false, true),
    o(0, 3, false, false),
    o(0, 3, false, true),
    o(0, 3, false, false),
  ],
  ">=+11": [o(1, 2), o(0, 2), o(0, 3), o(0, 3), o(0, 4), o(0, 4)],
};

export function differentialToColumnIndex(diff: number): number {
  if (diff <= -7) return 0;
  if (diff <= -4) return 1;
  if (diff <= -2) return 2;
  if (diff === -1) return 3;
  if (diff === 0) return 4;
  if (diff === 1) return 5;
  if (diff <= 3) return 6;
  if (diff <= 6) return 7;
  if (diff <= 10) return 8;
  return 9;
}

export function computeOperativeEffectiveCombat(
  baseCombat: number,
  wounds: number,
  possessionCombatBonus = 0,
): number {
  return Math.max(0, baseCombat - wounds) + possessionCombatBonus;
}

export interface OperativeCombatRoundQuery {
  readonly differential: number;
  readonly mode: CombatMode;
  readonly objective: CombatObjective;
  readonly failedActiveBreakOff?: boolean;
  readonly surpriseShift?: number;
  readonly attackerHasShield?: boolean;
  readonly defenderHasShield?: boolean;
  readonly attackerDie: 1 | 2 | 3 | 4 | 5 | 6;
  readonly defenderDie: 1 | 2 | 3 | 4 | 5 | 6;
}

export interface OperativeCombatRoundResult {
  readonly columnKey: OperativeCrtColumnKey;
  readonly attackerWounds: number;
  readonly defenderWounds: number;
  readonly capturesTriggered: number;
}

export function evaluateOperativeCombatRoundOracle(
  query: OperativeCombatRoundQuery,
  overrides?: Readonly<Record<string, OperativeCrtCell>>,
): OperativeCombatRoundResult {
  const baseIdx = differentialToColumnIndex(query.differential);
  let shift = 0;
  if (query.objective === "capture") {
    shift -= 2;
  }
  if (query.failedActiveBreakOff) {
    shift += 1; // RUL-06
  }
  if (query.surpriseShift !== undefined) {
    shift += query.surpriseShift;
  }

  const finalIdx = Math.max(0, Math.min(OPERATIVE_CRT_COLUMNS.length - 1, baseIdx + shift));
  const columnKey = OPERATIVE_CRT_COLUMNS[finalIdx]!;

  const attCell =
    overrides?.[`${columnKey}:${query.attackerDie}`] ??
    OPERATIVE_CRT_ORACLE[columnKey][query.attackerDie - 1]!;
  const defCell =
    overrides?.[`${columnKey}:${query.defenderDie}`] ??
    OPERATIVE_CRT_ORACLE[columnKey][query.defenderDie - 1]!;

  // Ordered shield & firefight math: shield -1 (min 0) BEFORE firefight 2x doubling
  const mult = query.mode === "firefight" ? 2 : 1;
  const rawDefWounds = Math.max(0, attCell.defenderWounds - (query.defenderHasShield ? 1 : 0));
  const rawAttWounds = Math.max(0, defCell.attackerWounds - (query.attackerHasShield ? 1 : 0));

  let capturesTriggered = 0;
  if (query.objective === "capture") {
    if (attCell.defenderStar) capturesTriggered += 1;
    if (defCell.attackerStar) capturesTriggered += 1;
  }

  return {
    columnKey,
    attackerWounds: rawAttWounds * mult,
    defenderWounds: rawDefWounds * mult,
    capturesTriggered,
  };
}

export function evaluateBreakOffOracle(
  differential: number,
  objective: CombatObjective,
  overrides?: Readonly<Record<string, BreakOffThresholds>>,
): { readonly columnKey: OperativeCrtColumnKey; readonly thresholds: BreakOffThresholds } {
  const baseIdx = differentialToColumnIndex(differential);
  const shift = objective === "capture" ? -2 : 0;
  const finalIdx = Math.max(0, Math.min(OPERATIVE_CRT_COLUMNS.length - 1, baseIdx + shift));
  const columnKey = OPERATIVE_CRT_COLUMNS[finalIdx]!;
  const thresholds = overrides?.[columnKey] ?? OPERATIVE_BREAK_OFF_ORACLE[columnKey];
  return { columnKey, thresholds };
}
