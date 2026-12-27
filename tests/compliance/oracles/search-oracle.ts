export const SEARCH_VALUE_COLUMNS = [
  "1",
  "2-3",
  "4-6",
  "7-9",
  "10-13",
  "14-17",
  "18-22",
  "23+",
] as const;

export const HIDING_VALUE_ROWS = ["<=1", "2-3", "4-5", "6-7", ">=8"] as const;

export type SearchValueColumnKey = (typeof SEARCH_VALUE_COLUMNS)[number];
export type HidingValueRowKey = (typeof HIDING_VALUE_ROWS)[number];

/**
 * `null` => impossible (`-`, 0 RNG draws)
 * `1..5` => die roll <= threshold succeeds
 * `"Found"` => automatic find (0 RNG draws)
 */
export type SearchTableEntry = null | 1 | 2 | 3 | 4 | 5 | "Found";

/**
 * Independent 40-cell Search Table oracle (5 Hiding rows x 8 Search columns).
 */
export const SEARCH_TABLE_ORACLE: Readonly<Record<HidingValueRowKey, readonly [
  SearchTableEntry,
  SearchTableEntry,
  SearchTableEntry,
  SearchTableEntry,
  SearchTableEntry,
  SearchTableEntry,
  SearchTableEntry,
  SearchTableEntry,
]>> = {
  "<=1": [1, 2, 3, 4, 4, 5, "Found", "Found"],
  "2-3": [1, 1, 2, 3, 4, 4, 5, "Found"],
  "4-5": [null, 1, 1, 2, 3, 4, 4, 5],
  "6-7": [null, null, 1, 1, 2, 2, 3, 4],
  ">=8": [null, null, null, 1, 1, 1, 2, 3],
};

export function searchValueToColumnKey(searchValue: number): SearchValueColumnKey | null {
  if (searchValue <= 0) return null; // RUL-04: impossible, 0 RNG draws
  if (searchValue === 1) return "1";
  if (searchValue <= 3) return "2-3";
  if (searchValue <= 6) return "4-6";
  if (searchValue <= 9) return "7-9";
  if (searchValue <= 13) return "10-13";
  if (searchValue <= 17) return "14-17";
  if (searchValue <= 22) return "18-22";
  return "23+";
}

export function hidingValueToRowKey(hidingValue: number): HidingValueRowKey {
  if (hidingValue <= 1) return "<=1";
  if (hidingValue <= 3) return "2-3";
  if (hidingValue <= 5) return "4-5";
  if (hidingValue <= 7) return "6-7";
  return ">=8";
}

export function computeHidingValue(params: {
  readonly maxDeclaredIntelligence: number;
  readonly environSize: number;
  readonly hidingOperativeCount: number;
  /** ERR-12: companions never penalize Hiding Value (explicitly accepted and ignored). */
  readonly companionCount?: number;
  readonly hasScannerVsMilitary?: boolean;
  readonly hasScrambler?: boolean; // ERR-15: +4 even vs multiple searching operatives
  readonly traitModifier?: number;
}): number {
  void params.companionCount;
  let value =
    params.maxDeclaredIntelligence + params.environSize - params.hidingOperativeCount;
  if (params.hasScannerVsMilitary) {
    value += 2;
  }
  if (params.hasScrambler) {
    value += 4;
  }
  if (params.traitModifier !== undefined) {
    value += params.traitModifier;
  }
  return value;
}

export interface SearchOracleResult {
  readonly columnKey: SearchValueColumnKey | null;
  readonly rowKey: HidingValueRowKey;
  readonly entry: SearchTableEntry;
  readonly consumesRng: boolean;
  readonly found: boolean;
}

export function evaluateSearchOracle(
  searchValue: number,
  hidingValue: number,
  die?: 1 | 2 | 3 | 4 | 5 | 6,
  overrides?: Readonly<Record<string, SearchTableEntry>>,
): SearchOracleResult {
  const colKey = searchValueToColumnKey(searchValue);
  const rowKey = hidingValueToRowKey(hidingValue);
  if (colKey === null) {
    return {
      columnKey: null,
      rowKey,
      entry: null,
      consumesRng: false,
      found: false,
    };
  }
  const colIdx = SEARCH_VALUE_COLUMNS.indexOf(colKey);
  const overrideKey = `${rowKey}:${colKey}`;
  const entry =
    overrides !== undefined && overrideKey in overrides
      ? overrides[overrideKey]!
      : SEARCH_TABLE_ORACLE[rowKey][colIdx]!;

  if (entry === null) {
    return { columnKey: colKey, rowKey, entry, consumesRng: false, found: false };
  }
  if (entry === "Found") {
    return { columnKey: colKey, rowKey, entry, consumesRng: false, found: true };
  }
  if (die === undefined) {
    throw new TypeError("Die roll is required for non-deterministic Search Table cell.");
  }
  return {
    columnKey: colKey,
    rowKey,
    entry,
    consumesRng: true,
    found: die <= entry,
  };
}
