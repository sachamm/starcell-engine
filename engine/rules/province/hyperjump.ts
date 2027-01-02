import type { StarSystemDef } from "../../core/campaign.js";
import type { PlanetId, SystemId } from "../../core/ids.js";
import type { DriftState, SpaceUnitState } from "./types.js";
import { resolveHyperjumpRoll as roll } from "../queries/tables/hyperjump.js";
import { jumpOutcomes, buildHyperjumpProfile, findShortestSpaceRoute, type HyperjumpProfile } from "../queries/province-queries.js";
export { findShortestSpaceRoute, buildHyperjumpProfile, type HyperjumpProfile, type WeightedRouteResult, type HyperjumpCheckInput } from "../queries/province-queries.js";
export { computeMilitaryHyperjumpProfile } from "../queries/tables/hyperjump.js";

export function resolveHyperjumpRoll(profile: HyperjumpProfile, die?: number) {
  const result = roll(profile.routeDifficulty, profile.navigation, die);
  const outcome = jumpOutcomes[result.cell];
  const resultingDriftState: DriftState = result.cell === "-" ? "none" :
    result.cell.startsWith("1") ? "minor_drift" : "deep_drift";
  return { ...result, profile, die, outcome, resultingDriftState,
    driftSystemId: resultingDriftState === "none" ? null : profile.targetSystemId };
}
export type HyperjumpResolution = ReturnType<typeof resolveHyperjumpRoll>;

export function getLegalDriftRecoverySystems(
  systems: readonly StarSystemDef[],
  driftState: DriftState,
  driftSystemId: SystemId,
): readonly SystemId[] {
  if (driftState === "none") {
    return Object.freeze([]);
  }
  if (driftState === "deep_drift") {
    return Object.freeze([driftSystemId]);
  }
  return Object.freeze(systems.filter(s => findShortestSpaceRoute(systems, driftSystemId, s.id).reachable).map(s => s.id));
}

/**
 * Applies `space.move` (intra-system orbital move between planets in the same system).
 * Units currently in drift MUST execute `space.recoverDrift` first and cannot `space.move`.
 */
export function applyIntraSystemSpaceMove(
  unit: SpaceUnitState,
  targetPlanetId: PlanetId,
  systems: readonly StarSystemDef[],
): { readonly ok: true; readonly unit: SpaceUnitState } | { readonly ok: false; readonly code: string; readonly message: string } {
  if (unit.driftState !== "none") {
    return {
      ok: false,
      code: "DRIFT_RECOVERY_REQUIRED",
      message: `Unit ${unit.unitId} is in ${unit.driftState} and must execute compulsory drift recovery first.`,
    };
  }
  if (unit.movedThisPhase) {
    return {
      ok: false,
      code: "ALREADY_MOVED",
      message: `Unit ${unit.unitId} has already moved this phase.`,
    };
  }
  const currentSystem = systems.find((s) => s.id === unit.systemId);
  if (
    currentSystem === undefined ||
    !currentSystem.planets.some((p) => p.id === targetPlanetId)
  ) {
    return {
      ok: false,
      code: "DESTINATION_NOT_IN_CURRENT_SYSTEM",
      message: `Planet ${targetPlanetId} is not in unit ${unit.unitId}'s current system ${unit.systemId}.`,
    };
  }
  return {
    ok: true,
    unit: Object.freeze({
      ...unit,
      planetId: targetPlanetId,
      movedThisPhase: true,
    }),
  };
}

/**
 * Applies `space.recoverDrift` for a drifting unit.
 */
export function applyDriftRecovery(
  unit: SpaceUnitState,
  targetSystemId: SystemId,
  targetPlanetId: PlanetId | null,
  systems: readonly StarSystemDef[],
  playerTurnOrdinal?: number,
  die?: number,
): { readonly ok: true; readonly unit: SpaceUnitState; readonly jump?: HyperjumpResolution } | { readonly ok: false; readonly code: string; readonly message: string } {
  if (unit.driftState === "none") {
    return {
      ok: false,
      code: "UNIT_NOT_DRIFTING",
      message: `Unit ${unit.unitId} is not in drift.`,
    };
  }
  if (unit.movedThisPhase || (playerTurnOrdinal !== undefined && (unit.enteredPlayerTurnOrdinal ?? -1) >= playerTurnOrdinal)) {
    return {
      ok: false,
      code: "DRIFT_RECOVERY_NEXT_TURN_ONLY",
      message: `Unit ${unit.unitId} cannot recover from drift in the same movement phase it moved or entered drift.`,
    };
  }
  const driftSystemId = unit.driftSystemId ?? unit.systemId;
  const legalSystems = getLegalDriftRecoverySystems(systems, unit.driftState, driftSystemId);
  if (!legalSystems.includes(targetSystemId)) {
    return {
      ok: false,
      code: "ILLEGAL_DRIFT_RECOVERY_DESTINATION",
      message: `System ${targetSystemId} is not a legal recovery destination for ${unit.driftState} from ${driftSystemId}.`,
    };
  }
  if (targetPlanetId !== null) {
    const targetSystem = systems.find((s) => s.id === targetSystemId);
    if (
      targetSystem === undefined ||
      !targetSystem.planets.some((p) => p.id === targetPlanetId)
    ) {
      return {
        ok: false,
        code: "ILLEGAL_DRIFT_RECOVERY_PLANET",
        message: `Planet ${targetPlanetId} does not belong to drift recovery system ${targetSystemId}.`,
      };
    }
  }
  const mustJump = unit.driftState === "deep_drift" || targetSystemId !== driftSystemId;
  if (mustJump) {
    const difficulty = unit.driftState === "deep_drift" ? 2n :
      findShortestSpaceRoute(systems, driftSystemId, targetSystemId).exactDifficulty;
    const profile = buildHyperjumpProfile({ stackNavigationRatings: [unit.unitClass === "specialist_ambush"
      ? unit.navigationRating : unit.spaceCombat], routeDifficulty: difficulty, targetSystemId });
    if (profile.deficit >= 0n && die === undefined) return { ok: false, code: "ROLL_REQUIRED", message: "Recovery requires a jump roll." };
    const jump = resolveHyperjumpRoll(profile, die);
    if (jump.resultingDriftState !== "none") return { ok: true, jump, unit: {
      ...unit, driftState: jump.resultingDriftState, driftSystemId: targetSystemId, planetId: null,
      movedThisPhase: true, ...(playerTurnOrdinal !== undefined && { enteredPlayerTurnOrdinal: playerTurnOrdinal }),
    } };
  }
  return {
    ok: true,
    unit: Object.freeze({
      ...unit,
      systemId: targetSystemId,
      planetId: targetPlanetId,
      driftState: "none",
      driftSystemId: null,
      movedThisPhase: true,
    }),
  };
}
