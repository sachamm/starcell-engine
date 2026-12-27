import type { RuleTableMap } from "../../core/config.js";

export interface OperativeCrtCell {
  readonly attackerWounds: number;
  readonly attackerCapture: boolean;
  readonly defenderWounds: number;
  readonly defenderCapture: boolean;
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

function parseSide(token: string): { readonly wounds: number; readonly capture: boolean } {
  const capture = token.endsWith("*");
  const numStr = capture ? token.slice(0, -1) : token;
  const wounds = Number(numStr);
  if (!Number.isInteger(wounds) || wounds < 0) {
    throw new RangeError(`Invalid operative CRT side token "${token}".`);
  }
  return { wounds, capture };
}

function parseOperativeCell(token: string): OperativeCrtCell {
  const parts = token.split("/");
  if (parts.length !== 2) {
    throw new RangeError(`Invalid operative CRT cell "${token}".`);
  }
  const left = parseSide(parts[0]!);
  const right = parseSide(parts[1]!);
  return Object.freeze({
    attackerWounds: left.wounds,
    attackerCapture: left.capture,
    defenderWounds: right.wounds,
    defenderCapture: right.capture,
  });
}

/**
 * Official 20-cell Break-Off Thresholds (10 Active + 10 Inactive).
 */
export const DEFAULT_BREAK_OFF_ACTIVE: readonly number[] = Object.freeze([
  4, 4, 3, 3, 3, 2, 2, 2, 2, 1,
]);

export const DEFAULT_BREAK_OFF_INACTIVE: readonly number[] = Object.freeze([
  6, 6, 5, 5, 4, 4, 4, 3, 3, 3,
]);

/**
 * Official 60-cell Operative Combat Results Table.
 * ERR-03: column +7..+10 (index 8) carries exact capture marks across rows 1-6.
 */
export const DEFAULT_OPERATIVE_CRT: readonly (readonly OperativeCrtCell[])[] = Object.freeze([
  ["4/0", "3/0", "3/0", "2/0", "2/0", "2*/0", "2/0", "1/1", "1/1*", "1/2"].map(parseOperativeCell),
  ["4/0", "3/0", "2/0", "2*/0", "2*/0", "1/0", "1*/1", "1*/1", "1*/2", "0/2"].map(parseOperativeCell),
  ["3/0", "3*/0", "2/0", "2/0", "1/0*", "1/1", "1/1", "1/1*", "0/2*", "0/3"].map(parseOperativeCell),
  ["3/0", "2/0", "2*/0", "1/1*", "1/1", "1/1*", "0/1*", "0/2*", "0/3", "0/3"].map(parseOperativeCell),
  ["2/0", "2/0", "1/1", "1/1", "0/1", "0/1", "0/2*", "0*/2", "0/3*", "0/4"].map(parseOperativeCell),
  ["2/1", "1/1", "0/1", "0/1", "0/2", "0/2", "0/2", "0/3", "0/3", "0/4"].map(parseOperativeCell),
]);

export function differentialToOperativeColumnIndex(diff: number): number {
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

export function lookupOperativeCrtCell(
  colIndex: number,
  die: number,
  tableOverrides?: Partial<RuleTableMap>,
): OperativeCrtCell {
  if (!Number.isInteger(die) || die < 1 || die > 6) {
    throw new RangeError(`Operative CRT die must be an integer in [1, 6], got ${die}.`);
  }
  const clampedCol = Math.max(0, Math.min(OPERATIVE_CRT_COLUMNS.length - 1, colIndex));
  const overrides = tableOverrides?.["operativeCrt"];
  if (overrides !== undefined) {
    const colKey = OPERATIVE_CRT_COLUMNS[clampedCol]!;
    const rawFlat = overrides[`${colKey}:${die}`];
    if (typeof rawFlat === "string") {
      return parseOperativeCell(rawFlat);
    }
    const colObj = overrides[colKey];
    if (colObj !== null && typeof colObj === "object") {
      const rawNested = (colObj as Record<string, unknown>)[String(die)];
      if (typeof rawNested === "string") {
        return parseOperativeCell(rawNested);
      }
    }
  }
  return DEFAULT_OPERATIVE_CRT[die - 1]![clampedCol]!;
}

export function lookupBreakOffThresholds(
  colIndex: number,
  tableOverrides?: Partial<RuleTableMap>,
): BreakOffThresholds {
  const clampedCol = Math.max(0, Math.min(OPERATIVE_CRT_COLUMNS.length - 1, colIndex));
  const colKey = OPERATIVE_CRT_COLUMNS[clampedCol]!;
  let active = DEFAULT_BREAK_OFF_ACTIVE[clampedCol]!;
  let inactive = DEFAULT_BREAK_OFF_INACTIVE[clampedCol]!;

  const overrides = tableOverrides?.["operativeBreakOff"];
  if (overrides !== undefined) {
    const rawActive = overrides[`active:${colKey}`];
    const rawInactive = overrides[`inactive:${colKey}`];
    if (typeof rawActive === "number" && Number.isInteger(rawActive)) {
      active = rawActive;
    }
    if (typeof rawInactive === "number" && Number.isInteger(rawInactive)) {
      inactive = rawInactive;
    }
    const colObj = overrides[colKey];
    if (colObj !== null && typeof colObj === "object") {
      const rec = colObj as Record<string, unknown>;
      if (typeof rec["active"] === "number" && Number.isInteger(rec["active"])) {
        active = rec["active"];
      }
      if (typeof rec["inactive"] === "number" && Number.isInteger(rec["inactive"])) {
        inactive = rec["inactive"];
      }
    }
  }

  return Object.freeze({ active, inactive });
}
