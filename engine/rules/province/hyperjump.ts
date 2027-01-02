import type { GameAction } from "../../core/actions.js";
import type { OffMapEntryRouteDef } from "../../core/campaign.js";
import type { DecisionKind } from "../../core/decisions.js";
import type { ResolutionFrame } from "../../core/frames.js";
import type { Role } from "../../core/ids.js";
import type { ProvinceProjectionInput } from "../../core/projection/province.js";
import { rollDieRouted } from "../../core/rng-adapter.js";
import type { GameState, ProvinceStateSlice, StarSystemBoardState, UnitState } from "../../core/state.js";
import { resolveEffectiveUnitTemplate, unitCanOccupySurface } from "../../core/unit-resolve.js";
import type { FrameHandler, FrameStepInput, HandlerServices } from "../contracts.js";
import { movementFrameHandler } from "../movement/movement.js";
import { addRevealGrant, allocateId, appendDomainEvent, findCharacterDef, findPlanetIdForEnviron,
  findTransportDef, findUnitTemplateDef, pruneDanglingRevealGrants } from "../effects/helpers.js";
import { computeMilitaryHyperjumpProfile } from "../queries/tables/hyperjump.js";
import type { StarSystemDef } from "../../core/campaign.js";
import type { PlanetId, SystemId } from "../../core/ids.js";
import type { DriftState, ProvinceBoard, SpaceUnitState } from "./types.js";
import { recordProvinceEntryDeparture, returnToProvincePool } from "./economy.js";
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

type ParentKind = "province_drift_recovery" | "province_offmap_entry" | "province_interplanetary_move";
type Endpoint = { kind: "orbit"; planetId: string } | { kind: "environ"; planetId: string; environId: string };
type Drift = NonNullable<ProvinceProjectionInput["driftStacks"]>[string];
type Orbits = NonNullable<ProvinceProjectionInput["orbits"]>;
interface Manifest {
  unitIds?: readonly string[];
  escortOperativeIds?: readonly string[];
  escortTransportIds?: readonly string[];
  transportId?: string;
  pilotId?: string;
  passengerIds?: readonly string[];
  declaredItemIds?: readonly string[];
  entryRouteId?: string;
  useConcealedNav2?: boolean;
}
interface Order extends Manifest {
  mover?: Manifest;
  fromSystemId?: string;
  toSystemId?: string;
  targetSystemId?: string;
  targetPlanetId?: string;
  entrySystemId?: string;
  waypointSystemIds?: readonly string[];
  destination?: Endpoint;
  cargoAssignments?: readonly { carrierUnitId: string; groundUnitId: string }[];
}
interface Batch {
  role: Role;
  unitIds: readonly string[];
  committedEntryOrders?: readonly Order[];
}
interface Roster {
  operativeIds: readonly string[];
  transportIds: readonly string[];
  committedPersonalEntryOrders?: readonly Manifest[];
}
interface Ledger {
  loadedPairKeys?: readonly string[];
  visitedTransferTargetsByOperative?: Readonly<Record<string, readonly string[]>>;
}
type Province = ProvinceStateSlice & {
  concealedNav2DeclaredThisSegment?: boolean | null;
  economy?: {
    unitPoolRemaining?: Readonly<Record<string, number>>;
    poolRemainingByTemplate?: Readonly<Record<string, number>>;
    scheduledReserveUnitIds?: readonly string[];
  };
};

interface Flight {
  transitId: string;
  moverRole: Role;
  parentContinuationKind: "space.move" | "space.hyperjump" | "space.recoverDrift" | "ops.move" | "off_map_entry";
  origin: Endpoint | { kind: "space_origin" };
  destination: Endpoint;
  originSystemId: string;
  targetSystemId: string;
  path: readonly string[];
  // Decimal strings keep suspended frames JSON-safe even for very long routes.
  difficulty: string;
  concealed: boolean;
  unitIds: readonly string[];
  operativeIds: readonly string[];
  transportIds: readonly string[];
  pilotId?: string;
  transportId?: string;
  declaredItemIds: readonly string[];
  frozenEscortedPrisonerIds: readonly string[];
}
interface Loss {
  eligibleUnitIds: readonly string[];
  count: number;
  severity: Drift["severity"];
}
type Parent = Extract<ResolutionFrame, { kind: ParentKind }> & {
  frozenEscortedPrisonerIds?: readonly string[];
  flight?: Flight;
  leg?: "departure" | "arrival";
  loss?: Loss;
  preMove?: boolean;
};
type Result = ReturnType<FrameHandler<ParentKind>>;
type Context = HandlerServices["context"];

function fault(state: GameState): Result {
  return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
}

function finish(state: GameState, frame: Parent): Result {
  const { kind, frameId } = frame;
  return { state, step: { kind: "complete", result: { kind, frameId, status: "completed", payload: {} } } };
}

function prompt(state: GameState, frame: Parent, kind: DecisionKind, context: Record<string, unknown>): Result {
  const alloc = allocateId(state, "prompt", "prompt");
  const province: Province = state.board!.province!;
  const lock = province.concealedNav2DeclaredThisSegment;
  return { state: alloc.state, step: { kind: "await", frame, decision: { mode: "single", prompt: {
    role: province.clock.activeRole, promptId: alloc.id, kind,
    context: { ...context, ...(lock != null && kind !== "space.allocateLosses" && { concealedNav2DeclaredThisSegment: lock }) },
  } } } };
}

function sameIds(a: readonly string[], b: readonly string[]) {
  const remaining = new Set(a);
  return remaining.size === a.length && a.length === b.length && b.every(id => remaining.delete(id));
}

function effective(context: Context, unit: UnitState) {
  return resolveEffectiveUnitTemplate(findUnitTemplateDef(context.campaign, unit.templateId)!, "province");
}

// A waypoint may select a different shortest path, but never increase its cost.
export function resolveProvinceJumpRoute(
  systems: readonly StarSystemDef[], from: string, to: string,
  waypoints: readonly string[] = [], entry?: OffMapEntryRouteDef,
) {
  const start = entry?.entrySystemId ?? from;
  const shortest = findShortestSpaceRoute(systems, start, to);
  if (!shortest.reachable || (entry && (entry.externalSystemId !== from || entry.entryJumpDistance < 1))) return null;
  const path = entry ? [from, start] : [start];
  let distance = 0n;
  for (const next of [...waypoints, to]) {
    const leg = findShortestSpaceRoute(systems, path.at(-1)!, next);
    if (!leg.reachable) return null;
    distance += leg.exactDifficulty;
    path.push(...leg.path.slice(1));
  }
  if (distance !== shortest.exactDifficulty) return null;
  return { path, exactDifficulty: distance + BigInt(entry?.entryJumpDistance ?? 0) + BigInt(entry?.entryHazardModifier ?? 0) };
}

function recoverable(board: StarSystemBoardState) {
  const province = board.province!;
  const stacks = province.driftStacks as Record<string, Drift> | undefined;
  return (province.driftRecoveryEligibleStackIds ?? []).flatMap(id => {
    const d = stacks?.[id];
    if (!d || d.enteredPlayerTurnOrdinal >= province.clock.playerTurnOrdinal) return [];
    const unit = board.units[d.memberUnitIds[0] ?? ""];
    const ship = board.transports[d.transportId ?? d.transportIds[0] ?? ""];
    const eligible = province.clock.phase === "character_movement"
      ? !unit && ship && !ship.damaged && ship.role === province.clock.activeRole
      : unit?.role === province.clock.activeRole;
    return eligible ? [{ id, d }] : [];
  });
}

function nextWindow(state: GameState, frame: Parent, context: Context): Result {
  const board = state.board!;
  const province = board.province!;
  const role = province.clock.activeRole;
  const personal = province.clock.phase === "character_movement";
  if (frame.kind === "province_drift_recovery") {
    const eligible = recoverable(board);
    return eligible.length ? prompt(state, frame, "space.recoverDrift", {
      eligibleUnitIds: eligible.flatMap(({ d }) => d.memberUnitIds), eligibleStackIds: eligible.map(x => x.id),
    }) : finish(state, frame);
  }
  if (frame.kind === "province_offmap_entry") {
    const batches = (province.economy?.pendingPurchases ?? []) as Batch[];
    const batch = batches.find(b => b.role === role && b.committedEntryOrders?.length);
    if (!batch) return finish(state, frame);
    const [order, ...remaining] = batch.committedEntryOrders!;
    if (!order?.entryRouteId || personal) return fault(state);
    const pendingPurchases = batches.flatMap(b => b !== batch ? [b] : remaining.length
      ? [{ ...b, committedEntryOrders: remaining, unitIds: b.unitIds.filter(id => !order.unitIds?.includes(id)) }] : []);
    const updated = { ...state, board: { ...board, province: { ...province, economy: { ...province.economy, pendingPurchases } } } };
    const result = depart(updated, frame, context, "off_map_entry", order);
    return result.step.kind === "fault" ? fault(state) : result;
  }
  const roster = province.pendingOffMapEntryByRole?.[role] as Roster | undefined;
  const kind = frame.preMove ? "space.loadTransport" : personal ?
    (roster?.committedPersonalEntryOrders?.length ? "space.hyperjump" : "ops.move") : "space.move";
  return prompt(state, frame, kind, { eligibleUnitIds: Object.values(board.units).filter(u =>
    u.role === role && !u.movedThisSegment && (u.status === "on_map" || u.status === "in_orbit") &&
    effective(context, u).spaceCapable).map(u => u.id) });
}

function resume(state: GameState, frame: Parent, context: Context): Result {
  const clean = { kind: frame.kind, frameId: frame.frameId };
  if (frame.kind === "province_offmap_entry") return { state, step: { kind: "continue", frame: clean } };
  return nextWindow(state, { ...clean, preMove: false }, context);
}

function interrupt(state: GameState, frame: Parent, flight: Flight, leg: "departure" | "arrival"): Result {
  const endpoint = leg === "arrival" ? flight.destination : flight.origin;
  const orbital = !flight.transportId && endpoint.kind === "orbit";
  const alloc = allocateId(state, "frame", orbital ? "province_intercept" : "province_interrupt");
  const parent = { ...frame, flight, leg, frozenEscortedPrisonerIds: flight.frozenEscortedPrisonerIds };
  const child = { ...flight, leg, frameId: alloc.id,
    ...(!orbital && {
      role: flight.moverRole, survivorIds: flight.operativeIds,
      accumulatedDamage: flight.transportId && state.board?.transports[flight.transportId]?.damaged ? 1 : 0,
      ...(!flight.transportId && { targetUnitIds: flight.unitIds }),
    }),
    kind: orbital ? "province_orbital_intercept" as const : "province_transit_interrupt" as const,
    planetId: endpoint.kind === "space_origin" ? null : endpoint.planetId,
  };
  return { state: alloc.state, step: { kind: "push", parent, child } };
}

function needsInterrupt(board: StarSystemBoardState, f: Flight, endpoint: Flight["origin"]) {
  if (endpoint.kind === "space_origin") return false;
  return !!f.transportId || endpoint.kind === "environ" || Object.values(board.units).some(u =>
    u.role !== f.moverRole && u.status === "in_orbit" && u.planetId === endpoint.planetId &&
    u.orbitalStackKind === "unintercepted");
}

function depart(state: GameState, frame: Parent, context: Context, kind: Flight["parentContinuationKind"], order: Order): Result {
  const board = state.board!;
  const province: Province = board.province!;
  const role = province.clock.activeRole;
  const mover = order.mover ?? order;
  if (kind === "space.recoverDrift" && (mover.declaredItemIds?.length ?? 0) > 0) return fault(state);
  const ship = mover.transportId ? board.transports[mover.transportId] : undefined;
  const unitIds = (mover.unitIds ?? []).filter(id => !order.cargoAssignments?.some(a => a.groundUnitId === id));
  const first = ship ?? board.units[unitIds[0] ?? ""];
  if (!first || first.role !== role || first.movedThisSegment || ship?.damaged || (mover.transportId && !ship) ||
    (kind === "ops.move" && !ship) || (kind === "space.move" && ship) ||
    !!ship !== (province.clock.phase === "character_movement") || (ship && unitIds.length) ||
    new Set(unitIds).size !== unitIds.length) return fault(state);
  const recovery = kind === "space.recoverDrift" ? recoverable(board).find(({ d }) => ship ?
    (d.transportId ?? d.transportIds[0]) === ship.id : sameIds(unitIds, d.memberUnitIds)) : undefined;
  if (kind === "space.recoverDrift" && !recovery) return fault(state);
  const active = context.campaign.scenarios.find(s => s.id === state.scenarioId)?.activeSystemIds;
  const systems = context.campaign.galaxy.systems.filter(s => !active || active.includes(s.id));
  const entry = mover.entryRouteId ? systems.flatMap(s => s.offMapEntryRoutes ?? []).find(r =>
    r.routeId === mover.entryRouteId && (!r.role || r.role === role)) : undefined;
  if ((mover.entryRouteId && !entry) || (entry && (recovery || (!ship && kind !== "off_map_entry") ||
    (order.entrySystemId && order.entrySystemId !== entry.entrySystemId)))) return fault(state);
  const planet = first.environId ? findPlanetIdForEnviron(board, first.environId) : first.planetId;
  const origin: Flight["origin"] = entry || recovery ? { kind: "space_origin" } : first.environId
    ? { kind: "environ", environId: first.environId, planetId: planet! } : { kind: "orbit", planetId: planet! };
  const destination = order.destination ?? (order.targetPlanetId ? { kind: "orbit" as const, planetId: order.targetPlanetId } : null);
  if (!destination || (destination.kind !== "environ" && destination.kind !== "orbit") ||
    (order.targetPlanetId && order.targetPlanetId !== destination.planetId) || (destination.kind === "environ" &&
    (findPlanetIdForEnviron(board, destination.environId) !== destination.planetId ||
      (!ship && context.ruleset.config.corrections.allowDirectDescentFromInterplanetary === false)))) return fault(state);
  const from = entry?.externalSystemId ?? recovery?.d.driftSystemId ?? systems.find(s => s.planets.some(p => p.id === planet))?.id;
  const to = systems.find(s => s.planets.some(p => p.id === destination.planetId))?.id;
  if (!from || !to || (order.fromSystemId && order.fromSystemId !== from) ||
    (order.toSystemId && order.toSystemId !== to) || (order.targetSystemId && order.targetSystemId !== to) ||
    (kind === "space.hyperjump" && !entry && from === to) ||
    ((kind === "space.move" || kind === "ops.move") && (from !== to || entry)) ||
    (kind === "space.move" && planet === destination.planetId && first.environId && destination.kind === "environ") ||
    (recovery?.d.severity === "deep" && from !== to)) return fault(state);
  const route = resolveProvinceJumpRoute(systems, from, to, order.waypointSystemIds, entry);
  if (!route) return fault(state);
  const difficulty = recovery?.d.severity === "deep" ? 2n : route.exactDifficulty;
  const lock = province.concealedNav2DeclaredThisSegment;
  const concealed = mover.useConcealedNav2 ?? lock ?? false;
  if (!ship && (difficulty || recovery) && ((concealed && role !== "hegemony") ||
    (lock != null && lock !== concealed))) return fault(state);

  const units = { ...board.units };
  const operatives = { ...board.operatives };
  const transports = { ...board.transports };
  const cargo = { ...province.cargoByCarrier } as Record<string, readonly string[]>;
  for (const a of order.cargoAssignments ?? []) {
    const ground = units[a.groundUnitId];
    const carrier = units[a.carrierUnitId];
    if (!entry || !ground || !carrier || ground.role !== role || ground.status !== "off_map_reserve" ||
      !unitIds.includes(carrier.id) || !canLoad(context, carrier, ground, cargo[carrier.id]?.length ?? 0)) return fault(state);
    cargo[carrier.id] = [...(cargo[carrier.id] ?? []), ground.id];
    units[ground.id] = { ...ground, carrierUnitId: carrier.id, status: "loaded_cargo", movedThisSegment: true };
  }
  const hosts: UnitState[] = [];
  for (const id of unitIds) {
    const u = units[id];
    if (!u || u.role !== role || u.movedThisSegment || u.orbitalStackKind === "interception" ||
      u.status !== (entry ? "off_map_reserve" : recovery ? "in_drift" : first.environId ? "on_map" : "in_orbit") ||
      (u.environId ?? null) !== (first.environId ?? null) || (u.planetId ?? null) !== (first.planetId ?? null)) return fault(state);
    const t = effective(context, u);
    if (!t.mobile || !t.spaceCapable || (destination.kind === "environ" && !unitCanOccupySurface(t))) return fault(state);
    if (t.unitClass !== "specialist_ambush") hosts.push(u);
    units[id] = { ...u, status: "in_transit", environId: null, planetId: null, driftSystemId: null,
      orbitalStackKind: null, movedThisSegment: true };
  }
  const operativeIds = ship ? [mover.pilotId!, ...(mover.passengerIds ?? [])] :
    recovery?.d.operativeIds ?? mover.escortOperativeIds ?? [];
  const transportIds = ship ? [ship.id] : recovery?.d.transportIds ?? mover.escortTransportIds ?? [];
  if (ship) {
    const pilot = board.operatives[mover.pilotId ?? ""];
    const def = findTransportDef(context.campaign, ship.id);
    if (!pilot || !def || (ship.ownerOperativeId && ship.ownerOperativeId !== pilot.id) ||
      (findCharacterDef(context.campaign, pilot.characterDefId ?? pilot.id)?.navigation ?? 0) < 1 ||
      operativeIds.length - 1 > def.passengers) return fault(state);
  }
  if ((!ship && !hosts.length && (operativeIds.length || transportIds.length)) ||
    new Set(operativeIds).size !== operativeIds.length || new Set(transportIds).size !== transportIds.length ||
    (ship && (!mover.pilotId || (recovery && !sameIds(operativeIds, recovery.d.operativeIds)) ||
      ship.zone !== (entry ? "in_transit" : recovery ? "in_drift" : first.environId ? "on_map" : "in_orbit")))) return fault(state);
  const pending = { ...province.pendingOffMapEntryByRole };
  const roster = pending[role] as Roster | undefined;
  if (entry && ship) {
    const manifest = roster?.committedPersonalEntryOrders?.find(m => m.transportId === ship.id);
    if (!manifest || manifest.pilotId !== mover.pilotId || !sameIds(mover.passengerIds ?? [], manifest.passengerIds ?? [])) return fault(state);
  }
  if (entry && roster) {
    const rest = { ...roster, operativeIds: roster.operativeIds.filter(id => !operativeIds.includes(id)),
      transportIds: roster.transportIds.filter(id => !transportIds.includes(id)),
      committedPersonalEntryOrders: (roster.committedPersonalEntryOrders ?? []).filter(m => m.transportId !== ship?.id) };
    if (rest.operativeIds.length || rest.transportIds.length) pending[role] = rest;
    else delete pending[role];
  }
  const prisoners = frame.frozenEscortedPrisonerIds ?? Object.values(operatives).filter(op =>
    op.lane === "prisoner" && op.guardedById && (unitIds.includes(op.guardedById) || operativeIds.includes(op.guardedById))).map(op => op.id);
  const host = hosts.sort((a, b) => (a.creationOrdinal ?? 0) - (b.creationOrdinal ?? 0))[0]?.id ?? null;
  const keepHost = (id?: string | null) => id && hosts.some(u => u.id === id) ? id : host;
  // A split cannot leave an orbital attachment with only specialists. Surface
  // attachments may instead fall back to the local mission stack.
  const remainder = Object.values(units).filter(u => {
    if (u.role !== role || u.status !== (first.environId ? "on_map" : "in_orbit") ||
      (u.environId ?? null) !== (first.environId ?? null) || (u.planetId ?? null) !== (first.planetId ?? null) || u.orbitalStackKind === "interception") return false;
    const t = effective(context, u);
    return t.unitClass !== "specialist_ambush" && (first.environId ? t.environCombat > 0 : t.mobile && t.spaceCapable);
  }).sort((a, b) => (a.creationOrdinal ?? 0) - (b.creationOrdinal ?? 0))[0]?.id ?? null;
  for (const op of Object.values(operatives)) {
    if (!op.currentMilitaryUnitId || !unitIds.includes(op.currentMilitaryUnitId) ||
      operativeIds.includes(op.id) || prisoners.includes(op.id)) continue;
    if (!remainder && !first.environId) return fault(state);
    operatives[op.id] = { ...op, currentMilitaryUnitId: remainder, lane: remainder ? "military_stack" : "mission_stack" };
  }
  for (const tr of Object.values(transports)) {
    if (!tr.currentMilitaryUnitId || !unitIds.includes(tr.currentMilitaryUnitId) || transportIds.includes(tr.id)) continue;
    if (!remainder && !first.environId) return fault(state);
    transports[tr.id] = { ...tr, currentMilitaryUnitId: remainder };
  }
  const inTransit = { environId: null, planetId: null, driftSystemId: null, orbitalStackKind: null, movedThisSegment: true };
  for (const id of [...operativeIds, ...prisoners]) {
    const op = operatives[id];
    if (!op || (!prisoners.includes(id) && (op.role !== role || op.movedThisSegment ||
      op.lane === "eliminated" || op.lane === "prisoner" || op.lane === "reserve" || op.disabledThisPhase ||
      (ship && board.movedWithMilitaryThisOperationsPhaseIds?.includes(id)) ||
      (!entry && !recovery && ((op.environId ?? null) !== (first.environId ?? null) || (op.planetId ?? null) !== (first.planetId ?? null)))))) return fault(state);
    operatives[id] = { ...op, ...inTransit, lane: "in_transit", currentMilitaryUnitId: keepHost(op.currentMilitaryUnitId),
      ...(ship && id === mover.pilotId && { transportId: ship.id }) };
  }
  for (const id of transportIds) {
    const tr = transports[id];
    if (!tr || tr.role !== role || tr.movedThisSegment || tr.zone === "removed" || tr.zone === "deck" ||
      (!entry && !recovery && ((tr.environId ?? null) !== (first.environId ?? null) || (tr.planetId ?? null) !== (first.planetId ?? null)))) return fault(state);
    transports[id] = { ...tr, ...inTransit, zone: "in_transit", currentMilitaryUnitId: keepHost(tr.currentMilitaryUnitId) };
  }
  const orbits = { ...province.orbits } as Record<string, Orbits[string]>;
  if (origin.kind === "orbit") {
    const box = orbits[origin.planetId];
    const sides = box?.uninterceptedIdsByRole;
    if (sides) orbits[origin.planetId] = { ...box, uninterceptedIdsByRole: { ...sides, [role]: sides[role].filter(id => !unitIds.includes(id)) } };
  }
  const driftStacks = { ...province.driftStacks };
  if (recovery) delete driftStacks[recovery.id];
  const nextProvince: Province = { ...province, orbits, driftStacks, cargoByCarrier: cargo, pendingOffMapEntryByRole: pending,
    driftRecoveryEligibleStackIds: (province.driftRecoveryEligibleStackIds ?? []).filter(id => id !== recovery?.id),
    ...(!ship && (difficulty > 0n || recovery) && { concealedNav2DeclaredThisSegment: concealed }) };
  let departingBoard: StarSystemBoardState = {
    ...board,
    units,
    operatives,
    transports,
    province: nextProvince,
    movedWithMilitaryThisOperationsPhaseIds: [
      ...new Set([
        ...(board.movedWithMilitaryThisOperationsPhaseIds ?? []),
        ...(!ship ? operativeIds : []),
      ]),
    ],
  };
  if (entry && nextProvince.economy?.scheduledReserveUnitIds?.length) {
    const departingAllIds = [
      ...unitIds,
      ...(order.cargoAssignments ?? []).map((a) => a.groundUnitId),
    ];
    const eco = nextProvince.economy;
    const normalizedBoard = {
      ...departingBoard,
      province: {
        ...nextProvince,
        economy: {
          ...eco,
          poolRemainingByTemplate: eco.poolRemainingByTemplate ?? eco.unitPoolRemaining ?? {},
        },
      },
    } as ProvinceBoard;
    departingBoard = recordProvinceEntryDeparture(normalizedBoard, departingAllIds, context.campaign);
  }
  const alloc = allocateId({ ...state, board: departingBoard }, "frame", "province_move");
  const flight: Flight = { transitId: alloc.id, moverRole: role, parentContinuationKind: kind, origin, destination,
    originSystemId: from, targetSystemId: to, path: route.path, difficulty: String(difficulty), concealed,
    unitIds, operativeIds, transportIds, declaredItemIds: mover.declaredItemIds ?? [], frozenEscortedPrisonerIds: prisoners,
    ...(ship && { transportId: ship.id, pilotId: mover.pilotId! }) };
  return needsInterrupt(board, flight, origin) ? interrupt(alloc.state, frame, flight, "departure")
    : jump(alloc.state, frame, flight, context);
}

function jump(state: GameState, frame: Parent, f: Flight, context: Context): Result {
  const board = state.board!;
  const difficulty = BigInt(f.difficulty);
  if (!difficulty) return arrive(state, frame, f, context);
  const operatives = { ...board.operatives };
  const character = (id: string) => findCharacterDef(context.campaign, operatives[id]?.characterDefId ?? id);
  for (const id of f.operativeIds) operatives[id] = { ...operatives[id]!, detected: false };
  let next: GameState = { ...state, board: { ...board, operatives } };
  const fleet = f.unitIds.map(id => ({ ...effective(context, board.units[id]!), unitId: id }));
  const profile = fleet.length ? computeMilitaryHyperjumpProfile(fleet,
    f.operativeIds.some(id => (character(id)?.spaceLeadership ?? 0) > 0), f.concealed) : null;
  const navigation = profile?.effectiveNavigation ??
    BigInt(character(f.pilotId!)!.navigation) + BigInt(findTransportDef(context.campaign, f.transportId!)?.hyperjumpNavBonus ?? 0);
  if (f.moverRole === "hegemony" && !f.concealed) {
    for (const unit of fleet) {
      const { state: granted, grant } = addRevealGrant(next, unit.unitId, "insurgent",
        { kind: "end_of_hyperjump", transitId: f.transitId });
      const scoped = { ...grant, scope: "unit" as const };
      next = { ...granted, revealGrants: [...(next.revealGrants ?? []), scoped] };
      next = appendDomainEvent(next, "military.hyperjump_strength_revealed", f.moverRole, "insurgent",
        { unitId: unit.unitId, spaceCombat: unit.spaceCombat }).state;
    }
  }
  const draw = navigation > difficulty ? null : rollDieRouted(next.rng, 6, { legacyStream: "dice", v3Domain: "movement" });
  if (draw) next = { ...next, rng: draw.next };
  const { cell } = roll(difficulty, navigation, draw?.value);
  next = appendDomainEvent(next, "space.hyperjump_resolved", f.moverRole, f.moverRole, {
    path: f.path, cell, difficulty: f.difficulty, navigation: String(navigation), die: draw?.value ?? null,
  }).state;
  if (cell === "-") return arrive(next, frame, f, context);
  const severity = cell.startsWith("1") ? "minor" : "deep";
  if (cell.length === 1) return settle(next, frame, f, context, severity);
  if (!profile) {
    const tr = board.transports[f.transportId!]!;
    if (cell === "2E" || tr.damaged) return settle(next, frame, f, context, severity, [], true);
    next = { ...next, board: { ...next.board!, transports: { ...board.transports, [tr.id]: { ...tr, damaged: true } } } };
    return settle(next, frame, f, context, severity);
  }
  const loss: Loss = { severity, eligibleUnitIds: profile.eligibleLossUnits.map(u => u.unitId),
    count: cell === "2E" ? profile.lossE : profile.lossD };
  return prompt(next, { ...frame, flight: f, loss, frozenEscortedPrisonerIds: f.frozenEscortedPrisonerIds },
    "space.allocateLosses", { eligibleUnitIds: loss.eligibleUnitIds, lossCeiling: loss.count,
      lossSource: { kind: "hyperjump", transitId: f.transitId } });
}

function arrive(state: GameState, frame: Parent, f: Flight, context: Context): Result {
  return needsInterrupt(state.board!, f, f.destination) ? interrupt(state, frame, f, "arrival")
    : settle(state, frame, f, context);
}

function expire(state: GameState, flight: Flight, context: Context): GameState {
  const retain = context.ruleset.config.variantFlags.persistInspectedMobileVisibility;
  return { ...state, revealGrants: (state.revealGrants ?? []).flatMap(g => {
    if (g.expiry.kind !== "end_of_hyperjump" || g.expiry.transitId !== flight.transitId) return [g];
    return retain && state.board!.units[g.targetEntityId] ? [{ ...g, expiry: { kind: "permanent" as const } }] : [];
  }) };
}

function settle(state: GameState, frame: Parent, f: Flight, context: Context, severity?: Drift["severity"],
  selected: readonly string[] = [], destroyed = false): Result {
  const board = state.board!;
  const role = f.moverRole;
  const province: Province = board.province!;
  const units = { ...board.units };
  const transports = { ...board.transports };
  const operatives = { ...board.operatives };
  const possessions = { ...board.possessions };
  const cargo = { ...province.cargoByCarrier } as Record<string, readonly string[]>;
  const ordinary = f.unitIds.filter(id => effective(context, units[id]!).unitClass !== "specialist_ambush");
  const hosts = ordinary.filter(id => !selected.includes(id)).sort((a, b) =>
    (units[a]!.creationOrdinal ?? 0) - (units[b]!.creationOrdinal ?? 0));
  const wiped = destroyed || (!!f.unitIds.length && (ordinary.length ? !hosts.length : selected.length === f.unitIds.length));
  const survivors = wiped ? [] : f.unitIds.filter(id => !selected.includes(id));
  let next = state;
  const lost = wiped ? f.unitIds : selected;
  const lostAll = lost.flatMap(id => [id, ...(cargo[id] ?? [])]);
  let returnedBoard: ProvinceBoard = {
    ...board,
    units,
    province: {
      ...province,
      economy: {
        ...province.economy,
        poolRemainingByTemplate: province.economy?.poolRemainingByTemplate ?? province.economy?.unitPoolRemaining ?? {},
      },
    },
  } as ProvinceBoard;
  for (const id of lostAll) {
    const u = returnedBoard.units[id];
    if (!u) continue;
    next = appendDomainEvent(next, "unit.eliminated", role, "public",
      { unitId: id, templateId: u.templateId, role, reason: "hyperjump" }).state;
    returnedBoard = returnToProvincePool(returnedBoard, id, context.campaign);
    delete cargo[id];
  }
  const postUnits = { ...returnedBoard.units };
  const driftStacks = { ...province.driftStacks };
  const orbits = { ...returnedBoard.province.orbits } as Record<string, Orbits[string]>;
  const surface = !severity && f.destination.kind === "environ" ? f.destination.environId : null;
  const orbit = !severity && !surface && !wiped ? f.destination.planetId : null;
  const location = { environId: wiped ? null : surface, planetId: orbit, driftSystemId: !wiped && severity ? f.targetSystemId : null,
    orbitalStackKind: orbit ? "unintercepted" as const : null };
  if (!wiped && severity) {
    const alloc = allocateId(next, "entity", "drift");
    next = alloc.state;
    driftStacks[alloc.id] = { driftSystemId: f.targetSystemId, originSystemId: f.originSystemId, severity,
      enteredPlayerTurnOrdinal: province.clock.playerTurnOrdinal, memberUnitIds: survivors,
      operativeIds: f.operativeIds, transportIds: f.transportIds, ...(f.transportId && { transportId: f.transportId }) } satisfies Drift;
  }
  if (orbit && survivors.length) {
    const box = orbits[orbit] ?? { interceptionStack: null, pdbTemporarilySuppressed: false };
    const sides = box.uninterceptedIdsByRole ?? { insurgent: [], hegemony: [] };
    orbits[orbit] = { ...box, uninterceptedIdsByRole: { ...sides, [role]: [...sides[role], ...survivors] } };
  }
  for (const id of survivors) postUnits[id] = { ...postUnits[id]!, ...location,
    status: severity ? "in_drift" : orbit ? "in_orbit" : "on_map" };
  const reattach = (id?: string | null) => id && hosts.includes(id) ? id : hosts[0] ?? null;
  for (const id of [...f.operativeIds, ...f.frozenEscortedPrisonerIds]) {
    const op = operatives[id]!;
    const prisoner = f.frozenEscortedPrisonerIds.includes(id);
    operatives[id] = { ...op, ...location, currentMilitaryUnitId: reattach(op.currentMilitaryUnitId),
      lane: wiped ? "eliminated" : prisoner ? "prisoner" : f.transportId ? "mission_stack" : "military_stack",
      guardedById: wiped ? null : prisoner && op.guardedById && lost.includes(op.guardedById) ? hosts[0]! : op.guardedById,
      ...(wiped && { transportId: null, detected: false }) };
  }
  for (const id of f.transportIds) {
    const tr = transports[id]!;
    transports[id] = { ...tr, ...location, currentMilitaryUnitId: reattach(tr.currentMilitaryUnitId),
      zone: wiped ? "removed" : severity ? "in_drift" : orbit ? "in_orbit" : "on_map",
      ...(wiped && { ownerOperativeId: null, damaged: true }) };
  }
  if (wiped) for (const p of Object.values(possessions)) {
    if (p.ownerOperativeId && operatives[p.ownerOperativeId]?.lane === "eliminated")
      possessions[p.id] = { ...p, zone: "removed", ownerOperativeId: null, declaredInContext: null };
  }
  next = {
    ...next,
    board: {
      ...next.board!,
      units: postUnits,
      operatives,
      possessions,
      transports,
      ...(returnedBoard.publicEliminatedUnitCountsByTemplate !== undefined
        ? { publicEliminatedUnitCountsByTemplate: returnedBoard.publicEliminatedUnitCountsByTemplate }
        : {}),
      ...(returnedBoard.publicEliminatedUnitCountsByAffinity !== undefined
        ? { publicEliminatedUnitCountsByAffinity: returnedBoard.publicEliminatedUnitCountsByAffinity }
        : {}),
      province: {
        ...province,
        economy: returnedBoard.province.economy,
        orbits,
        driftStacks,
        cargoByCarrier: cargo,
      },
    },
  };
  next = expire(next, f, context);
  if (lostAll.length || wiped) next = pruneDanglingRevealGrants(next);
  return resume(next, frame, context);
}

function canLoad(context: Context, carrier: UnitState, ground: UnitState, used: number) {
  const t = effective(context, carrier);
  const g = effective(context, ground);
  const limit = context.ruleset.config.corrections.cargoCapacityPolicy === "template_capacity" ? t.transportCapacity ?? 0 : 1;
  return used < limit && t.mobile && t.spaceCapable && t.unitClass !== "specialist_ambush" && t.environCombat >= 1 &&
    !g.mobile && g.environCombat === 1 && g.spaceCombat === 0;
}

function preMove(state: GameState, frame: Parent, context: Context, action: GameAction): Result {
  const board = state.board!;
  const province = board.province!;
  const role = province.clock.activeRole;
  const ledger = (province.preMoveLedger ?? {}) as Ledger;
  const operatives = { ...board.operatives };
  const transports = { ...board.transports };
  const units = { ...board.units };
  const cargo = { ...province.cargoByCarrier } as Record<string, readonly string[]>;
  const host = (u: UnitState) => {
    const t = effective(context, u);
    return u.role === role && t.mobile && t.spaceCapable && t.unitClass !== "specialist_ambush";
  };
  let preMoveLedger = { ...ledger };
  if (action.kind === "space.loadTransport") {
    const { carrierUnitId, groundUnitId } = action.payload as { carrierUnitId: string; groundUnitId: string };
    const carrier = units[carrierUnitId], ground = units[groundUnitId];
    const key = carrierUnitId + ":" + groundUnitId;
    const loaded = ledger.loadedPairKeys ?? [];
    if (!carrier || !ground || carrier.role !== role || ground.role !== role || carrier.movedThisSegment ||
      ground.movedThisSegment || carrier.status !== "on_map" || ground.status !== "on_map" ||
      carrier.environId !== ground.environId || loaded.includes(key) ||
      !canLoad(context, carrier, ground, cargo[carrierUnitId]?.length ?? 0)) return fault(state);
    units[groundUnitId] = { ...ground, status: "loaded_cargo", carrierUnitId, environId: null };
    cargo[carrierUnitId] = [...(cargo[carrierUnitId] ?? []), groundUnitId];
    const replacement = Object.values(units).filter(u => u.status === "on_map" && u.environId === carrier.environId && host(u))
      .sort((a, b) => (a.creationOrdinal ?? 0) - (b.creationOrdinal ?? 0))[0]!;
    for (const op of Object.values(operatives)) if (op.currentMilitaryUnitId === groundUnitId)
      operatives[op.id] = { ...op, currentMilitaryUnitId: replacement.id };
    for (const tr of Object.values(transports)) if (tr.currentMilitaryUnitId === groundUnitId)
      transports[tr.id] = { ...tr, currentMilitaryUnitId: replacement.id };
    preMoveLedger.loadedPairKeys = [...loaded, key];
  } else {
    const { operativeId, destination } = action.payload as { operativeId: string; destination: { kind: string; unitId?: string } };
    const op = operatives[operativeId];
    const u = units[destination?.unitId ?? ""];
    const visited = ledger.visitedTransferTargetsByOperative ?? {};
    const key = destination?.unitId ?? destination?.kind;
    if (!op || op.role !== role || op.movedThisSegment || !destination || visited[operativeId]?.includes(key) ||
      (op.lane !== "mission_stack" && op.lane !== "military_stack")) return fault(state);
    if (destination.kind === "military_unit") {
      if (!u || !host(u) || u.movedThisSegment || (u.environId ?? null) !== (op.environId ?? null) || (u.planetId ?? null) !== (op.planetId ?? null) ||
        !board.startOfTurnMilitaryUnitIdsByActor?.[operativeId]?.includes(u.id)) return fault(state);
      operatives[op.id] = { ...op, lane: "military_stack", currentMilitaryUnitId: u.id, orbitalStackKind: u.orbitalStackKind ?? null };
    } else {
      if (destination.kind !== (op.environId ? "mission_stack" : "orbit_detach")) return fault(state);
      operatives[op.id] = { ...op, lane: "mission_stack", currentMilitaryUnitId: null, orbitalStackKind: null };
    }
    preMoveLedger.visitedTransferTargetsByOperative = { ...visited, [operativeId]: [...(visited[operativeId] ?? []), key] };
  }
  return nextWindow({ ...state, board: { ...board, units, operatives, transports,
    province: { ...province, preMoveLedger, cargoByCarrier: cargo } } }, { ...frame, preMove: true }, context);
}

function handleMovement(state: GameState, frame: Parent, services: HandlerServices, input: FrameStepInput): Result {
  const { context } = services;
  const province = state.board?.province;
  if (!province) return fault(state);
  const { flight, loss } = frame;
  if (input.kind === "child_complete" && flight && !loss) {
    if (input.result.status === "cancelled" || input.result.payload["intercepted"] || input.result.payload["destroyed"])
      return resume(expire(state, flight, context), frame, context);
    const survivors = flight.unitIds.filter(id => state.board!.units[id]?.status === "in_transit");
    if (flight.unitIds.length && !survivors.length) return resume(expire(state, flight, context), frame, context);
    const remaining = { ...flight, unitIds: survivors,
      frozenEscortedPrisonerIds: flight.frozenEscortedPrisonerIds.filter(id =>
        state.board!.operatives[id]?.lane === "in_transit"),
      operativeIds: flight.operativeIds.filter(id => state.board!.operatives[id]?.lane === "in_transit"),
      transportIds: flight.transportIds.filter(id => state.board!.transports[id]?.zone === "in_transit") };
    if (flight.transportId && !remaining.transportIds.length) return resume(expire(state, flight, context), frame, context);
    return frame.leg === "departure" ? jump(state, frame, remaining, context) : settle(state, frame, remaining, context);
  }
  if (input.kind === "enter" && !flight) return nextWindow(state, frame, context);
  if (input.kind !== "action" || input.role !== province.clock.activeRole) return fault(state);
  const { action } = input;
  if (flight && loss && action.kind === "space.allocateLosses") {
    const { selectedUnitIds, source } = action.payload as { selectedUnitIds: string[]; source?: { kind: string; transitId: string } };
    if (!Array.isArray(selectedUnitIds) || selectedUnitIds.length !== loss.count ||
      new Set(selectedUnitIds).size !== loss.count || selectedUnitIds.some(id => !loss.eligibleUnitIds.includes(id)) ||
      (source && (source.kind !== "hyperjump" || source.transitId !== flight.transitId))) return fault(state);
    return settle(state, frame, flight, context, loss.severity, selectedUnitIds);
  }
  if (flight || frame.kind === "province_offmap_entry") return fault(state);
  if (frame.kind === "province_drift_recovery") {
    if (action.kind !== "space.recoverDrift" || action.payload["pass"]) return fault(state);
    return depart(state, frame, context, action.kind, action.payload);
  }
  const personal = province.clock.phase === "character_movement";
  const roster = province.pendingOffMapEntryByRole?.[input.role] as Roster | undefined;
  const pendingEntry = (province.economy?.pendingPurchases as readonly Batch[] | undefined)
    ?.some(b => b.role === input.role && b.committedEntryOrders?.length);
  const preMoveAction = action.kind === "space.loadTransport" || action.kind === "space.transferCharacters";
  if (!frame.preMove && !preMoveAction && (recoverable(state.board!).length || (!personal && pendingEntry))) return fault(state);
  if (personal && roster?.committedPersonalEntryOrders?.length && !(action.payload as Order).mover?.entryRouteId) return fault(state);
  if (action.payload["pass"] || action.payload["done"] || action.payload["select_move"] === "end_movement") {
    if (!personal && !frame.preMove && !preMoveAction) {
      const reset: Province = { ...province, concealedNav2DeclaredThisSegment: null };
      return finish({ ...state, board: { ...state.board!, province: reset } }, frame);
    }
    return finish(state, frame);
  }
  if (preMoveAction)
    return personal || frame.preMove === false ? fault(state) : preMove(state, frame, context, action);
  if (frame.preMove || (action.kind !== "space.hyperjump" &&
    action.kind !== (personal ? "ops.move" : "space.move"))) return fault(state);
  if (action.kind === "ops.move") {
    const order = action.payload as Order & { mode?: string; destinationEnvironId?: string; originEnvironId?: string };
    const environId = order.destinationEnvironId ?? (order.destination?.kind === "environ" ? order.destination.environId : undefined);
    const planetId = environId && findPlanetIdForEnviron(state.board!, environId);
    if (order.mode === "foot") {
      const ids = order.passengerIds ?? [];
      if (!planetId || !environId || !order.originEnvironId || new Set(ids).size !== ids.length ||
        ids.some(id => state.board!.movedWithMilitaryThisOperationsPhaseIds?.includes(id))) return fault(state);
      const result = movementFrameHandler(state, { kind: "movement", frameId: frame.frameId, role: input.role,
        mode: "foot", originEnvironId: order.originEnvironId, destinationEnvironId: environId, cohortIds: ids,
        passengerIds: ids, escortUnitIds: [], transportId: null, stage: "in_transit", consumedMovementEntityIds: [] },
      services, { kind: "enter" });
      return result.step.kind === "complete" ? resume(result.state, frame, context) : result;
    }
    if (planetId && environId) return depart(state, frame, context, action.kind,
      { ...order, destination: { kind: "environ", planetId, environId } });
  }
  return depart(state, frame, context, action.kind, action.payload);
}

export const handleProvinceDriftRecoveryFrame: FrameHandler<"province_drift_recovery"> = handleMovement;
export const handleProvinceOffmapEntryFrame: FrameHandler<"province_offmap_entry"> = handleMovement;
export const handleProvinceInterplanetaryMoveFrame: FrameHandler<"province_interplanetary_move"> = handleMovement;
