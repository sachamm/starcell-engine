import assert from "node:assert/strict";
import test, { after } from "node:test";
import type { PdbLevel } from "../../../engine/core/ids.js";
import {
  buildDetectionProfile,
  DETECTION_COLUMNS,
  lookupDetectionCell,
  orbitalDetectionModifiers,
  resolveDetectionRoll,
  type DetectionOutcomeCode,
  type ScannerMode,
} from "../../../engine/rules/queries/tables/detection.js";
import { createOracleEvidenceCollector } from "./oracle-evidence-recorder.js";

const SUITE_ID = "province-detection-oracle.test.ts";
const collector = createOracleEvidenceCollector(SUITE_ID);

after(() => {
  collector.flush();
});

function runCase(caseId: string, fn: () => void): void {
  try {
    fn();
    collector.recordPass(caseId);
  } catch (error) {
    collector.recordFail(caseId, error instanceof Error ? error.message : String(error));
    throw error;
  }
}

function pad3(n: number): string {
  return String(n).padStart(3, "0");
}

/**
 * Independently authored 48-cell Detection Table (8 columns x 6 die faces).
 * Columns: 0, 1, 2, 3, 4, 5-6, 7-8, 9+.
 * Includes ERR-01/ERR-02 corrected "*" at (Evasion 1, Die 1) => "D*".
 */
const INDEPENDENT_BASE_GRID: readonly (readonly string[])[] = [
  ["Dd", "D*", "U", "U", "U", "U", "U", "U"],
  ["Dd", "D*", "D*", "D", "U", "U", "U", "U"],
  ["Dd", "Dd", "D*", "D*", "D", "U", "U", "U"],
  ["E*", "Dd", "Dd", "D*", "D*", "D", "U", "U"],
  ["E*", "Dd", "Dd", "Dd", "D*", "D*", "D", "U"],
  ["E*", "E*", "E*", "Dd", "Dd", "D*", "D*", "D"],
];

interface IndependentRowSpec {
  readonly rowId: string;
  readonly levels: readonly PdbLevel[];
  readonly up: boolean;
  readonly scanner: boolean;
  readonly expected: (
    mode: ScannerMode,
    strength: number,
  ) => {
    readonly eligible: boolean;
    readonly minimumStrength: number;
    readonly effectiveLevel: PdbLevel;
    readonly shift: number;
    readonly downgradesDdAndE: boolean;
  };
}

/**
 * Independently authored 10-row orbital detection posture/scanner matrix (DET-ROW-01..10).
 */
const INDEPENDENT_ORBITAL_ROWS: readonly IndependentRowSpec[] = [
  {
    rowId: "DET-ROW-01",
    levels: [2],
    up: true,
    scanner: false,
    expected: (_mode, s) => ({
      eligible: true,
      minimumStrength: 0,
      effectiveLevel: 2,
      shift: -2 - Math.floor(s / 3),
      downgradesDdAndE: false,
    }),
  },
  {
    rowId: "DET-ROW-02",
    levels: [2],
    up: true,
    scanner: true,
    expected: (_mode, s) => ({
      eligible: true,
      minimumStrength: 0,
      effectiveLevel: 1,
      shift: 0 - Math.floor(s / 3),
      downgradesDdAndE: false,
    }),
  },
  {
    rowId: "DET-ROW-03",
    levels: [1],
    up: true,
    scanner: false,
    expected: (_mode, s) => ({
      eligible: true,
      minimumStrength: 0,
      effectiveLevel: 1,
      shift: 0 - Math.floor(s / 3),
      downgradesDdAndE: false,
    }),
  },
  {
    rowId: "DET-ROW-04",
    levels: [1],
    up: true,
    scanner: true,
    expected: (_mode, s) => ({
      eligible: true,
      minimumStrength: 0,
      effectiveLevel: 0,
      shift: 0 - Math.floor(s / 3),
      downgradesDdAndE: true,
    }),
  },
  {
    rowId: "DET-ROW-05",
    levels: [0],
    up: true,
    scanner: false,
    expected: (_mode, s) => ({
      eligible: true,
      minimumStrength: 0,
      effectiveLevel: 0,
      shift: 0 - Math.floor(s / 3),
      downgradesDdAndE: true,
    }),
  },
  {
    rowId: "DET-ROW-06",
    levels: [0],
    up: true,
    scanner: true,
    expected: (mode, s) =>
      mode === "faq_down"
        ? {
            eligible: s >= 5,
            minimumStrength: 5,
            effectiveLevel: 0,
            shift: 0 - Math.floor(Math.max(0, s - 5) / 3),
            downgradesDdAndE: true,
          }
        : {
            eligible: true,
            minimumStrength: 0,
            effectiveLevel: 0,
            shift: 2 - Math.floor(s / 3),
            downgradesDdAndE: true,
          },
  },
  {
    rowId: "DET-ROW-07",
    levels: [0],
    up: false,
    scanner: false,
    expected: (_mode, s) => ({
      eligible: s >= 5,
      minimumStrength: 5,
      effectiveLevel: 0,
      shift: 0 - Math.floor(Math.max(0, s - 5) / 3),
      downgradesDdAndE: true,
    }),
  },
  {
    rowId: "DET-ROW-08",
    levels: [0],
    up: false,
    scanner: true,
    expected: (mode, s) =>
      mode === "faq_down"
        ? {
            eligible: s >= 10,
            minimumStrength: 10,
            effectiveLevel: 0,
            shift: 0 - Math.floor(Math.max(0, s - 10) / 3),
            downgradesDdAndE: true,
          }
        : {
            eligible: s >= 5,
            minimumStrength: 5,
            effectiveLevel: 0,
            shift: 2 - Math.floor(Math.max(0, s - 5) / 3),
            downgradesDdAndE: true,
          },
  },
  {
    rowId: "DET-ROW-09",
    levels: [1, 2],
    up: false,
    scanner: false,
    expected: (_mode, s) => ({
      eligible: s >= 5,
      minimumStrength: 5,
      effectiveLevel: 0,
      shift: 0 - Math.floor(Math.max(0, s - 5) / 3),
      downgradesDdAndE: true,
    }),
  },
  {
    rowId: "DET-ROW-10",
    levels: [1, 2],
    up: false,
    scanner: true,
    expected: (mode, s) =>
      mode === "faq_down"
        ? {
            eligible: s >= 5,
            minimumStrength: 5,
            effectiveLevel: 0,
            shift: 0 - Math.floor(Math.max(0, s - 5) / 3),
            downgradesDdAndE: true,
          }
        : {
            eligible: s >= 5,
            minimumStrength: 5,
            effectiveLevel: 0,
            shift: 2 - Math.floor(Math.max(0, s - 5) / 3),
            downgradesDdAndE: true,
          },
  },
];

const ORBITAL_STRENGTH_BOUNDARIES = [0, 2, 3, 4, 5, 7, 8, 10, 11, 12, 13] as const;
const SCANNER_MODES: readonly ScannerMode[] = ["faq_down", "shift_right_2"];

test("T2-ORC-DET-001..048: all 48 base Detection Table cells match independent oracle", () => {
  let index = 1;
  for (let colIdx = 0; colIdx < DETECTION_COLUMNS.length; colIdx += 1) {
    for (let die = 1; die <= 6; die += 1) {
      const caseId = `T2-ORC-DET-${pad3(index++)}`;
      runCase(caseId, () => {
        const token = INDEPENDENT_BASE_GRID[die - 1]![colIdx]!;
        const expectedStar = token.endsWith("*");
        const expectedOutcome = (expectedStar ? token.slice(0, -1) : token) as DetectionOutcomeCode;

        const actual = lookupDetectionCell(colIdx, die);
        assert.equal(actual.outcome, expectedOutcome);
        assert.equal(actual.specialAttack, expectedStar);
      });
    }
  }
});

test("T2-ORC-DET-049..268: 11 orbital strengths x 10 physical rows (DET-ROW-01..10) x 2 policy modes", () => {
  let index = 49;
  for (const row of INDEPENDENT_ORBITAL_ROWS) {
    for (const mode of SCANNER_MODES) {
      for (const strength of ORBITAL_STRENGTH_BOUNDARIES) {
        const caseId = `T2-ORC-DET-${pad3(index++)}`;
        runCase(caseId, () => {
          const expected = row.expected(mode, strength);

          for (const level of row.levels) {
            const actual = orbitalDetectionModifiers(level, row.up, row.scanner, mode, strength);
            assert.equal(actual.eligible, expected.eligible, `${row.rowId} L${level} ${mode} S=${strength} eligible`);
            assert.equal(
              actual.minimumStrength,
              expected.minimumStrength,
              `${row.rowId} L${level} ${mode} S=${strength} minimumStrength`,
            );
            assert.equal(
              actual.effectiveLevel,
              expected.effectiveLevel,
              `${row.rowId} L${level} ${mode} S=${strength} effectiveLevel`,
            );
            assert.equal(actual.shift, expected.shift, `${row.rowId} L${level} ${mode} S=${strength} shift`);

            // Verify level0Downgrade parity via resolveDetectionRoll on (col 0, die 6) where raw cell is "E*".
            const profile = buildDetectionProfile(
              {
                maneuver: 0,
                pilotNavigation: 1,
                baseLevel: actual.effectiveLevel,
                alreadyDetected: false,
                extraColumnShift: -2,
              },
              mode,
            );
            const resolved = resolveDetectionRoll(profile, 6);
            assert.equal(resolved.rawCell?.outcome, "E");
            assert.equal(resolved.outcome, expected.downgradesDdAndE ? "D" : "E");
          }
        });
      }
    }
  }
});
