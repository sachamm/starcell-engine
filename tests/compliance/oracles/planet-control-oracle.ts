import type { ActualController, PdbStatus, PlanetControlState } from "../../../engine/core/ids.js";

export type MilitaryPresenceKind = "hegemony_only" | "both" | "insurgent_only" | "none";

export type PlanetControlNote = "note_1" | "note_2" | "note_3" | null;

export interface PlanetControlCell {
  readonly actualController: ActualController;
  readonly note: PlanetControlNote;
}

export const PLANET_CONTROL_STATES: readonly PlanetControlState[] = [
  "hegemony_controlled",
  "rebellion",
  "insurgent_controlled",
  "rebellion_stopped",
] as const;

export const PDB_STATUSES: readonly PdbStatus[] = ["up", "down"] as const;

export const MILITARY_PRESENCE_KINDS: readonly MilitaryPresenceKind[] = [
  "hegemony_only",
  "both",
  "insurgent_only",
  "none",
] as const;

export type PlanetControlStateKey = `${PlanetControlState}:${PdbStatus}:${MilitaryPresenceKind}`;

function p(actualController: ActualController, note: PlanetControlNote = null): PlanetControlCell {
  return { actualController, note };
}

/**
 * Independent 32-state Planet Control Matrix oracle (4 control states x 2 PDB statuses x 4 military presences).
 * - note_1 (ERR-06): Transitions to `insurgent_controlled` at Interphase.
 * - note_2: Insurgent may flip `down` base `up` on odd turns despite `actualController === "neither"`.
 * - note_3: Transitions immediately to `hegemony_controlled` when only Hegemony military is present.
 */
export const PLANET_CONTROL_MATRIX_ORACLE: Readonly<Record<PlanetControlStateKey, PlanetControlCell>> = {
  "hegemony_controlled:up:hegemony_only": p("hegemony"),
  "hegemony_controlled:up:both": p("hegemony"),
  "hegemony_controlled:up:insurgent_only": p("hegemony"),
  "hegemony_controlled:up:none": p("hegemony"),
  "hegemony_controlled:down:hegemony_only": p("hegemony"),
  "hegemony_controlled:down:both": p("hegemony"),
  "hegemony_controlled:down:insurgent_only": p("neither"),
  "hegemony_controlled:down:none": p("hegemony"),

  "rebellion:up:hegemony_only": p("neither"),
  "rebellion:up:both": p("neither"),
  "rebellion:up:insurgent_only": p("neither", "note_1"),
  "rebellion:up:none": p("neither", "note_1"),
  "rebellion:down:hegemony_only": p("neither"),
  "rebellion:down:both": p("neither"),
  "rebellion:down:insurgent_only": p("neither", "note_2"),
  "rebellion:down:none": p("neither", "note_2"),

  "insurgent_controlled:up:hegemony_only": p("insurgent"),
  "insurgent_controlled:up:both": p("insurgent"),
  "insurgent_controlled:up:insurgent_only": p("insurgent"),
  "insurgent_controlled:up:none": p("insurgent"),
  "insurgent_controlled:down:hegemony_only": p("neither"),
  "insurgent_controlled:down:both": p("insurgent"),
  "insurgent_controlled:down:insurgent_only": p("insurgent"),
  "insurgent_controlled:down:none": p("insurgent"),

  "rebellion_stopped:up:hegemony_only": p("hegemony", "note_3"),
  "rebellion_stopped:up:both": p("neither"),
  "rebellion_stopped:up:insurgent_only": p("neither"),
  "rebellion_stopped:up:none": p("neither"),
  "rebellion_stopped:down:hegemony_only": p("hegemony", "note_3"),
  "rebellion_stopped:down:both": p("neither"),
  "rebellion_stopped:down:insurgent_only": p("neither"),
  "rebellion_stopped:down:none": p("neither"),
};

export function makePlanetControlKey(
  controlState: PlanetControlState,
  pdbStatus: PdbStatus,
  presence: MilitaryPresenceKind,
): PlanetControlStateKey {
  return `${controlState}:${pdbStatus}:${presence}`;
}

export function evaluatePlanetControlOracle(
  controlState: PlanetControlState,
  pdbStatus: PdbStatus,
  presence: MilitaryPresenceKind,
  overrides?: Readonly<Record<string, PlanetControlCell>>,
): PlanetControlCell {
  const key = makePlanetControlKey(controlState, pdbStatus, presence);
  return overrides?.[key] ?? PLANET_CONTROL_MATRIX_ORACLE[key];
}
