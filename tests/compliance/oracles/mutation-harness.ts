import { canonicalStringify } from "../../../engine/core/canonical.js";
import type { RuleTableMap } from "../../../engine/core/config.js";
import {
  DETECTION_COLUMNS,
  DETECTION_TABLE_ORACLE,
  type DetectionCell,
  type DetectionColumnKey,
  evaluateDetectionOracle,
} from "./detection-oracle.js";
import {
  MILITARY_CRT_COLUMNS,
  MILITARY_CRT_ORACLE,
  type MilitaryCrtCell,
  type MilitaryCrtColumnKey,
} from "./military-crt-oracle.js";
import {
  type BreakOffThresholds,
  OPERATIVE_BREAK_OFF_ORACLE,
  OPERATIVE_CRT_COLUMNS,
  OPERATIVE_CRT_ORACLE,
  type OperativeCrtCell,
  type OperativeCrtColumnKey,
} from "./operative-crt-oracle.js";
import {
  MILITARY_PRESENCE_KINDS,
  PDB_STATUSES,
  PLANET_CONTROL_MATRIX_ORACLE,
  PLANET_CONTROL_STATES,
  type PlanetControlCell,
  type PlanetControlStateKey,
  makePlanetControlKey,
} from "./planet-control-oracle.js";
import {
  HIDING_VALUE_ROWS,
  SEARCH_TABLE_ORACLE,
  SEARCH_VALUE_COLUMNS,
  type HidingValueRowKey,
  type SearchTableEntry,
  type SearchValueColumnKey,
} from "./search-oracle.js";
import { SQUAD_CHART_ORACLE, SQUAD_TIERS, type SquadProfile, type SquadTierKey } from "./squad-oracle.js";

export type OracleTableName =
  | "detection"
  | "military_crt"
  | "search"
  | "operative_crt"
  | "operative_break_off"
  | "squad"
  | "planet_control";

export interface TableCellSpec {
  readonly table: OracleTableName;
  readonly cellKey: string;
  readonly expected: unknown;
  readonly mutated: unknown;
}

/**
 * Adapter interface for Wave 3 WS-3A resolver integration.
 * Receives an optional `tableOverrides` map matching `RulesetConfig.tableOverrides`
 * and evaluates a single cell lookup.
 */
export interface TableResolverAdapter {
  evaluateCell(
    table: OracleTableName,
    cellKey: string,
    tableOverrides?: Partial<RuleTableMap>,
  ): unknown;
}

export interface TableComparisonReport {
  readonly totalCells: number;
  readonly matchedCells: number;
  readonly mismatches: readonly {
    readonly table: OracleTableName;
    readonly cellKey: string;
    readonly expected: unknown;
    readonly actual: unknown;
  }[];
}

export interface TableMutationReport {
  readonly totalMutants: number;
  readonly killedMutants: number;
  readonly survivedMutants: readonly {
    readonly table: OracleTableName;
    readonly cellKey: string;
  }[];
}

function mutateDetectionCell(cell: DetectionCell): DetectionCell {
  const nextCode = cell.code === "U" ? "D" : "U";
  return { code: nextCode, star: !cell.star };
}

function mutateMilitaryCell(cell: MilitaryCrtCell): MilitaryCrtCell {
  return { attackerLoss: cell.attackerLoss + 1, defenderLoss: cell.defenderLoss };
}

function mutateSearchEntry(entry: SearchTableEntry): SearchTableEntry {
  if (entry === "Found") return 5;
  if (entry === null) return 1;
  return entry === 5 ? "Found" : ((entry + 1) as 1 | 2 | 3 | 4 | 5);
}

function mutateOperativeCell(cell: OperativeCrtCell): OperativeCrtCell {
  return {
    attackerWounds: cell.attackerWounds,
    defenderWounds: cell.defenderWounds + 1,
    attackerStar: cell.attackerStar,
    defenderStar: !cell.defenderStar,
  };
}

function mutateBreakOff(t: BreakOffThresholds): BreakOffThresholds {
  return { active: t.active === 1 ? 2 : t.active - 1, inactive: t.inactive };
}

function mutateSquad(p: SquadProfile): SquadProfile {
  return { combat: p.combat + 2, endurance: p.endurance };
}

function mutatePlanetControl(cell: PlanetControlCell): PlanetControlCell {
  return {
    actualController: cell.actualController === "hegemony" ? "insurgent" : "hegemony",
    note: cell.note,
  };
}

/**
 * Enumerates all 272 independent Star System lookup table cells across all 6 tables
 * (48 detection + 66 military + 40 search + 60 operative CRT + 20 break-off + 6 squad + 32 planet control = 272).
 */
export function enumerateAll272OracleCells(): readonly TableCellSpec[] {
  const cells: TableCellSpec[] = [];

  // 1. Detection (48 cells)
  for (const col of DETECTION_COLUMNS) {
    for (let die = 1; die <= 6; die += 1) {
      const expected = DETECTION_TABLE_ORACLE[col][die - 1]!;
      cells.push({
        table: "detection",
        cellKey: `${col}:${die}`,
        expected,
        mutated: mutateDetectionCell(expected),
      });
    }
  }

  // 2. Military CRT (66 cells)
  for (const col of MILITARY_CRT_COLUMNS) {
    for (let die = 1; die <= 6; die += 1) {
      const expected = MILITARY_CRT_ORACLE[col][die - 1]!;
      cells.push({
        table: "military_crt",
        cellKey: `${col}:${die}`,
        expected,
        mutated: mutateMilitaryCell(expected),
      });
    }
  }

  // 3. Search Table (40 cells)
  for (const row of HIDING_VALUE_ROWS) {
    for (let cIdx = 0; cIdx < SEARCH_VALUE_COLUMNS.length; cIdx += 1) {
      const col = SEARCH_VALUE_COLUMNS[cIdx]!;
      const expected = SEARCH_TABLE_ORACLE[row][cIdx]!;
      cells.push({
        table: "search",
        cellKey: `${row}:${col}`,
        expected,
        mutated: mutateSearchEntry(expected),
      });
    }
  }

  // 4a. Operative CRT (60 cells)
  for (const col of OPERATIVE_CRT_COLUMNS) {
    for (let die = 1; die <= 6; die += 1) {
      const expected = OPERATIVE_CRT_ORACLE[col][die - 1]!;
      cells.push({
        table: "operative_crt",
        cellKey: `${col}:${die}`,
        expected,
        mutated: mutateOperativeCell(expected),
      });
    }
  }

  // 4b. Operative Break-Off (20 cells: 10 active + 10 inactive)
  for (const col of OPERATIVE_CRT_COLUMNS) {
    const thresholds = OPERATIVE_BREAK_OFF_ORACLE[col];
    cells.push({
      table: "operative_break_off",
      cellKey: `${col}:active`,
      expected: thresholds.active,
      mutated: mutateBreakOff(thresholds).active,
    });
    cells.push({
      table: "operative_break_off",
      cellKey: `${col}:inactive`,
      expected: thresholds.inactive,
      mutated: thresholds.inactive === 6 ? 5 : thresholds.inactive + 1,
    });
  }

  // 5. Squad Chart (6 cells)
  for (const tier of SQUAD_TIERS) {
    const expected = SQUAD_CHART_ORACLE[tier];
    cells.push({
      table: "squad",
      cellKey: tier,
      expected,
      mutated: mutateSquad(expected),
    });
  }

  // 6. Planet Control Matrix (32 cells)
  for (const state of PLANET_CONTROL_STATES) {
    for (const status of PDB_STATUSES) {
      for (const presence of MILITARY_PRESENCE_KINDS) {
        const key = makePlanetControlKey(state, status, presence);
        const expected = PLANET_CONTROL_MATRIX_ORACLE[key];
        cells.push({
          table: "planet_control",
          cellKey: key,
          expected,
          mutated: mutatePlanetControl(expected),
        });
      }
    }
  }

  return cells;
}

export function verifyTableResolverAgainstOracles(
  adapter: TableResolverAdapter,
  tableOverrides?: Partial<RuleTableMap>,
): TableComparisonReport {
  const cells = enumerateAll272OracleCells();
  const mismatches: {
    readonly table: OracleTableName;
    readonly cellKey: string;
    readonly expected: unknown;
    readonly actual: unknown;
  }[] = [];

  for (const cell of cells) {
    const actual = adapter.evaluateCell(cell.table, cell.cellKey, tableOverrides);
    if (canonicalStringify(actual) !== canonicalStringify(cell.expected)) {
      mismatches.push({
        table: cell.table,
        cellKey: cell.cellKey,
        expected: cell.expected,
        actual,
      });
    }
  }

  return {
    totalCells: cells.length,
    matchedCells: cells.length - mismatches.length,
    mismatches,
  };
}

/**
 * Runs 1-cell mutation testing across all 272 cells via `tableOverrides`.
 * Every single cell mutation MUST cause the resolver output to diverge from the oracle.
 */
export function runTableOverridesMutationSuite(
  adapter: TableResolverAdapter,
): TableMutationReport {
  const cells = enumerateAll272OracleCells();
  const survivedMutants: { readonly table: OracleTableName; readonly cellKey: string }[] = [];

  for (const cell of cells) {
    const overrides: Partial<RuleTableMap> = {
      [cell.table]: {
        [cell.cellKey]: cell.mutated,
      },
    };
    const actual = adapter.evaluateCell(cell.table, cell.cellKey, overrides);
    if (canonicalStringify(actual) === canonicalStringify(cell.expected)) {
      survivedMutants.push({ table: cell.table, cellKey: cell.cellKey });
    }
  }

  return {
    totalMutants: cells.length,
    killedMutants: cells.length - survivedMutants.length,
    survivedMutants,
  };
}

/**
 * Reference mock evaluator that honors `tableOverrides` for WS-4 self-verification
 * until Wave 3 plugs in WS-3A's live resolver.
 */
export function createOracleMockResolverAdapter(): TableResolverAdapter {
  return {
    evaluateCell(table, cellKey, tableOverrides) {
      const tableOverride = tableOverrides?.[table];
      if (tableOverride !== undefined && cellKey in tableOverride) {
        return tableOverride[cellKey];
      }

      switch (table) {
        case "detection": {
          const [col, dieStr] = cellKey.split(":") as [DetectionColumnKey, string];
          const die = Number.parseInt(dieStr, 10) as 1 | 2 | 3 | 4 | 5 | 6;
          const colIdx = DETECTION_COLUMNS.indexOf(col);
          const evasionSample = [0, 1, 2, 3, 4, 5, 7, 9][colIdx]!;
          const res = evaluateDetectionOracle({ evasion: evasionSample, die, pdbLevel: 1 });
          return res.rawCell;
        }
        case "military_crt": {
          const [col, dieStr] = cellKey.split(":") as [MilitaryCrtColumnKey, string];
          const die = Number.parseInt(dieStr, 10);
          return MILITARY_CRT_ORACLE[col][die - 1]!;
        }
        case "search": {
          const [row, col] = cellKey.split(":") as [HidingValueRowKey, SearchValueColumnKey];
          const cIdx = SEARCH_VALUE_COLUMNS.indexOf(col);
          return SEARCH_TABLE_ORACLE[row][cIdx]!;
        }
        case "operative_crt": {
          const [col, dieStr] = cellKey.split(":") as [OperativeCrtColumnKey, string];
          const die = Number.parseInt(dieStr, 10);
          return OPERATIVE_CRT_ORACLE[col][die - 1]!;
        }
        case "operative_break_off": {
          const [col, lane] = cellKey.split(":") as [OperativeCrtColumnKey, "active" | "inactive"];
          return OPERATIVE_BREAK_OFF_ORACLE[col][lane];
        }
        case "squad": {
          return SQUAD_CHART_ORACLE[cellKey as SquadTierKey];
        }
        case "planet_control": {
          return PLANET_CONTROL_MATRIX_ORACLE[cellKey as PlanetControlStateKey];
        }
      }
    },
  };
}
