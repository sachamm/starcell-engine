import type { UnitTemplateDef } from "../campaign.js";
import { compareOrdinal } from "../canonical.js";
import type { RuleTableMap, RulesetConfig } from "../config.js";
import type { RevealGrant } from "../events.js";
import type {
  ActualController,
  PdbStatus,
  PlanetControlState,
  Role,
  UnitId,
  UnitTemplateId,
} from "../ids.js";
import type { PlanetState, StarSystemBoardState, UnitState } from "../state.js";
import { projectEnvironMilitary } from "./military.js";
import { projectEnvironMissionGroups } from "./missions.js";
import { projectEnvironOperatives } from "./operatives.js";
import type { ObservedEnviron, ObservedPlanet } from "./types.js";

export interface BoardProjectionOptions {
  readonly ruleset?: RulesetConfig;
  readonly unitTemplatesById?: ReadonlyMap<UnitTemplateId, UnitTemplateDef>;
  readonly keepMobileRevealed?: boolean;
  readonly possessionCountsVisible?: boolean;
  readonly revealGrants?: readonly RevealGrant[];
}

export type MilitaryPresenceCategory =
  | "hegemony_only"
  | "both"
  | "insurgent_only"
  | "zero";

function classifyPresence(hasHegemony: boolean, hasInsurgent: boolean): MilitaryPresenceCategory {
  if (hasHegemony && hasInsurgent) return "both";
  if (hasHegemony) return "hegemony_only";
  if (hasInsurgent) return "insurgent_only";
  return "zero";
}

/**
 * Pure Planet Control Matrix evaluator respecting effective `RulesetConfig.tableOverrides["planetControl"]`
 * with zero circular dependencies on `engine/rules`.
 */
export function evaluatePlanetActualController(
  controlState: PlanetControlState,
  pdbStatus: PdbStatus,
  hasHegemony: boolean,
  hasInsurgent: boolean,
  config?: RulesetConfig,
): ActualController {
  const presence = classifyPresence(hasHegemony, hasInsurgent);
  const tableOverrides: Partial<RuleTableMap> | undefined = config?.tableOverrides;
  const overrides = tableOverrides?.["planetControl"];
  const key = `${controlState}:${pdbStatus}:${presence}`;
  if (overrides !== undefined && overrides[key] !== undefined) {
    const raw = overrides[key];
    if (raw === "hegemony" || raw === "insurgent" || raw === "neither") {
      return raw;
    }
    if (raw !== null && typeof raw === "object") {
      const candidate = (raw as Record<string, unknown>)["actualController"];
      if (candidate === "hegemony" || candidate === "insurgent" || candidate === "neither") {
        return candidate;
      }
    }
  }

  switch (controlState) {
    case "hegemony_controlled":
      if (pdbStatus === "down" && hasInsurgent && !hasHegemony) {
        return "neither";
      }
      return "hegemony";

    case "rebellion":
      return "neither";

    case "insurgent_controlled":
      if (pdbStatus === "down" && hasHegemony && !hasInsurgent) {
        return "neither";
      }
      return "insurgent";

    case "rebellion_stopped":
      if (hasHegemony && !hasInsurgent) {
        return "hegemony";
      }
      return "neither";
  }
}

/**
 * Evaluates the official 32-state Planet Control Matrix (SS-TBL-CTL) to determine
 * a planet's `actualController`, respecting effective `RulesetConfig` table overrides.
 */
export function computeActualController(
  planet: PlanetState,
  units: Readonly<Record<UnitId, UnitState>>,
  config?: RulesetConfig,
): ActualController {
  const environSet = new Set(planet.environIds);
  let hasHegemony = false;
  let hasInsurgent = false;

  for (const unit of Object.values(units)) {
    if (unit.status !== "on_map" || unit.environId === null || !environSet.has(unit.environId)) {
      continue;
    }
    if (unit.role === "hegemony") {
      hasHegemony = true;
    } else {
      hasInsurgent = true;
    }
  }

  return evaluatePlanetActualController(
    planet.controlState,
    planet.pdbStatus,
    hasHegemony,
    hasInsurgent,
    config,
  );
}

/**
 * Projects all planets and their environs in canonical ordinal ID order for `viewerRole`.
 */
export function projectPlanets(
  board: StarSystemBoardState,
  viewerRole: Role,
  options: BoardProjectionOptions = {},
): ObservedPlanet[] {
  const planets = Object.values(board.planets).sort((a, b) => compareOrdinal(a.id, b.id));

  return planets.map((planet) => {
    const sortedEnvironIds = [...planet.environIds].sort(compareOrdinal);
    const environs: ObservedEnviron[] = [];

    for (const environId of sortedEnvironIds) {
      const env = board.environs[environId];
      if (env === undefined) {
        continue;
      }
      const reactionStatus: ObservedEnviron["reactionStatus"] = env.reactionUsed
        ? "used"
        : env.reactionEligible
          ? "available"
          : "not_eligible";

      environs.push({
        id: env.id,
        planetId: env.planetId,
        military: projectEnvironMilitary(board, env.id, viewerRole, {
          ...(options.unitTemplatesById !== undefined
            ? { unitTemplatesById: options.unitTemplatesById }
            : {}),
          ...(options.keepMobileRevealed !== undefined
            ? { keepMobileRevealed: options.keepMobileRevealed }
            : {}),
          ...(options.revealGrants !== undefined ? { revealGrants: options.revealGrants } : {}),
        }),
        operatives: projectEnvironOperatives(board, env.id, viewerRole, {
          ...(options.possessionCountsVisible !== undefined
            ? { possessionCountsVisible: options.possessionCountsVisible }
            : {}),
        }),
        missionGroups: projectEnvironMissionGroups(board, env.id, viewerRole),
        hasInsurgentCamp: env.hasInsurgentCamp,
        reactionStatus,
      });
    }

    const loyaltyLocked =
      planet.controlState === "rebellion" || planet.controlState === "insurgent_controlled";

    return {
      id: planet.id,
      controlState: planet.controlState,
      actualController: computeActualController(planet, board.units, options.ruleset),
      loyalty: loyaltyLocked ? null : planet.loyalty,
      coupMarker: planet.coupMarker,
      pdbLevel: planet.pdbLevel,
      pdbStatus: planet.pdbStatus,
      popularSurgeEnvironId: planet.popularSurgeEnvironId,
      environs,
    };
  });
}
