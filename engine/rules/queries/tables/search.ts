import type { Fraction } from "../types.js";
import type { RuleTableMap } from "../../../core/config.js";

export type SearchCell =
  | { readonly kind: "impossible"; readonly consumesRng: false }
  | { readonly kind: "auto_found"; readonly consumesRng: false }
  | { readonly kind: "roll"; readonly threshold: number; readonly consumesRng: true };

export const SEARCH_COLUMNS = [
  "1",
  "2-3",
  "4-6",
  "7-9",
  "10-13",
  "14-17",
  "18-22",
  "23+",
] as const;

export const HIDING_ROWS = ["<=1", "2-3", "4-5", "6-7", ">=8"] as const;

export type SearchColumnKey = (typeof SEARCH_COLUMNS)[number];
export type HidingRowKey = (typeof HIDING_ROWS)[number];

function parseSearchCell(token: string | number): SearchCell {
  if (token === "-") {
    return Object.freeze({ kind: "impossible", consumesRng: false });
  }
  if (token === "Found" || token === "found") {
    return Object.freeze({ kind: "auto_found", consumesRng: false });
  }
  const threshold = typeof token === "number" ? token : Number(token);
  if (!Number.isInteger(threshold) || threshold < 1 || threshold > 6) {
    throw new RangeError(`Invalid search table cell "${String(token)}".`);
  }
  return Object.freeze({ kind: "roll", threshold, consumesRng: true });
}

/**
 * Official 40-cell Search Table.
 * Rows = Hiding Value (<=1, 2-3, 4-5, 6-7, >=8).
 * Columns = Search Value (1, 2-3, 4-6, 7-9, 10-13, 14-17, 18-22, 23+).
 */
export const DEFAULT_SEARCH_TABLE: readonly (readonly SearchCell[])[] = Object.freeze([
  ["1", "2", "3", "4", "4", "5", "Found", "Found"].map(parseSearchCell),
  ["1", "1", "2", "3", "4", "4", "5", "Found"].map(parseSearchCell),
  ["-", "1", "1", "2", "3", "4", "4", "5"].map(parseSearchCell),
  ["-", "-", "1", "1", "2", "2", "3", "4"].map(parseSearchCell),
  ["-", "-", "-", "1", "1", "1", "2", "3"].map(parseSearchCell),
]);

export function searchValueToColumnIndex(searchValue: number): number | null {
  if (searchValue <= 0) return null;
  if (searchValue === 1) return 0;
  if (searchValue <= 3) return 1;
  if (searchValue <= 6) return 2;
  if (searchValue <= 9) return 3;
  if (searchValue <= 13) return 4;
  if (searchValue <= 17) return 5;
  if (searchValue <= 22) return 6;
  return 7;
}

export function hidingValueToRowIndex(hidingValue: number): number {
  if (hidingValue <= 1) return 0;
  if (hidingValue <= 3) return 1;
  if (hidingValue <= 5) return 2;
  if (hidingValue <= 7) return 3;
  return 4;
}

export function lookupSearchCell(
  searchValue: number,
  hidingValue: number,
  tableOverrides?: Partial<RuleTableMap>,
): SearchCell {
  const colIndex = searchValueToColumnIndex(searchValue);
  if (colIndex === null) {
    // RUL-04: Search Value <= 0 is impossible and consumes 0 RNG draws.
    return Object.freeze({ kind: "impossible", consumesRng: false });
  }
  const rowIndex = hidingValueToRowIndex(hidingValue);
  const overrides = tableOverrides?.["search"];
  if (overrides !== undefined) {
    const rowKey = HIDING_ROWS[rowIndex]!;
    const colKey = SEARCH_COLUMNS[colIndex]!;
    const rawFlat = overrides[`${rowKey}:${colKey}`];
    if (typeof rawFlat === "string" || typeof rawFlat === "number") {
      return parseSearchCell(rawFlat);
    }
    const rowObj = overrides[rowKey];
    if (rowObj !== null && typeof rowObj === "object") {
      const rawNested = (rowObj as Record<string, unknown>)[colKey];
      if (typeof rawNested === "string" || typeof rawNested === "number") {
        return parseSearchCell(rawNested);
      }
    }
  }
  return DEFAULT_SEARCH_TABLE[rowIndex]![colIndex]!;
}

export function resolveSearchCheck(
  cell: SearchCell,
  die?: number,
): { readonly found: boolean; readonly consumesRng: boolean } {
  if (cell.kind === "impossible") {
    return Object.freeze({ found: false, consumesRng: false });
  }
  if (cell.kind === "auto_found") {
    return Object.freeze({ found: true, consumesRng: false });
  }
  if (die === undefined || !Number.isInteger(die) || die < 1 || die > 6) {
    throw new RangeError(`Search roll requires die in [1, 6], got ${String(die)}.`);
  }
  return Object.freeze({ found: die <= cell.threshold, consumesRng: true });
}

export type SearchTableCell = null | 1 | 2 | 3 | 4 | 5 | 6 | "found";

export interface SearchLookupResult {
  readonly cell: SearchTableCell;
  readonly searchColumnLabel: string;
  readonly hidingRowLabel: string;
  readonly foundProbability: Fraction;
  readonly consumesRng: boolean;
}

export const SEARCH_VALUE_LABELS = SEARCH_COLUMNS;
export const HIDING_VALUE_LABELS = HIDING_ROWS;
export const hidingValueRowIndex = hidingValueToRowIndex;

export function searchValueColumnIndex(value: number): number {
  return searchValueToColumnIndex(value) ?? -1;
}

function displayCell(cell: SearchCell): SearchTableCell {
  if (cell.kind === "auto_found") return "found";
  if (cell.kind === "impossible") return null;
  return cell.threshold as SearchTableCell;
}

export const SEARCH_TABLE: readonly (readonly SearchTableCell[])[] =
  DEFAULT_SEARCH_TABLE.map(row => row.map(displayCell));

export function lookupSearchTable(
  searchValue: number, hidingValue: number, tableOverrides?: Partial<RuleTableMap>,
): SearchLookupResult {
  const result = lookupSearchCell(searchValue, hidingValue, tableOverrides);
  const successes = result.kind === "roll" ? result.threshold : result.kind === "auto_found" ? 6 : 0;
  // gcd(successes, 6) for all possible d6 thresholds, including automatic results.
  const divisor = [6, 1, 2, 3, 2, 1, 6][successes]!;
  return {
    cell: displayCell(result),
    searchColumnLabel: SEARCH_COLUMNS[searchValueColumnIndex(searchValue)] ?? "0",
    hidingRowLabel: HIDING_ROWS[hidingValueToRowIndex(hidingValue)]!,
    foundProbability: { numerator: successes / divisor, denominator: 6 / divisor },
    consumesRng: result.consumesRng,
  };
}
