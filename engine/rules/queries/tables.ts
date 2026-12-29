import type { BonusDrawFormula, StatKey } from "../../core/campaign.js";
import type { RulesetConfig, RuleTableMap } from "../../core/config.js";
import type {
  ActualController,
  CombatMode,
  LoyaltyLevel,
  PdbLevel,
  PdbStatus,
  PlanetControlState,
  Role,
} from "../../core/ids.js";
import { evaluatePlanetActualController } from "../../core/planet-control.js";
import type { Fraction } from "./types.js";

// --- Fraction Helpers ---

export function gcd(a: number, b: number): number {
  let x = Math.abs(Math.trunc(a));
  let y = Math.abs(Math.trunc(b));
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x === 0 ? 1 : x;
}

export function makeFraction(numerator: number, denominator: number): Fraction {
  if (denominator <= 0) {
    return { numerator: 0, denominator: 1 };
  }
  if (numerator <= 0) {
    return { numerator: 0, denominator: 1 };
  }
  if (numerator >= denominator) {
    return { numerator: 1, denominator: 1 };
  }
  const d = gcd(numerator, denominator);
  return { numerator: numerator / d, denominator: denominator / d };
}

export function fractionToPercentage(f: Fraction): number {
  if (f.denominator <= 0) {
    return 0;
  }
  return Math.round((f.numerator / f.denominator) * 1000) / 10;
}

// --- Loyalty & Planet Control Matrix (SS-TBL-CTL) ---

export function clampLoyalty(value: number): LoyaltyLevel {
  if (value <= -2) return -2;
  if (value >= 2) return 2;
  return Math.trunc(value) as LoyaltyLevel;
}

export function isLoyaltyLocked(controlState: PlanetControlState): boolean {
  return controlState === "rebellion" || controlState === "insurgent_controlled";
}

export function oppositeRole(role: Role): Role {
  return role === "insurgent" ? "hegemony" : "insurgent";
}

/**
 * Hegemony-signed loyalty relative to actor:
 * Hegemony: +signedLoyalty; Insurgent: -signedLoyalty.
 */
export function actorRelativeLoyalty(loyalty: LoyaltyLevel, role: Role): number {
  return role === "hegemony" ? loyalty : -loyalty;
}

export function shiftLoyaltyValue(
  current: LoyaltyLevel,
  delta: number,
  direction: "toward_actor" | "toward_opponent" | "toward_insurgent" | "toward_hegemony",
  actorRole: Role,
): LoyaltyLevel {
  let sign: number;
  switch (direction) {
    case "toward_hegemony":
      sign = 1;
      break;
    case "toward_insurgent":
      sign = -1;
      break;
    case "toward_actor":
      sign = actorRole === "hegemony" ? 1 : -1;
      break;
    case "toward_opponent":
      sign = actorRole === "hegemony" ? -1 : 1;
      break;
  }
  return clampLoyalty(current + sign * delta);
}

/**
 * Official 32-state Planet Control Matrix (SS-TBL-CTL), delegating to the single shared evaluator.
 */
export function computeActualController(
  controlState: PlanetControlState,
  pdbStatus: PdbStatus,
  hegemonyMilCount: number,
  insurgentMilCount: number,
  config?: RulesetConfig,
): ActualController {
  return evaluatePlanetActualController(
    controlState,
    pdbStatus,
    hegemonyMilCount > 0,
    insurgentMilCount > 0,
    config,
  );
}

// --- BonusDrawFormula Evaluator (Appendix A.1) ---

export interface BonusDrawEvalContext {
  readonly role: Role;
  readonly isCamp: boolean;
  readonly groupSize: number;
  readonly loyalty: LoyaltyLevel;
  readonly coupRating: number | null;
  readonly maxGroupStat: (stat: StatKey) => number;
  readonly extraBonusDraws?: number;
}

export function evaluateBonusDrawFormula(
  formula: BonusDrawFormula,
  ctx: BonusDrawEvalContext,
): number {
  if (ctx.isCamp) {
    return 0;
  }
  let total = 0;
  for (const term of formula.terms) {
    switch (term.kind) {
      case "constant":
        total += term.value;
        break;
      case "max_group_stat":
        total += ctx.maxGroupStat(term.stat) * term.coefficient;
        break;
      case "extra_operatives":
        total += Math.max(0, ctx.groupSize - 1) * term.coefficient;
        break;
      case "actor_relative_loyalty":
        total += actorRelativeLoyalty(ctx.loyalty, ctx.role) * term.coefficient;
        break;
      case "environ_coup_rating":
        total += (ctx.coupRating ?? 0) * term.coefficient;
        break;
    }
  }
  total += ctx.extraBonusDraws ?? 0;
  return Math.max(0, total);
}

// --- Search Table (SS-TBL-SRC, 40 cells) ---

export type SearchTableCell = null | 1 | 2 | 3 | 4 | 5 | 6 | "found";

export const SEARCH_VALUE_LABELS = [
  "1",
  "2-3",
  "4-6",
  "7-9",
  "10-13",
  "14-17",
  "18-22",
  "23+",
] as const;

export const HIDING_VALUE_LABELS = ["<=1", "2-3", "4-5", "6-7", ">=8"] as const;

export const SEARCH_TABLE: readonly (readonly SearchTableCell[])[] = [
  // Hiding <= 1
  [1, 2, 3, 4, 4, 5, "found", "found"],
  // Hiding 2-3
  [1, 1, 2, 3, 4, 4, 5, "found"],
  // Hiding 4-5
  [null, 1, 1, 2, 3, 4, 4, 5],
  // Hiding 6-7
  [null, null, 1, 1, 2, 2, 3, 4],
  // Hiding >= 8
  [null, null, null, 1, 1, 1, 2, 3],
];

export function searchValueColumnIndex(searchValue: number): number {
  if (searchValue <= 0) return -1;
  if (searchValue <= 1) return 0;
  if (searchValue <= 3) return 1;
  if (searchValue <= 6) return 2;
  if (searchValue <= 9) return 3;
  if (searchValue <= 13) return 4;
  if (searchValue <= 17) return 5;
  if (searchValue <= 22) return 6;
  return 7;
}

export function hidingValueRowIndex(hidingValue: number): number {
  if (hidingValue <= 1) return 0;
  if (hidingValue <= 3) return 1;
  if (hidingValue <= 5) return 2;
  if (hidingValue <= 7) return 3;
  return 4;
}

export interface SearchLookupResult {
  readonly cell: SearchTableCell;
  readonly searchColumnLabel: string;
  readonly hidingRowLabel: string;
  readonly foundProbability: Fraction;
  readonly consumesRng: boolean;
}

function parseOverrideSearchCell(token: string | number): SearchTableCell | undefined {
  if (token === "-") return null;
  if (token === "Found" || token === "found") return "found";
  const num = typeof token === "number" ? token : Number(token);
  if (Number.isInteger(num) && num >= 1 && num <= 6) {
    return num as 1 | 2 | 3 | 4 | 5 | 6;
  }
  return undefined;
}

/**
 * Resolves the Search Table cell and exact probability.
 * Search value <= 0 is impossible and consumes 0 RNG draws (RUL-04).
 */
export function lookupSearchTable(
  searchValue: number,
  hidingValue: number,
  tableOverrides?: Partial<RuleTableMap>,
): SearchLookupResult {
  const rowIdx = hidingValueRowIndex(hidingValue);
  const hidingRowLabel = HIDING_VALUE_LABELS[rowIdx] ?? ">=8";

  if (searchValue <= 0) {
    return {
      cell: null,
      searchColumnLabel: "0",
      hidingRowLabel,
      foundProbability: { numerator: 0, denominator: 1 },
      consumesRng: false,
    };
  }

  const colIdx = searchValueColumnIndex(searchValue);
  const searchColumnLabel = SEARCH_VALUE_LABELS[colIdx] ?? "23+";
  const row = SEARCH_TABLE[rowIdx]!;
  let cell: SearchTableCell = row[colIdx] ?? null;

  const overrides = tableOverrides?.["search"];
  if (overrides !== undefined) {
    const rawFlat = overrides[`${hidingRowLabel}:${searchColumnLabel}`];
    if (typeof rawFlat === "string" || typeof rawFlat === "number") {
      const parsed = parseOverrideSearchCell(rawFlat);
      if (parsed !== undefined) cell = parsed;
    } else {
      const rowObj = overrides[hidingRowLabel];
      if (rowObj !== null && typeof rowObj === "object") {
        const rawNested = (rowObj as Record<string, unknown>)[searchColumnLabel];
        if (typeof rawNested === "string" || typeof rawNested === "number") {
          const parsed = parseOverrideSearchCell(rawNested);
          if (parsed !== undefined) cell = parsed;
        }
      }
    }
  }

  if (cell === null) {
    return {
      cell: null,
      searchColumnLabel,
      hidingRowLabel,
      foundProbability: { numerator: 0, denominator: 1 },
      consumesRng: false,
    };
  }
  if (cell === "found") {
    return {
      cell: "found",
      searchColumnLabel,
      hidingRowLabel,
      foundProbability: { numerator: 1, denominator: 1 },
      consumesRng: false,
    };
  }
  return {
    cell,
    searchColumnLabel,
    hidingRowLabel,
    foundProbability: makeFraction(cell, 6),
    consumesRng: true,
  };
}

// --- Operative Combat Results Table (SS-TBL-OPC, 60 cells + 20 break-off) ---

export interface OperativeCombatCell {
  readonly leftWounds: number;
  readonly leftCapture: boolean;
  readonly rightWounds: number;
  readonly rightCapture: boolean;
}

export const OPC_COLUMN_LABELS = [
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

export const OPC_BREAK_ACTIVE: readonly number[] = [4, 4, 3, 3, 3, 2, 2, 2, 2, 1];
export const OPC_BREAK_INACTIVE: readonly number[] = [6, 6, 5, 5, 4, 4, 4, 3, 3, 3];

function cell(
  leftWounds: number,
  leftCapture: boolean,
  rightWounds: number,
  rightCapture: boolean,
): OperativeCombatCell {
  return { leftWounds, leftCapture, rightWounds, rightCapture };
}

/**
 * 6 rows (die 1..6) x 10 columns (<= -7 through >= +11).
 * Includes ERR-03 exact capture marks in column +7..+10 (index 8).
 */
export const OPERATIVE_CRT: readonly (readonly OperativeCombatCell[])[] = [
  // Die 1: 4/0, 3/0, 3/0, 2/0, 2/0, 2*/0, 2/0, 1/1, 1/1*, 1/2
  [
    cell(4, false, 0, false),
    cell(3, false, 0, false),
    cell(3, false, 0, false),
    cell(2, false, 0, false),
    cell(2, false, 0, false),
    cell(2, true, 0, false),
    cell(2, false, 0, false),
    cell(1, false, 1, false),
    cell(1, false, 1, true),
    cell(1, false, 2, false),
  ],
  // Die 2: 4/0, 3/0, 2/0, 2*/0, 2*/0, 1/0, 1*/1, 1*/1, 1*/2, 0/2
  [
    cell(4, false, 0, false),
    cell(3, false, 0, false),
    cell(2, false, 0, false),
    cell(2, true, 0, false),
    cell(2, true, 0, false),
    cell(1, false, 0, false),
    cell(1, true, 1, false),
    cell(1, true, 1, false),
    cell(1, true, 2, false),
    cell(0, false, 2, false),
  ],
  // Die 3: 3/0, 3*/0, 2/0, 2/0, 1/0*, 1/1, 1/1, 1/1*, 0/2*, 0/3
  [
    cell(3, false, 0, false),
    cell(3, true, 0, false),
    cell(2, false, 0, false),
    cell(2, false, 0, false),
    cell(1, false, 0, true),
    cell(1, false, 1, false),
    cell(1, false, 1, false),
    cell(1, false, 1, true),
    cell(0, false, 2, true),
    cell(0, false, 3, false),
  ],
  // Die 4: 3/0, 2/0, 2*/0, 1/1*, 1/1, 1/1*, 0/1*, 0/2*, 0/3, 0/3
  [
    cell(3, false, 0, false),
    cell(2, false, 0, false),
    cell(2, true, 0, false),
    cell(1, false, 1, true),
    cell(1, false, 1, false),
    cell(1, false, 1, true),
    cell(0, false, 1, true),
    cell(0, false, 2, true),
    cell(0, false, 3, false),
    cell(0, false, 3, false),
  ],
  // Die 5: 2/0, 2/0, 1/1, 1/1, 0/1, 0/1, 0/2*, 0*/2, 0/3*, 0/4
  [
    cell(2, false, 0, false),
    cell(2, false, 0, false),
    cell(1, false, 1, false),
    cell(1, false, 1, false),
    cell(0, false, 1, false),
    cell(0, false, 1, false),
    cell(0, false, 2, true),
    cell(0, true, 2, false),
    cell(0, false, 3, true),
    cell(0, false, 4, false),
  ],
  // Die 6: 2/1, 1/1, 0/1, 0/1, 0/2, 0/2, 0/2, 0/3, 0/3, 0/4
  [
    cell(2, false, 1, false),
    cell(1, false, 1, false),
    cell(0, false, 1, false),
    cell(0, false, 1, false),
    cell(0, false, 2, false),
    cell(0, false, 2, false),
    cell(0, false, 2, false),
    cell(0, false, 3, false),
    cell(0, false, 3, false),
    cell(0, false, 4, false),
  ],
];

export function scaleResidentCombat(
  combat: number,
  numerator: number,
  denominator: number,
  rounding: "up" | "down",
): number {
  if (denominator <= 0) return combat;
  const scaled = (combat * numerator) / denominator;
  return Math.max(1, rounding === "up" ? Math.ceil(scaled) : Math.floor(scaled));
}

export function operativeDiffBaseColumn(diff: number): number {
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

export function clampOpcColumn(col: number): number {
  return Math.max(0, Math.min(9, Math.trunc(col)));
}

function parseOverrideOpcSide(token: string): { readonly wounds: number; readonly capture: boolean } | null {
  const capture = token.endsWith("*");
  const num = Number(capture ? token.slice(0, -1) : token);
  if (!Number.isInteger(num) || num < 0) return null;
  return { wounds: num, capture };
}

function parseOverrideOpcCell(token: string): OperativeCombatCell | null {
  const parts = token.split("/");
  if (parts.length !== 2) return null;
  const left = parseOverrideOpcSide(parts[0]!);
  const right = parseOverrideOpcSide(parts[1]!);
  if (left === null || right === null) return null;
  return {
    leftWounds: left.wounds,
    leftCapture: left.capture,
    rightWounds: right.wounds,
    rightCapture: right.capture,
  };
}

export function lookupOperativeCrt(
  colIndex: number,
  dieRoll: number,
  tableOverrides?: Partial<RuleTableMap>,
): OperativeCombatCell {
  const clampedCol = clampOpcColumn(colIndex);
  const clampedDie = Math.max(1, Math.min(6, Math.trunc(dieRoll)));
  const overrides = tableOverrides?.["operativeCrt"];
  if (overrides !== undefined) {
    const colKey = OPC_COLUMN_LABELS[clampedCol]!;
    const rawFlat = overrides[`${colKey}:${clampedDie}`];
    if (typeof rawFlat === "string") {
      const parsed = parseOverrideOpcCell(rawFlat);
      if (parsed !== null) return parsed;
    }
    const colObj = overrides[colKey];
    if (colObj !== null && typeof colObj === "object") {
      const rawNested = (colObj as Record<string, unknown>)[String(clampedDie)];
      if (typeof rawNested === "string") {
        const parsed = parseOverrideOpcCell(rawNested);
        if (parsed !== null) return parsed;
      }
    }
  }
  return OPERATIVE_CRT[clampedDie - 1]![clampedCol]!;
}

export function lookupBreakOffThresholdsBrowser(
  colIndex: number,
  tableOverrides?: Partial<RuleTableMap>,
): { readonly active: number; readonly inactive: number } {
  const clampedCol = clampOpcColumn(colIndex);
  const colKey = OPC_COLUMN_LABELS[clampedCol]!;
  let active = OPC_BREAK_ACTIVE[clampedCol]!;
  let inactive = OPC_BREAK_INACTIVE[clampedCol]!;
  const overrides = tableOverrides?.["operativeBreakOff"];
  if (overrides !== undefined) {
    const rawActive = overrides[`active:${colKey}`];
    const rawInactive = overrides[`inactive:${colKey}`];
    if (typeof rawActive === "number" && Number.isInteger(rawActive)) active = rawActive;
    if (typeof rawInactive === "number" && Number.isInteger(rawInactive)) inactive = rawInactive;
    const colObj = overrides[colKey];
    if (colObj !== null && typeof colObj === "object") {
      const rec = colObj as Record<string, unknown>;
      if (typeof rec["active"] === "number" && Number.isInteger(rec["active"])) active = rec["active"];
      if (typeof rec["inactive"] === "number" && Number.isInteger(rec["inactive"])) inactive = rec["inactive"];
    }
  }
  return { active, inactive };
}

/**
 * Applies shield reduction BEFORE firefight x2 doubling (v5 §2.4 #4).
 */
export function applyShieldAndMode(
  rawWounds: number,
  shieldReduction: number,
  mode: CombatMode,
): { readonly finalWounds: number; readonly afterShield: number; readonly explanation: string } {
  const afterShield = Math.max(0, rawWounds - Math.max(0, shieldReduction));
  const finalWounds = mode === "firefight" ? afterShield * 2 : afterShield;
  if (shieldReduction > 0 && mode === "firefight") {
    return {
      finalWounds,
      afterShield,
      explanation: `Table ${rawWounds} -> shield -${shieldReduction} = ${afterShield} -> firefight x2 = ${finalWounds}`,
    };
  }
  if (shieldReduction > 0) {
    return {
      finalWounds,
      afterShield,
      explanation: `Table ${rawWounds} -> shield -${shieldReduction} = ${afterShield}`,
    };
  }
  if (mode === "firefight") {
    return {
      finalWounds,
      afterShield,
      explanation: `Table ${rawWounds} -> firefight x2 = ${finalWounds}`,
    };
  }
  return {
    finalWounds,
    afterShield,
    explanation: `Table ${rawWounds} = ${finalWounds}`,
  };
}

// --- Squad Chart (SS-TBL-SQD, 6 tiers) ---

export interface SquadProfile {
  readonly combat: number;
  readonly endurance: number;
}

export function lookupSquadProfile(
  militaryStrength: number,
  hasLeaderStacked: boolean,
  tableOverrides?: Partial<RuleTableMap>,
): SquadProfile {
  let tierKey: "1" | "2" | "3-4" | "5-7" | "8-11" | "12+";
  let combat: number;
  let endurance: number;
  if (militaryStrength <= 1) {
    tierKey = "1";
    combat = 4;
    endurance = 4;
  } else if (militaryStrength === 2) {
    tierKey = "2";
    combat = 6;
    endurance = 4;
  } else if (militaryStrength <= 4) {
    tierKey = "3-4";
    combat = 8;
    endurance = 6;
  } else if (militaryStrength <= 7) {
    tierKey = "5-7";
    combat = 10;
    endurance = 6;
  } else if (militaryStrength <= 11) {
    tierKey = "8-11";
    combat = 12;
    endurance = 8;
  } else {
    tierKey = "12+";
    combat = 14;
    endurance = 8;
  }
  const overrides = tableOverrides?.["squad"];
  if (overrides !== undefined) {
    const raw = overrides[tierKey];
    if (typeof raw === "string") {
      const parts = raw.split("/");
      if (parts.length === 2) {
        const c = Number(parts[0]);
        const e = Number(parts[1]);
        if (Number.isInteger(c) && Number.isInteger(e)) {
          combat = c;
          endurance = e;
        }
      }
    } else if (raw !== null && typeof raw === "object") {
      const rec = raw as Record<string, unknown>;
      if (typeof rec["combat"] === "number" && Number.isInteger(rec["combat"])) combat = rec["combat"];
      if (typeof rec["endurance"] === "number" && Number.isInteger(rec["endurance"])) endurance = rec["endurance"];
    }
  }
  if (hasLeaderStacked) {
    endurance += 2;
  }
  return { combat, endurance };
}

// --- Fallback Detection & Military CRT Tables (used by queries when WS-3A profiles are absent) ---

export type DetectionOutcome = "U" | "D" | "Dd" | "E";

export const DETECTION_COLUMN_LABELS = ["0", "1", "2", "3", "4", "5-6", "7-8", "9+"] as const;

export const DETECTION_TABLE: readonly (readonly DetectionOutcome[])[] = [
  ["Dd", "D", "U", "U", "U", "U", "U", "U"],
  ["Dd", "D", "D", "D", "U", "U", "U", "U"],
  ["Dd", "Dd", "D", "D", "D", "U", "U", "U"],
  ["E", "Dd", "Dd", "D", "D", "D", "U", "U"],
  ["E", "Dd", "Dd", "Dd", "D", "D", "D", "U"],
  ["E", "E", "E", "Dd", "Dd", "D", "D", "D"],
];

export function computeEvasionRating(maneuver: number, pilotNav: number, ignorePilotNavCap: boolean): number {
  if (ignorePilotNavCap) {
    return 6 + pilotNav;
  }
  return Math.min(maneuver, pilotNav + 1) + Math.min(pilotNav, maneuver + 1);
}

export function evasionBaseColumn(evasion: number): number {
  if (evasion <= 0) return 0;
  if (evasion === 1) return 1;
  if (evasion === 2) return 2;
  if (evasion === 3) return 3;
  if (evasion === 4) return 4;
  if (evasion <= 6) return 5;
  if (evasion <= 8) return 6;
  return 7;
}

export function lookupDetectionOutcome(
  colIndex: number,
  dieRoll: number,
  effectiveBaseLevel: PdbLevel,
): DetectionOutcome {
  const clampedCol = Math.max(0, Math.min(7, Math.trunc(colIndex)));
  const clampedRow = Math.max(0, Math.min(5, Math.trunc(dieRoll) - 1));
  const raw = DETECTION_TABLE[clampedRow]![clampedCol]!;
  if (effectiveBaseLevel === 0 && (raw === "Dd" || raw === "E")) {
    return "D";
  }
  return raw;
}

export const MILITARY_COLUMN_LABELS = [
  "1-6*",
  "1-5",
  "1-4",
  "1-3",
  "1-2",
  "1-1",
  "2-1",
  "3-1",
  "4-1",
  "5-1",
  "6-1*",
] as const;

export const MILITARY_CRT: readonly (readonly (readonly [number, number])[])[] = [
  [[8, 0], [7, 0], [6, 0], [5, 0], [5, 0], [4, 0], [3, 1], [3, 2], [2, 2], [2, 3], [1, 4]],
  [[7, 0], [6, 0], [5, 0], [5, 0], [4, 0], [3, 1], [2, 2], [2, 3], [1, 3], [1, 4], [1, 5]],
  [[7, 0], [5, 0], [5, 0], [4, 0], [3, 1], [2, 1], [2, 2], [2, 3], [1, 4], [1, 4], [1, 5]],
  [[6, 0], [5, 0], [4, 1], [3, 1], [3, 1], [2, 2], [1, 3], [1, 3], [1, 4], [0, 5], [0, 6]],
  [[5, 1], [4, 1], [4, 1], [3, 1], [2, 2], [1, 2], [1, 3], [0, 4], [0, 5], [0, 6], [0, 7]],
  [[4, 1], [4, 1], [3, 1], [3, 2], [1, 2], [0, 3], [0, 4], [0, 5], [0, 6], [0, 7], [0, 8]],
];

export function militaryOddsBaseColumn(attackerStrength: number, defenderStrength: number): number {
  if (defenderStrength <= 0) return 9; // 5-1 unshifted max
  if (attackerStrength <= 0) return 1; // 1-5 unshifted min
  if (attackerStrength >= defenderStrength) {
    const ratio = Math.floor(attackerStrength / defenderStrength);
    if (ratio >= 5) return 9;
    if (ratio === 4) return 8;
    if (ratio === 3) return 7;
    if (ratio === 2) return 6;
    return 5; // 1-1
  }
  const ratio = Math.ceil(defenderStrength / attackerStrength);
  if (ratio >= 5) return 1;
  if (ratio === 4) return 2;
  if (ratio === 3) return 3;
  return 4; // 1-2
}

export function clampMilitaryColumn(col: number): number {
  return Math.max(0, Math.min(10, Math.trunc(col)));
}
