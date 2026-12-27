import type { UnitTemplateDef } from "../campaign.js";
import { compareOrdinal } from "../canonical.js";
import type { RevealGrant } from "../events.js";
import type { ActualController, Role, UnitId, UnitTemplateId } from "../ids.js";
import type { PlanetState, StarSystemBoardState, UnitState } from "../state.js";
import { projectEnvironMilitary } from "./military.js";
import { projectEnvironMissionGroups } from "./missions.js";
import { projectEnvironOperatives } from "./operatives.js";
import type { ObservedEnviron, ObservedPlanet } from "./types.js";

export interface BoardProjectionOptions {
  readonly unitTemplatesById?: ReadonlyMap<UnitTemplateId, UnitTemplateDef>;
  readonly keepMobileRevealed?: boolean;
  readonly possessionCountsVisible?: boolean;
  readonly revealGrants?: readonly RevealGrant[];
}

/**
 * Evaluates the official 32-state Planet Control Matrix (SS-TBL-CTL) to determine
 * a planet's `actualController`.
 */
export function computeActualController(
  planet: PlanetState,
  units: Readonly<Record<UnitId, UnitState>>,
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

  switch (planet.controlState) {
    case "hegemony_controlled":
      if (planet.pdbStatus === "down" && hasInsurgent && !hasHegemony) {
        return "neither";
      }
      return "hegemony";

    case "rebellion":
      return "neither";

    case "insurgent_controlled":
      if (planet.pdbStatus === "down" && hasHegemony && !hasInsurgent) {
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
      actualController: computeActualController(planet, board.units),
      loyalty: loyaltyLocked ? null : planet.loyalty,
      coupMarker: planet.coupMarker,
      pdbLevel: planet.pdbLevel,
      pdbStatus: planet.pdbStatus,
      popularSurgeEnvironId: planet.popularSurgeEnvironId,
      environs,
    };
  });
}
