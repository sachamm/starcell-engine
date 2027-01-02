import type { EntityId, EnvironId, OperativeId, SystemId, TransportId } from "../../core/ids.js";
import {
  canPilotRelocateHq,
  getHqRelocationCost,
  isEnvironHqEligibleForRelocation,
  isEnvironHqEligibleForSetup,
  isEnvironPubliclyHqEligibleForSweep,
} from "./eligibility.js";
import {
  initiateHqRelocation,
  resolveHqSweep,
  selectSetupHq,
  validateHqRelocationInit,
  validateHqSweep,
} from "./relocatable.js";
import type {
  HqDecisionHandlerResult,
  HqDecisionKind,
  HqDecisionPayloadMap,
  HqRelocationInitInput,
  HqSiteCandidate,
  HqState,
  HqSweepMode,
  HqSweepInput,
} from "./types.js";

export const HQ_DECISION_KINDS: readonly HqDecisionKind[] = Object.freeze([
  "hq.setupSelect",
  "hq.initiateRelocation",
  "hq.sweep",
]);

export interface HqSetupLegalContext {
  readonly sites: readonly HqSiteCandidate[];
}

export interface HqRelocationLegalContext {
  readonly availableBalance?: number;
  readonly sites: readonly HqSiteCandidate[];
  readonly transports: readonly (Partial<import("./types.js").CourierProfile> & {
    readonly transportId: TransportId;
    readonly pilotId: OperativeId;
    readonly pilotNavigation: number;
    readonly pilotOwnsTransport: boolean;
    readonly transportDamaged: boolean;
    readonly reachableEnvironIds?: readonly EnvironId[];
    readonly reachableSystemIds?: readonly SystemId[];
  })[];
  readonly originSystemId?: string;
  readonly currentTurn: number;
  readonly currentPlayerTurnOrdinal: number;
  readonly isStartOfInsurgentCharacterMovement: boolean;
}

function isDestinationReachableByTransport(
  transport: HqRelocationLegalContext["transports"][number],
  site: HqSiteCandidate,
): boolean {
  if (
    transport.reachableEnvironIds !== undefined &&
    !transport.reachableEnvironIds.includes(site.environId)
  ) {
    return false;
  }
  if (
    transport.reachableSystemIds !== undefined &&
    !transport.reachableSystemIds.includes(site.systemId)
  ) {
    return false;
  }
  return true;
}

export interface HqSweepLegalContext {
  readonly tableOverrides?: HqSweepInput["tableOverrides"];
  readonly defendingInsurgentMilitaryByEnviron?: Readonly<Record<EnvironId, number>>;
  readonly sites: readonly HqSiteCandidate[];
  readonly isHegemonyOpposingSearchPhase: boolean;
  readonly searchGroupsByEnviron: Readonly<
    Record<
      EnvironId,
      readonly {
        readonly mode: HqSweepMode;
        readonly searcherIds: readonly EntityId[];
        readonly declaredItemIds?: readonly EntityId[];
        readonly rawSearchStrength: number;
        readonly alreadySearched: boolean;
      }[]
    >
  >;
  readonly currentTurn: number;
  readonly currentPlayerTurnOrdinal: number;
}

/**
 * Legal action builders for the 3 HQ DecisionKinds.
 * Note: `buildLegalHqSweeps` uses ONLY public site eligibility — zero legality oracle.
 */
export function buildLegalHqSetupSelections(
  state: HqState,
  ctx: HqSetupLegalContext,
): readonly HqDecisionPayloadMap["hq.setupSelect"][] {
  if (state.mode === "disabled" || state.locationEnvironId !== null) {
    return Object.freeze([]);
  }
  return Object.freeze(
    ctx.sites
      .filter((site) => isEnvironHqEligibleForSetup(site))
      .map((site) => Object.freeze({ environId: site.environId })),
  );
}

export function buildLegalHqRelocations(
  state: HqState,
  ctx: HqRelocationLegalContext,
): readonly HqDecisionPayloadMap["hq.initiateRelocation"][] {
  if (
    state.mode !== "relocatable_extension" ||
    state.destroyed ||
    state.locationEnvironId === null ||
    state.inTransit !== null ||
    !ctx.isStartOfInsurgentCharacterMovement ||
    state.cooldownRemainingPlayerTurns > 0 ||
    ctx.currentPlayerTurnOrdinal < state.nextEligiblePlayerTurnOrdinal ||
    (ctx.availableBalance ?? state.insurgentPrivateBalance) < getHqRelocationCost(state.tier)
  ) {
    return Object.freeze([]);
  }

  const eligibleTransports = ctx.transports.filter((t) =>
    canPilotRelocateHq({
      pilotNavigation: t.pilotNavigation,
      pilotOwnsTransport: t.pilotOwnsTransport,
      transportDamaged: t.transportDamaged,
    }),
  );
  if (eligibleTransports.length === 0) {
    return Object.freeze([]);
  }

  const actions: HqDecisionPayloadMap["hq.initiateRelocation"][] = [];
  for (const site of ctx.sites) {
    if (site.environId === state.locationEnvironId) continue;
    if (!isEnvironHqEligibleForRelocation(site)) continue;
    for (const transport of eligibleTransports) {
      if (!isDestinationReachableByTransport(transport, site)) continue;
      actions.push(
        Object.freeze({
          relocate: true,
          destinationPlanetId: site.planetId,
          destinationEnvironId: site.environId,
          ...(transport.attemptBreakOffOnDeparture !== undefined &&
            { attemptBreakOffOnDeparture: transport.attemptBreakOffOnDeparture }),
          ...(transport.attemptBreakOffOnArrival !== undefined &&
            { attemptBreakOffOnArrival: transport.attemptBreakOffOnArrival }),
          transportId: transport.transportId,
          pilotId: transport.pilotId,
        }),
      );
    }
  }
  return Object.freeze(actions);
}

export function buildLegalHqSweeps(
  state: HqState,
  ctx: HqSweepLegalContext,
): readonly HqDecisionPayloadMap["hq.sweep"][] {
  if (state.mode !== "relocatable_extension" || !ctx.isHegemonyOpposingSearchPhase) {
    return Object.freeze([]);
  }
  const actions: HqDecisionPayloadMap["hq.sweep"][] = [];
  for (const site of ctx.sites) {
    if (!isEnvironPubliclyHqEligibleForSweep(site)) continue;
    const groups = ctx.searchGroupsByEnviron[site.environId] ?? [];
    for (const group of groups) {
      if (group.alreadySearched || group.searcherIds.length === 0) continue;
      actions.push(
        Object.freeze({
          environId: site.environId,
          mode: group.mode,
          ...(group.mode === "character" && { operativeIds: Object.freeze([...group.searcherIds]),
            ...(group.declaredItemIds && { declaredItemIds: group.declaredItemIds }) }),
        }),
      );
    }
  }
  return Object.freeze(actions);
}

export function handleHqSetupSelect(
  state: HqState,
  payload: HqDecisionPayloadMap["hq.setupSelect"],
  ctx: HqSetupLegalContext,
): HqDecisionHandlerResult {
  const site = ctx.sites.find((s) => s.environId === payload.environId);
  if (site === undefined) {
    return { ok: false, code: "UNKNOWN_ENVIRON", message: `Unknown environ ${payload.environId}.` };
  }
  const res = selectSetupHq(state, site);
  if (!res.ok) return res;
  return { ok: true, state: res.state };
}

export function handleHqInitiateRelocation(
  state: HqState,
  payload: HqDecisionPayloadMap["hq.initiateRelocation"],
  ctx: HqRelocationLegalContext,
  departureOutcome: HqRelocationInitInput["departureOutcome"],
): HqDecisionHandlerResult {
  const site = ctx.sites.find((s) => s.environId === payload.destinationEnvironId);
  if (site === undefined) {
    return {
      ok: false,
      code: "UNKNOWN_ENVIRON",
      message: `Unknown destination environ ${payload.destinationEnvironId}.`,
    };
  }
  if (payload.destinationPlanetId !== undefined && payload.destinationPlanetId !== site.planetId) {
    return { ok: false, code: "INVALID_DESTINATION", message: "Destination planet and environ do not match." };
  }
  const transport = ctx.transports.find(
    (t) => t.transportId === payload.transportId && t.pilotId === payload.pilotId,
  );
  if (transport === undefined) {
    return {
      ok: false,
      code: "UNKNOWN_TRANSPORT_OR_PILOT",
      message: "Transport and pilot pair not found.",
    };
  }
  const initInput: HqRelocationInitInput = {
    ...transport,
    attemptBreakOffOnDeparture: payload.attemptBreakOffOnDeparture ?? false,
    attemptBreakOffOnArrival: payload.attemptBreakOffOnArrival ?? false,
    interSystem: ctx.originSystemId !== undefined && ctx.originSystemId !== site.systemId,
    destination: site,
    transportId: transport.transportId,
    pilotId: transport.pilotId,
    pilotNavigation: transport.pilotNavigation,
    pilotOwnsTransport: transport.pilotOwnsTransport,
    transportDamaged: transport.transportDamaged,
    currentTurn: ctx.currentTurn,
    currentPlayerTurnOrdinal: ctx.currentPlayerTurnOrdinal,
    isStartOfInsurgentCharacterMovement: ctx.isStartOfInsurgentCharacterMovement,
    departureOutcome,
    destinationReachableByTransport: isDestinationReachableByTransport(transport, site),
  };
  const funded = ctx.availableBalance === undefined ? state : { ...state, insurgentPrivateBalance: ctx.availableBalance };
  const err = validateHqRelocationInit(funded, initInput);
  if (err !== null) return err;
  const res = initiateHqRelocation(funded, initInput);
  if (!res.ok) return res;
  return { ok: true, state: res.state, detail: res };
}

export function handleHqSweep(
  state: HqState,
  payload: HqDecisionPayloadMap["hq.sweep"] & { readonly searcherIds?: readonly EntityId[] },
  ctx: HqSweepLegalContext,
  die?: number,
): HqDecisionHandlerResult {
  const site = ctx.sites.find((s) => s.environId === payload.environId);
  if (site === undefined) {
    return { ok: false, code: "UNKNOWN_ENVIRON", message: `Unknown environ ${payload.environId}.` };
  }
  if (payload.mode === "military" && (payload.operativeIds !== undefined || payload.declaredItemIds?.length ||
      payload.searcherIds !== undefined)) {
    return { ok: false, code: "INVALID_SEARCH_GROUP", message: "Military sweeps commit only surface units." };
  }
  const ids = payload.operativeIds ?? payload.searcherIds ?? [];
  const items = payload.declaredItemIds ?? [];
  if (new Set(ids).size !== ids.length || new Set(items).size !== items.length) {
    return { ok: false, code: "INVALID_SEARCH_GROUP", message: "Duplicate participant or declaration." };
  }
  const groups = ctx.searchGroupsByEnviron[payload.environId] ?? [];
  const group = groups.find(
    (g) =>
      g.mode === payload.mode &&
      (g.mode === "military" || (g.searcherIds.length === ids.length &&
        g.searcherIds.every(id => ids.includes(id)) && items.length === (g.declaredItemIds?.length ?? 0) &&
        g.declaredItemIds?.every(id => items.includes(id)) !== false)),
  );
  if (group === undefined) {
    return { ok: false, code: "INVALID_SEARCH_GROUP", message: "Search group not found in environ." };
  }
  const defenders = ctx.defendingInsurgentMilitaryByEnviron?.[site.environId];
  const sweepInput = {
    ...(ctx.tableOverrides && { tableOverrides: ctx.tableOverrides }),
    declaredItemIds: items,
    ...(defenders === undefined ? {} : { defendingInsurgentMilitary: defenders }),
    site,
    mode: group.mode,
    searcherIds: group.searcherIds,
    rawSearchStrength: group.rawSearchStrength,
    isHegemonyOpposingSearchPhase: ctx.isHegemonyOpposingSearchPhase,
    alreadySearchedByGroupInEnviron: group.alreadySearched,
    currentTurn: ctx.currentTurn,
    currentPlayerTurnOrdinal: ctx.currentPlayerTurnOrdinal,
    ...(die !== undefined ? { die } : {}),
  };
  const err = validateHqSweep(state, sweepInput);
  if (err !== null) return err;
  const res = resolveHqSweep(state, sweepInput);
  if (!res.ok) return res;
  return { ok: true, state: res.state, detail: res };
}
