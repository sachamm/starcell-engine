import { compareOrdinal } from "../../core/canonical.js";
import type { DetectionFrame, ReactionFrame } from "../../core/frames.js";
import type { EntityId, EnvironId, OperativeId, PlanetId, Role, StackLane, TransportId, UnitId } from "../../core/ids.js";
import { rollDieRouted } from "../../core/rng-adapter.js";
import type { GameState, OperativeState, StarSystemBoardState, TransportState, UnitState } from "../../core/state.js";
import {
  resolveEffectiveUnitTemplate,
  unitCanDescendFromOrbitToSurface,
  unitCanOccupySurface,
} from "../../core/unit-resolve.js";
import type { FrameHandler } from "../contracts.js";
import { activateDetectionLeg, detectionModifiers } from "./detection.js";
import { isDetectionOptional } from "../policies/index.js";
import type { ProvinceFlightFrame } from "../province/orbital-detection.js";
import { clearDanglingPrisonerGuards } from "../effects/helpers.js";
import {
  resolveTransportLandingDisposition,
  validateAttachmentPartition,
  type PartitionAttachment,
  type PartitionUnit,
} from "../legal/boarding.js";
import {
  allocateFrameId,
  appendDomainEvent,
  applyMissionStackContagion,
  findCharacterDef,
  findEnvironDef,
  findTransportDef,
  findUnitTemplate,
  getActualController,
  getOnMapUnitsInEnviron,
  getOperativesInEnviron,
  makePrompt,
  opponentOf,
  requireBoard,
} from "../politics/state-helpers.js";
import { computeEnvironStackingUsage } from "../queries/stacking.js";
import { lookupPdbSpaceProfile } from "../queries/tables/pdb-space.js";
import { classifyOrbitalLanding } from "../province/landings.js";
import {
  buildOrbitalDetectionProfile,
  resolveOrbitalDetectionRoll,
  type OrbitalUnitContribution,
} from "../province/orbital-detection.js";
import {
  buildRakingFireProfile,
  resolveFleetDetachAttack,
  resolveRakingFireRoll,
} from "../province/space-combat.js";

interface PendingProvinceOrbitReaction {
  readonly destinationEnvironId: EnvironId;
  readonly planetId: PlanetId;
  readonly nextConsumed: readonly EnvironId[];
  readonly nextUsed: readonly EntityId[];
  readonly unitId?: UnitId;
  readonly leaderId?: OperativeId | null;
  readonly crossingId?: EntityId;
  readonly transportId?: TransportId;
  readonly pilotId?: OperativeId;
  readonly passengerIds?: readonly OperativeId[];
  readonly targetLane?: StackLane;
  readonly detachmentStrength?: number;
  readonly transportShields?: number;
  readonly transportOffense?: number;
  readonly pilotNavigation?: number;
  readonly detected?: boolean;
  readonly accumulatedDamage?: number;
}

interface ProvinceReactionRuntimeFrame extends ReactionFrame {
  readonly provinceSubStage?: "idle" | "await_rake_fire" | "await_fleet_detach" | "await_detection";
  readonly pendingOrbitReaction?: PendingProvinceOrbitReaction | null;
}

/**
 * Computes eligible reaction destination Environs frozen at entry to Reaction Segment (SS-RCT-01):
 * Environs containing >= 1 Phasing military unit OR >= 1 detected Phasing mission_stack operative.
 */
export function computeEligibleReactionDestinations(
  state: GameState,
  phasingRole: Role,
): readonly EnvironId[] {
  const board = requireBoard(state);
  const eligible: EnvironId[] = [];
  for (const envId of Object.keys(board.environs).sort(compareOrdinal)) {
    const phasingUnits = getOnMapUnitsInEnviron(board, envId, phasingRole);
    const detectedMissionOps = getOperativesInEnviron(
      board,
      envId,
      phasingRole,
      "mission_stack",
    ).filter((op) => op.detected);
    if (phasingUnits.length > 0 || detectedMissionOps.length > 0) {
      eligible.push(envId);
    }
  }
  return eligible;
}

function toProvincePartitionUnit(
  unit: UnitState,
  campaign: Parameters<typeof findUnitTemplate>[0],
): PartitionUnit | null {
  const rawTpl = findUnitTemplate(campaign, unit.templateId);
  if (rawTpl === undefined) return null;
  const eff = resolveEffectiveUnitTemplate(rawTpl, "province");
  return {
    id: unit.id,
    role: unit.role,
    status: unit.status,
    orbitalStackKind: unit.orbitalStackKind ?? null,
    mobile: eff.mobile,
    spaceCapable: eff.spaceCapable ?? (eff.mobile && eff.spaceCombat > 0),
    spaceCombat: eff.spaceCombat,
    environCombat: eff.environCombat,
    ...(eff.unitClass !== undefined ? { unitClass: eff.unitClass } : {}),
    ...(unit.creationOrdinal !== undefined ? { creationOrdinal: unit.creationOrdinal } : {}),
  };
}

function collectReactionOriginAttachments(
  board: StarSystemBoardState,
  campaign: Parameters<typeof findCharacterDef>[0],
  origin: { readonly kind: "orbit"; readonly planetId: PlanetId } | { readonly kind: "environ"; readonly environId: EnvironId },
  role: Role,
): readonly PartitionAttachment[] {
  const list: PartitionAttachment[] = [];
  const turnStartByActor = board.startOfTurnMilitaryUnitIdsByActor ?? {};

  for (const op of Object.values(board.operatives)) {
    const inOrigin =
      origin.kind === "orbit"
        ? op.environId === null && op.planetId === origin.planetId && op.orbitalStackKind === "unintercepted"
        : op.environId === origin.environId;
    if (op.role === role && inOrigin && (op.lane === "military_stack" || op.lane === "mission_stack")) {
      const def = findCharacterDef(campaign, op.id);
      const startIds = turnStartByActor[op.id];
      list.push({
        id: op.id,
        kind: "operative",
        role: op.role,
        currentMilitaryUnitId: op.currentMilitaryUnitId ?? null,
        lane: op.lane,
        leadership: def?.leadership ?? 0,
        ...(startIds !== undefined ? { startOfTurnMilitaryUnitIds: startIds } : {}),
      });
    }
  }

  for (const tr of Object.values(board.transports)) {
    const inOrigin =
      origin.kind === "orbit"
        ? tr.zone === "in_orbit" && tr.planetId === origin.planetId && tr.orbitalStackKind === "unintercepted"
        : tr.zone === "on_map" && tr.environId === origin.environId;
    if (tr.role === role && inOrigin) {
      const startIds = turnStartByActor[tr.id];
      list.push({
        id: tr.id,
        kind: "transport",
        role: tr.role,
        currentMilitaryUnitId: tr.currentMilitaryUnitId ?? null,
        zone: tr.zone,
        damaged: tr.damaged,
        nonRepairable: tr.nonRepairable === true,
        ownerOperativeId: tr.ownerOperativeId,
        ...(startIds !== undefined ? { startOfTurnMilitaryUnitIds: startIds } : {}),
      });
    }
  }

  return list;
}

function finalizeProvinceOrbitMilitaryLanding(
  state: GameState,
  frame: ProvinceReactionRuntimeFrame,
  pending: PendingProvinceOrbitReaction,
  remainingDestinations: readonly EnvironId[],
): { readonly state: GameState; readonly step: ReturnType<FrameHandler<"reaction">>["step"] } {
  const board = requireBoard(state);
  const unitId = pending.unitId!;
  const leaderId = pending.leaderId ?? null;
  const destId = pending.destinationEnvironId;
  const nextUnits: Record<UnitId, UnitState> = { ...board.units };
  const nextOps: Record<OperativeId, OperativeState> = { ...board.operatives };

  const unit = nextUnits[unitId];
  if (unit !== undefined && unit.status !== "eliminated") {
    nextUnits[unitId] = {
      ...unit,
      status: "on_map",
      environId: destId,
      planetId: null,
      orbitalStackKind: null,
      reactedThisSegment: true,
    };
    for (const u of Object.values(board.units)) {
      if (u.status === "loaded_cargo" && u.carrierUnitId === unitId) {
        nextUnits[u.id] = { ...u, environId: destId, planetId: null };
      }
    }
  }

  if (leaderId !== null && nextOps[leaderId] !== undefined) {
    nextOps[leaderId] = {
      ...nextOps[leaderId]!,
      environId: destId,
      planetId: null,
      orbitalStackKind: null,
      lane: "military_stack",
      currentMilitaryUnitId: unitId,
    };
  }

  let nextState: GameState = clearDanglingPrisonerGuards({
    ...state,
    board: { ...board, units: nextUnits, operatives: nextOps },
  });
  nextState = appendDomainEvent(nextState, {
    kind: "reaction.moved",
    actorRole: frame.reactingRole,
    visibility: "public",
    payload: {
      destinationEnvironId: destId,
      unitId,
      leaderId,
      originKind: "orbit",
      reactionAllowed: false,
    },
  });

  const updatedFrame: ProvinceReactionRuntimeFrame = {
    ...frame,
    consumedDestinationIds: pending.nextConsumed,
    usedMoverIds: pending.nextUsed,
    provinceSubStage: "idle",
    pendingOrbitReaction: null,
  };
  return promptNextReactionOrComplete(
    nextState,
    updatedFrame,
    remainingDestinations.filter((id) => id !== destId),
  );
}

function finalizeProvinceOrbitTransportLanding(
  state: GameState,
  frame: ProvinceReactionRuntimeFrame,
  pending: PendingProvinceOrbitReaction,
  remainingDestinations: readonly EnvironId[],
  detected: boolean,
  damaged: boolean,
): { readonly state: GameState; readonly step: ReturnType<FrameHandler<"reaction">>["step"] } {
  const board = requireBoard(state);
  const transportId = pending.transportId!;
  const pilotId = pending.pilotId!;
  const passengerIds = pending.passengerIds ?? [];
  const destId = pending.destinationEnvironId;
  const targetLane = pending.targetLane ?? "mission_stack";
  const nextOps: Record<OperativeId, OperativeState> = { ...board.operatives };
  const nextTransports: Record<TransportId, TransportState> = { ...board.transports };

  const transport = nextTransports[transportId];
  const riders = [pilotId, ...passengerIds];
  for (const opId of riders) {
    const op = nextOps[opId];
    if (op !== undefined) {
      nextOps[opId] = {
        ...op,
        environId: destId,
        planetId: null,
        orbitalStackKind: null,
        lane: targetLane,
        currentMilitaryUnitId: null,
        detected,
      };
    }
  }

  let emitNonRepairableReturn = false;
  if (transport !== undefined) {
    const disp = resolveTransportLandingDisposition(
      {
        id: transport.id,
        damaged,
        nonRepairable: transport.nonRepairable === true,
        ownerOperativeId: transport.ownerOperativeId,
      },
      "environ",
      null,
    );
    if (disp.disposition === "return_to_deck") {
      nextTransports[transportId] = {
        ...transport,
        zone: "deck",
        environId: null,
        planetId: null,
        driftSystemId: null,
        damaged: false,
        pendingNonRepairableReturnAtCheckpoint: false,
        ownerOperativeId: null,
        currentMilitaryUnitId: null,
        orbitalStackKind: null,
      };
      if (disp.clearOwnerTransportIdForOperativeId !== null && nextOps[disp.clearOwnerTransportIdForOperativeId] !== undefined) {
        nextOps[disp.clearOwnerTransportIdForOperativeId] = {
          ...nextOps[disp.clearOwnerTransportIdForOperativeId]!,
          transportId: null,
        };
      }
      emitNonRepairableReturn = true;
    } else {
      nextTransports[transportId] = {
        ...transport,
        zone: "on_map",
        environId: destId,
        planetId: null,
        driftSystemId: null,
        currentMilitaryUnitId: null,
        orbitalStackKind: null,
        damaged,
      };
    }
  }

  let updatedBoard = { ...board, operatives: nextOps, transports: nextTransports };
  if (targetLane === "mission_stack") {
    updatedBoard = applyMissionStackContagion(updatedBoard, destId, frame.reactingRole);
  }
  let nextState: GameState = clearDanglingPrisonerGuards({ ...state, board: updatedBoard });
  if (emitNonRepairableReturn) {
    nextState = appendDomainEvent(nextState, {
      kind: "transport.non_repairable_returned_to_deck",
      actorRole: frame.reactingRole,
      visibility: "public",
      payload: { transportId, planetId: pending.planetId },
    });
  }
  nextState = appendDomainEvent(nextState, {
    kind: "reaction.moved",
    actorRole: frame.reactingRole,
    visibility: "public",
    payload: {
      destinationEnvironId: destId,
      operativeId: pilotId,
      transportId,
      passengerIds,
      targetLane,
      originKind: "orbit",
      reactionAllowed: false,
    },
  });

  const updatedFrame: ProvinceReactionRuntimeFrame = {
    ...frame,
    consumedDestinationIds: pending.nextConsumed,
    usedMoverIds: pending.nextUsed,
    provinceSubStage: "idle",
    pendingOrbitReaction: null,
  };
  return promptNextReactionOrComplete(
    nextState,
    updatedFrame,
    remainingDestinations.filter((id) => id !== destId),
  );
}

/**
 * Handles `ReactionFrame` (SS-RCT-01..06 & Province Seg 5 orbit-origin reactions):
 * - Freezes eligible destinations at segment entry, each consumed at most once & revalidated before use.
 * - `reactionAllowed: false` on all reaction moves.
 * - Tier 1 (`board.province === undefined`): 100% bit-identical to Star System Edition.
 * - Province (`board.province !== undefined`):
 *   - Supports orbit-origin military unit reactions (blocking + raking gated on `orbitalReactionBlockingAndRaking`,
 *     never `base.fire`; enforces `validateAttachmentPartition` with `isReaction: true`).
 *   - Supports orbit-origin independent personal transport reactions with `passengerIds` (no blocking, no `base.fire`,
 *     no `space.rakeFire`; orbital detection + Fleet Detachment on `*`).
 *   - Enforces `validateAttachmentPartition` (`isReaction: true`) on surface-origin military reactions and forbids
 *     passengers on surface-origin personal transport reactions.
 */
export const reactionFrameHandler: FrameHandler<"reaction"> = (
  state,
  rawFrame,
  services,
  input,
) => {
  const frame = rawFrame as ProvinceReactionRuntimeFrame;
  const board = requireBoard(state);
  const phasingRole = opponentOf(frame.reactingRole);
  const config = services.context.ruleset.config;
  const isProvince = board.province !== undefined;

  // Revalidate remaining eligible destinations
  const remainingDestinations = frame.eligibleDestinationIds.filter((envId) => {
    if (frame.consumedDestinationIds.includes(envId)) {
      return false;
    }
    const phasingUnits = getOnMapUnitsInEnviron(board, envId, phasingRole);
    const detectedMissionOps = getOperativesInEnviron(
      board,
      envId,
      phasingRole,
      "mission_stack",
    ).filter((op) => op.detected);
    return phasingUnits.length > 0 || detectedMissionOps.length > 0;
  });

  if (input.kind === "child_complete") {
    const outcome = input.result.payload["outcome"] as "U" | "D" | "Dd" | "E" | undefined;
    if (isProvince && frame.provinceSubStage === "await_detection") {
      const pending = frame.pendingOrbitReaction;
      if (!pending || !outcome || input.result.status !== "completed")
        return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
      if (outcome === "E") {
        const updated: ProvinceReactionRuntimeFrame = {
          ...frame, consumedDestinationIds: pending.nextConsumed, usedMoverIds: pending.nextUsed,
          provinceSubStage: "idle", pendingOrbitReaction: null,
        };
        return promptNextReactionOrComplete(clearDanglingPrisonerGuards(state), updated,
          remainingDestinations.filter(id => id !== pending.destinationEnvironId));
      }
      return finalizeProvinceOrbitTransportLanding(state, frame, pending, remainingDestinations,
        outcome === "D" || outcome === "Dd", board.transports[pending.transportId!]!.damaged);
    }
    // Returning from intra-planet transport DetectionFrame during reaction
    const survivorIds =
      (input.result.payload["survivorIds"] as readonly OperativeId[] | undefined) ?? [];
    const destId = frame.currentDestinationId;
    let nextState = state;
    if (outcome !== "E" && destId !== null && survivorIds.length > 0) {
      const b2 = requireBoard(nextState);
      const nextOps: Record<OperativeId, OperativeState> = { ...b2.operatives };
      const nextTransports: Record<TransportId, TransportState> = { ...b2.transports };
      for (const opId of survivorIds) {
        const op = nextOps[opId];
        if (op !== undefined) {
          const tId = op.transportId;
          const damaged = tId !== null && nextTransports[tId]?.damaged === true;
          nextOps[opId] = {
            ...op,
            environId: destId,
            lane: "mission_stack",
            transportId: damaged ? null : tId,
          };
          if (tId !== null && nextTransports[tId] !== undefined) {
            nextTransports[tId] = damaged
              ? {
                  ...nextTransports[tId]!,
                  zone: "deck",
                  environId: null,
                  ownerOperativeId: null,
                  damaged: false,
                }
              : {
                  ...nextTransports[tId]!,
                  zone: "on_map",
                  environId: destId,
                };
          }
        }
      }
      let updatedBoard = { ...b2, operatives: nextOps, transports: nextTransports };
      updatedBoard = applyMissionStackContagion(updatedBoard, destId, frame.reactingRole);
      nextState = clearDanglingPrisonerGuards({ ...nextState, board: updatedBoard });
    }

    const updatedFrame: ReactionFrame = {
      ...frame,
      currentDestinationId: null,
    };
    return promptNextReactionOrComplete(nextState, updatedFrame, remainingDestinations);
  }

  if (input.kind === "enter") {
    return promptNextReactionOrComplete(state, frame, remainingDestinations);
  }

  if (input.kind === "action") {
    // Province sub-stage: awaiting `space.rakeFire` for orbit-origin military reaction
    if (isProvince && frame.provinceSubStage === "await_rake_fire" && frame.pendingOrbitReaction) {
      const pending = frame.pendingOrbitReaction;
      const fire = input.action.payload["fire"] === true && input.action.payload["pass"] !== true;
      if (!fire) {
        return finalizeProvinceOrbitMilitaryLanding(state, frame, pending, remainingDestinations);
      }

      const planet = board.planets[pending.planetId];
      const unitId = pending.unitId!;
      const unit = board.units[unitId];
      const rawTpl = unit !== undefined ? findUnitTemplate(services.context.campaign, unit.templateId) : undefined;
      const eff = rawTpl !== undefined ? resolveEffectiveUnitTemplate(rawTpl, "province") : undefined;
      if (planet === undefined || planet.pdbLevel < 1 || unit === undefined || eff === undefined) {
        return finalizeProvinceOrbitMilitaryLanding(state, frame, pending, remainingDestinations);
      }

      const roll = rollDieRouted(state.rng, 6, { legacyStream: "dice", v3Domain: "combat" });
      const rakingProfile = buildRakingFireProfile(planet.pdbLevel as 1 | 2, eff.spaceCombat);
      const rakingRes = resolveRakingFireRoll(rakingProfile, roll.value, config.tableOverrides);

      let nextState: GameState = { ...state, rng: roll.next };
      nextState = appendDomainEvent(nextState, {
        kind: "space.raking_fire_resolved",
        actorRole: phasingRole,
        visibility: "public",
        payload: {
          planetId: pending.planetId,
          crossingId: pending.crossingId,
          die: roll.value,
          targetLossBudget: rakingRes.targetLossBudget,
          firerLossBudget: 0,
        },
      });

      if (eff.unitClass !== "specialist_ambush" && rakingRes.targetLossBudget >= eff.spaceCombat && eff.spaceCombat > 0) {
        // Reacting unit eliminated by raking fire -> eliminate unit, loaded cargo, attached leader; release prisoners to destination
        const b2 = requireBoard(nextState);
        const nextUnits: Record<UnitId, UnitState> = { ...b2.units };
        const nextOps: Record<OperativeId, OperativeState> = { ...b2.operatives };
        nextUnits[unitId] = {
          ...unit,
          status: "eliminated",
          environId: null,
          planetId: null,
          orbitalStackKind: null,
        };
        for (const u of Object.values(b2.units)) {
          if (u.status === "loaded_cargo" && u.carrierUnitId === unitId) {
            nextUnits[u.id] = { ...u, status: "eliminated", environId: null, planetId: null, carrierUnitId: null };
          }
        }
        const guardIds = new Set<EntityId>([unitId]);
        if (pending.leaderId !== undefined && pending.leaderId !== null && nextOps[pending.leaderId] !== undefined) {
          guardIds.add(pending.leaderId);
          nextOps[pending.leaderId] = {
            ...nextOps[pending.leaderId]!,
            lane: "eliminated",
            environId: null,
            planetId: null,
            orbitalStackKind: null,
            currentMilitaryUnitId: null,
          };
        }
        for (const op of Object.values(b2.operatives)) {
          if (op.lane === "prisoner" && op.guardedById !== null && guardIds.has(op.guardedById)) {
            nextOps[op.id] = {
              ...op,
              lane: "mission_stack",
              environId: pending.destinationEnvironId,
              planetId: null,
              orbitalStackKind: null,
              guardedById: null,
              currentMilitaryUnitId: null,
            };
          }
        }
        nextState = clearDanglingPrisonerGuards({
          ...nextState,
          board: { ...b2, units: nextUnits, operatives: nextOps },
        });
        const updatedFrame: ProvinceReactionRuntimeFrame = {
          ...frame,
          consumedDestinationIds: pending.nextConsumed,
          usedMoverIds: pending.nextUsed,
          provinceSubStage: "idle",
          pendingOrbitReaction: null,
        };
        return promptNextReactionOrComplete(
          nextState,
          updatedFrame,
          remainingDestinations.filter((id) => id !== pending.destinationEnvironId),
        );
      }

      return finalizeProvinceOrbitMilitaryLanding(nextState, frame, pending, remainingDestinations);
    }

    // Province sub-stage: awaiting `space.fleetDetachAttack` for orbit-origin personal transport
    if (isProvince && frame.provinceSubStage === "await_fleet_detach" && frame.pendingOrbitReaction) {
      const pending = frame.pendingOrbitReaction;
      const attemptBreakOff = input.action.payload["attemptBreakOff"] === true;
      const roll = rollDieRouted(state.rng, 6, { legacyStream: "dice", v3Domain: "detection" });
      const detachRes = resolveFleetDetachAttack({
        detachmentStrength: pending.detachmentStrength ?? 0,
        transportShields: pending.transportShields ?? 0,
        transportOffense: pending.transportOffense ?? 0,
        shipOffenseInDefensiveEncounters: config.variantFlags.shipOffenseInDefensiveEncounters === true,
        transportDamaged: (pending.accumulatedDamage ?? 0) >= 1,
        pilotNavigation: pending.pilotNavigation ?? 0,
        withdrawRequested: attemptBreakOff,
        die: roll.value,
      });

      let nextState: GameState = { ...state, rng: roll.next };
      nextState = appendDomainEvent(nextState, {
        kind: "space.fleet_detach_resolved",
        actorRole: frame.reactingRole,
        visibility: "public",
        payload: {
          planetId: pending.planetId,
          targetTransportId: pending.transportId,
          attemptBreakOff,
          die: roll.value,
          outcome: detachRes.outcome,
        },
      });

      let totalDamage = pending.accumulatedDamage ?? 0;
      const destroyed = detachRes.outcome === "destroyed" || (detachRes.outcome === "damaged" && totalDamage >= 1);
      if (detachRes.outcome === "damaged") {
        totalDamage += 1;
      }

      if (destroyed) {
        const b2 = requireBoard(nextState);
        const nextOps: Record<OperativeId, OperativeState> = { ...b2.operatives };
        const nextTransports: Record<TransportId, TransportState> = { ...b2.transports };
        const tr = nextTransports[pending.transportId!];
        if (tr !== undefined) {
          nextTransports[tr.id] = {
            ...tr,
            zone: "removed",
            environId: null,
            planetId: null,
            orbitalStackKind: null,
            ownerOperativeId: null,
            currentMilitaryUnitId: null,
          };
        }
        for (const opId of [pending.pilotId!, ...(pending.passengerIds ?? [])]) {
          if (nextOps[opId] !== undefined) {
            nextOps[opId] = {
              ...nextOps[opId]!,
              lane: "eliminated",
              environId: null,
              planetId: null,
              orbitalStackKind: null,
              transportId: null,
            };
          }
        }
        nextState = clearDanglingPrisonerGuards({
          ...nextState,
          board: { ...b2, operatives: nextOps, transports: nextTransports },
        });
        const updatedFrame: ProvinceReactionRuntimeFrame = {
          ...frame,
          consumedDestinationIds: pending.nextConsumed,
          usedMoverIds: pending.nextUsed,
          provinceSubStage: "idle",
          pendingOrbitReaction: null,
        };
        return promptNextReactionOrComplete(
          nextState,
          updatedFrame,
          remainingDestinations.filter((id) => id !== pending.destinationEnvironId),
        );
      }

      return finalizeProvinceOrbitTransportLanding(
        nextState,
        frame,
        pending,
        remainingDestinations,
        pending.detected === true,
        totalDamage >= 1,
      );
    }

    const pass = input.action.payload["pass"] === true;
    if (pass) {
      return {
        state,
        step: {
          kind: "complete",
          result: {
            frameId: frame.frameId,
            kind: "reaction",
            status: "completed",
            payload: { consumedDestinationIds: frame.consumedDestinationIds },
          },
        },
      };
    }

    const destinationEnvironId = input.action.payload["destinationEnvironId"] as EnvironId;
    if (!remainingDestinations.includes(destinationEnvironId)) {
      return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
    }
    const destEnv = board.environs[destinationEnvironId];
    const destDef = findEnvironDef(services.context.campaign, destinationEnvironId);
    if (destEnv === undefined || destDef === undefined) {
      return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
    }

    const unitId = (input.action.payload["unitId"] as UnitId | undefined) ?? null;
    const operativeId = (input.action.payload["operativeId"] as OperativeId | undefined) ?? null;
    const transportId = (input.action.payload["transportId"] as TransportId | undefined) ?? null;
    const targetLane =
      (input.action.payload["targetLane"] as StackLane | undefined) ?? "mission_stack";

    const nextConsumed = [...frame.consumedDestinationIds, destinationEnvironId];
    const nextUsed = [...frame.usedMoverIds];
    const nextUnits: Record<UnitId, UnitState> = { ...board.units };
    const nextOps: Record<OperativeId, OperativeState> = { ...board.operatives };
    const nextTransports: Record<TransportId, TransportState> = { ...board.transports };

    // Case (a) or (b): Military unit (optionally + co-located leader)
    if (unitId !== null) {
      const unit = nextUnits[unitId];
      const rawTpl = unit !== undefined ? findUnitTemplate(services.context.campaign, unit.templateId) : undefined;

      // Province orbit-origin military reaction
      if (isProvince && unit !== undefined && rawTpl !== undefined && unit.status === "in_orbit") {
        const eff = resolveEffectiveUnitTemplate(rawTpl, "province");
        const escortTransportIds =
          (input.action.payload["escortTransportIds"] as readonly TransportId[] | undefined) ?? [];
        if (
          unit.role !== frame.reactingRole ||
          unit.planetId !== destEnv.planetId ||
          frame.usedMoverIds.includes(unitId) ||
          !unitCanDescendFromOrbitToSurface(unit, eff)
        ) {
          return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
        }
        if (operativeId !== null && frame.usedMoverIds.includes(operativeId)) {
          return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
        }

        const existingUsage = computeEnvironStackingUsage(board.units, destinationEnvironId, frame.reactingRole);
        const cargoCount = Object.values(board.units).filter(
          (u) => u.status === "loaded_cargo" && u.carrierUnitId === unitId,
        ).length;
        const unitWeight = eff.unitClass === "specialist_ambush" ? 0 : 1;
        if (existingUsage + unitWeight + cargoCount > destDef.size) {
          return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
        }

        const originUnits = Object.values(board.units)
          .filter(
            (u) =>
              u.role === frame.reactingRole &&
              u.status === "in_orbit" &&
              u.planetId === destEnv.planetId &&
              u.orbitalStackKind === "unintercepted",
          )
          .map((u) => toProvincePartitionUnit(u, services.context.campaign))
          .filter((u): u is PartitionUnit => u !== null);

        const originAttachments = collectReactionOriginAttachments(
          board,
          services.context.campaign,
          { kind: "orbit", planetId: destEnv.planetId },
          frame.reactingRole,
        );

        const partition = validateAttachmentPartition({
          originKind: "orbit",
          movementDomain: "space",
          destinationKind: "environ",
          isReaction: true,
          originUnits,
          departingUnitIds: [unitId],
          allOriginAttachments: originAttachments,
          accompanyingOperativeIds: operativeId !== null ? [operativeId] : [],
          escortTransportIds,
          attachedLeaderId: operativeId,
        });
        if (!partition.ok) {
          return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
        }

        // Apply Clause (iv) remaining orbital attachment reassignments
        for (const rem of partition.remainingHostAssignments) {
          if (rem.kind === "operative" && nextOps[rem.attachmentId] !== undefined) {
            nextOps[rem.attachmentId] = { ...nextOps[rem.attachmentId]!, currentMilitaryUnitId: rem.hostUnitId };
          } else if (rem.kind === "transport" && nextTransports[rem.attachmentId] !== undefined) {
            nextTransports[rem.attachmentId] = { ...nextTransports[rem.attachmentId]!, currentMilitaryUnitId: rem.hostUnitId };
          }
        }

        nextUsed.push(unitId);
        if (operativeId !== null) nextUsed.push(operativeId);

        let workingState: GameState = {
          ...state,
          board: { ...board, operatives: nextOps, transports: nextTransports },
        };

        // Military-only orbital reaction blocking & raking (gated on orbitalReactionBlockingAndRaking)
        const blockingAndRakingEnabled = config.corrections.orbitalReactionBlockingAndRaking !== false;
        const alternateBlockade = config.variantFlags.alternateLandingBlockadeEligibility === true;
        if (blockingAndRakingEnabled) {
          const planetOrbitUnits = Object.values(board.units)
            .filter((u) => u.planetId === destEnv.planetId && u.status === "in_orbit")
            .map((u) => {
              const t = findUnitTemplate(services.context.campaign, u.templateId);
              const e = t !== undefined ? resolveEffectiveUnitTemplate(t, "province") : undefined;
              return {
                id: u.id,
                role: u.role,
                status: u.status,
                orbitalStackKind: u.orbitalStackKind ?? "unintercepted",
                template: {
                  mobile: e?.mobile ?? false,
                  environCombat: e?.environCombat ?? 0,
                  ...(e?.unitClass !== undefined ? { unitClass: e.unitClass } : {}),
                },
              };
            });
          const classification = classifyOrbitalLanding(planetOrbitUnits, frame.reactingRole, alternateBlockade);
          if (classification.availableBlockers >= 1) {
            workingState = appendDomainEvent(workingState, {
              kind: "reaction.blocked",
              actorRole: frame.reactingRole,
              visibility: "public",
              payload: {
                planetId: destEnv.planetId,
                destinationEnvironId,
                blockedCount: 1,
              },
            });
            const updatedFrame: ProvinceReactionRuntimeFrame = {
              ...frame,
              consumedDestinationIds: nextConsumed,
              usedMoverIds: nextUsed,
              provinceSubStage: "idle",
              pendingOrbitReaction: null,
            };
            return promptNextReactionOrComplete(
              workingState,
              updatedFrame,
              remainingDestinations.filter((id) => id !== destinationEnvironId),
            );
          }

          // Check PDB raking fire (never `base.fire` on Province!)
          const planet = board.planets[destEnv.planetId];
          if (planet !== undefined) {
            const controller = getActualController(board, destEnv.planetId, config);
            const pdbProfile = lookupPdbSpaceProfile(planet.pdbLevel, planet.pdbStatus, controller === phasingRole);
            if (pdbProfile.rakingColumn !== null) {
              const crossingId: EntityId = `react_rake_${frame.frameId}_${nextConsumed.length}`;
              const pending: PendingProvinceOrbitReaction = {
                destinationEnvironId,
                planetId: destEnv.planetId,
                nextConsumed,
                nextUsed,
                unitId,
                leaderId: operativeId,
                crossingId,
              };
              const prompted = makePrompt(workingState, phasingRole, "space.rakeFire", {
                planetId: destEnv.planetId,
                crossingId,
                pdbLevel: planet.pdbLevel,
              });
              const updatedFrame: ProvinceReactionRuntimeFrame = {
                ...frame,
                provinceSubStage: "await_rake_fire",
                pendingOrbitReaction: pending,
              };
              return {
                state: prompted.state,
                step: {
                  kind: "await",
                  frame: updatedFrame,
                  decision: { mode: "single", prompt: prompted.prompt },
                },
              };
            }
          }
        }

        const pending: PendingProvinceOrbitReaction = {
          destinationEnvironId,
          planetId: destEnv.planetId,
          nextConsumed,
          nextUsed,
          unitId,
          leaderId: operativeId,
        };
        return finalizeProvinceOrbitMilitaryLanding(workingState, frame, pending, remainingDestinations);
      }

      // Surface-origin military unit reaction (Tier 1 bit-identical + Province validateAttachmentPartition)
      const unitTpl = isProvince && rawTpl !== undefined ? resolveEffectiveUnitTemplate(rawTpl, "province") : rawTpl;
      if (
        unit === undefined ||
        unitTpl === undefined ||
        !unitTpl.mobile ||
        unit.role !== frame.reactingRole ||
        unit.status !== "on_map" ||
        unit.environId === null ||
        unit.environId === destinationEnvironId ||
        frame.usedMoverIds.includes(unitId)
      ) {
        return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
      }
      const originEnv = board.environs[unit.environId];
      if (originEnv === undefined || originEnv.planetId !== destEnv.planetId) {
        return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
      }

      if (isProvince) {
        const escortTransportIds =
          (input.action.payload["escortTransportIds"] as readonly TransportId[] | undefined) ?? [];
        const existingUsage = computeEnvironStackingUsage(board.units, destinationEnvironId, frame.reactingRole);
        const cargoCount = Object.values(board.units).filter(
          (u) => u.status === "loaded_cargo" && u.carrierUnitId === unitId,
        ).length;
        const unitWeight = unitTpl.unitClass === "specialist_ambush" ? 0 : 1;
        if (!unitCanOccupySurface(unitTpl) || existingUsage + unitWeight + cargoCount > destDef.size) {
          return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
        }
        if (operativeId !== null && frame.usedMoverIds.includes(operativeId)) {
          return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
        }

        const originUnits = Object.values(board.units)
          .filter((u) => u.role === frame.reactingRole && u.status === "on_map" && u.environId === unit.environId)
          .map((u) => toProvincePartitionUnit(u, services.context.campaign))
          .filter((u): u is PartitionUnit => u !== null);
        const originAttachments = collectReactionOriginAttachments(
          board,
          services.context.campaign,
          { kind: "environ", environId: unit.environId },
          frame.reactingRole,
        );
        const partition = validateAttachmentPartition({
          originKind: "environ",
          movementDomain: "surface",
          destinationKind: "environ",
          isReaction: true,
          originUnits,
          departingUnitIds: [unitId],
          allOriginAttachments: originAttachments,
          accompanyingOperativeIds: operativeId !== null ? [operativeId] : [],
          escortTransportIds,
          attachedLeaderId: operativeId,
        });
        if (!partition.ok) {
          return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
        }

        nextUnits[unitId] = { ...unit, environId: destinationEnvironId, reactedThisSegment: true };
        for (const u of Object.values(board.units)) {
          if (u.status === "loaded_cargo" && u.carrierUnitId === unitId) {
            nextUnits[u.id] = { ...u, environId: destinationEnvironId };
          }
        }
        nextUsed.push(unitId);

        if (operativeId !== null) {
          nextOps[operativeId] = {
            ...nextOps[operativeId]!,
            environId: destinationEnvironId,
            lane: "military_stack",
            currentMilitaryUnitId: unitId,
          };
          nextUsed.push(operativeId);
        }

        for (const rem of partition.remainingHostAssignments) {
          if (rem.kind === "operative" && nextOps[rem.attachmentId] !== undefined) {
            nextOps[rem.attachmentId] = {
              ...nextOps[rem.attachmentId]!,
              lane: rem.nextLane ?? nextOps[rem.attachmentId]!.lane,
              currentMilitaryUnitId: rem.hostUnitId,
            };
          } else if (rem.kind === "transport" && nextTransports[rem.attachmentId] !== undefined) {
            nextTransports[rem.attachmentId] = {
              ...nextTransports[rem.attachmentId]!,
              currentMilitaryUnitId: rem.hostUnitId,
            };
          }
        }

        let nextState: GameState = clearDanglingPrisonerGuards({
          ...state,
          board: { ...board, units: nextUnits, operatives: nextOps, transports: nextTransports },
        });
        nextState = appendDomainEvent(nextState, {
          kind: "reaction.moved",
          actorRole: frame.reactingRole,
          visibility: "public",
          payload: {
            destinationEnvironId,
            unitId,
            leaderId: operativeId,
            reactionAllowed: false,
          },
        });
        const updatedFrame: ReactionFrame = {
          ...frame,
          consumedDestinationIds: nextConsumed,
          usedMoverIds: nextUsed,
        };
        return promptNextReactionOrComplete(
          nextState,
          updatedFrame,
          remainingDestinations.filter((id) => id !== destinationEnvironId),
        );
      }

      // Tier 1 surface military reaction (100% bit-identical)
      const currentDestUnits = getOnMapUnitsInEnviron(
        board,
        destinationEnvironId,
        frame.reactingRole,
      );
      if (currentDestUnits.length >= destDef.size) {
        return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
      }

      nextUnits[unitId] = {
        ...unit,
        environId: destinationEnvironId,
        reactedThisSegment: true,
      };
      nextUsed.push(unitId);

      if (operativeId !== null) {
        const leader = nextOps[operativeId];
        const leaderDef = findCharacterDef(services.context.campaign, operativeId);
        if (
          leader === undefined ||
          leaderDef === undefined ||
          leader.role !== frame.reactingRole ||
          leader.environId !== unit.environId ||
          leaderDef.leadership < 1 ||
          frame.usedMoverIds.includes(operativeId)
        ) {
          return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
        }
        nextOps[operativeId] = {
          ...leader,
          environId: destinationEnvironId,
          lane: "military_stack",
        };
        nextUsed.push(operativeId);
      }

      let nextState: GameState = clearDanglingPrisonerGuards({
        ...state,
        board: { ...board, units: nextUnits, operatives: nextOps },
      });
      nextState = appendDomainEvent(nextState, {
        kind: "reaction.moved",
        actorRole: frame.reactingRole,
        visibility: "public",
        payload: {
          destinationEnvironId,
          unitId,
          leaderId: operativeId,
          reactionAllowed: false,
        },
      });
      const updatedFrame: ReactionFrame = {
        ...frame,
        consumedDestinationIds: nextConsumed,
        usedMoverIds: nextUsed,
      };
      return promptNextReactionOrComplete(
        nextState,
        updatedFrame,
        remainingDestinations.filter((id) => id !== destinationEnvironId),
      );
    }

    // Case (c): Operative (on foot, surface transport, OR Province orbit-origin personal transport with passengerIds)
    if (operativeId !== null) {
      const op = nextOps[operativeId];
      const opDef = findCharacterDef(services.context.campaign, operativeId);

      // Province orbit-origin independent personal transport reaction (allows passengerIds; orbital detection + Fleet Detachment; never blocking/base.fire/rakeFire!)
      if (isProvince && op !== undefined && opDef !== undefined && op.environId === null && op.planetId === destEnv.planetId) {
        if (
          op.role !== frame.reactingRole ||
          frame.usedMoverIds.includes(operativeId) ||
          transportId === null
        ) {
          return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
        }
        const transport = nextTransports[transportId];
        const transportDef = findTransportDef(services.context.campaign, transportId);
        if (
          transport === undefined ||
          transportDef === undefined ||
          transport.ownerOperativeId !== operativeId ||
          transport.zone !== "in_orbit" ||
          transport.planetId !== destEnv.planetId ||
          opDef.navigation < 1 ||
          (transport.damaged && config.corrections.damagedShipCanDescendOrbitToEnviron !== true)
        ) {
          return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
        }

        const passengerIds = (input.action.payload["passengerIds"] as readonly OperativeId[] | undefined) ?? [];
        const seenPassengers = new Set<OperativeId>();
        const profile = config.corrections.possessionClassification;
        const companionIds = new Set(
          services.context.campaign.possessions.possessions
            .filter((item) => item.classificationByProfile[profile].countsAsPassenger)
            .map((item) => item.id),
        );
        const countSeats = (oid: OperativeId): number => {
          let companions = 0;
          for (const poss of Object.values(board.possessions)) {
            if (poss.zone === "owned" && poss.ownerOperativeId === oid && companionIds.has(poss.id)) {
              companions += 1;
            }
          }
          return 1 + companions;
        };

        let totalSeats = countSeats(operativeId);
        for (const pid of passengerIds) {
          if (pid === operativeId || seenPassengers.has(pid) || frame.usedMoverIds.includes(pid)) {
            return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
          }
          seenPassengers.add(pid);
          const pOp = nextOps[pid];
          if (
            pOp === undefined ||
            pOp.role !== frame.reactingRole ||
            pOp.environId !== null ||
            pOp.planetId !== destEnv.planetId ||
            pOp.disabledThisPhase ||
            pOp.transportId !== null ||
            (pOp.lane !== "mission_stack" && pOp.lane !== "military_stack")
          ) {
            return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
          }
          totalSeats += countSeats(pid);
        }
        if (totalSeats > transportDef.passengers) {
          return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
        }

        nextUsed.push(operativeId, ...passengerIds);

        // Orbital Detection (controlled up PDB contributes strictly via detection table; NO blocking, NO base.fire, NO rakeFire!)
        const planet = board.planets[destEnv.planetId]!;
        const controller = getActualController(board, destEnv.planetId, config);
        const opposingOrbitUnits: OrbitalUnitContribution[] = [];
        let maxDetachmentStrength = 0;
        for (const u of Object.values(board.units)) {
          if (u.role === phasingRole && u.status === "in_orbit" && u.planetId === destEnv.planetId) {
            const rawTpl = findUnitTemplate(services.context.campaign, u.templateId);
            const eff = rawTpl !== undefined ? resolveEffectiveUnitTemplate(rawTpl, "province") : undefined;
            const sc = eff?.spaceCombat ?? 0;
            const isIntercepting = u.orbitalStackKind === "interception";
            opposingOrbitUnits.push({
              unitId: u.id,
              spaceCombat: sc,
              isIntercepting,
              status: u.status,
              ...(eff?.unitClass !== undefined ? { unitClass: eff.unitClass } : {}),
            });
            if (!isIntercepting && eff?.unitClass !== "specialist_ambush" && sc > maxDetachmentStrength) {
              maxDetachmentStrength = sc;
            }
          }
        }

        const alreadyDetected =
          op.detected || passengerIds.some((pid) => nextOps[pid]?.detected === true);
        const flight = {
          role: frame.reactingRole, planetId: destEnv.planetId, transportId, pilotId: operativeId,
          survivorIds: [operativeId, ...passengerIds],
          declaredItemIds: (input.action.payload["declaredItemIds"] as readonly string[] | undefined) ?? [],
        };
        const mods = detectionModifiers(state, flight, services);
        const detProfile = buildOrbitalDetectionProfile({
          maneuver: transportDef.maneuver,
          pilotNavigation: opDef.navigation,
          ignorePilotNavCap: transportDef.ignorePilotNavCap || mods.ignorePilotNavCap,
          scannerPdbShift: mods.effectivePdbDelta,
          extraColumnShift: mods.extraColumnShift,
          pdbLevel: controller === phasingRole || planet.pdbStatus === "down" ? planet.pdbLevel : null,
          pdbStatus: controller === phasingRole ? planet.pdbStatus : "absent",
          alreadyDetected,
          scannerMode: config.corrections.scannerVsLevel0Mode,
          orbitalUnits: opposingOrbitUnits,
        });

        const pending: PendingProvinceOrbitReaction = {
          destinationEnvironId,
          planetId: destEnv.planetId,
          nextConsumed,
          nextUsed,
          transportId,
          pilotId: operativeId,
          passengerIds,
          targetLane,
          detachmentStrength: maxDetachmentStrength,
          transportShields: transportDef.shields ?? 0,
          transportOffense: transportDef.offense ?? 0,
          pilotNavigation: opDef.navigation,
          detected: alreadyDetected,
          accumulatedDamage: transport.damaged ? 1 : 0,
        };

        if (detProfile.skipped) {
          return finalizeProvinceOrbitTransportLanding(
            state,
            frame,
            pending,
            remainingDestinations,
            false,
            transport.damaged,
          );
        }
        if (isDetectionOptional(config)) {
          const { frameId, allocators } = allocateFrameId(board, "react_detect");
          const child: ProvinceFlightFrame = {
            ...flight, frameId, kind: "province_transit_interrupt", leg: "departure",
            accumulatedDamage: Number(transport.damaged),
          };
          const parent: ProvinceReactionRuntimeFrame = {
            ...frame, provinceSubStage: "await_detection", pendingOrbitReaction: pending,
          };
          return { state: { ...state, board: { ...board, allocators } }, step: { kind: "push", parent, child } };
        }

        state = activateDetectionLeg(state, flight, services);
        const roll = rollDieRouted(state.rng, 6, { legacyStream: "dice", v3Domain: "detection" });
        const detRes = resolveOrbitalDetectionRoll(detProfile, roll.value, config.tableOverrides);
        let nextState: GameState = { ...state, rng: roll.next };
        nextState = appendDomainEvent(nextState, {
          kind: "detection.orbital_resolved",
          actorRole: phasingRole,
          visibility: "public",
          payload: {
            planetId: destEnv.planetId,
            transportId,
            pilotId: operativeId,
            die: roll.value,
            outcome: detRes.outcome,
            specialAttack: detRes.specialAttack,
          },
        });

        let accumulatedDamage = transport.damaged ? 1 : 0;
        let finalOutcome = detRes.outcome;
        if (finalOutcome === "Dd") {
          accumulatedDamage += 1;
          if (accumulatedDamage >= 2) {
            finalOutcome = "E";
          }
        }

        if (finalOutcome === "E") {
          const b2 = requireBoard(nextState);
          const ops2 = { ...b2.operatives };
          const trs2 = { ...b2.transports };
          trs2[transportId] = {
            ...transport,
            zone: "removed",
            environId: null,
            planetId: null,
            orbitalStackKind: null,
            ownerOperativeId: null,
            currentMilitaryUnitId: null,
          };
          for (const rid of [operativeId, ...passengerIds]) {
            if (ops2[rid] !== undefined) {
              ops2[rid] = {
                ...ops2[rid]!,
                lane: "eliminated",
                environId: null,
                planetId: null,
                orbitalStackKind: null,
                transportId: null,
              };
            }
          }
          nextState = clearDanglingPrisonerGuards({
            ...nextState,
            board: { ...b2, operatives: ops2, transports: trs2 },
          });
          const updatedFrame: ProvinceReactionRuntimeFrame = {
            ...frame,
            consumedDestinationIds: nextConsumed,
            usedMoverIds: nextUsed,
            provinceSubStage: "idle",
            pendingOrbitReaction: null,
          };
          return promptNextReactionOrComplete(
            nextState,
            updatedFrame,
            remainingDestinations.filter((id) => id !== destinationEnvironId),
          );
        }

        const isDetected = finalOutcome === "D" || finalOutcome === "Dd";
        if (detRes.specialAttack && maxDetachmentStrength > 0) {
          const prompted = makePrompt(nextState, frame.reactingRole, "space.fleetDetachAttack", {
            planetId: destEnv.planetId,
            targetTransportId: transportId,
            detachmentStrength: maxDetachmentStrength,
          });
          const updatedFrame: ProvinceReactionRuntimeFrame = {
            ...frame,
            provinceSubStage: "await_fleet_detach",
            pendingOrbitReaction: {
              ...pending,
              detected: isDetected,
              accumulatedDamage,
            },
          };
          return {
            state: prompted.state,
            step: {
              kind: "await",
              frame: updatedFrame,
              decision: { mode: "single", prompt: prompted.prompt },
            },
          };
        }

        return finalizeProvinceOrbitTransportLanding(
          nextState,
          frame,
          pending,
          remainingDestinations,
          isDetected,
          accumulatedDamage >= 1,
        );
      }

      // Surface-origin operative reaction (Tier 1 bit-identical; Province forbids passengers on surface transport)
      if (
        op === undefined ||
        opDef === undefined ||
        op.role !== frame.reactingRole ||
        op.environId === null ||
        op.environId === destinationEnvironId ||
        frame.usedMoverIds.includes(operativeId)
      ) {
        return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
      }
      const originEnv = board.environs[op.environId];
      if (originEnv === undefined || originEnv.planetId !== destEnv.planetId) {
        return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
      }
      if (isProvince) {
        const surfacePassengers =
          (input.action.payload["passengerIds"] as readonly OperativeId[] | undefined) ?? [];
        if (surfacePassengers.length > 0) {
          return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
        }
      }

      nextUsed.push(operativeId);

      if (transportId !== null) {
        const transport = nextTransports[transportId];
        if (
          transport === undefined ||
          transport.ownerOperativeId !== operativeId ||
          opDef.navigation < 1
        ) {
          return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
        }
        const planet = board.planets[destEnv.planetId]!;
        const phasingControlsUpBase =
          planet.pdbStatus === "up" &&
          getActualController(board, destEnv.planetId, config) === phasingRole;

        if (phasingControlsUpBase) {
          const { frameId: childId, allocators } = allocateFrameId(board, "react_detect");
          const declaredItemIds =
            (input.action.payload["declaredItemIds"] as readonly string[] | undefined) ?? [];
          const detectFrame: DetectionFrame = {
            kind: "detection",
            frameId: childId,
            role: frame.reactingRole,
            leg: "intra_planet",
            planetId: destEnv.planetId,
            baseLevel: planet.pdbLevel,
            transportId,
            pilotId: operativeId,
            declaredItemIds,
            outcome: null,
            accumulatedDamage: transport.damaged ? 1 : 0,
            survivorIds: [operativeId],
          };
          const parentFrame: ReactionFrame = {
            ...frame,
            consumedDestinationIds: nextConsumed,
            currentDestinationId: destinationEnvironId,
            usedMoverIds: nextUsed,
          };
          return {
            state: { ...state, board: { ...board, allocators } },
            step: { kind: "push", parent: parentFrame, child: detectFrame },
          };
        }

        nextOps[operativeId] = {
          ...op,
          environId: destinationEnvironId,
          lane: targetLane,
        };
        nextTransports[transportId] = {
          ...transport,
          environId: destinationEnvironId,
        };
      } else {
        // Walking on foot clears `detected = false` (subject to destination contagion)
        nextOps[operativeId] = {
          ...op,
          environId: destinationEnvironId,
          lane: targetLane,
          detected: false,
        };
      }

      let updatedBoard = {
        ...board,
        operatives: nextOps,
        transports: nextTransports,
      };
      if (targetLane === "mission_stack") {
        updatedBoard = applyMissionStackContagion(
          updatedBoard,
          destinationEnvironId,
          frame.reactingRole,
        );
      }
      let nextState: GameState = clearDanglingPrisonerGuards({ ...state, board: updatedBoard });
      nextState = appendDomainEvent(nextState, {
        kind: "reaction.moved",
        actorRole: frame.reactingRole,
        visibility: "public",
        payload: {
          destinationEnvironId,
          operativeId,
          transportId,
          targetLane,
          reactionAllowed: false,
        },
      });
      const updatedFrame: ReactionFrame = {
        ...frame,
        consumedDestinationIds: nextConsumed,
        usedMoverIds: nextUsed,
      };
      return promptNextReactionOrComplete(
        nextState,
        updatedFrame,
        remainingDestinations.filter((id) => id !== destinationEnvironId),
      );
    }
  }

  return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
};

function promptNextReactionOrComplete(
  state: GameState,
  frame: ReactionFrame,
  remainingDestinations: readonly EnvironId[],
): { readonly state: GameState; readonly step: ReturnType<FrameHandler<"reaction">>["step"] } {
  if (remainingDestinations.length === 0) {
    return {
      state,
      step: {
        kind: "complete",
        result: {
          frameId: frame.frameId,
          kind: "reaction",
          status: "completed",
          payload: { consumedDestinationIds: frame.consumedDestinationIds },
        },
      },
    };
  }
  const prompted = makePrompt(state, frame.reactingRole, "reaction.move", {
    eligibleDestinationIds: remainingDestinations,
    usedMoverIds: frame.usedMoverIds,
    reactionAllowed: false,
  });
  return {
    state: prompted.state,
    step: {
      kind: "await",
      frame,
      decision: { mode: "single", prompt: prompted.prompt },
    },
  };
}
