import type { UnitTemplateDef } from "../../core/campaign.js";
import type { RuleTableMap } from "../../core/config.js";
import type { ProvinceLandingBlockadeFrame } from "../../core/frames.js";
import type { EntityId, EnvironId, OperativeId, PlanetId, Role, TransportId, UnitId } from "../../core/ids.js";
import { rollDieRouted } from "../../core/rng-adapter.js";
import type { GameState, OperativeState, StarSystemBoardState, TransportState, UnitState } from "../../core/state.js";
import {
  resolveEffectiveUnitTemplate,
  unitCanDescendFromOrbitToSurface,
  unitCanOccupySurface,
} from "../../core/unit-resolve.js";
import type { FrameHandler } from "../contracts.js";
import { clearDanglingPrisonerGuards, pruneDanglingRevealGrants } from "../effects/helpers.js";
import {
  resolveCauseReassignmentHost,
  resolvePostBlockadeAttachmentDisposition,
  unitCanHostMilitaryAttachments,
  resolveTransportLandingDisposition,
  validateAttachmentPartition,
  type PartitionAttachment,
  type PartitionUnit,
} from "../legal/boarding.js";
import {
  appendDomainEvent,
  eliminateUnitWithReveal,
  findCharacterDef,
  findEnvironDef,
  findUnitTemplate,
  getActualController,
  makePrompt,
  opponentOf,
  requireBoard,
} from "../politics/state-helpers.js";
import { computeEnvironStackingUsage } from "../queries/stacking.js";
import { lookupPdbSpaceProfile } from "../queries/tables/pdb-space.js";
import {
  buildMilitaryCombatProfile,
  lookupMilitaryCrtCell,
  type MilitaryCombatProfile,
  type MilitaryCombatProfileInput,
} from "../tables/military-crt.js";
import {
  allocateSpaceLosses,
  buildRakingFireProfile,
  resolveRakingFireRoll,
} from "./space-combat.js";
import { returnToProvincePool } from "./economy.js";
import type { ProvinceBoard, ProvinceEconomyState, SpaceUnitState } from "./types.js";

function eliminateLandingUnit(
  state: GameState,
  campaign: Parameters<typeof findUnitTemplate>[0],
  unitId: UnitId,
  reason: string,
): GameState {
  const preBoard = requireBoard(state);
  const preUnit = preBoard.units[unitId];
  if (preUnit === undefined || preUnit.status === "eliminated") {
    return state;
  }
  const nextState = eliminateUnitWithReveal(state, campaign, unitId, reason);
  const postBoard = requireBoard(nextState);
  const economy = postBoard.province?.economy as Partial<ProvinceEconomyState> | undefined;
  const rawPool = economy?.poolRemainingByTemplate ?? economy?.unitPoolRemaining;
  if (postBoard.province === undefined || economy === undefined || rawPool === undefined) {
    const u = postBoard.units[unitId];
    if (u === undefined) return nextState;
    return {
      ...nextState,
      board: {
        ...postBoard,
        units: {
          ...postBoard.units,
          [unitId]: {
            ...u,
            planetId: null,
            orbitalStackKind: null,
            carrierUnitId: null,
          },
        },
      },
    };
  }
  const normalizedBoard = {
    ...postBoard,
    units: { ...postBoard.units, [unitId]: preUnit },
    province: {
      ...postBoard.province,
      economy: {
        ...economy,
        poolRemainingByTemplate: rawPool,
      },
    },
  } as ProvinceBoard;
  return pruneDanglingRevealGrants({
    ...nextState,
    board: returnToProvincePool(normalizedBoard, unitId, campaign),
  });
}

export function classifyOrbitalLanding(units: readonly {
  readonly id: UnitId;
  readonly role: Role;
  readonly status: string;
  readonly orbitalStackKind: string;
  readonly template: Pick<UnitTemplateDef, "mobile" | "environCombat" | "unitClass">;
}[], movingRole: Role, alternateBlockade = false) {
  const movers = units.filter(u => u.role === movingRole && unitCanDescendFromOrbitToSurface(u, u.template));
  const candidates = units.filter(u => u.role !== movingRole && u.status === "in_orbit" &&
    (alternateBlockade || u.orbitalStackKind === "unintercepted"));
  return {
    eligibleMovingOrbitalUnits: movers.map(u => u.id), publicEnemyBlockCandidateCount: candidates.length,
    requiresPriorityOrder: movers.length > 1 && candidates.length > 0,
    availableBlockers: candidates.filter(u => u.template.unitClass !== "specialist_ambush").length,
  };
}

export interface LandingBlockadeInput {
  readonly planetId: PlanetId;
  readonly targetEnvironId: EnvironId;
  readonly landingUnitIds: readonly UnitId[];
  readonly opposingOrbitalBlockerCount: number;
  readonly landingPriorityOrder: readonly UnitId[];
}

export interface LandingBlockadeResult {
  readonly ok: true;
  readonly blockedCountRequired: number;
  readonly blockedUnitIds: readonly UnitId[];
  readonly landedUnitIds: readonly UnitId[];
}

export interface LandingError {
  readonly ok: false;
  readonly code: string;
  readonly message: string;
}

export function resolveOrbitalLandingBlockade(
  input: LandingBlockadeInput,
): LandingBlockadeResult | LandingError {
  if (input.landingUnitIds.length === 0) {
    return {
      ok: false,
      code: "NO_LANDING_UNITS",
      message: "Orbital landing requires at least one ground unit.",
    };
  }
  const landingSet = new Set<UnitId>(input.landingUnitIds);
  if (landingSet.size !== input.landingUnitIds.length) {
    return {
      ok: false,
      code: "DUPLICATE_LANDING_UNIT",
      message: "Landing force cannot contain duplicate unit IDs.",
    };
  }
  const blockedCountRequired = Math.min(
    input.landingUnitIds.length,
    Math.max(0, input.opposingOrbitalBlockerCount),
  );

  const order = input.landingPriorityOrder;
  if (order.length !== landingSet.size || new Set(order).size !== order.length || order.some(id => !landingSet.has(id))) {
    return { ok: false, code: "INVALID_LANDING_ORDER", message: "Rank every landing unit exactly once." };
  }
  const landedUnitIds = order.slice(0, order.length - blockedCountRequired);
  return Object.freeze({
    ok: true,
    blockedCountRequired,
    blockedUnitIds: Object.freeze(order.slice(landedUnitIds.length)),
    landedUnitIds: Object.freeze(landedUnitIds),
  });
}

export interface DeterminedAssaultUnit {
  readonly unitId: UnitId;
  readonly environCombat: number;
  readonly unitClass?: string;
  readonly status?: string;
}

export interface DeterminedAssaultValidationInput {
  readonly declarerRole: Role;
  readonly attackerRole: Role;
  readonly attackingUnits: readonly DeterminedAssaultUnit[];
  readonly targetIsPdb: boolean;
}

export const DETERMINED_ASSAULT_MIN_UNIT_STRENGTH = 3;
export const DETERMINED_ASSAULT_COLUMN_SHIFT = -2;
export const DETERMINED_ASSAULT_LOSS_MULTIPLIER = 2;

/**
 * Validates `landing.determinedAssault` (RULES_SPEC_T2 §2.3):
 * - Attacker-only declaration
 * - Every participating attacking unit MUST have strength >= 3
 * - Excludes PDB targets
 */
export function validateDeterminedAssault(
  input: DeterminedAssaultValidationInput,
): { readonly ok: true } | LandingError {
  if (input.declarerRole !== input.attackerRole) {
    return {
      ok: false,
      code: "ATTACKER_ONLY_DECLARATION",
      message: "Determined Assault may only be declared by the attacker.",
    };
  }
  if (input.targetIsPdb) {
    return {
      ok: false,
      code: "PDB_TARGET_EXCLUDED",
      message: "Determined Assault cannot be declared against a Planetary Defense Base target.",
    };
  }
  const ordinary = input.attackingUnits.filter(u => u.unitClass !== "specialist_ambush" && u.status !== "loaded_cargo");
  if (ordinary.length === 0) {
    return {
      ok: false,
      code: "NO_ATTACKING_UNITS",
      message: "Determined Assault requires at least one participating attacking unit.",
    };
  }
  const weakUnit = ordinary.find(
    (u) => u.environCombat < DETERMINED_ASSAULT_MIN_UNIT_STRENGTH,
  );
  if (weakUnit !== undefined) {
    return {
      ok: false,
      code: "UNIT_STRENGTH_BELOW_THREE",
      message: `Determined Assault requires every participating attacking unit to have strength >= 3 (unit ${weakUnit.unitId} has ${weakUnit.environCombat}).`,
    };
  }
  return { ok: true };
}

export interface DeterminedAssaultResolution {
  readonly profile: MilitaryCombatProfile;
  readonly attackerDie: number;
  readonly defenderDie: number;
  readonly rawAttackerLoss: number;
  readonly rawDefenderLoss: number;
  readonly doubledAttackerLoss: number;
  readonly doubledDefenderLoss: number;
}

/**
 * Builds Military CRT profile with Determined Assault's `-2` defender-favorable column shift.
 */
export function buildDeterminedAssaultProfile(
  baseInput: Omit<MilitaryCombatProfileInput, "extraShift"> & { readonly extraShift?: number },
): MilitaryCombatProfile {
  return buildMilitaryCombatProfile({
    ...baseInput,
    extraShift: (baseInput.extraShift ?? 0) + DETERMINED_ASSAULT_COLUMN_SHIFT,
  });
}

/**
 * Resolves Determined Assault combat rolls:
 * - Applies `-2` column defender-favorable odds shift (via profile)
 * - **Doubles losses for BOTH sides**
 */
export function resolveDeterminedAssaultRoll(
  profile: MilitaryCombatProfile,
  attackerDie: number,
  defenderDie: number,
  tableOverrides?: Partial<RuleTableMap>,
): DeterminedAssaultResolution {
  const atkCell = lookupMilitaryCrtCell(profile.finalColumnIndex, attackerDie, tableOverrides, "province_strict");
  const defCell = lookupMilitaryCrtCell(profile.finalColumnIndex, defenderDie, tableOverrides, "province_strict");
  const rawAttackerLoss = defCell.attackerLoss;
  const rawDefenderLoss = atkCell.defenderLoss;
  return Object.freeze({
    profile,
    attackerDie,
    defenderDie,
    rawAttackerLoss,
    rawDefenderLoss,
    doubledAttackerLoss: rawAttackerLoss * DETERMINED_ASSAULT_LOSS_MULTIPLIER,
    doubledDefenderLoss: rawDefenderLoss * DETERMINED_ASSAULT_LOSS_MULTIPLIER,
  });
}

// ---------------------------------------------------------------------------
// Live Frame #9: `province_landing_blockade`
// ---------------------------------------------------------------------------

interface PendingOrbitalLandingContext {
  readonly planetId: PlanetId;
  readonly targetEnvironId: EnvironId;
  readonly landingUnitIds: readonly UnitId[];
  readonly accompanyingOperativeIds: readonly EntityId[];
  readonly escortTransportIds: readonly TransportId[];
  readonly availableBlockers: number;
  readonly publicEnemyBlockCandidateCount: number;
  readonly landedUnitIds?: readonly UnitId[];
  readonly blockedUnitIds?: readonly UnitId[];
  readonly crossingId?: EntityId;
  readonly rakingLossBudget?: number;
}

interface ProvinceLandingBlockadeRuntimeFrame extends ProvinceLandingBlockadeFrame {
  readonly stage?: "idle" | "await_blockade" | "await_rake_fire" | "await_rake_losses";
  readonly seg4MovedUnitIds?: readonly UnitId[];
  readonly pendingLanding?: PendingOrbitalLandingContext | null;
}

function toPartitionUnit(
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

function collectOrbitAttachments(
  board: StarSystemBoardState,
  campaign: Parameters<typeof findCharacterDef>[0],
  planetId: PlanetId,
  role: Role,
): readonly PartitionAttachment[] {
  const list: PartitionAttachment[] = [];
  const turnStartByActor = board.startOfTurnMilitaryUnitIdsByActor ?? {};

  for (const op of Object.values(board.operatives)) {
    if (
      op.role === role &&
      op.environId === null &&
      op.planetId === planetId &&
      op.orbitalStackKind === "unintercepted" &&
      (op.lane === "military_stack" || op.lane === "mission_stack")
    ) {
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
    if (
      tr.role === role &&
      tr.zone === "in_orbit" &&
      tr.planetId === planetId &&
      tr.orbitalStackKind === "unintercepted"
    ) {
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

  const sovereigns = board.province?.sovereigns;
  if (sovereigns !== undefined) {
    for (const [sovId, sov] of Object.entries(sovereigns)) {
      if (sov.orbitalStackKind === "unintercepted" && sov.currentMilitaryUnitId !== undefined && sov.currentMilitaryUnitId !== null) {
        const host = board.units[sov.currentMilitaryUnitId];
        if (host !== undefined && host.role === role && host.planetId === planetId && host.status === "in_orbit") {
          const startIds = turnStartByActor[sovId];
          list.push({
            id: sovId,
            kind: "sovereign",
            role,
            currentMilitaryUnitId: sov.currentMilitaryUnitId,
            ...(startIds !== undefined ? { startOfTurnMilitaryUnitIds: startIds } : {}),
          });
        }
      }
    }
  }

  return list;
}

function collectEnvironAttachments(
  board: StarSystemBoardState,
  campaign: Parameters<typeof findCharacterDef>[0],
  environId: EnvironId,
  role: Role,
): readonly PartitionAttachment[] {
  const list: PartitionAttachment[] = [];
  const turnStartByActor = board.startOfTurnMilitaryUnitIdsByActor ?? {};

  for (const op of Object.values(board.operatives)) {
    if (
      op.role === role &&
      op.environId === environId &&
      (op.lane === "military_stack" || op.lane === "mission_stack")
    ) {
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
    if (tr.role === role && tr.zone === "on_map" && tr.environId === environId) {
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

  const sovereigns = board.province?.sovereigns;
  if (sovereigns !== undefined) {
    for (const [sovId, sov] of Object.entries(sovereigns)) {
      if (sov.currentMilitaryUnitId !== undefined && sov.currentMilitaryUnitId !== null) {
        const host = board.units[sov.currentMilitaryUnitId];
        if (host !== undefined && host.role === role && host.environId === environId && host.status === "on_map") {
          const startIds = turnStartByActor[sovId];
          list.push({
            id: sovId,
            kind: "sovereign",
            role,
            currentMilitaryUnitId: sov.currentMilitaryUnitId,
            ...(startIds !== undefined ? { startOfTurnMilitaryUnitIds: startIds } : {}),
          });
        }
      }
    }
  }

  return list;
}

function collectEscortedPrisoners(
  board: StarSystemBoardState,
  departingGuardIds: ReadonlySet<EntityId>,
): readonly OperativeId[] {
  const prisoners: OperativeId[] = [];
  for (const op of Object.values(board.operatives)) {
    if (op.lane === "prisoner" && op.guardedById !== null && departingGuardIds.has(op.guardedById)) {
      prisoners.push(op.id);
    }
  }
  return prisoners;
}

function applyTransportDispositionToBoard(
  nextTransports: Record<TransportId, TransportState>,
  nextOps: Record<OperativeId, OperativeState>,
  transportId: TransportId,
  disp: ReturnType<typeof resolveTransportLandingDisposition>,
  destEnvironId: EnvironId | null,
  destPlanetId: PlanetId | null,
): boolean {
  const tr = nextTransports[transportId];
  if (tr === undefined) return false;
  if (disp.disposition === "return_to_deck") {
    nextTransports[transportId] = {
      ...tr,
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
    if (disp.clearOwnerTransportIdForOperativeId !== null) {
      const owner = nextOps[disp.clearOwnerTransportIdForOperativeId];
      if (owner !== undefined && owner.transportId === transportId) {
        nextOps[owner.id] = { ...owner, transportId: null };
      }
    }
    return true;
  }
  if (disp.disposition === "land_on_map") {
    nextTransports[transportId] = {
      ...tr,
      zone: "on_map",
      environId: destEnvironId,
      planetId: null,
      driftSystemId: null,
      currentMilitaryUnitId: null,
      orbitalStackKind: null,
      damaged: disp.damaged,
    };
    return false;
  }
  nextTransports[transportId] = {
    ...tr,
    zone: "in_orbit",
    environId: null,
    planetId: destPlanetId,
    currentMilitaryUnitId: disp.currentMilitaryUnitId,
    orbitalStackKind: "unintercepted",
    damaged: disp.damaged,
  };
  return false;
}

/**
 * Free `space.unloadTransport` action at a legal decision boundary:
 * unloads a `loaded_cargo` ground unit onto its carrier's surface Environ.
 */
export function applySpaceUnloadTransport(
  state: GameState,
  role: Role,
  carrierUnitId: UnitId,
  groundUnitId: UnitId,
): { readonly ok: true; readonly state: GameState } | LandingError {
  const board = requireBoard(state);
  const carrier = board.units[carrierUnitId];
  const cargo = board.units[groundUnitId];
  if (
    carrier === undefined ||
    carrier.role !== role ||
    carrier.status !== "on_map" ||
    carrier.environId === null
  ) {
    return {
      ok: false,
      code: "INVALID_CARRIER_FOR_UNLOAD",
      message: `Carrier "${carrierUnitId}" must be a friendly on-map surface unit to unload cargo.`,
    };
  }
  if (
    cargo === undefined ||
    cargo.role !== role ||
    cargo.status !== "loaded_cargo" ||
    cargo.carrierUnitId !== carrierUnitId
  ) {
    return {
      ok: false,
      code: "UNIT_NOT_LOADED_ON_CARRIER",
      message: `Ground unit "${groundUnitId}" is not loaded aboard carrier "${carrierUnitId}".`,
    };
  }

  const nextUnits: Record<UnitId, UnitState> = {
    ...board.units,
    [groundUnitId]: {
      ...cargo,
      status: "on_map",
      environId: carrier.environId,
      planetId: null,
      carrierUnitId: null,
    },
  };
  let nextState: GameState = {
    ...state,
    board: { ...board, units: nextUnits },
  };
  nextState = appendDomainEvent(nextState, {
    kind: "space.transport_unloaded",
    actorRole: role,
    visibility: "public",
    payload: {
      carrierUnitId,
      groundUnitId,
      environId: carrier.environId,
    },
  });
  return { ok: true, state: nextState };
}

function buildSpaceUnitForRaking(
  unit: UnitState,
  campaign: Parameters<typeof findUnitTemplate>[0],
  board: StarSystemBoardState,
): SpaceUnitState {
  const rawTpl = findUnitTemplate(campaign, unit.templateId);
  const eff = rawTpl !== undefined ? resolveEffectiveUnitTemplate(rawTpl, "province") : undefined;
  const loadedCargoIds = Object.values(board.units)
    .filter((u) => u.status === "loaded_cargo" && u.carrierUnitId === unit.id)
    .map((u) => u.id);
  return {
    unitId: unit.id,
    templateId: unit.templateId,
    role: unit.role,
    systemId: "",
    planetId: unit.planetId ?? null,
    spaceCombat: eff?.spaceCombat ?? 0,
    environCombat: eff?.environCombat ?? 0,
    navigationRating: eff?.navigationRating ?? 0,
    transportCapacity: eff?.transportCapacity ?? 0,
    loadedGroundUnitIds: loadedCargoIds,
    canInterceptInOrbit: eff?.canInterceptInOrbit ?? false,
    canRakeFire: eff?.canRakeFire ?? false,
    isIntercepting: unit.orbitalStackKind === "interception",
    interceptionConsumedThisTurn: false,
    interceptionGroupId: null,
    driftState: "none",
    ...(eff?.unitClass !== undefined ? { unitClass: eff.unitClass } : {}),
    status: unit.status,
    movedThisPhase: unit.movedThisSegment,
    attackedPdbThisTurn: false,
    damaged: false,
  };
}

function promptLandingSurfaceMove(
  state: GameState,
  frame: ProvinceLandingBlockadeRuntimeFrame,
  movingRole: Role,
): { readonly state: GameState; readonly step: ReturnType<FrameHandler<"province_landing_blockade">>["step"] } {
  const prompted = makePrompt(state, movingRole, "landing.surfaceMove", {
    seg4MovedUnitIds: frame.seg4MovedUnitIds ?? [],
  });
  const idleFrame: ProvinceLandingBlockadeRuntimeFrame = {
    ...frame,
    stage: "idle",
    pendingLanding: null,
  };
  return {
    state: prompted.state,
    step: {
      kind: "await",
      frame: idleFrame,
      decision: { mode: "single", prompt: prompted.prompt },
    },
  };
}

function finalizeOrbitalLandingAfterRaking(
  state: GameState,
  frame: ProvinceLandingBlockadeRuntimeFrame,
  campaign: Parameters<typeof findUnitTemplate>[0],
  movingRole: Role,
  survivingLandedIds: readonly UnitId[],
  blockedIds: readonly UnitId[],
): { readonly state: GameState; readonly step: ReturnType<FrameHandler<"province_landing_blockade">>["step"] } {
  const board = requireBoard(state);
  const pending = frame.pendingLanding!;
  const nextUnits: Record<UnitId, UnitState> = { ...board.units };
  const nextOps: Record<OperativeId, OperativeState> = { ...board.operatives };
  const nextTransports: Record<TransportId, TransportState> = { ...board.transports };
  const returnedTransportIds: TransportId[] = [];

  const landedPartitionUnits = survivingLandedIds
    .map((id) => nextUnits[id])
    .filter((u): u is UnitState => u !== undefined && u.status !== "eliminated")
    .map((u) => toPartitionUnit(u, campaign))
    .filter((u): u is PartitionUnit => u !== null);

  const blockedPartitionUnits = blockedIds
    .map((id) => nextUnits[id])
    .filter((u): u is UnitState => u !== undefined && u.status !== "eliminated")
    .map((u) => toPartitionUnit(u, campaign))
    .filter((u): u is PartitionUnit => u !== null);

  // Move surviving landed units and their loaded cargo onto targetEnvironId
  const survivingSet = new Set<UnitId>(survivingLandedIds);
  for (const uid of survivingLandedIds) {
    const unit = nextUnits[uid];
    if (unit === undefined || unit.status === "eliminated") continue;
    nextUnits[uid] = {
      ...unit,
      status: "on_map",
      environId: pending.targetEnvironId,
      planetId: null,
      orbitalStackKind: null,
      movedThisSegment: true,
    };
  }
  for (const unit of Object.values(board.units)) {
    if (
      unit.status === "loaded_cargo" &&
      unit.carrierUnitId !== null &&
      unit.carrierUnitId !== undefined &&
      survivingSet.has(unit.carrierUnitId)
    ) {
      nextUnits[unit.id] = {
        ...unit,
        environId: pending.targetEnvironId,
        planetId: null,
      };
    }
  }

  // Post-blockade attachment disposition (Cause 3 if >= 1 ordinary landed host, else stay in orbit on blocked hosts)
  const orbitAttachments = collectOrbitAttachments(board, campaign, pending.planetId, movingRole);
  const accSet = new Set<EntityId>([...pending.accompanyingOperativeIds, ...pending.escortTransportIds]);
  const accompanyingAttachments = orbitAttachments.filter((a) => accSet.has(a.id));

  if (accompanyingAttachments.length > 0) {
    const disposition = resolvePostBlockadeAttachmentDisposition({
      landedUnits: landedPartitionUnits,
      blockedUnits: blockedPartitionUnits,
      accompanyingAttachments,
    });

    if (disposition.outcome === "landed") {
      for (const assign of disposition.assignments) {
        if (assign.kind === "operative") {
          const op = nextOps[assign.attachmentId];
          if (op !== undefined) {
            nextOps[op.id] = {
              ...op,
              environId: pending.targetEnvironId,
              planetId: null,
              orbitalStackKind: null,
              lane: "military_stack",
              currentMilitaryUnitId: assign.hostUnitId,
            };
          }
        }
      }
      for (const td of disposition.transportDispositions) {
        if (applyTransportDispositionToBoard(nextTransports, nextOps, td.transportId, td, pending.targetEnvironId, null)) {
          returnedTransportIds.push(td.transportId);
        }
      }
      // Escorted prisoners land with their guards
      for (const pid of frame.frozenEscortedPrisonerIds ?? []) {
        const prisoner = nextOps[pid];
        if (prisoner !== undefined && prisoner.lane === "prisoner") {
          nextOps[pid] = {
            ...prisoner,
            environId: pending.targetEnvironId,
            planetId: null,
            orbitalStackKind: null,
          };
        }
      }
    } else if (blockedPartitionUnits.length > 0) {
      // Stay in orbit attached to blocked ordinary hosts
      for (const assign of disposition.assignments) {
        if (assign.kind === "operative") {
          const op = nextOps[assign.attachmentId];
          if (op !== undefined) {
            nextOps[op.id] = {
              ...op,
              environId: null,
              planetId: pending.planetId,
              orbitalStackKind: "unintercepted",
              lane: "military_stack",
              currentMilitaryUnitId: assign.hostUnitId,
            };
          }
        }
      }
      for (const td of disposition.transportDispositions) {
        if (applyTransportDispositionToBoard(nextTransports, nextOps, td.transportId, td, null, pending.planetId)) {
          returnedTransportIds.push(td.transportId);
        }
      }
    } else {
      // Total loss on landing raking: 0 landed and 0 blocked ordinary hosts
      for (const opId of pending.accompanyingOperativeIds) {
        const op = nextOps[opId];
        if (op !== undefined) {
          nextOps[opId] = {
            ...op,
            lane: "eliminated",
            environId: null,
            planetId: null,
            orbitalStackKind: null,
            currentMilitaryUnitId: null,
          };
        }
      }
      for (const trId of pending.escortTransportIds) {
        const tr = nextTransports[trId];
        if (tr !== undefined) {
          nextTransports[trId] = {
            ...tr,
            zone: "removed",
            environId: null,
            planetId: null,
            orbitalStackKind: null,
            ownerOperativeId: null,
            currentMilitaryUnitId: null,
          };
        }
      }
      // Total-loss table Row 2: release escorted prisoners to destination surface Environ (`mission_stack`)
      for (const pid of frame.frozenEscortedPrisonerIds ?? []) {
        const prisoner = nextOps[pid];
        if (prisoner !== undefined && prisoner.lane === "prisoner") {
          nextOps[pid] = {
            ...prisoner,
            lane: "mission_stack",
            environId: pending.targetEnvironId,
            planetId: null,
            orbitalStackKind: null,
            guardedById: null,
            currentMilitaryUnitId: null,
          };
        }
      }
    }
  } else if (landedPartitionUnits.length === 0 && blockedPartitionUnits.length === 0) {
    // Even without accompanying operatives, release any frozen escorted prisoners on total raking loss
    for (const pid of frame.frozenEscortedPrisonerIds ?? []) {
      const prisoner = nextOps[pid];
      if (prisoner !== undefined && prisoner.lane === "prisoner") {
        nextOps[pid] = {
          ...prisoner,
          lane: "mission_stack",
          environId: pending.targetEnvironId,
          planetId: null,
          orbitalStackKind: null,
          guardedById: null,
          currentMilitaryUnitId: null,
        };
      }
    }
  }

  const sovereigns = { ...(board as ProvinceBoard).province.sovereigns };
  const landedHosts = landedPartitionUnits.filter(unitCanHostMilitaryAttachments);
  const hosts = landedHosts.length ? landedHosts : blockedPartitionUnits.filter(unitCanHostMilitaryAttachments);
  for (const [id, actor] of Object.entries(sovereigns)) {
    const old = actor.currentMilitaryUnitId;
    if (actor.status !== "summoned" || !old || !pending.landingUnitIds.includes(old)) continue;
    const host = resolveCauseReassignmentHost(3, hosts, old);
    sovereigns[id] = host.ok ? { ...actor, currentMilitaryUnitId: host.hostId,
      ...(landedHosts.length > 0 && { location: { kind: "environ" as const, environId: pending.targetEnvironId },
        orbitalStackKind: null }) } : { ...actor, status: "removed", currentMilitaryUnitId: null, orbitalStackKind: null };
  }

  let nextState: GameState = clearDanglingPrisonerGuards({
    ...state,
    board: {
      ...board,
      ...(board.province?.sovereigns && { province: { ...board.province, sovereigns } }),
      units: nextUnits,
      operatives: nextOps,
      transports: nextTransports,
    },
  });

  for (const trId of returnedTransportIds) {
    nextState = appendDomainEvent(nextState, {
      kind: "transport.non_repairable_returned_to_deck",
      actorRole: movingRole,
      visibility: "public",
      payload: { transportId: trId, planetId: pending.planetId },
    });
  }

  nextState = appendDomainEvent(nextState, {
    kind: "landing.completed",
    actorRole: movingRole,
    visibility: "public",
    payload: {
      planetId: pending.planetId,
      targetEnvironId: pending.targetEnvironId,
      landedUnitIds: survivingLandedIds,
      blockedCount: blockedIds.length,
    },
  });

  const seg4Moved = [...(frame.seg4MovedUnitIds ?? []), ...survivingLandedIds];
  const nextFrame: ProvinceLandingBlockadeRuntimeFrame = {
    kind: "province_landing_blockade",
    frameId: frame.frameId,
    stage: "idle",
    seg4MovedUnitIds: seg4Moved,
    pendingLanding: null,
  };
  return promptLandingSurfaceMove(nextState, nextFrame, movingRole);
}

function proceedToRakingOrFinalize(
  state: GameState,
  frame: ProvinceLandingBlockadeRuntimeFrame,
  services: Parameters<FrameHandler<"province_landing_blockade">>[2],
  movingRole: Role,
  landedUnitIds: readonly UnitId[],
  blockedUnitIds: readonly UnitId[],
): { readonly state: GameState; readonly step: ReturnType<FrameHandler<"province_landing_blockade">>["step"] } {
  const board = requireBoard(state);
  const pending = frame.pendingLanding!;
  const blockingRole = opponentOf(movingRole);
  const planet = board.planets[pending.planetId];

  if (landedUnitIds.length === 0 || planet === undefined) {
    return finalizeOrbitalLandingAfterRaking(
      state,
      { ...frame, pendingLanding: { ...pending, landedUnitIds, blockedUnitIds } },
      services.context.campaign,
      movingRole,
      landedUnitIds,
      blockedUnitIds,
    );
  }

  const controller = getActualController(board, pending.planetId, services.context.ruleset.config);
  const pdbProfile = lookupPdbSpaceProfile(planet.pdbLevel, planet.pdbStatus, controller === blockingRole);
  if (pdbProfile.rakingColumn === null) {
    return finalizeOrbitalLandingAfterRaking(
      state,
      { ...frame, pendingLanding: { ...pending, landedUnitIds, blockedUnitIds } },
      services.context.campaign,
      movingRole,
      landedUnitIds,
      blockedUnitIds,
    );
  }

  const crossingId: EntityId = `crossing_${frame.frameId}_${(frame.seg4MovedUnitIds?.length ?? 0) + 1}`;
  const updatedFrame: ProvinceLandingBlockadeRuntimeFrame = {
    ...frame,
    stage: "await_rake_fire",
    pendingLanding: {
      ...pending,
      landedUnitIds,
      blockedUnitIds,
      crossingId,
    },
  };
  const prompted = makePrompt(state, blockingRole, "space.rakeFire", {
    planetId: pending.planetId,
    crossingId,
    pdbLevel: planet.pdbLevel,
  });
  return {
    state: prompted.state,
    step: {
      kind: "await",
      frame: updatedFrame,
      decision: { mode: "single", prompt: prompted.prompt },
    },
  };
}

/**
 * Live frame handler for `#9 province_landing_blockade`:
 * - `landing.surfaceMove` Branch A (Orbital Descent) & Branch B (Same-Planet Surface Move)
 *   with once-per-unit Seg 4 limit (Seg 1 move does not bar Branch B; Branch A consumes Seg 4 move).
 * - `landing.blockadeSelect` 1-for-1 mover-selected blockade (`blockingRole = opposingRole(movingRole)` & `VAR-EO-06`,
 *   excluding `specialist_ambush` and `loaded_cargo`).
 * - Raking Fire via `rng-adapter.ts` `{ legacyStream: "dice", v3Domain: "combat" }` (zero `base.fire` on Province).
 * - `space.unloadTransport` at the decision boundary.
 * - Post-blockade attachment disposition via `validateAttachmentPartition`.
 */
export const handleProvinceLandingBlockadeFrame: FrameHandler<"province_landing_blockade"> = (
  state,
  rawFrame,
  services,
  input,
) => {
  const frame = rawFrame as ProvinceLandingBlockadeRuntimeFrame;
  const board = requireBoard(state);
  const movingRole = board.province?.clock.activeRole ?? state.activeTurnRole ?? "insurgent";
  const blockingRole = opponentOf(movingRole);
  const config = services.context.ruleset.config;
  const campaign = services.context.campaign;

  if (input.kind === "enter") {
    return promptLandingSurfaceMove(state, frame, movingRole);
  }

  if (input.kind !== "action") {
    return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
  }

  const stage = frame.stage ?? "idle";

  // Stage 1: awaiting `landing.surfaceMove` or free `space.unloadTransport`
  if (stage === "idle") {
    const payload = input.action.payload;

    // Handle `space.unloadTransport` at decision boundary
    if (
      input.action.kind === "space.unloadTransport" ||
      (typeof payload["carrierUnitId"] === "string" && typeof payload["groundUnitId"] === "string")
    ) {
      const unloadRes = applySpaceUnloadTransport(
        state,
        input.role,
        payload["carrierUnitId"] as UnitId,
        payload["groundUnitId"] as UnitId,
      );
      if (!unloadRes.ok) {
        return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
      }
      return promptLandingSurfaceMove(unloadRes.state, frame, movingRole);
    }

    if (payload["pass"] === true) {
      return {
        state,
        step: {
          kind: "complete",
          result: {
            frameId: frame.frameId,
            kind: "province_landing_blockade",
            status: "completed",
            payload: { seg4MovedUnitIds: frame.seg4MovedUnitIds ?? [] },
          },
        },
      };
    }

    const planetId = payload["planetId"] as PlanetId | undefined;
    const origin = payload["origin"] as
      | { readonly kind: "orbit"; readonly planetId: PlanetId }
      | { readonly kind: "environ"; readonly environId: EnvironId }
      | undefined;
    const targetEnvironId = payload["targetEnvironId"] as EnvironId | undefined;
    const landingUnitIds = (payload["landingUnitIds"] as readonly UnitId[] | undefined) ?? [];
    const accompanyingOperativeIds =
      (payload["accompanyingOperativeIds"] as readonly EntityId[] | undefined) ?? [];
    const escortTransportIds =
      (payload["escortTransportIds"] as readonly TransportId[] | undefined) ?? [];

    if (planetId === undefined || origin === undefined || targetEnvironId === undefined || landingUnitIds.length === 0) {
      return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
    }

    const targetEnv = board.environs[targetEnvironId];
    const targetEnvDef = findEnvironDef(campaign, targetEnvironId);
    if (targetEnv === undefined || targetEnvDef === undefined || targetEnv.planetId !== planetId) {
      return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
    }

    const seg4Moved = new Set<UnitId>(frame.seg4MovedUnitIds ?? []);
    for (const uid of landingUnitIds) {
      if (seg4Moved.has(uid)) {
        return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
      }
    }

    // Check stacking usage at destination Environ (non-specialist movers + their loaded cargo)
    const existingUsage = computeEnvironStackingUsage(board.units, targetEnvironId, movingRole);
    let incomingUsage = 0;
    const landingSet = new Set<UnitId>(landingUnitIds);
    for (const uid of landingUnitIds) {
      const unit = board.units[uid];
      if (unit === undefined || unit.role !== movingRole) {
        return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
      }
      const rawTpl = findUnitTemplate(campaign, unit.templateId);
      if (rawTpl === undefined) {
        return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
      }
      const eff = resolveEffectiveUnitTemplate(rawTpl, "province");
      if (eff.unitClass !== "specialist_ambush") {
        incomingUsage += 1;
      }
    }
    for (const u of Object.values(board.units)) {
      if (u.status === "loaded_cargo" && u.carrierUnitId !== null && u.carrierUnitId !== undefined && landingSet.has(u.carrierUnitId)) {
        incomingUsage += 1;
      }
    }
    if (existingUsage + incomingUsage > targetEnvDef.size) {
      return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
    }

    // Branch A: Orbital Descent (`origin.kind === "orbit"`)
    if (origin.kind === "orbit") {
      if (origin.planetId !== planetId) {
        return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
      }

      const friendlyOrbitUnits = Object.values(board.units)
        .filter((u) => u.role === movingRole && u.status === "in_orbit" && u.planetId === planetId && u.orbitalStackKind === "unintercepted")
        .map((u) => toPartitionUnit(u, campaign))
        .filter((u): u is PartitionUnit => u !== null);

      const orbitAttachments = collectOrbitAttachments(board, campaign, planetId, movingRole);
      const partition = validateAttachmentPartition({
        originKind: "orbit",
        movementDomain: "space",
        destinationKind: "environ",
        isReaction: false,
        originUnits: friendlyOrbitUnits,
        departingUnitIds: landingUnitIds,
        allOriginAttachments: orbitAttachments,
        accompanyingOperativeIds,
        escortTransportIds,
      });
      if (!partition.ok) {
        return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
      }

      // Apply Clause (iv) remaining orbital attachments immediately so unintercepted orbit stays valid
      const nextOps: Record<OperativeId, OperativeState> = { ...board.operatives };
      const nextTransports: Record<TransportId, TransportState> = { ...board.transports };
      for (const rem of partition.remainingHostAssignments) {
        if (rem.kind === "operative" && nextOps[rem.attachmentId] !== undefined) {
          nextOps[rem.attachmentId] = {
            ...nextOps[rem.attachmentId]!,
            currentMilitaryUnitId: rem.hostUnitId,
          };
        } else if (rem.kind === "transport" && nextTransports[rem.attachmentId] !== undefined) {
          nextTransports[rem.attachmentId] = {
            ...nextTransports[rem.attachmentId]!,
            currentMilitaryUnitId: rem.hostUnitId,
          };
        }
      }

      const departingGuardIds = new Set<EntityId>([...landingUnitIds, ...accompanyingOperativeIds]);
      const frozenEscortedPrisonerIds = collectEscortedPrisoners(board, departingGuardIds);

      const nextState: GameState = {
        ...state,
        board: { ...board, operatives: nextOps, transports: nextTransports },
      };

      // Classify orbital blockade (blockingRole = opposingRole(movingRole), VAR-EO-06, excluding specialist_ambush & loaded_cargo)
      const alternateBlockade = config.variantFlags.alternateLandingBlockadeEligibility === true;
      const blockingEnabled = config.corrections.orbitalLandingBlocking !== false;
      const planetOrbitUnits = Object.values(board.units)
        .filter((u) => u.planetId === planetId && u.status === "in_orbit")
        .map((u) => {
          const rawTpl = findUnitTemplate(campaign, u.templateId);
          const eff = rawTpl !== undefined ? resolveEffectiveUnitTemplate(rawTpl, "province") : undefined;
          return {
            id: u.id,
            role: u.role,
            status: u.status,
            orbitalStackKind: u.orbitalStackKind ?? "unintercepted",
            template: {
              mobile: eff?.mobile ?? false,
              environCombat: eff?.environCombat ?? 0,
              ...(eff?.unitClass !== undefined ? { unitClass: eff.unitClass } : {}),
            },
          };
        });
      const classification = classifyOrbitalLanding(planetOrbitUnits, movingRole, alternateBlockade);

      const pendingLanding: PendingOrbitalLandingContext = {
        planetId,
        targetEnvironId,
        landingUnitIds,
        accompanyingOperativeIds,
        escortTransportIds,
        availableBlockers: blockingEnabled ? classification.availableBlockers : 0,
        publicEnemyBlockCandidateCount: blockingEnabled ? classification.publicEnemyBlockCandidateCount : 0,
      };

      const baseFrame: ProvinceLandingBlockadeRuntimeFrame = {
        ...frame,
        ...(frozenEscortedPrisonerIds.length > 0 ? { frozenEscortedPrisonerIds } : {}),
        pendingLanding,
      };

      if (blockingEnabled && classification.publicEnemyBlockCandidateCount > 0 && landingUnitIds.length > 1) {
        const prompted = makePrompt(nextState, movingRole, "landing.blockadeSelect", {
          planetId,
          targetEnvironId,
          landingUnitIds,
          publicEnemyBlockCandidateCount: classification.publicEnemyBlockCandidateCount,
        });
        return {
          state: prompted.state,
          step: {
            kind: "await",
            frame: { ...baseFrame, stage: "await_blockade" },
            decision: { mode: "single", prompt: prompted.prompt },
          },
        };
      }

      // Single unit or no blockers: resolve blockade immediately with default order
      const blockadeRes = resolveOrbitalLandingBlockade({
        planetId,
        targetEnvironId,
        landingUnitIds,
        opposingOrbitalBlockerCount: blockingEnabled ? classification.availableBlockers : 0,
        landingPriorityOrder: landingUnitIds,
      });
      if (!blockadeRes.ok) {
        return { state: nextState, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
      }
      const afterBlockadeState =
        blockadeRes.blockedUnitIds.length > 0
          ? appendDomainEvent(nextState, {
              kind: "landing.blockade_resolved",
              actorRole: movingRole,
              visibility: "public",
              payload: { planetId, blockedCount: blockadeRes.blockedUnitIds.length },
            })
          : nextState;

      return proceedToRakingOrFinalize(
        afterBlockadeState,
        baseFrame,
        services,
        movingRole,
        blockadeRes.landedUnitIds,
        blockadeRes.blockedUnitIds,
      );
    }

    // Branch B: Same-Planet Surface-to-Surface Move (`origin.kind === "environ"`)
    const originEnv = board.environs[origin.environId];
    if (originEnv === undefined || originEnv.planetId !== planetId || origin.environId === targetEnvironId) {
      return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
    }

    const originSurfaceUnits = Object.values(board.units)
      .filter((u) => u.role === movingRole && u.status === "on_map" && u.environId === origin.environId)
      .map((u) => toPartitionUnit(u, campaign))
      .filter((u): u is PartitionUnit => u !== null);

    for (const uid of landingUnitIds) {
      const pu = originSurfaceUnits.find((u) => u.id === uid);
      if (pu === undefined || !pu.mobile || !unitCanOccupySurface(pu)) {
        return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
      }
    }

    const originAttachments = collectEnvironAttachments(board, campaign, origin.environId, movingRole);
    const partition = validateAttachmentPartition({
      originKind: "environ",
      movementDomain: "surface",
      destinationKind: "environ",
      isReaction: false,
      originUnits: originSurfaceUnits,
      departingUnitIds: landingUnitIds,
      allOriginAttachments: originAttachments,
      accompanyingOperativeIds,
      escortTransportIds,
    });
    if (!partition.ok) {
      return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
    }

    const nextUnits: Record<UnitId, UnitState> = { ...board.units };
    const nextOps: Record<OperativeId, OperativeState> = { ...board.operatives };
    const nextTransports: Record<TransportId, TransportState> = { ...board.transports };
    const returnedTransportIds: TransportId[] = [];

    for (const uid of landingUnitIds) {
      nextUnits[uid] = {
        ...nextUnits[uid]!,
        environId: targetEnvironId,
        movedThisSegment: true,
      };
    }
    for (const u of Object.values(board.units)) {
      if (u.status === "loaded_cargo" && u.carrierUnitId !== null && u.carrierUnitId !== undefined && landingSet.has(u.carrierUnitId)) {
        nextUnits[u.id] = { ...u, environId: targetEnvironId };
      }
    }

    for (const assign of partition.departingHostAssignments) {
      if (assign.kind === "operative" && nextOps[assign.attachmentId] !== undefined) {
        nextOps[assign.attachmentId] = {
          ...nextOps[assign.attachmentId]!,
          environId: targetEnvironId,
          lane: "military_stack",
          currentMilitaryUnitId: assign.hostUnitId,
        };
      }
    }
    for (const td of partition.escortTransportDispositions) {
      if (applyTransportDispositionToBoard(nextTransports, nextOps, td.transportId, td, targetEnvironId, null)) {
        returnedTransportIds.push(td.transportId);
      }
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

    // Move prisoners guarded by departing units/operatives along with Branch B move
    const departingGuardIds = new Set<EntityId>([...landingUnitIds, ...accompanyingOperativeIds]);
    for (const pid of collectEscortedPrisoners(board, departingGuardIds)) {
      nextOps[pid] = { ...nextOps[pid]!, environId: targetEnvironId };
    }

    let nextState: GameState = clearDanglingPrisonerGuards({
      ...state,
      board: { ...board, units: nextUnits, operatives: nextOps, transports: nextTransports },
    });
    for (const trId of returnedTransportIds) {
      nextState = appendDomainEvent(nextState, {
        kind: "transport.non_repairable_returned_to_deck",
        actorRole: movingRole,
        visibility: "public",
        payload: { transportId: trId, planetId },
      });
    }
    nextState = appendDomainEvent(nextState, {
      kind: "landing.surface_moved",
      actorRole: movingRole,
      visibility: "public",
      payload: {
        planetId,
        originEnvironId: origin.environId,
        targetEnvironId,
        landingUnitIds,
      },
    });

    const nextFrame: ProvinceLandingBlockadeRuntimeFrame = {
      ...frame,
      stage: "idle",
      seg4MovedUnitIds: [...(frame.seg4MovedUnitIds ?? []), ...landingUnitIds],
      pendingLanding: null,
    };
    return promptLandingSurfaceMove(nextState, nextFrame, movingRole);
  }

  // Stage 2: awaiting `landing.blockadeSelect`
  if (stage === "await_blockade") {
    const pending = frame.pendingLanding;
    if (pending === undefined || pending === null) {
      return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
    }
    const order = (input.action.payload["landingPriorityOrder"] as readonly UnitId[] | undefined) ?? [];
    const res = resolveOrbitalLandingBlockade({
      planetId: pending.planetId,
      targetEnvironId: pending.targetEnvironId,
      landingUnitIds: pending.landingUnitIds,
      opposingOrbitalBlockerCount: pending.availableBlockers,
      landingPriorityOrder: order,
    });
    if (!res.ok) {
      return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
    }
    const nextState = appendDomainEvent(state, {
      kind: "landing.blockade_resolved",
      actorRole: movingRole,
      visibility: "public",
      payload: {
        planetId: pending.planetId,
        blockedCount: res.blockedUnitIds.length,
      },
    });
    return proceedToRakingOrFinalize(
      nextState,
      frame,
      services,
      movingRole,
      res.landedUnitIds,
      res.blockedUnitIds,
    );
  }

  // Stage 3: awaiting `space.rakeFire`
  if (stage === "await_rake_fire") {
    const pending = frame.pendingLanding;
    if (pending === undefined || pending === null) {
      return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
    }
    const landedUnitIds = pending.landedUnitIds ?? [];
    const blockedUnitIds = pending.blockedUnitIds ?? [];
    const fire = input.action.payload["fire"] === true && input.action.payload["pass"] !== true;
    if (!fire) {
      return finalizeOrbitalLandingAfterRaking(state, frame, campaign, movingRole, landedUnitIds, blockedUnitIds);
    }

    const planet = board.planets[pending.planetId];
    if (planet === undefined || planet.pdbLevel < 1) {
      return finalizeOrbitalLandingAfterRaking(state, frame, campaign, movingRole, landedUnitIds, blockedUnitIds);
    }

    const roll = rollDieRouted(state.rng, 6, { legacyStream: "dice", v3Domain: "combat" });
    const landedSpaceUnits = landedUnitIds
      .map((id) => board.units[id])
      .filter((u): u is UnitState => u !== undefined)
      .map((u) => buildSpaceUnitForRaking(u, campaign, board));
    const totalSpaceStrength = landedSpaceUnits
      .filter((u) => u.unitClass !== "specialist_ambush" && u.status !== "loaded_cargo")
      .reduce((acc, u) => acc + u.spaceCombat, 0);

    const rakingProfile = buildRakingFireProfile(planet.pdbLevel as 1 | 2, totalSpaceStrength);
    const rakingRes = resolveRakingFireRoll(rakingProfile, roll.value, config.tableOverrides);

    let nextState: GameState = { ...state, rng: roll.next };
    nextState = appendDomainEvent(nextState, {
      kind: "space.raking_fire_resolved",
      actorRole: blockingRole,
      visibility: "public",
      payload: {
        planetId: pending.planetId,
        crossingId: pending.crossingId,
        die: roll.value,
        targetLossBudget: rakingRes.targetLossBudget,
        firerLossBudget: 0,
      },
    });

    if (rakingRes.targetLossBudget <= 0 || totalSpaceStrength <= 0) {
      return finalizeOrbitalLandingAfterRaking(nextState, frame, campaign, movingRole, landedUnitIds, blockedUnitIds);
    }

    // If loss budget eliminates all landed units, resolve immediately without prompting
    if (rakingRes.targetLossBudget >= totalSpaceStrength) {
      for (const su of landedSpaceUnits) {
        nextState = eliminateLandingUnit(nextState, campaign, su.unitId, "landing_raking_fire");
        for (const cargoId of su.loadedGroundUnitIds) {
          nextState = eliminateLandingUnit(nextState, campaign, cargoId, "landing_raking_fire_cargo");
        }
        const postBoard = requireBoard(nextState);
        if (postBoard.province?.cargoByCarrier && Object.hasOwn(postBoard.province.cargoByCarrier, su.unitId)) {
          const nextCargo = { ...postBoard.province.cargoByCarrier };
          delete nextCargo[su.unitId];
          nextState = {
            ...nextState,
            board: {
              ...postBoard,
              province: { ...postBoard.province, cargoByCarrier: nextCargo },
            },
          };
        }
      }
      return finalizeOrbitalLandingAfterRaking(nextState, frame, campaign, movingRole, [], blockedUnitIds);
    }

    // Prompt moving player for `space.allocateLosses`
    const prompted = makePrompt(nextState, movingRole, "space.allocateLosses", {
      source: { kind: "raking_fire", crossingId: pending.crossingId },
      lossBudget: rakingRes.targetLossBudget,
      eligibleUnitIds: landedUnitIds,
    });
    const nextFrame: ProvinceLandingBlockadeRuntimeFrame = {
      ...frame,
      stage: "await_rake_losses",
      pendingLanding: { ...pending, rakingLossBudget: rakingRes.targetLossBudget },
    };
    return {
      state: prompted.state,
      step: {
        kind: "await",
        frame: nextFrame,
        decision: { mode: "single", prompt: prompted.prompt },
      },
    };
  }

  // Stage 4: awaiting `space.allocateLosses` after Raking Fire
  if (stage === "await_rake_losses") {
    const pending = frame.pendingLanding;
    if (pending === undefined || pending === null) {
      return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
    }
    const landedUnitIds = pending.landedUnitIds ?? [];
    const blockedUnitIds = pending.blockedUnitIds ?? [];
    const selectedUnitIds = (input.action.payload["selectedUnitIds"] as readonly UnitId[] | undefined) ?? [];

    const availableSpaceUnits = landedUnitIds
      .map((id) => board.units[id])
      .filter((u): u is UnitState => u !== undefined)
      .map((u) => buildSpaceUnitForRaking(u, campaign, board));

    const alloc = allocateSpaceLosses({
      availableUnits: availableSpaceUnits,
      selectedUnitIds,
      lossBudget: pending.rakingLossBudget ?? 0,
    });
    if (!alloc.ok) {
      return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
    }

    const eliminatedSet = new Set<UnitId>([...alloc.eliminatedUnitIds, ...alloc.destroyedCargoUnitIds]);
    let nextState: GameState = state;
    for (const uid of eliminatedSet) {
      nextState = eliminateLandingUnit(nextState, campaign, uid, "landing_raking_fire");
      const postBoard = requireBoard(nextState);
      if (postBoard.province?.cargoByCarrier && Object.hasOwn(postBoard.province.cargoByCarrier, uid)) {
        const nextCargo = { ...postBoard.province.cargoByCarrier };
        delete nextCargo[uid];
        nextState = {
          ...nextState,
          board: {
            ...postBoard,
            province: { ...postBoard.province, cargoByCarrier: nextCargo },
          },
        };
      }
    }
    const survivingLandedIds = landedUnitIds.filter((id) => !eliminatedSet.has(id));
    return finalizeOrbitalLandingAfterRaking(nextState, frame, campaign, movingRole, survivingLandedIds, blockedUnitIds);
  }

  return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
};
