import type { RuleTableMap, RulesetConfig } from "./config.js";
import type { ActualController, PdbStatus, PlanetControlState } from "./ids.js";

export type MilitaryPresenceKind =
  | "hegemony_only"
  | "both"
  | "insurgent_only"
  | "zero";

export type MilitaryPresenceCategory = MilitaryPresenceKind;

export interface PlanetControlCell {
  readonly actualController: ActualController;
  readonly note1InterphaseToInsurgent: boolean;
  readonly note2InsurgentOddRepair: boolean;
  readonly note3InstantHegemonyControl: boolean;
}

export function classifyMilitaryPresence(
  hasHegemonyMilitary: boolean,
  hasInsurgentMilitary: boolean,
): MilitaryPresenceKind {
  if (hasHegemonyMilitary && hasInsurgentMilitary) return "both";
  if (hasHegemonyMilitary) return "hegemony_only";
  if (hasInsurgentMilitary) return "insurgent_only";
  return "zero";
}

function cell(
  actualController: ActualController,
  flags?: {
    readonly note1?: boolean;
    readonly note2?: boolean;
    readonly note3?: boolean;
  },
): PlanetControlCell {
  return Object.freeze({
    actualController,
    note1InterphaseToInsurgent: flags?.note1 ?? false,
    note2InsurgentOddRepair: flags?.note2 ?? false,
    note3InstantHegemonyControl: flags?.note3 ?? false,
  });
}

/**
 * Official 32-state Planet Control Matrix (controlState x pdbStatus x militaryPresence),
 * including Notes 1–3 and ERR-06.
 */
export const DEFAULT_PLANET_CONTROL_MATRIX: Readonly<
  Record<
    PlanetControlState,
    Readonly<Record<PdbStatus, Readonly<Record<MilitaryPresenceKind, PlanetControlCell>>>>
  >
> = Object.freeze({
  hegemony_controlled: Object.freeze({
    up: Object.freeze({
      hegemony_only: cell("hegemony"),
      both: cell("hegemony"),
      insurgent_only: cell("hegemony"),
      zero: cell("hegemony"),
    }),
    down: Object.freeze({
      hegemony_only: cell("hegemony"),
      both: cell("hegemony"),
      insurgent_only: cell("neither"),
      zero: cell("hegemony"),
    }),
  }),
  rebellion: Object.freeze({
    up: Object.freeze({
      hegemony_only: cell("neither"),
      both: cell("neither"),
      insurgent_only: cell("neither", { note1: true }),
      zero: cell("neither", { note1: true }),
    }),
    down: Object.freeze({
      hegemony_only: cell("neither"),
      both: cell("neither"),
      insurgent_only: cell("neither", { note2: true }),
      zero: cell("neither", { note2: true }),
    }),
  }),
  insurgent_controlled: Object.freeze({
    up: Object.freeze({
      hegemony_only: cell("insurgent"),
      both: cell("insurgent"),
      insurgent_only: cell("insurgent"),
      zero: cell("insurgent"),
    }),
    down: Object.freeze({
      hegemony_only: cell("neither"),
      both: cell("insurgent"),
      insurgent_only: cell("insurgent"),
      zero: cell("insurgent"),
    }),
  }),
  rebellion_stopped: Object.freeze({
    up: Object.freeze({
      hegemony_only: cell("hegemony", { note3: true }),
      both: cell("neither"),
      insurgent_only: cell("neither"),
      zero: cell("neither"),
    }),
    down: Object.freeze({
      hegemony_only: cell("hegemony", { note3: true }),
      both: cell("neither"),
      insurgent_only: cell("neither"),
      zero: cell("neither"),
    }),
  }),
});

/**
 * Single shared pure Planet Control Matrix evaluator supporting `tableOverrides["planetControl"]`
 * and `variantFlags.rebellionControlIgnoresPdb`.
 */
export function lookupPlanetControlCell(
  controlState: PlanetControlState,
  pdbStatus: PdbStatus,
  presence: MilitaryPresenceKind,
  config?: Pick<RulesetConfig, "variantFlags" | "tableOverrides">,
): PlanetControlCell {
  const resolved = resolveControlCell(controlState, pdbStatus, presence, config);
  if (controlState === "rebellion" &&
      (config?.variantFlags.alternateControlConversion ?? config?.variantFlags.rebellionControlIgnoresPdb)) {
    return Object.freeze({ ...resolved, note1InterphaseToInsurgent: presence === "insurgent_only" });
  }
  return resolved;
}

function resolveControlCell(
  controlState: PlanetControlState,
  pdbStatus: PdbStatus,
  presence: MilitaryPresenceKind,
  config?: Pick<RulesetConfig, "variantFlags" | "tableOverrides">,
): PlanetControlCell {
  const tableOverrides: Partial<RuleTableMap> | undefined = config?.tableOverrides;
  const overrides = tableOverrides?.["planetControl"];
  const key = `${controlState}:${pdbStatus}:${presence}`;
  if (overrides !== undefined && overrides[key] !== undefined) {
    const raw = overrides[key];
    if (raw === "hegemony" || raw === "insurgent" || raw === "neither") {
      const base = DEFAULT_PLANET_CONTROL_MATRIX[controlState][pdbStatus][presence];
      return Object.freeze({ ...base, actualController: raw });
    }
    if (raw !== null && typeof raw === "object") {
      const rec = raw as Record<string, unknown>;
      const base = DEFAULT_PLANET_CONTROL_MATRIX[controlState][pdbStatus][presence];
      return Object.freeze({
        actualController:
          rec["actualController"] === "hegemony" ||
          rec["actualController"] === "insurgent" ||
          rec["actualController"] === "neither"
            ? rec["actualController"]
            : base.actualController,
        note1InterphaseToInsurgent:
          typeof rec["note1InterphaseToInsurgent"] === "boolean"
            ? rec["note1InterphaseToInsurgent"]
            : base.note1InterphaseToInsurgent,
        note2InsurgentOddRepair:
          typeof rec["note2InsurgentOddRepair"] === "boolean"
            ? rec["note2InsurgentOddRepair"]
            : base.note2InsurgentOddRepair,
        note3InstantHegemonyControl:
          typeof rec["note3InstantHegemonyControl"] === "boolean"
            ? rec["note3InstantHegemonyControl"]
            : base.note3InstantHegemonyControl,
      });
    }
  }

  return DEFAULT_PLANET_CONTROL_MATRIX[controlState][pdbStatus][presence];
}

/**
 * Pure Planet Control actualController evaluator delegating to `lookupPlanetControlCell`.
 */
export function evaluatePlanetActualController(
  controlState: PlanetControlState,
  pdbStatus: PdbStatus,
  hasHegemony: boolean,
  hasInsurgent: boolean,
  config?: RulesetConfig,
): ActualController {
  const presence = classifyMilitaryPresence(hasHegemony, hasInsurgent);
  return lookupPlanetControlCell(controlState, pdbStatus, presence, config).actualController;
}
