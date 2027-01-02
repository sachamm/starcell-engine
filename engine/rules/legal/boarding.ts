import { resolveCharacterDef } from "../../core/character-resolve.js";
import type { ObservedState, PublicCatalog, VisiblePrompt } from "../../core/client.js";
import type { EntityId, OperativeId, Role, TransportId, UnitId } from "../../core/ids.js";
import {
  unitCanDescendFromOrbitToSurface,
  unitCanOccupySurface,
  type EffectiveUnitTemplate,
} from "../../core/unit-resolve.js";

export { unitCanDescendFromOrbitToSurface, unitCanOccupySurface };

type ObservedOperative = NonNullable<ObservedState["planets"]>[number]["environs"][number]["operatives"][number];

/** Pilot first, then eligible co-located passengers in projection order. */
export function listBoardingCandidates(
  view: ObservedState,
  catalog: PublicCatalog,
  prompt: VisiblePrompt,
  pilotId: string,
): readonly { readonly id: string; readonly name: string; readonly seats: number }[] {
  if (prompt.kind !== "ops.move" || prompt.role !== view.viewerRole) return [];
  const area = view.planets?.flatMap(p => p.environs).find(e => e.operatives.some(op => op.id === pilotId));
  const pilot = area?.operatives.find(op => op.id === pilotId);
  if (!area || !pilot?.transportId || (resolveCharacterDef(catalog, pilot)?.navigation ?? 0) < 1) return [];
  const moved = new Set(Array.isArray(prompt.context["movedEntityIds"]) ? prompt.context["movedEntityIds"] : []);
  const eligible = (op: ObservedOperative) => op.role === prompt.role && op.lane === "mission_stack" &&
    !op.disabledThisPhase && !op.actedThisTurn && !moved.has(op.id);
  if (!eligible(pilot)) return [];
  const profile = catalog.ruleset.corrections.possessionClassification;
  const companionIds = new Set(catalog.possessions.filter(item =>
    item.classificationByProfile[profile].countsAsPassenger).map(item => item.id));
  return [pilot, ...area.operatives.filter(op => eligible(op) && op.transportId === null)]
    .map(op => ({
      id: op.id,
      name: resolveCharacterDef(catalog, op)?.name ?? op.id,
      seats: 1 + (op.ownedPossessionIds ?? []).filter(id => companionIds.has(id)).length,
    }));
}

// ---------------------------------------------------------------------------
// Shared Attachment Partition & Host Reassignment (A1..A10, Causes 1-4)
// ---------------------------------------------------------------------------

export type AttachmentPartitionCause = 1 | 2 | 3 | 4;
export type PartitionAttachmentKind = "operative" | "sovereign" | "transport";

export interface PartitionUnit {
  readonly id: UnitId;
  readonly role: Role;
  readonly status: string;
  readonly orbitalStackKind?: "unintercepted" | "interception" | null;
  readonly mobile: boolean;
  readonly spaceCapable?: boolean;
  readonly spaceCombat: number;
  readonly environCombat: number;
  readonly unitClass?: NonNullable<EffectiveUnitTemplate["unitClass"]>;
  readonly creationOrdinal?: number;
}

export interface PartitionAttachment {
  readonly id: EntityId;
  readonly kind: PartitionAttachmentKind;
  readonly role: Role;
  readonly currentMilitaryUnitId: UnitId | null;
  readonly lane?: string;
  readonly zone?: string;
  readonly leadership?: number;
  readonly spaceLeadership?: number;
  readonly startOfTurnMilitaryUnitIds?: readonly UnitId[];
  readonly damaged?: boolean;
  readonly nonRepairable?: boolean;
  readonly ownerOperativeId?: OperativeId | null;
}

export interface AttachmentPartitionInput {
  readonly originKind: "orbit" | "environ";
  readonly movementDomain: "space" | "surface";
  readonly destinationKind?: "orbit" | "environ";
  readonly isReaction: boolean;
  readonly originUnits: readonly PartitionUnit[];
  readonly departingUnitIds: readonly UnitId[];
  readonly allOriginAttachments: readonly PartitionAttachment[];
  readonly accompanyingOperativeIds?: readonly EntityId[];
  readonly escortTransportIds?: readonly TransportId[];
  readonly attachedLeaderId?: EntityId | null;
  readonly accompanyingAttachmentIds?: readonly EntityId[];
  readonly cause?: AttachmentPartitionCause;
}

export interface AttachmentHostAssignment {
  readonly attachmentId: EntityId;
  readonly kind: PartitionAttachmentKind;
  readonly hostUnitId: UnitId | null;
  readonly demoted: boolean;
  readonly nextLane?: "military_stack" | "mission_stack";
  readonly nextZone?: "on_map" | "in_orbit" | "deck";
}

export interface TransportLandingDisposition {
  readonly transportId: TransportId;
  readonly disposition: "land_on_map" | "return_to_deck" | "stay_in_orbit";
  readonly zone: "on_map" | "deck" | "in_orbit";
  readonly damaged: boolean;
  readonly pendingNonRepairableReturnAtCheckpoint: false;
  readonly clearOwnerOperativeId: boolean;
  readonly clearOwnerTransportIdForOperativeId: OperativeId | null;
  readonly currentMilitaryUnitId: UnitId | null;
  readonly orbitalStackKind: "unintercepted" | null;
  readonly emitReturnEvent: boolean;
}

export interface AttachmentPartitionOk {
  readonly ok: true;
  readonly departingHostAssignments: readonly AttachmentHostAssignment[];
  readonly remainingHostAssignments: readonly AttachmentHostAssignment[];
  readonly untouchedAttachmentIds: readonly EntityId[];
  readonly escortTransportDispositions: readonly TransportLandingDisposition[];
}

export interface AttachmentPartitionError {
  readonly ok: false;
  readonly code: string;
  readonly message: string;
}

export type AttachmentPartitionResult = AttachmentPartitionOk | AttachmentPartitionError;

/**
 * Ordinary mobile space-capable unit eligible to host military-stack attachments
 * in space/orbit/drift (excludes `specialist_ambush`, `loaded_cargo`, `eliminated`).
 */
export function unitCanHostMilitaryAttachments(unit: PartitionUnit): boolean {
  if (unit.unitClass === "specialist_ambush") return false;
  if (unit.status === "loaded_cargo" || unit.status === "eliminated" || unit.status === "pool") return false;
  if (!unit.mobile) return false;
  const spaceCapable = unit.spaceCapable ?? (unit.mobile && unit.spaceCombat > 0);
  return spaceCapable;
}

/** True iff the stack contains >= 1 ordinary mobile space-capable unit. */
export function stackCanHostMilitaryAttachments(units: readonly PartitionUnit[]): boolean {
  return units.some(unitCanHostMilitaryAttachments);
}

/** Surface-origin departing host for Branch B / surface reaction (mobile ordinary `on_map`). */
export function unitCanHostSurfaceDeparture(unit: PartitionUnit): boolean {
  return unit.status === "on_map" && unit.mobile && unit.unitClass !== "specialist_ambush";
}

/** Surface-origin remaining host for Cause (4) reattachment (includes non-mobile ordinary `on_map`). */
export function unitCanHostSurfaceRemainder(unit: PartitionUnit): boolean {
  return unit.status === "on_map" && unit.unitClass !== "specialist_ambush";
}

/** Picks the host with the lowest numeric `creationOrdinal` (input order on tie, zero lexical ID sort). */
export function pickLowestCreationOrdinalHost(hosts: readonly PartitionUnit[]): PartitionUnit | null {
  let best: PartitionUnit | null = null;
  let bestOrd = Number.MAX_SAFE_INTEGER;
  for (const host of hosts) {
    const ord = host.creationOrdinal ?? Number.MAX_SAFE_INTEGER;
    if (best === null || ord < bestOrd) {
      best = host;
      bestOrd = ord;
    }
  }
  return best;
}

/**
 * 4-cause host-reassignment precedence table:
 * - Cause (1) Voluntary orbital departure: requires `eligibleHosts ∩ startOfTurnMilitaryUnitIds` non-empty
 *   (else `ERR04_NOT_STACKED_AT_TURN_START`), prefers prior host in intersection else lowest `creationOrdinal`.
 * - Cause (2) Voluntary surface departure: no ERR-04 gate; prior host if eligible else lowest `creationOrdinal`.
 * - Cause (3) Compulsory post-blockade landing: never rejects on ERR-04; prior host if landed ->
 *   lowest `creationOrdinal` in `landedHosts ∩ startOfTurnMilitaryUnitIds` -> lowest `creationOrdinal` landed host.
 * - Cause (4) All other compulsory reassignments: prior host if surviving-and-eligible else lowest `creationOrdinal`.
 */
export function resolveCauseReassignmentHost(
  cause: AttachmentPartitionCause,
  eligibleHosts: readonly PartitionUnit[],
  priorHostId: UnitId | null,
  startOfTurnMilitaryUnitIds?: readonly UnitId[],
): { readonly ok: true; readonly hostId: UnitId } | AttachmentPartitionError {
  if (eligibleHosts.length === 0) {
    return {
      ok: false,
      code: "NO_ELIGIBLE_HOST",
      message: "No eligible ordinary military host is available for attachment assignment.",
    };
  }

  if (cause === 1 && startOfTurnMilitaryUnitIds !== undefined) {
    const turnStartSet = new Set<UnitId>(startOfTurnMilitaryUnitIds);
    const intersection = eligibleHosts.filter((h) => turnStartSet.has(h.id));
    if (intersection.length === 0) {
      return {
        ok: false,
        code: "ERR04_NOT_STACKED_AT_TURN_START",
        message: "Voluntary orbital escort requires a departing host stacked with the attachment at turn start (ERR-04).",
      };
    }
    if (priorHostId !== null && intersection.some((h) => h.id === priorHostId)) {
      return { ok: true, hostId: priorHostId };
    }
    return { ok: true, hostId: pickLowestCreationOrdinalHost(intersection)!.id };
  }

  if (priorHostId !== null && eligibleHosts.some((h) => h.id === priorHostId)) {
    return { ok: true, hostId: priorHostId };
  }

  if (cause === 3 && startOfTurnMilitaryUnitIds !== undefined) {
    const turnStartSet = new Set<UnitId>(startOfTurnMilitaryUnitIds);
    const intersection = eligibleHosts.filter((h) => turnStartSet.has(h.id));
    if (intersection.length > 0) {
      return { ok: true, hostId: pickLowestCreationOrdinalHost(intersection)!.id };
    }
  }

  return { ok: true, hostId: pickLowestCreationOrdinalHost(eligibleHosts)!.id };
}

/**
 * Resolves escort transport disposition on landing (or stacking in orbit):
 * - ONLY `damaged === true && nonRepairable === true` returns atomically to `zone: "deck"` with full cleanup.
 * - Undamaged `nonRepairable: true` and damaged repairable transports land `on_map` retaining ownership.
 */
export function resolveTransportLandingDisposition(
  transport: Pick<PartitionAttachment, "id" | "damaged" | "nonRepairable" | "ownerOperativeId">,
  destinationKind: "environ" | "orbit",
  orbitHostId: UnitId | null = null,
): TransportLandingDisposition {
  if (transport.damaged === true && transport.nonRepairable === true) {
    return Object.freeze({
      transportId: transport.id as TransportId,
      disposition: "return_to_deck",
      zone: "deck",
      damaged: false,
      pendingNonRepairableReturnAtCheckpoint: false,
      clearOwnerOperativeId: true,
      clearOwnerTransportIdForOperativeId: transport.ownerOperativeId ?? null,
      currentMilitaryUnitId: null,
      orbitalStackKind: null,
      emitReturnEvent: true,
    });
  }
  if (destinationKind === "environ") {
    return Object.freeze({
      transportId: transport.id as TransportId,
      disposition: "land_on_map",
      zone: "on_map",
      damaged: transport.damaged === true,
      pendingNonRepairableReturnAtCheckpoint: false,
      clearOwnerOperativeId: false,
      clearOwnerTransportIdForOperativeId: null,
      currentMilitaryUnitId: null,
      orbitalStackKind: null,
      emitReturnEvent: false,
    });
  }
  return Object.freeze({
    transportId: transport.id as TransportId,
    disposition: "stay_in_orbit",
    zone: "in_orbit",
    damaged: transport.damaged === true,
    pendingNonRepairableReturnAtCheckpoint: false,
    clearOwnerOperativeId: false,
    clearOwnerTransportIdForOperativeId: null,
    currentMilitaryUnitId: orbitHostId,
    orbitalStackKind: "unintercepted",
    emitReturnEvent: false,
  });
}

function isSurfaceAccompanimentCandidate(att: PartitionAttachment): boolean {
  if (att.kind === "sovereign") return true;
  if (att.kind === "transport") {
    return att.zone === undefined || att.zone === "on_map";
  }
  // Operatives in EITHER military_stack OR mission_stack are eligible surface accompaniment candidates
  return att.lane === undefined || att.lane === "military_stack" || att.lane === "mission_stack";
}

/**
 * Shared attachment partition validator covering A1..A10, A5a/b, A8b..f, A9b, and Causes 1-4.
 */
export function validateAttachmentPartition(
  input: AttachmentPartitionInput,
): AttachmentPartitionResult {
  const { originKind, movementDomain, destinationKind, isReaction, originUnits, allOriginAttachments } = input;

  if (input.departingUnitIds.length === 0) {
    return {
      ok: false,
      code: "NO_DEPARTING_UNITS",
      message: "Movement requires at least one departing unit.",
    };
  }

  const originUnitMap = new Map<UnitId, PartitionUnit>();
  for (const unit of originUnits) {
    originUnitMap.set(unit.id, unit);
  }

  const departingSet = new Set<UnitId>();
  const departingUnits: PartitionUnit[] = [];
  for (const uid of input.departingUnitIds) {
    if (departingSet.has(uid)) {
      return {
        ok: false,
        code: "DUPLICATE_DEPARTING_UNIT",
        message: `Duplicate departing unit "${uid}".`,
      };
    }
    const unit = originUnitMap.get(uid);
    if (unit === undefined) {
      return {
        ok: false,
        code: "UNKNOWN_DEPARTING_UNIT",
        message: `Departing unit "${uid}" is not present at the origin.`,
      };
    }
    departingSet.add(uid);
    departingUnits.push(unit);
  }

  // A9 / A9b: surface destination requires unitCanOccupySurface (and unitCanDescendFromOrbitToSurface from orbit)
  if (destinationKind === "environ") {
    for (const unit of departingUnits) {
      if (originKind === "orbit") {
        if (!unitCanDescendFromOrbitToSurface(unit, unit)) {
          return {
            ok: false,
            code: "UNIT_CANNOT_DESCEND_TO_SURFACE",
            message: `Orbital unit "${unit.id}" cannot descend from orbit to a surface environ.`,
          };
        }
      } else if (!unitCanOccupySurface(unit)) {
        return {
          ok: false,
          code: "UNIT_CANNOT_OCCUPY_SURFACE",
          message: `Unit "${unit.id}" cannot occupy a surface environ.`,
        };
      }
    }
  }

  // Normalize requested accompanying operatives & escort transports
  const rawEscortTransports: readonly TransportId[] = input.escortTransportIds ?? [];
  let rawAccompanyingOps: readonly EntityId[];
  if (input.accompanyingOperativeIds !== undefined) {
    rawAccompanyingOps = input.accompanyingOperativeIds;
  } else if (input.attachedLeaderId !== undefined && input.attachedLeaderId !== null) {
    rawAccompanyingOps = [input.attachedLeaderId];
  } else if (input.accompanyingAttachmentIds !== undefined) {
    const byId = new Map(allOriginAttachments.map((a) => [a.id, a]));
    rawAccompanyingOps = input.accompanyingAttachmentIds.filter(
      (id) => byId.get(id)?.kind !== "transport",
    );
  } else {
    rawAccompanyingOps = [];
  }

  const resolvedEscortTransports: readonly TransportId[] =
    input.escortTransportIds !== undefined
      ? rawEscortTransports
      : input.accompanyingAttachmentIds !== undefined
        ? (input.accompanyingAttachmentIds.filter(
            (id) => allOriginAttachments.find((a) => a.id === id)?.kind === "transport",
          ) as TransportId[])
        : [];

  // Reaction-specific constraints (A4, A5): 1 unit + <= 1 attached leader (leadership >= 1) + 0 escortTransportIds
  if (isReaction) {
    if (departingUnits.length !== 1) {
      return {
        ok: false,
        code: "REACTION_REQUIRES_SINGLE_UNIT",
        message: "Military reaction movement must move exactly 1 unit.",
      };
    }
    if (resolvedEscortTransports.length > 0) {
      return {
        ok: false,
        code: "REACTION_FORBIDS_ESCORT_TRANSPORTS",
        message: "Military reaction movement cannot escort personal transports.",
      };
    }
    if (rawAccompanyingOps.length > 1) {
      return {
        ok: false,
        code: "REACTION_MAX_ONE_LEADER",
        message: "Military reaction movement may include at most 1 attached leader.",
      };
    }
    if (
      input.attachedLeaderId !== undefined &&
      (input.attachedLeaderId ?? null) !== (rawAccompanyingOps[0] ?? null)
    ) {
      return {
        ok: false,
        code: "REACTION_LEADER_MISMATCH",
        message: "Attached leader ID must match the single accompanying operative.",
      };
    }
  }

  // Merge and deduplicate accompanying attachment IDs
  const accompanyingIds: EntityId[] = [...rawAccompanyingOps, ...resolvedEscortTransports];
  const accompanyingSet = new Set<EntityId>();
  for (const id of accompanyingIds) {
    if (accompanyingSet.has(id)) {
      return {
        ok: false,
        code: "DUPLICATE_ACCOMPANYING_ATTACHMENT",
        message: `Duplicate accompanying attachment "${id}".`,
      };
    }
    accompanyingSet.add(id);
  }

  // Split surfaceAccompanimentCandidates vs surfaceRemainderScope when originKind === "environ"
  const candidateAttachments =
    originKind === "environ"
      ? allOriginAttachments.filter(isSurfaceAccompanimentCandidate)
      : allOriginAttachments;
  const candidateMap = new Map<EntityId, PartitionAttachment>();
  for (const att of candidateAttachments) {
    candidateMap.set(att.id, att);
  }

  const accompanyingAttachments: PartitionAttachment[] = [];
  for (const id of accompanyingIds) {
    const att = candidateMap.get(id);
    if (att === undefined) {
      return {
        ok: false,
        code: "INVALID_ACCOMPANYING_ATTACHMENT",
        message: `Attachment "${id}" is not an eligible accompaniment candidate at the origin.`,
      };
    }
    if (isReaction) {
      if (att.kind === "transport") {
        return {
          ok: false,
          code: "REACTION_FORBIDS_ESCORT_TRANSPORTS",
          message: "Military reaction movement cannot escort personal transports.",
        };
      }
      const effectiveLeadership =
        att.kind === "sovereign" && movementDomain === "space"
          ? (att.spaceLeadership ?? att.leadership ?? 0)
          : (att.leadership ?? 0);
      if (effectiveLeadership < 1) {
        return {
          ok: false,
          code: "REACTION_LEADER_REQUIRES_LEADERSHIP",
          message: `Reaction leader "${att.id}" must have leadership >= 1.`,
        };
      }
    }
    accompanyingAttachments.push(att);
  }

  // Clause (i): non-empty accompanying attachments require an eligible departing ordinary host
  const eligibleDepartingHosts =
    movementDomain === "space"
      ? departingUnits.filter(unitCanHostMilitaryAttachments)
      : departingUnits.filter(unitCanHostSurfaceDeparture);

  if (accompanyingAttachments.length > 0 && eligibleDepartingHosts.length === 0) {
    return {
      ok: false,
      code: "NO_ELIGIBLE_DEPARTING_HOST",
      message: "Accompanying attachments require at least one eligible ordinary departing unit (all-specialist escorts are prohibited).",
    };
  }

  const remainingUnits = originUnits.filter((u) => !departingSet.has(u.id));
  const remainingAttachmentsAll = allOriginAttachments.filter((a) => !accompanyingSet.has(a.id));

  // Clause (ii): strictly when originKind === "orbit", non-empty remainders require an ordinary orbital host
  if (originKind === "orbit" && remainingAttachmentsAll.length > 0) {
    const eligibleRemainingOrbitalHosts = remainingUnits.filter(unitCanHostMilitaryAttachments);
    if (eligibleRemainingOrbitalHosts.length === 0) {
      return {
        ok: false,
        code: remainingUnits.length === 0 ? "ORBITAL_REMAINDER_EMPTY" : "ORBITAL_REMAINDER_SPECIALIST_ONLY",
        message: "Remaining orbital attachments require at least one ordinary mobile space-capable unit to remain in orbit.",
      };
    }
  }

  // Clause (iii): assign departing hosts per Cause (1..4)
  const effectiveCause: AttachmentPartitionCause =
    input.cause ?? (originKind === "orbit" ? 1 : 2);
  const departingHostAssignments: AttachmentHostAssignment[] = [];
  const escortTransportDispositions: TransportLandingDisposition[] = [];

  for (const att of accompanyingAttachments) {
    const assigned = resolveCauseReassignmentHost(
      effectiveCause,
      eligibleDepartingHosts,
      att.currentMilitaryUnitId,
      att.startOfTurnMilitaryUnitIds,
    );
    if (!assigned.ok) {
      return assigned;
    }
    if (att.kind === "transport") {
      const destKind = destinationKind ?? (movementDomain === "surface" ? "environ" : "orbit");
      const disp = resolveTransportLandingDisposition(att, destKind, assigned.hostId);
      escortTransportDispositions.push(disp);
      departingHostAssignments.push({
        attachmentId: att.id,
        kind: "transport",
        hostUnitId: disp.currentMilitaryUnitId,
        demoted: disp.disposition === "return_to_deck",
        nextZone: disp.zone,
      });
    } else if (att.kind === "operative") {
      departingHostAssignments.push({
        attachmentId: att.id,
        kind: "operative",
        hostUnitId: assigned.hostId,
        demoted: false,
        nextLane: "military_stack",
      });
    } else {
      departingHostAssignments.push({
        attachmentId: att.id,
        kind: "sovereign",
        hostUnitId: assigned.hostId,
        demoted: false,
      });
    }
  }

  // Clause (iv): remaining-side reassignment (Cause 4)
  const remainingHostAssignments: AttachmentHostAssignment[] = [];
  const untouchedAttachmentIds: EntityId[] = [];

  if (originKind === "orbit") {
    const eligibleRemainingHosts = remainingUnits.filter(unitCanHostMilitaryAttachments);
    for (const att of remainingAttachmentsAll) {
      const priorStillPresent =
        att.currentMilitaryUnitId !== null &&
        !departingSet.has(att.currentMilitaryUnitId) &&
        eligibleRemainingHosts.some((u) => u.id === att.currentMilitaryUnitId);
      if (priorStillPresent) {
        remainingHostAssignments.push({
          attachmentId: att.id,
          kind: att.kind,
          hostUnitId: att.currentMilitaryUnitId,
          demoted: false,
        });
      } else {
        const reassigned = resolveCauseReassignmentHost(4, eligibleRemainingHosts, att.currentMilitaryUnitId);
        if (!reassigned.ok) {
          return reassigned;
        }
        remainingHostAssignments.push({
          attachmentId: att.id,
          kind: att.kind,
          hostUnitId: reassigned.hostId,
          demoted: false,
        });
      }
    }
  } else {
    // originKind === "environ": ONLY remaining attachments with currentMilitaryUnitId !== null are in surfaceRemainderScope
    const eligibleRemainingSurfaceHosts = remainingUnits.filter(unitCanHostSurfaceRemainder);
    for (const att of remainingAttachmentsAll) {
      if (att.currentMilitaryUnitId === null) {
        // Bystander mission_stack operative or unlinked on_map transport: NEVER touched!
        untouchedAttachmentIds.push(att.id);
        continue;
      }
      if (!departingSet.has(att.currentMilitaryUnitId)) {
        // Linked to a non-departing unit: untouched
        untouchedAttachmentIds.push(att.id);
        continue;
      }
      // Prior host departed: reattach via Cause (4) if an ordinary on_map unit remains, else demote cleanly
      if (eligibleRemainingSurfaceHosts.length > 0) {
        const lowest = pickLowestCreationOrdinalHost(eligibleRemainingSurfaceHosts)!;
        remainingHostAssignments.push({
          attachmentId: att.id,
          kind: att.kind,
          hostUnitId: lowest.id,
          demoted: false,
          ...(att.kind === "operative" ? { nextLane: "military_stack" as const } : {}),
        });
      } else {
        remainingHostAssignments.push({
          attachmentId: att.id,
          kind: att.kind,
          hostUnitId: null,
          demoted: true,
          ...(att.kind === "operative" ? { nextLane: "mission_stack" as const } : {}),
          ...(att.kind === "transport" ? { nextZone: "on_map" as const } : {}),
        });
      }
    }
  }

  return Object.freeze({
    ok: true,
    departingHostAssignments: Object.freeze(departingHostAssignments),
    remainingHostAssignments: Object.freeze(remainingHostAssignments),
    untouchedAttachmentIds: Object.freeze(untouchedAttachmentIds),
    escortTransportDispositions: Object.freeze(escortTransportDispositions),
  });
}

export interface PostBlockadeDispositionInput {
  readonly landedUnits: readonly PartitionUnit[];
  readonly blockedUnits: readonly PartitionUnit[];
  readonly accompanyingAttachments: readonly PartitionAttachment[];
}

export interface PostBlockadeDispositionResult {
  readonly outcome: "landed" | "stayed_in_orbit";
  readonly assignments: readonly AttachmentHostAssignment[];
  readonly transportDispositions: readonly TransportLandingDisposition[];
}

/**
 * Deterministic post-blockade attachment disposition:
 * - If `>= 1` ordinary mobile host landed (`stackCanHostMilitaryAttachments(landedUnits)`),
 *   accompanying attachments land via Cause (3) (`priorHost -> landedHosts ∩ startOfTurn -> lowest creationOrdinal`),
 *   and escort transports resolve via `resolveTransportLandingDisposition`.
 * - Otherwise (all ordinary hosts blocked), accompanying attachments stay in orbit (`orbitalStackKind: "unintercepted"`)
 *   reattached via Cause (4) to `blockedUnits` ordinary hosts.
 */
export function resolvePostBlockadeAttachmentDisposition(
  input: PostBlockadeDispositionInput,
): PostBlockadeDispositionResult {
  const landedHosts = input.landedUnits.filter(unitCanHostMilitaryAttachments);
  const blockedHosts = input.blockedUnits.filter(unitCanHostMilitaryAttachments);

  if (landedHosts.length > 0) {
    const assignments: AttachmentHostAssignment[] = [];
    const transportDispositions: TransportLandingDisposition[] = [];
    for (const att of input.accompanyingAttachments) {
      const assigned = resolveCauseReassignmentHost(
        3,
        landedHosts,
        att.currentMilitaryUnitId,
        att.startOfTurnMilitaryUnitIds,
      );
      const hostId = assigned.ok ? assigned.hostId : null;
      if (att.kind === "transport") {
        const disp = resolveTransportLandingDisposition(att, "environ", null);
        transportDispositions.push(disp);
        assignments.push({
          attachmentId: att.id,
          kind: "transport",
          hostUnitId: null,
          demoted: disp.disposition === "return_to_deck",
          nextZone: disp.zone,
        });
      } else if (att.kind === "operative") {
        assignments.push({
          attachmentId: att.id,
          kind: "operative",
          hostUnitId: hostId,
          demoted: false,
          nextLane: "military_stack",
        });
      } else {
        assignments.push({
          attachmentId: att.id,
          kind: "sovereign",
          hostUnitId: hostId,
          demoted: false,
        });
      }
    }
    return Object.freeze({
      outcome: "landed",
      assignments: Object.freeze(assignments),
      transportDispositions: Object.freeze(transportDispositions),
    });
  }

  // All ordinary hosts were blocked: stay in orbit on blocked ordinary hosts (Cause 4)
  const assignments: AttachmentHostAssignment[] = [];
  const transportDispositions: TransportLandingDisposition[] = [];
  for (const att of input.accompanyingAttachments) {
    const assigned = resolveCauseReassignmentHost(4, blockedHosts, att.currentMilitaryUnitId);
    const hostId = assigned.ok ? assigned.hostId : null;
    if (att.kind === "transport") {
      const disp = resolveTransportLandingDisposition(att, "orbit", hostId);
      transportDispositions.push(disp);
      assignments.push({
        attachmentId: att.id,
        kind: "transport",
        hostUnitId: disp.currentMilitaryUnitId,
        demoted: disp.disposition === "return_to_deck",
        nextZone: disp.zone,
      });
    } else if (att.kind === "operative") {
      assignments.push({
        attachmentId: att.id,
        kind: "operative",
        hostUnitId: hostId,
        demoted: false,
        nextLane: "military_stack",
      });
    } else {
      assignments.push({
        attachmentId: att.id,
        kind: "sovereign",
        hostUnitId: hostId,
        demoted: false,
      });
    }
  }
  return Object.freeze({
    outcome: "stayed_in_orbit",
    assignments: Object.freeze(assignments),
    transportDispositions: Object.freeze(transportDispositions),
  });
}

/**
 * Cause (4) reassignment when `space.loadTransport` loads a linked non-mobile surface host (A10).
 * Removes `loadedGroundUnitId` from eligible surface hosts and reassigns or demotes linked attachments.
 */
export function resolveLoadTransportCause4Reassignment(
  originSurfaceUnits: readonly PartitionUnit[],
  loadedGroundUnitId: UnitId,
  surfaceAttachments: readonly PartitionAttachment[],
): readonly AttachmentHostAssignment[] {
  const remainingHosts = originSurfaceUnits.filter(
    (u) => u.id !== loadedGroundUnitId && unitCanHostSurfaceRemainder(u),
  );
  const results: AttachmentHostAssignment[] = [];
  for (const att of surfaceAttachments) {
    if (att.currentMilitaryUnitId !== loadedGroundUnitId) continue;
    if (remainingHosts.length > 0) {
      const lowest = pickLowestCreationOrdinalHost(remainingHosts)!;
      results.push({
        attachmentId: att.id,
        kind: att.kind,
        hostUnitId: lowest.id,
        demoted: false,
        ...(att.kind === "operative" ? { nextLane: "military_stack" as const } : {}),
      });
    } else {
      results.push({
        attachmentId: att.id,
        kind: att.kind,
        hostUnitId: null,
        demoted: true,
        ...(att.kind === "operative" ? { nextLane: "mission_stack" as const } : {}),
        ...(att.kind === "transport" ? { nextZone: "on_map" as const } : {}),
      });
    }
  }
  return Object.freeze(results);
}
