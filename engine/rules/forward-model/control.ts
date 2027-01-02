import type { PdbStatus, PlanetControlState, PlanetId } from "../../core/ids.js";
import { classifyMilitaryPresence, lookupPlanetControlCell } from "../../core/planet-control.js";
import type { RulesState } from "./types.js";

export function normalizePlanetControlState(raw: string): PlanetControlState {
  if (raw === "hegemony_controlled" || raw === "hegemony_state") return "hegemony_controlled";
  if (raw === "rebellion" || raw === "in_rebellion") return "rebellion";
  if (raw === "insurgent_controlled" || raw === "insurgent_state") return "insurgent_controlled";
  return "rebellion_stopped";
}

export function canRepairBase(turn: number, role: "insurgent" | "hegemony",
  planet: { controlState: string; pdbStatus: string }, hasHeg: boolean, hasIns: boolean,
  config: Pick<RulesState, "variantFlags" | "tableOverrides"> & Partial<Pick<RulesState, "tier">>): boolean {
  if (config.tier === "province") return false;
  if (planet.pdbStatus !== "down" || planet.controlState === "destroyed") return false;
  const control = normalizePlanetControlState(planet.controlState);
  const cell = lookupPlanetControlCell(control, "down", classifyMilitaryPresence(hasHeg, hasIns), config);
  return role === "insurgent"
    ? turn % 2 === 1 && (control === "insurgent_controlled" || cell.note2InsurgentOddRepair)
    : turn % 2 === 0 && cell.actualController === "hegemony";
}

function normalizePdbStatus(raw: string): PdbStatus {
  return raw === "down" ? "down" : "up";
}

/**
 * Recomputes `actualController` (plus Note 3 instant conversion and optional Note 1
 * interphase conversion) on `planetIds` via the authoritative Planet Control Matrix.
 * Pure copy-on-write: returns `state.planets` untouched if no planet changed.
 */
export function recomputePlanetsControl(
  config: Pick<RulesState, "variantFlags" | "tableOverrides">,
  planets: RulesState["planets"],
  environs: RulesState["environs"],
  units: RulesState["units"],
  planetIds: readonly PlanetId[],
  applyInterphaseNote1 = false,
): RulesState["planets"] {
  let nextPlanets: Record<PlanetId, RulesState["planets"][PlanetId]> | null = null;
  const seen = new Set<PlanetId>();

  for (const pid of planetIds) {
    if (seen.has(pid)) continue;
    seen.add(pid);
    const planet = planets[pid];
    if (planet === undefined || planet.controlState === "destroyed") continue;

    let hasHeg = false;
    let hasIns = false;
    for (const eid of planet.environIds) {
      const env = environs[eid];
      if (env === undefined) continue;
      for (const uid of env.unitIds) {
        const u = units[uid];
        if (u === undefined) continue;
        if (u.role === "hegemony") hasHeg = true;
        else hasIns = true;
        if (hasHeg && hasIns) break;
      }
      if (hasHeg && hasIns) break;
    }

    const normState = normalizePlanetControlState(planet.controlState);
    const normPdb = normalizePdbStatus(planet.pdbStatus);
    const presence = classifyMilitaryPresence(hasHeg, hasIns);
    const cell = lookupPlanetControlCell(normState, normPdb, presence, config);

    let nextControlState = planet.controlState;
    let nextActualController: string = cell.actualController;

    if (cell.note3InstantHegemonyControl) {
      nextControlState = "hegemony_controlled";
      nextActualController = "hegemony";
    } else if (applyInterphaseNote1 && cell.note1InterphaseToInsurgent) {
      nextControlState = "insurgent_controlled";
      nextActualController = "insurgent";
    }

    if (
      nextControlState !== planet.controlState ||
      nextActualController !== planet.actualController
    ) {
      if (nextPlanets === null) {
        nextPlanets = { ...planets };
      }
      nextPlanets[pid] = {
        ...planet,
        controlState: nextControlState,
        actualController: nextActualController,
      };
    }
  }

  return nextPlanets ?? planets;
}
