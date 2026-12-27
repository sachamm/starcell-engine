import type { EnvironId, OperativeId, PlanetId, Role, TransportId } from "../../core/ids.js";
import type { ProfileProviderFn } from "../contracts.js";
import {
  findCharacterDef,
  findEnvironDef,
  findTransportDef,
  getActualController,
  getOnMapUnitsInEnviron,
  getOperativesInEnviron,
  opponentOf,
  requireBoard,
} from "../politics/state-helpers.js";
import {
  buildDetectionProfile,
  lookupDetectionCell,
  resolveDetectionRoll,
} from "../tables/detection.js";
import {
  getDefenseFireColumnIndex,
  resolveDefenseFireRoll,
} from "../tables/military-crt.js";

/**
 * Pure movement/exposure profile provider injected into WS-3B queries & legal builders.
 */
export const movementProfileProvider: ProfileProviderFn = (state, params, context) => {
  const board = requireBoard(state);
  const destinationEnvironId = params["destinationEnvironId"] as EnvironId | undefined;
  const role = (params["role"] as Role | undefined) ?? state.activeTurnRole ?? "insurgent";
  const viaTransport = params["viaTransport"] === true;
  const operativeIds = (params["operativeIds"] as readonly OperativeId[] | undefined) ?? [];

  if (destinationEnvironId === undefined) {
    return Object.freeze({ valid: false });
  }
  const destDef = findEnvironDef(context.campaign, destinationEnvironId);
  const existingDestUnits = getOnMapUnitsInEnviron(board, destinationEnvironId, role);
  const destMissionOps = getOperativesInEnviron(board, destinationEnvironId, role, "mission_stack");
  const destHasDetected = destMissionOps.some((o) => o.detected);
  const anyMoverDetected = operativeIds.some((id) => board.operatives[id]?.detected === true);

  const clearsDetected = !viaTransport && anyMoverDetected && !destHasDetected;
  const contagionRisk = destHasDetected || (viaTransport && anyMoverDetected);

  return Object.freeze({
    destinationEnvironId,
    stackingLimit: destDef?.size ?? 0,
    currentFriendlyMilitaryCount: existingDestUnits.length,
    clearsDetected,
    contagionRisk,
    becomesDetected: destHasDetected,
  });
};

/**
 * Pure detection odds profile provider sharing exact table & shift formulas with `detectionFrameHandler`.
 */
export const detectionProfileProvider: ProfileProviderFn = (state, params, context) => {
  const board = requireBoard(state);
  const planetId = params["planetId"] as PlanetId | undefined;
  const transportId = params["transportId"] as TransportId | undefined;
  const pilotId = params["pilotId"] as OperativeId | undefined;
  const effectivePdbDelta =
    typeof params["effectivePdbDelta"] === "number" ? params["effectivePdbDelta"] : 0;
  const extraColumnShift =
    typeof params["extraColumnShift"] === "number" ? params["extraColumnShift"] : 0;

  if (planetId === undefined || transportId === undefined || pilotId === undefined) {
    return Object.freeze({ valid: false });
  }
  const planet = board.planets[planetId];
  const transportDef = findTransportDef(context.campaign, transportId);
  const pilot = board.operatives[pilotId];
  const pilotDef = findCharacterDef(context.campaign, pilotId);
  if (
    planet === undefined ||
    transportDef === undefined ||
    pilot === undefined ||
    pilotDef === undefined ||
    pilotDef.navigation < 1
  ) {
    return Object.freeze({ valid: false });
  }

  const profile = buildDetectionProfile({
    maneuver: transportDef.maneuver,
    pilotNavigation: pilotDef.navigation,
    ignorePilotNavCap: transportDef.ignorePilotNavCap ?? false,
    baseLevel: planet.pdbLevel,
    alreadyDetected: pilot.detected,
    effectivePdbDelta,
    extraColumnShift,
    config: context.ruleset.config,
  });

  const counts = { U: 0, D: 0, Dd: 0, E: 0 };
  if (profile.skipped) {
    counts.U = 6;
  } else {
    for (let die = 1; die <= 6; die += 1) {
      const res = resolveDetectionRoll(profile, die, context.ruleset.config.tableOverrides);
      counts[res.outcome] += 1;
    }
  }

  return Object.freeze({
    valid: true,
    profile,
    outcomeCountsOutOf6: Object.freeze(counts),
    sampleDie1: profile.skipped
      ? null
      : lookupDetectionCell(profile.finalColumnIndex, 1, context.ruleset.config.tableOverrides),
  });
};

/**
 * Pure defense-base two-way fire profile provider sharing exact table formulas with `defenseFireFrameHandler`.
 */
export const defenseFireProfileProvider: ProfileProviderFn = (state, params, context) => {
  const board = requireBoard(state);
  const planetId = params["planetId"] as PlanetId | undefined;
  const movingRole = (params["movingRole"] as Role | undefined) ?? state.activeTurnRole ?? "insurgent";
  if (planetId === undefined) {
    return Object.freeze({ valid: false });
  }
  const planet = board.planets[planetId];
  if (planet === undefined) {
    return Object.freeze({ valid: false });
  }

  const controller = getActualController(board, planetId, context.ruleset.config);
  const colIndex = getDefenseFireColumnIndex(planet.pdbLevel);
  const eligible =
    planet.pdbStatus === "up" &&
    controller === opponentOf(movingRole) &&
    colIndex !== null;

  if (!eligible) {
    return Object.freeze({ valid: true, eligible: false });
  }

  let minLoss = Number.POSITIVE_INFINITY;
  let maxLoss = 0;
  let downCount = 0;
  let reduceCount = 0;

  for (let die = 1; die <= 6; die += 1) {
    const res = resolveDefenseFireRoll(
      planet.pdbLevel,
      die,
      context.ruleset.config.tableOverrides,
    );
    minLoss = Math.min(minLoss, res.movingUnitLosses);
    maxLoss = Math.max(maxLoss, res.movingUnitLosses);
    if (res.baseDamageEffect === "flip_down" || res.baseDamageEffect === "flip_down_and_reduce") {
      downCount += 1;
    }
    if (res.baseDamageEffect === "flip_down_and_reduce") {
      reduceCount += 1;
    }
  }

  return Object.freeze({
    valid: true,
    eligible: true,
    pdbLevel: planet.pdbLevel,
    columnIndex: colIndex,
    expectedUnitLossRange: Object.freeze([minLoss, maxLoss]),
    baseDownCountOutOf6: downCount,
    baseLevelDropCountOutOf6: reduceCount,
  });
};
