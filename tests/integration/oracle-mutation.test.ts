import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
  type RuleTableMap,
  type RulesetConfig,
} from "../../engine/core/config.js";
import type { PdbStatus, PlanetControlState } from "../../engine/core/ids.js";
import {
  DETECTION_COLUMNS,
  lookupBreakOffThresholds,
  lookupDetectionCell,
  lookupMilitaryCrtCell,
  lookupOperativeCrtCell,
  lookupPlanetControlCell,
  lookupSearchCell,
  lookupSquadProfile,
  MILITARY_CRT_COLUMNS,
  OPERATIVE_CRT_COLUMNS,
  type MilitaryPresenceKind as Ws3aMilitaryPresenceKind,
} from "../../engine/rules/tables/index.js";
import {
  enumerateAll272OracleCells,
  runTableOverridesMutationSuite,
  type TableResolverAdapter,
  verifyTableResolverAgainstOracles,
} from "../compliance/oracles/mutation-harness.js";
import type { PlanetControlNote } from "../compliance/oracles/planet-control-oracle.js";

const ORACLE_MILITARY_COLUMNS = [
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

const SEARCH_COLUMN_SAMPLES: Readonly<Record<string, number>> = {
  "1": 1,
  "2-3": 2,
  "4-6": 4,
  "7-9": 7,
  "10-13": 10,
  "14-17": 14,
  "18-22": 18,
  "23+": 23,
};

const HIDING_ROW_SAMPLES: Readonly<Record<string, number>> = {
  "<=1": 1,
  "2-3": 2,
  "4-5": 4,
  "6-7": 6,
  ">=8": 8,
};

const SQUAD_TIER_SAMPLES: Readonly<Record<string, number>> = {
  "1": 1,
  "2": 2,
  "3-4": 3,
  "5-7": 5,
  "8-11": 8,
  "12+": 12,
};

function mapOraclePresenceToWs3a(presence: string): Ws3aMilitaryPresenceKind {
  return presence === "none" ? "zero" : (presence as Ws3aMilitaryPresenceKind);
}

/**
 * Translates oracle-format `tableOverrides` into WS-3A `RuleTableMap` format
 * and evaluates every lookup strictly through WS-3A's real compiled table resolvers.
 */
function createWs3aTableResolverAdapter(): TableResolverAdapter {
  return {
    evaluateCell(table, cellKey, tableOverrides) {
      switch (table) {
        case "detection": {
          const [col, dieStr] = cellKey.split(":") as [string, string];
          const colIndex = (DETECTION_COLUMNS as readonly string[]).indexOf(col);
          assert.ok(colIndex >= 0, `Unknown detection column "${col}"`);
          const die = Number.parseInt(dieStr, 10);

          let ws3aOverrides: Partial<RuleTableMap> | undefined;
          const rawOverrides = tableOverrides?.["detection"];
          if (rawOverrides !== undefined) {
            const translated: Record<string, unknown> = {};
            for (const [k, v] of Object.entries(rawOverrides)) {
              if (v !== null && typeof v === "object") {
                const rec = v as Record<string, unknown>;
                translated[k] = {
                  outcome: rec["code"],
                  specialAttack: Boolean(rec["star"]),
                };
              } else {
                translated[k] = v;
              }
            }
            ws3aOverrides = { detection: translated };
          }

          const cell = lookupDetectionCell(colIndex, die, ws3aOverrides);
          return { code: cell.outcome, star: cell.specialAttack };
        }

        case "military_crt": {
          const [oracleCol, dieStr] = cellKey.split(":") as [string, string];
          const colIndex = (ORACLE_MILITARY_COLUMNS as readonly string[]).indexOf(oracleCol);
          assert.ok(colIndex >= 0, `Unknown military CRT column "${oracleCol}"`);
          const ws3aCol = MILITARY_CRT_COLUMNS[colIndex]!;
          const die = Number.parseInt(dieStr, 10);

          let ws3aOverrides: Partial<RuleTableMap> | undefined;
          const rawOverrides = tableOverrides?.["military_crt"];
          if (rawOverrides !== undefined) {
            const translated: Record<string, unknown> = {};
            for (const [k, v] of Object.entries(rawOverrides)) {
              const [kCol, kDie] = k.split(":");
              const idx = (ORACLE_MILITARY_COLUMNS as readonly string[]).indexOf(kCol ?? "");
              const mappedCol = idx >= 0 ? MILITARY_CRT_COLUMNS[idx]! : kCol;
              translated[`${mappedCol}:${kDie}`] = v;
            }
            ws3aOverrides = { militaryCrt: translated };
          }

          const cell = lookupMilitaryCrtCell(colIndex, die, ws3aOverrides);
          assert.equal(ws3aCol, MILITARY_CRT_COLUMNS[colIndex]);
          return { attackerLoss: cell.attackerLoss, defenderLoss: cell.defenderLoss };
        }

        case "search": {
          const [rowKey, colKey] = cellKey.split(":") as [string, string];
          const hidingValue = HIDING_ROW_SAMPLES[rowKey];
          const searchValue = SEARCH_COLUMN_SAMPLES[colKey];
          assert.ok(hidingValue !== undefined, `Unknown hiding row "${rowKey}"`);
          assert.ok(searchValue !== undefined, `Unknown search column "${colKey}"`);

          let ws3aOverrides: Partial<RuleTableMap> | undefined;
          const rawOverrides = tableOverrides?.["search"];
          if (rawOverrides !== undefined) {
            const translated: Record<string, unknown> = {};
            for (const [k, v] of Object.entries(rawOverrides)) {
              translated[k] = v === null ? "-" : v;
            }
            ws3aOverrides = { search: translated };
          }

          const cell = lookupSearchCell(searchValue, hidingValue, ws3aOverrides);
          if (cell.kind === "impossible") return null;
          if (cell.kind === "auto_found") return "Found";
          return cell.threshold;
        }

        case "operative_crt": {
          const [col, dieStr] = cellKey.split(":") as [string, string];
          const colIndex = (OPERATIVE_CRT_COLUMNS as readonly string[]).indexOf(col);
          assert.ok(colIndex >= 0, `Unknown operative CRT column "${col}"`);
          const die = Number.parseInt(dieStr, 10);

          let ws3aOverrides: Partial<RuleTableMap> | undefined;
          const rawOverrides = tableOverrides?.["operative_crt"];
          if (rawOverrides !== undefined) {
            const translated: Record<string, unknown> = {};
            for (const [k, v] of Object.entries(rawOverrides)) {
              if (v !== null && typeof v === "object") {
                const rec = v as Record<string, unknown>;
                const a = `${String(rec["attackerWounds"])}${rec["attackerStar"] ? "*" : ""}`;
                const d = `${String(rec["defenderWounds"])}${rec["defenderStar"] ? "*" : ""}`;
                translated[k] = `${a}/${d}`;
              } else {
                translated[k] = v;
              }
            }
            ws3aOverrides = { operativeCrt: translated };
          }

          const cell = lookupOperativeCrtCell(colIndex, die, ws3aOverrides);
          return {
            attackerWounds: cell.attackerWounds,
            defenderWounds: cell.defenderWounds,
            attackerStar: cell.attackerCapture,
            defenderStar: cell.defenderCapture,
          };
        }

        case "operative_break_off": {
          const [col, lane] = cellKey.split(":") as [string, "active" | "inactive"];
          const colIndex = (OPERATIVE_CRT_COLUMNS as readonly string[]).indexOf(col);
          assert.ok(colIndex >= 0, `Unknown break-off column "${col}"`);

          let ws3aOverrides: Partial<RuleTableMap> | undefined;
          const rawOverrides = tableOverrides?.["operative_break_off"];
          if (rawOverrides !== undefined) {
            const translated: Record<string, unknown> = {};
            for (const [k, v] of Object.entries(rawOverrides)) {
              const [kCol, kLane] = k.split(":");
              translated[`${kLane}:${kCol}`] = v;
            }
            ws3aOverrides = { operativeBreakOff: translated };
          }

          const res = lookupBreakOffThresholds(colIndex, ws3aOverrides);
          return lane === "active" ? res.active : res.inactive;
        }

        case "squad": {
          const sampleStrength = SQUAD_TIER_SAMPLES[cellKey];
          assert.ok(sampleStrength !== undefined, `Unknown squad tier "${cellKey}"`);
          const ws3aOverrides: Partial<RuleTableMap> | undefined =
            tableOverrides?.["squad"] !== undefined
              ? { squad: tableOverrides["squad"] }
              : undefined;
          const profile = lookupSquadProfile(sampleStrength, false, ws3aOverrides);
          return { combat: profile.combat, endurance: profile.endurance };
        }

        case "planet_control": {
          const [state, status, oraclePresence] = cellKey.split(":") as [
            PlanetControlState,
            PdbStatus,
            string,
          ];
          const presence = mapOraclePresenceToWs3a(oraclePresence);

          let config: RulesetConfig = DEFAULT_STAR_SYSTEM_RULESET_CONFIG;
          const rawOverrides = tableOverrides?.["planet_control"];
          if (rawOverrides !== undefined) {
            const translated: Record<string, unknown> = {};
            for (const [k, v] of Object.entries(rawOverrides)) {
              const [kState, kStatus, kPres] = k.split(":");
              const mappedKey = `${kState}:${kStatus}:${mapOraclePresenceToWs3a(kPres ?? "")}`;
              if (v !== null && typeof v === "object") {
                const rec = v as Record<string, unknown>;
                const note = rec["note"] as PlanetControlNote;
                translated[mappedKey] = {
                  actualController: rec["actualController"],
                  note1InterphaseToInsurgent: note === "note_1",
                  note2InsurgentOddRepair: note === "note_2",
                  note3InstantHegemonyControl: note === "note_3",
                };
              } else {
                translated[mappedKey] = v;
              }
            }
            config = {
              ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
              tableOverrides: { planetControl: translated },
            };
          }

          const cell = lookupPlanetControlCell(state, status, presence, config);
          const note: PlanetControlNote = cell.note1InterphaseToInsurgent
            ? "note_1"
            : cell.note2InsurgentOddRepair
              ? "note_2"
              : cell.note3InstantHegemonyControl
                ? "note_3"
                : null;
          return { actualController: cell.actualController, note };
        }
      }
    },
  };
}

test("Gate I: WS-3A compiled table resolvers match all 272 independent WS-4 oracle cells 100%", () => {
  const allCells = enumerateAll272OracleCells();
  assert.equal(allCells.length, 272);

  const adapter = createWs3aTableResolverAdapter();
  const report = verifyTableResolverAgainstOracles(adapter);

  assert.deepEqual(
    report.mismatches,
    [],
    `Found ${report.mismatches.length} cell mismatch(es): ${JSON.stringify(report.mismatches.slice(0, 5))}`,
  );
  assert.equal(report.totalCells, 272);
  assert.equal(report.matchedCells, 272);
});

test("Gate I: tableOverrides 1-cell mutation suite kills all 272/272 mutants on real WS-3A resolvers", () => {
  const adapter = createWs3aTableResolverAdapter();
  const mutation = runTableOverridesMutationSuite(adapter);

  assert.deepEqual(
    mutation.survivedMutants,
    [],
    `Survived mutants: ${JSON.stringify(mutation.survivedMutants.slice(0, 5))}`,
  );
  assert.equal(mutation.totalMutants, 272);
  assert.equal(mutation.killedMutants, 272);
});
