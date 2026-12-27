import type { PlanetId } from "../../core/ids.js";
import type { ProfileProviderFn } from "../contracts.js";
import { computeInsurgentVp } from "../victory.js";
import { computeRebellionEnvironFp } from "./rebellion-spawn.js";
import {
  evaluatePlanetControl,
  findScenarioDef,
  getOnMapUnitsInEnviron,
  requireBoard,
} from "./state-helpers.js";

/**
 * Pure politics & planet-control profile provider injected into WS-3B queries
 * (`explainPlanetControl`, `previewRebellion`, `previewControlChange`, `explainVictory`).
 */
export const politicsProfileProvider: ProfileProviderFn = (state, params, context) => {
  const board = requireBoard(state);
  const planetId = params["planetId"] as PlanetId | undefined;

  if (planetId === undefined) {
    const scenario = findScenarioDef(context.campaign, state.scenarioId);
    return Object.freeze({
      insurgentVp: computeInsurgentVp(state, context),
      vpThreshold: scenario.victorySchedule.vpThreshold,
      turn: state.turn,
      turnLimit: board.turnLimit,
    });
  }

  const planet = board.planets[planetId];
  if (planet === undefined) {
    return Object.freeze({ valid: false });
  }

  const control = evaluatePlanetControl(board, planetId, context.ruleset.config);
  const loyaltyLocked =
    planet.controlState === "rebellion" || planet.controlState === "insurgent_controlled";
  const environResourceFp = computeRebellionEnvironFp(state, context, planetId);
  const estimatedRebellionYieldFp = Object.values(environResourceFp).reduce(
    (sum, v) => sum + v,
    0,
  );
  const immediateCombatEnvironIds = planet.environIds.filter(
    (envId) =>
      (environResourceFp[envId] ?? 0) > 0 &&
      getOnMapUnitsInEnviron(board, envId, "hegemony").length > 0,
  );

  let nextBaseRepairParity: "odd" | "even" | null = null;
  if (planet.pdbStatus === "down") {
    if (
      planet.controlState === "insurgent_controlled" ||
      control.note2InsurgentOddRepair
    ) {
      nextBaseRepairParity = "odd";
    } else if (control.actualController === "hegemony") {
      nextBaseRepairParity = "even";
    }
  }

  return Object.freeze({
    valid: true,
    planetId,
    controlState: planet.controlState,
    actualController: control.actualController,
    note1InterphaseToInsurgent: control.note1InterphaseToInsurgent,
    note2InsurgentOddRepair: control.note2InsurgentOddRepair,
    note3InstantHegemonyControl: control.note3InstantHegemonyControl,
    loyalty: loyaltyLocked ? null : planet.loyalty,
    loyaltyLocked,
    nextBaseRepairParity,
    popularSurgeActive: planet.popularSurgeEnvironId !== null,
    environResourceFp,
    estimatedRebellionYieldFp,
    immediateCombatEnvironIds,
  });
};
