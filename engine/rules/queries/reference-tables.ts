/**
 * Pure read-only reference tables derived strictly from `engine/rules/queries/tables.ts`.
 * Safe for `engine/ui/**` import (zero host/core-state/Node/internal-rules imports).
 */

import type { RuleTableMap, RulesTier } from "../../core/config.js";
import {
  DETECTION_COLUMN_LABELS,
  DETECTION_TABLE,
  HIDING_VALUE_LABELS,
  lookupSearchTable,
  MILITARY_COLUMN_LABELS,
  OPC_BREAK_ACTIVE,
  OPC_BREAK_INACTIVE,
  OPC_COLUMN_LABELS,
  OPERATIVE_CRT,
  SEARCH_TABLE,
  SEARCH_VALUE_LABELS,
} from "./tables.js";
import { lookupMilitaryCrtCell, MILITARY_CRT_COLUMNS } from "./tables/military-crt.js";

export interface ReferenceTableSection {
  readonly id: string;
  readonly title: string;
  readonly subtitle: string;
  readonly columns: readonly string[];
  readonly rows: readonly {
    readonly rowLabel: string;
    readonly cells: readonly string[];
  }[];
  readonly notes: readonly string[];
}

function formatSearchCell(cell: (typeof SEARCH_TABLE)[number][number]): string {
  if (cell === null) return "—";
  if (cell === "found") return "Auto";
  return `≤${cell}`;
}

function formatOpcCell(cell: (typeof OPERATIVE_CRT)[number][number]): string {
  const left = `${cell.leftWounds}${cell.leftCapture ? "*" : ""}`;
  const right = `${cell.rightWounds}${cell.rightCapture ? "*" : ""}`;
  return `${left} / ${right}`;
}

const SEARCH_REP_VALUES = [1, 2, 4, 7, 10, 14, 18, 23] as const;
const HIDING_REP_VALUES = [1, 2, 4, 6, 8] as const;

/**
 * Returns the complete authoritative reference tables for the in-game Codex,
 * routing Military CRT cells through `lookupMilitaryCrtCell(..., profile)` and
 * Search cells through `lookupSearchTable(..., tableOverrides)`.
 */
export function getReferenceTables(
  tier: RulesTier = "star_system",
  tableOverrides?: Partial<RuleTableMap>,
): readonly ReferenceTableSection[] {
  const isProvince = tier === "province";
  const crtProfile = isProvince ? "province_strict" : "legacy";
  const militaryRows = [1, 2, 3, 4, 5, 6].map((die) => ({
    rowLabel: `Roll ${die}`,
    cells: MILITARY_CRT_COLUMNS.map((_colKey, colIdx) => {
      const cell = lookupMilitaryCrtCell(colIdx, die, tableOverrides, crtProfile);
      return `${cell.attackerLoss} / ${cell.defenderLoss}`;
    }),
  }));
  const searchRows = HIDING_REP_VALUES.map((hidingVal, rowIdx) => ({
    rowLabel: `Hiding ${HIDING_VALUE_LABELS[rowIdx] ?? ""}`,
    cells: SEARCH_REP_VALUES.map((searchVal) =>
      formatSearchCell(lookupSearchTable(searchVal, hidingVal, tableOverrides).cell),
    ),
  }));

  return [
    {
      id: "detection",
      title: "Detection & Defense-Base Table",
      subtitle: "Cross-reference Effective Evasion column against 1d6 roll.",
      columns: [...DETECTION_COLUMN_LABELS],
      rows: DETECTION_TABLE.map((row, idx) => ({
        rowLabel: `Roll ${idx + 1}`,
        cells: [...row],
      })),
      notes: [
        "U = Undetected (slip past safely). D = Detected. Dd = Detected & Damaged (2nd hit destroys transport). E = Eliminated.",
        "Effective Level 0 Defense Bases downgrade Dd and E outcomes to ordinary D.",
        "Evasion = min(Maneuver, Pilot Nav + 1) + min(Pilot Nav, Maneuver + 1). Level 2 shifts column left (-2); Level 1 applies no shift (0); Level 0 downgrades Dd/E to D (no fire).",
        "On Evasion 1 / Roll 1, the special marker allows an operative reaction per Errata.",
      ],
    },
    {
      id: "search",
      title: "Search & Hiding Table",
      subtitle: "Target found when 1d6 rolls less than or equal to the listed value.",
      columns: [...SEARCH_VALUE_LABELS],
      rows: searchRows,
      notes: [
        "Only detected opposing operatives who are NOT stacked with friendly military units can be targeted by operative search.",
        "All-in military search commits and reveals ALL friendly military units in the environ.",
        "Character searchers automatically become detected after searching, even on failure.",
        "Companions do not increase hiding operative count (only count as ship passengers).",
      ],
    },
    {
      id: "military",
      title: "Military Combat Results Table",
      subtitle: "Attacker SP loss / Defender SP loss (odds round in defender's favor before leader shifts).",
      columns: [...MILITARY_COLUMN_LABELS],
      rows: militaryRows,
      notes: [
        "Losses are fulfilled using WHOLE units maximizing fulfilled SP WITHOUT exceeding the budget.",
        "Example: two 3-SP units taking 2 SP loss remain completely intact.",
        "Destroying all defending military triggers an immediate enemy Squad Attack against unaccompanied characters.",
      ],
    },
    {
      id: "operative_combat",
      title: "Operative Combat Results Table",
      subtitle: "Attacker wounds / Defender wounds (* marks capture eligibility on that side's roll).",
      columns: [...OPC_COLUMN_LABELS],
      rows: [
        ...OPERATIVE_CRT.map((row, idx) => ({
          rowLabel: `Roll ${idx + 1}`,
          cells: row.map(formatOpcCell),
        })),
        {
          rowLabel: "Break Active",
          cells: OPC_BREAK_ACTIVE.map((v) => `≤${v}`),
        },
        {
          rowLabel: "Break Inactive",
          cells: OPC_BREAK_INACTIVE.map((v) => `≤${v}`),
        },
      ],
      notes: [
        "Personal shields & wound reduction apply BEFORE Firefight 2× doubling (e.g., Table 3 − 1 shield = 2 × 2 = 4).",
        "Capture objective shifts column 2 steps left before rolling.",
        "Wounds reduce operative combat rating (minimum 0 before possession bonuses); reaching Endurance eliminates the operative.",
      ],
    },
    {
      id: "planet_control",
      title: "Planet Control Lifecycle Matrix",
      subtitle: "Decoupled 5-dimension state governing base control, loyalty locks, and repairs.",
      columns: ["Military Presence", "PDB Posture", "Controller", "Rule Notes"],
      rows: [
        {
          rowLabel: "Hegemony Controlled",
          cells: ["HEG / Both / None", "Up or Down", "Hegemony", "Loyalty active; Hegemony may use PDB."],
        },
        {
          rowLabel: "Hegemony Controlled",
          cells: ["INS Only", "Up / Down", "HEG (Up) / None (Down)", "Down leaves base contested until restored."],
        },
        {
          rowLabel: "In Rebellion",
          cells: ["HEG / Both", "Up or Down", "Neither", "Loyalty LOCKED; Stop Rebellion (2 R) available."],
        },
        {
          rowLabel: "In Rebellion",
          cells: [
            "INS Only / None",
            "Down",
            "Neither",
            isProvince
              ? "Insurgent may restore or upgrade PDB with Force Points during Reinforcements & FP."
              : "Insurgent may restore PDB on Odd Game Turns.",
          ],
        },
        {
          rowLabel: "In Rebellion",
          cells: ["INS Only / None", "Up", "Neither → Insurgent", "Converts to Insurgent Controlled at Interphase."],
        },
        {
          rowLabel: "Insurgent Controlled",
          cells: ["INS / Both / None", "Up or Down", "Insurgent", "Loyalty LOCKED; Stop Rebellion (2 R) still legal."],
        },
        {
          rowLabel: "Rebellion Stopped",
          cells: ["INS / Both / None", "Up or Down", "Neither", "Loyalty active at Unrest (-2); no free militia on re-uprising."],
        },
        {
          rowLabel: "Rebellion Stopped",
          cells: ["HEG Only", "Up or Down", "Hegemony (Instant)", "Immediately converts back to Hegemony Controlled."],
        },
      ],
      notes: [
        "Characters alone never grant planetary control.",
        isProvince
          ? "On Province, Defense Base restoration and upgrades are purchased with Force Points during Reinforcements & FP (no odd/even free repair parity)."
          : "PDB repairs follow faction parity: Insurgent on Odd turns, Hegemony on Even turns.",
      ],
    },
  ];
}

/**
 * Returns the complete authoritative Star System reference tables for the in-game Codex.
 */
export function getStarSystemReferenceTables(
  tableOverrides?: Partial<RuleTableMap>,
): readonly ReferenceTableSection[] {
  return getReferenceTables("star_system", tableOverrides);
}
