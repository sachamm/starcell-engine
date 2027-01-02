import type {
  PossessionClassification,
  PossessionDef,
  TransportDef,
} from "../../core/campaign.js";
import { compareOrdinal } from "../../core/canonical.js";
import type { DomainEvent } from "../../core/events.js";
import type { EnvironId, OperativeId, PossessionId, Role, TransportId } from "../../core/ids.js";
import type { GameState, OperativeState, PossessionState, TransportState } from "../../core/state.js";
import type { RuleContext } from "../contracts.js";
import {
  appendDomainEvent,
  clearDanglingPrisonerGuards,
  findCharacterDef,
  findPossessionDef,
  findTransportDef,
  getActualController,
  getOperativesInEnviron,
  getUnitsInEnviron,
  pruneMissionGroupsToActiveMembers,
  requireBoard,
} from "../effects/helpers.js";
import { oppositeRole } from "../queries/tables.js";

/**
 * Resolves PossessionClassification according to `ruleset.config.corrections.possessionClassification`
 * (`faq` vs `as_printed`, ERR-18).
 */
export function getPossessionClassification(
  def: PossessionDef,
  context: RuleContext,
): PossessionClassification {
  const profile = context.ruleset.config.corrections.possessionClassification;
  return def.classificationByProfile[profile];
}

/**
 * Counts transport passenger slots used by an operative's owned possessions (ERR-12, ERR-18).
 */
export function countPossessionPassengerSlots(
  state: GameState,
  operativeId: OperativeId,
  context: RuleContext,
): number {
  const board = requireBoard(state);
  let slots = 0;
  for (const pos of Object.values(board.possessions)) {
    if (pos.zone !== "owned" || pos.ownerOperativeId !== operativeId) continue;
    const def = findPossessionDef(context.campaign, pos.id);
    if (def === undefined) continue;
    if (getPossessionClassification(def, context).countsAsPassenger) {
      slots += 1;
    }
  }
  return slots;
}

/**
 * Checks whether an operative can hold an additional possession of `possessionId`
 * respecting `maxPerOperative` under the active classification profile (ERR-18).
 */
export function canOperativeHoldPossession(
  state: GameState,
  operativeId: OperativeId,
  possessionId: PossessionId,
  context: RuleContext,
): boolean {
  const board = requireBoard(state);
  const def = findPossessionDef(context.campaign, possessionId);
  if (def === undefined) return false;
  const cls = getPossessionClassification(def, context);
  if (cls.maxPerOperative === null) return true;

  let currentSameKind = 0;
  for (const pos of Object.values(board.possessions)) {
    if (pos.zone !== "owned" || pos.ownerOperativeId !== operativeId || pos.id === possessionId) {
      continue;
    }
    const otherDef = findPossessionDef(context.campaign, pos.id);
    if (otherDef === undefined) continue;
    if (getPossessionClassification(otherDef, context).kind === cls.kind) {
      currentSameKind += 1;
    }
  }
  return currentSameKind < cls.maxPerOperative;
}

type ProvincePossessionState = PossessionState & { readonly inoperative?: boolean };

/**
 * Purges `revealGrants` and `lastKnownByRole` entries for a retired Province substitute,
 * removes it from `board.operatives`, and increments `retiredSubstituteCountByRole[role]`.
 * No-op on Tier 1 (`board.province === undefined`) or non-substitute operatives.
 */
export function retireProvinceSubstitute(
  state: GameState,
  operativeId: OperativeId,
): GameState {
  const board = requireBoard(state);
  if (board.province === undefined) return state;
  const op = board.operatives[operativeId];
  if (op === undefined || op.isSubstitute !== true) return state;

  const { [operativeId]: _removed, ...remainingOps } = board.operatives;
  const prevCounts = board.retiredSubstituteCountByRole ?? { insurgent: 0, hegemony: 0 };
  const nextRetiredCounts = {
    insurgent: prevCounts.insurgent ?? 0,
    hegemony: prevCounts.hegemony ?? 0,
    [op.role]: (prevCounts[op.role] ?? 0) + 1,
  };

  const nextRevealGrants =
    state.revealGrants !== undefined
      ? state.revealGrants.filter((g) => g.targetEntityId !== operativeId)
      : undefined;
  const nextLastKnownByRole =
    state.lastKnownByRole !== undefined
      ? {
          insurgent: state.lastKnownByRole.insurgent.filter((s) => s.entityId !== operativeId),
          hegemony: state.lastKnownByRole.hegemony.filter((s) => s.entityId !== operativeId),
        }
      : undefined;

  return clearDanglingPrisonerGuards(
    pruneMissionGroupsToActiveMembers({
      ...state,
      ...(nextRevealGrants !== undefined ? { revealGrants: nextRevealGrants } : {}),
      ...(nextLastKnownByRole !== undefined ? { lastKnownByRole: nextLastKnownByRole } : {}),
      board: {
        ...board,
        operatives: remainingOps,
        retiredSubstituteCountByRole: nextRetiredCounts,
      },
    }),
  );
}

/**
 * Disposal Path #1 (Appendix B.1):
 * Single-use expended / breakdown failure / Dd transport at arrival / unstacked transport
 * -> return to Possession Deck.
 */
export function disposeReturnToDeck(
  state: GameState,
  entity: { readonly kind: "possession"; readonly id: PossessionId } | { readonly kind: "transport"; readonly id: TransportId },
  actorRole: Role | null,
): { readonly state: GameState; readonly events: readonly DomainEvent[] } {
  const board = requireBoard(state);
  const isProvince = board.province !== undefined;
  if (entity.kind === "possession") {
    const pos = board.possessions[entity.id];
    if (pos === undefined) return { state, events: [] };
    const nextPos: ProvincePossessionState = {
      ...pos,
      zone: "deck",
      ownerOperativeId: null,
      declaredInContext: null,
      ...(isProvince ? { inoperative: false } : {}),
    };
    const nextState: GameState = {
      ...state,
      board: {
        ...board,
        possessions: { ...board.possessions, [pos.id]: nextPos },
      },
    };
    const ev = appendDomainEvent(nextState, "possession.returned_to_deck", actorRole, "public", {
      possessionId: pos.id,
    });
    return { state: ev.state, events: [ev.event] };
  }

  const tr = board.transports[entity.id];
  if (tr === undefined) return { state, events: [] };
  const nextOps = { ...board.operatives };
  if (tr.ownerOperativeId !== null && nextOps[tr.ownerOperativeId] !== undefined) {
    const owner = nextOps[tr.ownerOperativeId]!;
    if (owner.transportId === tr.id) {
      nextOps[owner.id] = { ...owner, transportId: null };
    }
  }
  const nextTr: TransportState = {
    ...tr,
    zone: "deck",
    environId: null,
    ownerOperativeId: null,
    damaged: false,
    ...(isProvince
      ? {
          planetId: null,
          driftSystemId: null,
          currentMilitaryUnitId: null,
          orbitalStackKind: null,
          pendingNonRepairableReturnAtCheckpoint: false,
        }
      : {}),
  };
  const nextState: GameState = {
    ...state,
    board: {
      ...board,
      transports: { ...board.transports, [tr.id]: nextTr },
      operatives: nextOps,
    },
  };
  const ev = appendDomainEvent(nextState, "transport.returned_to_deck", actorRole, "public", {
    transportId: tr.id,
  });
  return { state: ev.state, events: [ev.event] };
}

/**
 * Disposal Path #2 (Appendix B.1):
 * Detection `E` -> permanently removed from play (transport + all aboard + all possessions).
 */
export function disposeDetectionElimination(
  state: GameState,
  transportId: TransportId,
  aboardOperativeIds: readonly OperativeId[],
  actorRole: Role | null,
): { readonly state: GameState; readonly events: readonly DomainEvent[] } {
  const board = requireBoard(state);
  const nextTransports = { ...board.transports };
  const nextOps = { ...board.operatives };
  const nextPoss = { ...board.possessions };

  const tr = nextTransports[transportId];
  if (tr !== undefined) {
    nextTransports[tr.id] = {
      ...tr,
      zone: "removed",
      environId: null,
      ownerOperativeId: null,
      damaged: true,
    };
  }

  const aboardSet = new Set(aboardOperativeIds);
  const retiredSubstitutes: OperativeId[] = [];
  for (const opId of aboardSet) {
    const op = nextOps[opId];
    if (op === undefined) continue;
    if (board.province !== undefined && op.isSubstitute === true) {
      retiredSubstitutes.push(opId);
    }
    nextOps[opId] = {
      ...op,
      lane: "eliminated",
      environId: null,
      detected: false,
      transportId: null,
      guardedById: null,
    };
  }

  for (const pos of Object.values(nextPoss)) {
    if (pos.ownerOperativeId !== null && aboardSet.has(pos.ownerOperativeId) && pos.zone === "owned") {
      nextPoss[pos.id] = {
        ...pos,
        zone: "removed",
        ownerOperativeId: null,
        declaredInContext: null,
      };
    }
  }

  let nextState: GameState = clearDanglingPrisonerGuards(
    pruneMissionGroupsToActiveMembers({
      ...state,
      board: {
        ...board,
        transports: nextTransports,
        operatives: nextOps,
        possessions: nextPoss,
      },
    }),
  );
  for (const subId of retiredSubstitutes) {
    nextState = retireProvinceSubstitute(nextState, subId);
  }
  const ev = appendDomainEvent(nextState, "transport.destroyed_in_detection", actorRole, "public", {
    transportId,
    eliminatedOperativeIds:
      board.province !== undefined ? [...aboardSet] : [...aboardSet].sort(compareOrdinal),
  });
  return { state: ev.state, events: [ev.event] };
}

/**
 * Disposal Path #5 (Appendix B.1):
 * Exclusive Hegemony officer transport unstacked from its exclusive pilot -> permanently removed.
 */
export function disposeExclusiveTransportIfUnstacked(
  state: GameState,
  transportId: TransportId,
  context: RuleContext,
): { readonly state: GameState; readonly removed: boolean; readonly events: readonly DomainEvent[] } {
  const board = requireBoard(state);
  const tr = board.transports[transportId];
  const trDef: TransportDef | undefined = findTransportDef(context.campaign, transportId);
  if (tr === undefined || trDef?.exclusivePilotId === undefined || tr.zone !== "on_map") {
    return { state, removed: false, events: [] };
  }
  const pilot = board.operatives[trDef.exclusivePilotId];
  const stackedWithPilot =
    pilot !== undefined &&
    (pilot.lane === "military_stack" || pilot.lane === "mission_stack") &&
    pilot.environId === tr.environId &&
    pilot.transportId === tr.id;
  if (stackedWithPilot) {
    return { state, removed: false, events: [] };
  }

  const nextState: GameState = {
    ...state,
    board: {
      ...board,
      transports: {
        ...board.transports,
        [tr.id]: {
          ...tr,
          zone: "removed",
          environId: null,
          ownerOperativeId: null,
        },
      },
    },
  };
  const ev = appendDomainEvent(nextState, "transport.exclusive_removed", tr.role, "public", {
    transportId: tr.id,
    exclusivePilotId: trDef.exclusivePilotId,
  });
  return { state: ev.state, removed: true, events: [ev.event] };
}

/**
 * Disposal Paths #3 & #4 (Appendix B.1):
 * Operative killed (#3) -> non-transport possessions permanently removed;
 * Operative captured (#4) -> non-transport possessions confiscated permanently by captor;
 * In both cases, exclusive transport -> removed (#5), else transport reassigned to co-located
 * friendly operative or friendly military in Environ, else returned to deck (#1).
 */
export function disposeOperativeEquipment(
  state: GameState,
  operativeId: OperativeId,
  cause: "killed" | "captured",
  context: RuleContext,
  options?: {
    readonly captorRole?: Role;
    readonly reassignTransportToOperativeId?: OperativeId | null;
  },
): { readonly state: GameState; readonly events: readonly DomainEvent[] } {
  const board = requireBoard(state);
  const op = board.operatives[operativeId];
  if (op === undefined) return { state, events: [] };

  const events: DomainEvent[] = [];
  const nextPoss = { ...board.possessions };
  for (const pos of Object.values(board.possessions)) {
    if (pos.ownerOperativeId === operativeId && pos.zone === "owned") {
      nextPoss[pos.id] =
        cause === "killed"
          ? { ...pos, zone: "removed", ownerOperativeId: null, declaredInContext: null }
          : {
              ...pos,
              zone: "confiscated",
              ownerOperativeId: null,
              confiscatedByRole: options?.captorRole ?? oppositeRole(op.role),
              declaredInContext: null,
            };
    }
  }

  let nextState: GameState = {
    ...state,
    board: {
      ...board,
      possessions: nextPoss,
    },
  };

  if (op.transportId !== null) {
    const trId = op.transportId;
    const trDef = findTransportDef(context.campaign, trId);
    const curBoard = requireBoard(nextState);
    const tr = curBoard.transports[trId];
    if (tr !== undefined) {
      if (trDef?.exclusivePilotId === operativeId) {
        // Path #5: exclusive transport permanently removed
        nextState = {
          ...nextState,
          board: {
            ...curBoard,
            transports: {
              ...curBoard.transports,
              [trId]: { ...tr, zone: "removed", environId: null, ownerOperativeId: null },
            },
            operatives: {
              ...curBoard.operatives,
              [operativeId]: { ...curBoard.operatives[operativeId]!, transportId: null },
            },
          },
        };
        const ev = appendDomainEvent(nextState, "transport.exclusive_removed", op.role, "public", {
          transportId: trId,
        });
        nextState = ev.state;
        events.push(ev.event);
      } else {
        const eligibleCoLocated =
          op.environId !== null
            ? getOperativesInEnviron(curBoard, op.environId, op.role).filter(
                (o) =>
                  o.id !== operativeId &&
                  (o.lane === "military_stack" || o.lane === "mission_stack") &&
                  o.transportId === null,
              )
            : [];
        const chosenRecipient =
          options?.reassignTransportToOperativeId !== undefined &&
          options.reassignTransportToOperativeId !== null
            ? eligibleCoLocated.find((o) => o.id === options.reassignTransportToOperativeId)
            : eligibleCoLocated[0];

        if (chosenRecipient !== undefined) {
          nextState = {
            ...nextState,
            board: {
              ...curBoard,
              transports: {
                ...curBoard.transports,
                [trId]: { ...tr, ownerOperativeId: chosenRecipient.id },
              },
              operatives: {
                ...curBoard.operatives,
                [operativeId]: { ...curBoard.operatives[operativeId]!, transportId: null },
                [chosenRecipient.id]: { ...chosenRecipient, transportId: trId },
              },
            },
          };
        } else if (
          op.environId !== null &&
          getUnitsInEnviron(curBoard, op.environId, op.role).length > 0
        ) {
          nextState = {
            ...nextState,
            board: {
              ...curBoard,
              transports: {
                ...curBoard.transports,
                [trId]: { ...tr, ownerOperativeId: null },
              },
              operatives: {
                ...curBoard.operatives,
                [operativeId]: { ...curBoard.operatives[operativeId]!, transportId: null },
              },
            },
          };
        } else {
          // Unstacked transport returns to deck (Path #1)
          const ret = disposeReturnToDeck(nextState, { kind: "transport", id: trId }, op.role);
          nextState = ret.state;
          events.push(...ret.events);
        }
      }
    }
  }

  return { state: nextState, events };
}

/**
 * Rearranges possessions and transports among co-located operatives (ERR-11 for Insurgent,
 * SS-POS-12 for Hegemony standard transports).
 */
export function rearrangePossessionsAndTransports(
  state: GameState,
  role: Role,
  possessionAssignments: Readonly<Record<PossessionId, OperativeId>>,
  transportAssignments: Readonly<Record<TransportId, OperativeId>>,
  context: RuleContext,
): { readonly ok: true; readonly state: GameState } | { readonly ok: false; readonly reason: string } {
  const board = requireBoard(state);

  // ERR-11: Only Insurgent may rearrange possessions (at start of Insurgent Mission Phase)
  if (role === "hegemony" && Object.keys(possessionAssignments).length > 0) {
    return { ok: false, reason: "Hegemony cannot rearrange possession cards." };
  }

  const nextPoss = { ...board.possessions };
  for (const [posId, targetOpId] of Object.entries(possessionAssignments)) {
    const pos = board.possessions[posId];
    if (pos === undefined || pos.zone !== "owned" || pos.ownerOperativeId === null) {
      return { ok: false, reason: `Possession "${posId}" is not owned.` };
    }
    const fromOp = board.operatives[pos.ownerOperativeId];
    const toOp = board.operatives[targetOpId];
    if (fromOp === undefined || toOp === undefined || fromOp.role !== role || toOp.role !== role) {
      return { ok: false, reason: "Possession reassignment requires friendly operatives." };
    }
    if (
      fromOp.environId === null ||
      fromOp.environId !== toOp.environId ||
      (toOp.lane !== "military_stack" && toOp.lane !== "mission_stack")
    ) {
      return { ok: false, reason: "Operatives must be co-located in the same Environ to swap possessions." };
    }
    nextPoss[posId] = { ...pos, ownerOperativeId: targetOpId };
  }

  // Validate maxPerOperative after applying full assignment map
  const tempState: GameState = { ...state, board: { ...board, possessions: nextPoss } };
  for (const [posId, targetOpId] of Object.entries(possessionAssignments)) {
    if (!canOperativeHoldPossession(tempState, targetOpId, posId, context)) {
      return {
        ok: false,
        reason: `Operative "${targetOpId}" exceeds possession limit for "${posId}".`,
      };
    }
  }

  const nextTransports = { ...board.transports };
  const nextOps = { ...board.operatives };

  for (const [trId, targetOpId] of Object.entries(transportAssignments)) {
    const tr = board.transports[trId];
    const trDef = findTransportDef(context.campaign, trId);
    if (tr === undefined || tr.zone !== "on_map" || tr.role !== role) {
      return { ok: false, reason: `Transport "${trId}" is not available on map.` };
    }
    if (trDef?.exclusivePilotId !== undefined && trDef.exclusivePilotId !== targetOpId) {
      return { ok: false, reason: `Exclusive transport "${trId}" cannot be reassigned.` };
    }
    const toOp = nextOps[targetOpId];
    if (
      toOp === undefined ||
      toOp.role !== role ||
      toOp.environId !== tr.environId ||
      (toOp.lane !== "military_stack" && toOp.lane !== "mission_stack")
    ) {
      return { ok: false, reason: "Target operative must be co-located with the transport." };
    }
    const prevOwnerId = tr.ownerOperativeId;
    if (
      prevOwnerId !== null &&
      prevOwnerId !== targetOpId &&
      nextOps[prevOwnerId] !== undefined &&
      nextOps[prevOwnerId]!.transportId === trId
    ) {
      nextOps[prevOwnerId] = { ...nextOps[prevOwnerId]!, transportId: null };
    }
    nextTransports[trId] = { ...tr, ownerOperativeId: targetOpId };
    nextOps[targetOpId] = { ...toOp, transportId: trId };
  }

  // Enforce max 1 transport per operative
  const transportCountByOp = new Map<OperativeId, number>();
  for (const tr of Object.values(nextTransports)) {
    if (tr.zone === "on_map" && tr.ownerOperativeId !== null) {
      const c = (transportCountByOp.get(tr.ownerOperativeId) ?? 0) + 1;
      if (c > 1) {
        return { ok: false, reason: `Operative "${tr.ownerOperativeId}" cannot own more than 1 transport.` };
      }
      transportCountByOp.set(tr.ownerOperativeId, c);
    }
  }

  return {
    ok: true,
    state: {
      ...state,
      board: {
        ...board,
        possessions: nextPoss,
        transports: nextTransports,
        operatives: nextOps,
      },
    },
  };
}

/**
 * Hegemony End-of-Turn Elite Officer Transport Replacement (SS-POS-13, ERR-20).
 */
export function findEligibleEliteOfficerTransportRecipients(
  state: GameState,
  context: RuleContext,
): readonly OperativeState[] {
  const board = requireBoard(state);
  const isProvince = board.province !== undefined;
  const scenario = context.campaign.scenarios.find((s) => s.id === state.scenarioId);
  const startingHegTransports = scenario?.startingForces.hegemony.transportIds.length ?? 0;
  const activeHegTransports = Object.values(board.transports).filter(
    (t) =>
      t.role === "hegemony" &&
      (t.zone === "on_map" ||
        t.zone === "in_transit" ||
        (isProvince && (t.zone === "in_orbit" || t.zone === "in_drift"))),
  ).length;
  if (activeHegTransports >= startingHegTransports) {
    return [];
  }

  const eligible: OperativeState[] = [];
  for (const op of Object.values(board.operatives)) {
    if (
      op.role !== "hegemony" ||
      (op.lane !== "military_stack" && op.lane !== "mission_stack") ||
      op.environId === null ||
      op.transportId !== null
    ) {
      continue;
    }
    const charDef = findCharacterDef(context.campaign, op.characterDefId ?? op.id);
    if (charDef?.eliteOfficer !== true) continue;
    const env = board.environs[op.environId];
    if (env === undefined) continue;
    if (getActualController(board, env.planetId) === "hegemony") {
      eligible.push(op);
    }
  }
  return isProvince ? eligible : eligible.sort((a, b) => compareOrdinal(a.id, b.id));
}

export function grantReplacementStandardTransport(
  state: GameState,
  operativeId: OperativeId,
  context: RuleContext,
): { readonly state: GameState; readonly transportId: TransportId | null; readonly events: readonly DomainEvent[] } {
  const board = requireBoard(state);
  const isProvince = board.province !== undefined;
  const op = board.operatives[operativeId];
  if (op === undefined || op.environId === null || op.transportId !== null) {
    return { state, transportId: null, events: [] };
  }
  const reusableTr = Object.values(board.transports)
    .filter((t) => {
      if (t.role !== "hegemony" || t.zone !== "deck") return false;
      const def = findTransportDef(context.campaign, t.id);
      return def?.reusableReplacementPool === true;
    })
    .sort((a, b) => compareOrdinal(a.id, b.id))[0];

  if (reusableTr === undefined) {
    return { state, transportId: null, events: [] };
  }

  const nextState: GameState = {
    ...state,
    board: {
      ...board,
      transports: {
        ...board.transports,
        [reusableTr.id]: {
          ...reusableTr,
          zone: "on_map",
          environId: op.environId,
          ownerOperativeId: operativeId,
          damaged: false,
          ...(isProvince
            ? {
                planetId: null,
                driftSystemId: null,
                currentMilitaryUnitId: null,
                orbitalStackKind: null,
                pendingNonRepairableReturnAtCheckpoint: false,
              }
            : {}),
        },
      },
      operatives: {
        ...board.operatives,
        [operativeId]: {
          ...op,
          transportId: reusableTr.id,
        },
      },
    },
  };
  const ev = appendDomainEvent(nextState, "transport.replacement_granted", "hegemony", "public", {
    operativeId,
    transportId: reusableTr.id,
    environId: op.environId,
  });
  return { state: ev.state, transportId: reusableTr.id, events: [ev.event] };
}
