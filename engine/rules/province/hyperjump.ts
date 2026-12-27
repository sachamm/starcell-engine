import type { SpaceRouteDef, StarSystemDef } from "../../core/campaign.js";
import type { PlanetId, SystemId } from "../../core/ids.js";
import type { DriftState, SpaceUnitState } from "./types.js";

export interface WeightedRouteResult {
  readonly reachable: boolean;
  readonly path: readonly SystemId[];
  readonly totalJumpDistance: number;
  readonly totalHazardModifier: number;
  readonly totalDifficulty: number;
  readonly hops: number;
}

/**
 * Computes the shortest weighted hyperjump route over `spaceRoutes`
 * minimizing `jumpDistance + (hazardModifier ?? 0)` (deterministic Dijkstra,
 * tie-breaking by system declaration order).
 */
export function findShortestSpaceRoute(
  systems: readonly StarSystemDef[],
  fromSystemId: SystemId,
  toSystemId: SystemId,
): WeightedRouteResult {
  const systemOrder = new Map<SystemId, number>();
  const routesBySystem = new Map<SystemId, readonly SpaceRouteDef[]>();
  systems.forEach((sys, idx) => {
    systemOrder.set(sys.id, idx);
    routesBySystem.set(sys.id, sys.spaceRoutes ?? []);
  });

  if (!systemOrder.has(fromSystemId) || !systemOrder.has(toSystemId)) {
    return Object.freeze({
      reachable: false,
      path: Object.freeze([]),
      totalJumpDistance: Infinity,
      totalHazardModifier: 0,
      totalDifficulty: Infinity,
      hops: 0,
    });
  }

  if (fromSystemId === toSystemId) {
    return Object.freeze({
      reachable: true,
      path: Object.freeze([fromSystemId]),
      totalJumpDistance: 0,
      totalHazardModifier: 0,
      totalDifficulty: 0,
      hops: 0,
    });
  }

  const dist = new Map<SystemId, number>();
  const jumpDist = new Map<SystemId, number>();
  const hazardDist = new Map<SystemId, number>();
  const prev = new Map<SystemId, SystemId>();
  const visited = new Set<SystemId>();

  dist.set(fromSystemId, 0);
  jumpDist.set(fromSystemId, 0);
  hazardDist.set(fromSystemId, 0);

  while (true) {
    let bestNode: SystemId | null = null;
    let bestCost = Infinity;
    let bestOrder = Infinity;

    for (const [sysId, cost] of dist.entries()) {
      if (visited.has(sysId)) continue;
      const ord = systemOrder.get(sysId) ?? Infinity;
      if (cost < bestCost || (cost === bestCost && ord < bestOrder)) {
        bestCost = cost;
        bestNode = sysId;
        bestOrder = ord;
      }
    }

    if (bestNode === null || bestNode === toSystemId) {
      break;
    }

    visited.add(bestNode);
    const edges = routesBySystem.get(bestNode) ?? [];
    for (const edge of edges) {
      if (visited.has(edge.toSystemId)) continue;
      const edgeHazard = edge.hazardModifier ?? 0;
      const edgeWeight = Math.max(0, edge.jumpDistance + edgeHazard);
      const candidateCost = bestCost + edgeWeight;
      const currentCost = dist.get(edge.toSystemId) ?? Infinity;
      if (candidateCost < currentCost) {
        dist.set(edge.toSystemId, candidateCost);
        jumpDist.set(edge.toSystemId, (jumpDist.get(bestNode) ?? 0) + edge.jumpDistance);
        hazardDist.set(edge.toSystemId, (hazardDist.get(bestNode) ?? 0) + edgeHazard);
        prev.set(edge.toSystemId, bestNode);
      }
    }
  }

  if (!dist.has(toSystemId)) {
    return Object.freeze({
      reachable: false,
      path: Object.freeze([]),
      totalJumpDistance: Infinity,
      totalHazardModifier: 0,
      totalDifficulty: Infinity,
      hops: 0,
    });
  }

  const path: SystemId[] = [];
  let cursor: SystemId | undefined = toSystemId;
  while (cursor !== undefined) {
    path.push(cursor);
    cursor = prev.get(cursor);
  }
  path.reverse();

  return Object.freeze({
    reachable: true,
    path: Object.freeze(path),
    totalJumpDistance: jumpDist.get(toSystemId) ?? 0,
    totalHazardModifier: hazardDist.get(toSystemId) ?? 0,
    totalDifficulty: dist.get(toSystemId) ?? 0,
    hops: Math.max(0, path.length - 1),
  });
}

export interface HyperjumpCheckInput {
  readonly stackNavigationRatings: readonly number[];
  readonly routeDifficulty: number;
  readonly leaderNavigationBonus?: number;
  readonly exceptionalMovementModifier?: number;
  readonly isIndependentPersonalTransport?: boolean;
}

export interface HyperjumpProfile {
  readonly minStackNavigation: number;
  readonly stackSizePenalty: number;
  readonly effectiveNavigation: number;
  readonly routeDifficulty: number;
  readonly margin: number;
  /** Maximum d6 roll that succeeds cleanly (arrives at destination). */
  readonly cleanArrivalMaxDie: number;
  /** Maximum d6 roll that results in minor_drift (above this -> deep_drift). */
  readonly minorDriftMaxDie: number;
}

/**
 * Evaluates hyperjump navigation profile:
 * - Uses minimum stack `navigationRating`
 * - Applies stack size penalty (`-1` per 4 extra units above 3 for fleets; `0` for independent personal transports)
 * - Adds leader bonus and optional exceptional movement modifier
 * - Compares `effectiveNavigation` against `routeDifficulty`:
 *   - Clean arrival on `die <= clamp(3 + margin, 1, 6)` (if margin >= 3 -> auto-clean on 1..6)
 *   - Minor drift on next 2 die values (`cleanArrivalMaxDie + 1 .. min(6, cleanArrivalMaxDie + 2)`)
 *   - Deep drift on higher rolls
 */
export function buildHyperjumpProfile(input: HyperjumpCheckInput): HyperjumpProfile {
  if (input.stackNavigationRatings.length === 0) {
    throw new RangeError("Hyperjump requires at least one unit or transport in the stack.");
  }
  const minStackNavigation = Math.min(...input.stackNavigationRatings);
  const stackSizePenalty = input.isIndependentPersonalTransport
    ? 0
    : Math.floor(Math.max(0, input.stackNavigationRatings.length - 3) / 4);
  const effectiveNavigation =
    minStackNavigation -
    stackSizePenalty +
    (input.leaderNavigationBonus ?? 0) +
    (input.exceptionalMovementModifier ?? 0);
  const margin = effectiveNavigation - input.routeDifficulty;

  const cleanArrivalMaxDie = Math.max(0, Math.min(6, 3 + margin));
  const minorDriftMaxDie = Math.max(cleanArrivalMaxDie, Math.min(6, cleanArrivalMaxDie + 2));

  return Object.freeze({
    minStackNavigation,
    stackSizePenalty,
    effectiveNavigation,
    routeDifficulty: input.routeDifficulty,
    margin,
    cleanArrivalMaxDie,
    minorDriftMaxDie,
  });
}

export interface HyperjumpResolution {
  readonly profile: HyperjumpProfile;
  readonly die: number;
  readonly outcome: "arrived" | "minor_drift" | "deep_drift";
  readonly resultingDriftState: DriftState;
}

export function resolveHyperjumpRoll(
  profile: HyperjumpProfile,
  die: number,
): HyperjumpResolution {
  if (!Number.isInteger(die) || die < 1 || die > 6) {
    throw new RangeError(`Hyperjump die must be an integer in [1, 6], got ${die}.`);
  }
  if (die <= profile.cleanArrivalMaxDie) {
    return Object.freeze({
      profile,
      die,
      outcome: "arrived",
      resultingDriftState: "none",
    });
  }
  if (die <= profile.minorDriftMaxDie) {
    return Object.freeze({
      profile,
      die,
      outcome: "minor_drift",
      resultingDriftState: "minor_drift",
    });
  }
  return Object.freeze({
    profile,
    die,
    outcome: "deep_drift",
    resultingDriftState: "deep_drift",
  });
}

/**
 * Compulsory next-turn drift recovery (`space.recoverDrift`):
 * - `minor_drift`: may recover to origin system or any adjacent system (1 hop from origin).
 * - `deep_drift`: restricted strictly to origin system (or designated friendly staging/origin only).
 */
export function getLegalDriftRecoverySystems(
  systems: readonly StarSystemDef[],
  driftState: DriftState,
  originSystemId: SystemId,
): readonly SystemId[] {
  if (driftState === "none") {
    return Object.freeze([]);
  }
  if (driftState === "deep_drift") {
    return Object.freeze([originSystemId]);
  }
  const origin = systems.find((s) => s.id === originSystemId);
  const neighbors = (origin?.spaceRoutes ?? []).map((r) => r.toSystemId);
  const unique = Array.from(new Set<SystemId>([originSystemId, ...neighbors]));
  return Object.freeze(unique);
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
): { readonly ok: true; readonly unit: SpaceUnitState } | { readonly ok: false; readonly code: string; readonly message: string } {
  if (unit.driftState === "none") {
    return {
      ok: false,
      code: "UNIT_NOT_DRIFTING",
      message: `Unit ${unit.unitId} is not in drift.`,
    };
  }
  if (unit.movedThisPhase) {
    return {
      ok: false,
      code: "DRIFT_RECOVERY_NEXT_TURN_ONLY",
      message: `Unit ${unit.unitId} cannot recover from drift in the same movement phase it moved or entered drift.`,
    };
  }
  const originSystemId = unit.driftedFromSystemId ?? unit.systemId;
  const legalSystems = getLegalDriftRecoverySystems(systems, unit.driftState, originSystemId);
  if (!legalSystems.includes(targetSystemId)) {
    return {
      ok: false,
      code: "ILLEGAL_DRIFT_RECOVERY_DESTINATION",
      message: `System ${targetSystemId} is not a legal recovery destination for ${unit.driftState} from ${originSystemId}.`,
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
  return {
    ok: true,
    unit: Object.freeze({
      ...unit,
      systemId: targetSystemId,
      planetId: targetPlanetId,
      driftState: "none",
      driftedFromSystemId: null,
      movedThisPhase: true,
    }),
  };
}
