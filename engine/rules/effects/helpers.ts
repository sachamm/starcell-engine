import type { RulesTier } from "../../core/config.js";
import { resolveEffectiveUnitTemplate } from "../../core/unit-resolve.js";
import { resolveVariants } from "../variants/resolver.js";
import { evaluateSubstitutePoolEligibility } from "../variants/combat-and-operatives.js";
import { resolveCharacterDefById } from "../../core/character-resolve.js";
import { clampLoyalty } from "../../core/loyalty.js";
import { selectSubversionSpawnTemplate as selectTemplate } from "../../core/unit-resolve.js";
import type { RuleContext } from "../contracts.js";
import type { EffectEvalContext, EffectExecutionResult } from "./types.js";
import { canActivatePossessionMode } from "../possessions/activation.js";
import { executeEffects } from "./interpreter.js";
import type { ProvinceBoard } from "../province/types.js";
import { getEffectiveOperativeStat } from "../../core/operative-stats.js";
import {
  checkedIncrementSafeInt,
  MAX_PUBLIC_ENTITY_SEQ,
  type PrivateEntitySubKind,
} from "../../core/allocators.js";
import type {
  CampaignPack,
  CharacterDef,
  CreatureDef,
  EnvironDef,
  MissionDef,
  PlanetDef,
  PossessionDef,
  SpeciesProfileDef,
  TransportDef,
  UnitTemplateDef,
} from "../../core/campaign.js";
import { compareOrdinal, deepCloneJson } from "../../core/canonical.js";
import type { DomainEvent, RevealGrant, RevealGrantExpiry } from "../../core/events.js";
import type {
  ActualController,
  CreatureId,
  EntityId,
  EnvironId,
  MissionCode,
  OperativeId,
  PlanetId,
  PossessionId,
  Role,
  SpeciesId,
  TransportId,
  UnitTemplateId,
} from "../../core/ids.js";
import type {
  GameState,
  MissionGroupState,
  OperativeState,
  PlanetState,
  StarSystemBoardState,
  UnitState,
} from "../../core/state.js";
import { computeActualController, oppositeRole } from "../queries/tables.js";

export function pruneDanglingRevealGrants(state: GameState): GameState {
  const { board, revealGrants } = state;
  if (!board || !revealGrants?.length) return state;
  const targets = [board.units, board.operatives, board.transports, board.possessions,
    board.missionGroups, board.planets, board.environs];
  const retained = revealGrants.filter(g =>
    targets.some(table => table !== undefined && table !== null && Object.hasOwn(table, g.targetEntityId)));
  return retained.length === revealGrants.length ? state : { ...state, revealGrants: retained };
}

export function requireBoard(state: GameState): StarSystemBoardState {
  if (state.board === undefined) {
    throw new Error("GameState.board is required for Phase 1 Star System rules.");
  }
  return state.board;
}

export function findPlanetDef(campaign: CampaignPack, planetId: PlanetId): PlanetDef | undefined {
  for (const sys of campaign.galaxy.systems) {
    for (const p of sys.planets) {
      if (p.id === planetId) return p;
    }
  }
  return undefined;
}

export function findEnvironDef(campaign: CampaignPack, environId: EnvironId): EnvironDef | undefined {
  for (const sys of campaign.galaxy.systems) {
    for (const p of sys.planets) {
      for (const e of p.environs) {
        if (e.id === environId) return e;
      }
    }
  }
  return undefined;
}

export function findPlanetIdForEnviron(
  board: StarSystemBoardState,
  environId: EnvironId,
): PlanetId | undefined {
  return board.environs[environId]?.planetId;
}

export function findCharacterDef(
  campaign: CampaignPack,
  operativeId: OperativeId,
): CharacterDef | undefined {
  return resolveCharacterDefById(campaign, operativeId);
}

export function findUnitTemplateDef(
  campaign: CampaignPack,
  templateId: UnitTemplateId,
  tier?: RulesTier,
): UnitTemplateDef | undefined {
  const template = campaign.units.find(u => u.id === templateId);
  return template && tier === "province" ? resolveEffectiveUnitTemplate(template, tier) : template;
}

export function findMissionDef(
  campaign: CampaignPack,
  code: MissionCode,
  role: Role,
  tier: RulesTier,
): MissionDef | undefined {
  return campaign.missions.find(m => m.code === code && m.role === role &&
    (tier !== "province" || (m.availableTiers.includes(tier) && (m.locationScope ?? "environ") === "environ")));
}

export function findPossessionDef(
  campaign: CampaignPack,
  possessionId: PossessionId,
): PossessionDef | undefined {
  return campaign.possessions.possessions.find((p) => p.id === possessionId);
}

export function findTransportDef(
  campaign: CampaignPack,
  transportId: TransportId,
): TransportDef | undefined {
  return campaign.possessions.transports.find((t) => t.id === transportId);
}

export function findCreatureDef(
  campaign: CampaignPack,
  creatureId: CreatureId,
): CreatureDef | undefined {
  return campaign.galaxy.creatures.find((c) => c.id === creatureId);
}

export function findSpeciesDef(
  campaign: CampaignPack,
  speciesId: SpeciesId,
): SpeciesProfileDef | undefined {
  return campaign.galaxy.speciesProfiles.find((s) => s.id === speciesId);
}

export function getPlanetMilitaryCounts(
  board: StarSystemBoardState,
  planetId: PlanetId,
): { readonly hegemony: number; readonly insurgent: number } {
  const planet = board.planets[planetId];
  if (planet === undefined) {
    return { hegemony: 0, insurgent: 0 };
  }
  const envSet = new Set(planet.environIds);
  let hegemony = 0;
  let insurgent = 0;
  for (const unit of Object.values(board.units)) {
    if (unit.status !== "on_map" || unit.environId === null || !envSet.has(unit.environId)) {
      continue;
    }
    if (unit.role === "hegemony") {
      hegemony += 1;
    } else {
      insurgent += 1;
    }
  }
  return { hegemony, insurgent };
}

export function getActualController(
  board: StarSystemBoardState,
  planetId: PlanetId,
): ActualController {
  const planet = board.planets[planetId];
  if (planet === undefined) {
    return "neither";
  }
  const counts = getPlanetMilitaryCounts(board, planetId);
  return computeActualController(planet.controlState, planet.pdbStatus, counts.hegemony, counts.insurgent);
}

export { getBaseStat, getEffectiveOperativeStat } from "../../core/operative-stats.js";

export function getEffectiveEndurance(op: OperativeState, charDef: CharacterDef): number {
  return getEffectiveOperativeStat(op, charDef, "endurance");
}

export function isOperativeDetectedForTargeting(op: OperativeState): boolean {
  if (op.lane === "military_stack") return true;
  if (op.lane === "mission_stack") return op.detected;
  return false;
}

export function getUnitsInEnviron(
  board: StarSystemBoardState,
  environId: EnvironId,
  role?: Role,
): UnitState[] {
  const units: UnitState[] = [];
  for (const u of Object.values(board.units)) {
    if (u.status === "on_map" && u.environId === environId && (role === undefined || u.role === role)) {
      units.push(u);
    }
  }
  return units.sort((a, b) => board.province ? byCreation(a, b) : compareOrdinal(a.id, b.id));
}

export function getOperativesInEnviron(
  board: StarSystemBoardState,
  environId: EnvironId,
  role?: Role,
  lane?: OperativeState["lane"],
): OperativeState[] {
  const ops: OperativeState[] = [];
  for (const o of Object.values(board.operatives)) {
    if (
      o.environId === environId &&
      (role === undefined || o.role === role) &&
      (lane === undefined || o.lane === lane)
    ) {
      ops.push(o);
    }
  }
  return ops.sort((a, b) => board.province ? byCreation(a, b) : compareOrdinal(a.id, b.id));
}

export function allocateId(
  state: GameState,
  kind: "prompt" | "event" | "frame" | "grant" | "entity",
  prefix: string,
): { readonly id: string; readonly seq: number; readonly state: GameState } {
  const board = requireBoard(state);
  const alloc = board.allocators;
  let seq: number;
  let nextAlloc = alloc;
  switch (kind) {
    case "prompt":
      seq = alloc.nextPromptSeq;
      nextAlloc = { ...alloc, nextPromptSeq: checkedIncrementSafeInt(seq, "nextPromptSeq") };
      break;
    case "event":
      seq = alloc.nextEventSeq;
      nextAlloc = { ...alloc, nextEventSeq: checkedIncrementSafeInt(seq, "nextEventSeq") };
      break;
    case "frame":
      seq = alloc.nextFrameSeq;
      nextAlloc = { ...alloc, nextFrameSeq: checkedIncrementSafeInt(seq, "nextFrameSeq") };
      break;
    case "grant":
      seq = alloc.nextGrantSeq;
      nextAlloc = { ...alloc, nextGrantSeq: checkedIncrementSafeInt(seq, "nextGrantSeq") };
      break;
    case "entity":
      seq = alloc.nextEntitySeq;
      if (board.province !== undefined && seq > MAX_PUBLIC_ENTITY_SEQ) {
        throw new RangeError(
          `Public entity sequence overflow for Province: ${String(seq)} exceeds MAX_PUBLIC_ENTITY_SEQ (${MAX_PUBLIC_ENTITY_SEQ}).`,
        );
      }
      nextAlloc = { ...alloc, nextEntitySeq: checkedIncrementSafeInt(seq, "nextEntitySeq") };
      break;
  }
  const id = `${prefix}_${seq}`;
  if (
    kind === "entity" &&
    (Object.hasOwn(board.units, id) ||
      Object.hasOwn(board.missionGroups, id) ||
      Object.hasOwn(board.operatives, id) ||
      Object.hasOwn(board.possessions, id) ||
      Object.hasOwn(board.transports, id))
  ) {
    throw new Error(`Entity ID collision detected for allocated id "${id}".`);
  }
  return {
    id,
    seq,
    state: {
      ...state,
      board: {
        ...board,
        allocators: nextAlloc,
      },
    },
  };
}

/**
 * Allocates a role-and-subkind-isolated Province private entity ID (`prv_${role}_${subKind}_${seq}`).
 * Throws `RangeError` if `board.province === undefined`, private allocators are uninitialized,
 * or the sequence exceeds `MAX_PUBLIC_ENTITY_SEQ`.
 */
export function allocatePrivateEntityId(
  state: GameState,
  role: Role,
  subKind: PrivateEntitySubKind,
): { readonly id: EntityId; readonly state: GameState } {
  const board = requireBoard(state);
  if (board.province === undefined) {
    throw new RangeError("allocatePrivateEntityId requires an initialized Province board.");
  }
  const privateMap = board.allocators.nextPrivateEntitySeqByRole;
  const roleMap = privateMap?.[role];
  const seq = roleMap?.[subKind];
  if (
    privateMap === undefined ||
    roleMap === undefined ||
    typeof seq !== "number" ||
    !Number.isSafeInteger(seq) ||
    seq < 0 ||
    seq > MAX_PUBLIC_ENTITY_SEQ
  ) {
    throw new RangeError(
      `Invalid or out-of-range private entity allocator for (${role}, ${subKind}): ${String(seq)}.`,
    );
  }
  const nextSeq = checkedIncrementSafeInt(seq, `nextPrivateEntitySeqByRole.${role}.${subKind}`);
  const nextPrivateEntitySeqByRole = {
    ...privateMap,
    [role]: {
      ...roleMap,
      [subKind]: nextSeq,
    },
  };
  return {
    id: `prv_${role}_${subKind}_${seq}` as EntityId,
    state: {
      ...state,
      board: {
        ...board,
        allocators: {
          ...board.allocators,
          nextPrivateEntitySeqByRole,
        },
      },
    },
  };
}

/**
 * Allocates a role-isolated Province private frame ID (`prv_frame_${role}_${seq}`).
 * Throws `RangeError` if `board.province === undefined`, private frame allocators are uninitialized,
 * or the sequence exceeds `MAX_PUBLIC_ENTITY_SEQ`.
 */
export function allocatePrivateFrameId(
  state: GameState,
  role: Role,
): { readonly id: string; readonly state: GameState } {
  const board = requireBoard(state);
  if (board.province === undefined) {
    throw new RangeError("allocatePrivateFrameId requires an initialized Province board.");
  }
  const frameMap = board.allocators.nextPrivateFrameSeqByRole;
  const seq = frameMap?.[role];
  if (
    frameMap === undefined ||
    typeof seq !== "number" ||
    !Number.isSafeInteger(seq) ||
    seq < 0 ||
    seq > MAX_PUBLIC_ENTITY_SEQ
  ) {
    throw new RangeError(
      `Invalid or out-of-range private frame allocator for (${role}): ${String(seq)}.`,
    );
  }
  const nextSeq = checkedIncrementSafeInt(seq, `nextPrivateFrameSeqByRole.${role}`);
  const nextPrivateFrameSeqByRole = {
    ...frameMap,
    [role]: nextSeq,
  };
  return {
    id: `prv_frame_${role}_${seq}`,
    state: {
      ...state,
      board: {
        ...board,
        allocators: {
          ...board.allocators,
          nextPrivateFrameSeqByRole,
        },
      },
    },
  };
}

/**
 * Computes `1 + max(existing creationOrdinal)` across units, operatives, transports, and missionGroups
 * on `board` (returning `1` when no entity carries a `creationOrdinal` yet).
 */
export function allocateCreationOrdinal(board: StarSystemBoardState): number {
  let maxOrdinal = 0;
  const scan = (collection: Readonly<Record<string, { readonly creationOrdinal?: number }>>): void => {
    for (const item of Object.values(collection)) {
      if (
        typeof item.creationOrdinal === "number" &&
        Number.isSafeInteger(item.creationOrdinal) &&
        item.creationOrdinal > maxOrdinal
      ) {
        maxOrdinal = item.creationOrdinal;
      }
    }
  };
  scan(board.units);
  scan(board.operatives);
  scan(board.transports);
  scan(board.missionGroups);
  return checkedIncrementSafeInt(maxOrdinal, "creationOrdinal");
}

export function appendDomainEvent(
  state: GameState,
  kind: string,
  actorRole: Role | null,
  visibility: "public" | Role,
  payload: Readonly<Record<string, unknown>>,
): { readonly state: GameState; readonly event: DomainEvent } {
  const alloc = allocateId(state, "event", "evt");
  const event: DomainEvent = {
    id: alloc.id,
    seq: alloc.seq,
    turn: state.turn,
    phase: state.phase,
    kind,
    actorRole,
    visibility,
    payload: deepCloneJson(payload),
  };
  const existing = alloc.state.events ?? [];
  return {
    event,
    state: {
      ...alloc.state,
      events: [...existing, event],
    },
  };
}

export function addRevealGrant(
  state: GameState,
  targetEntityId: EntityId,
  viewerRole: Role,
  expiry: RevealGrantExpiry,
): { readonly state: GameState; readonly grant: RevealGrant } {
  const alloc = allocateId(state, "grant", "grant");
  const grant: RevealGrant = {
    id: alloc.id,
    targetEntityId,
    viewerRole,
    expiry,
  };
  const existing = alloc.state.revealGrants ?? [];
  return {
    grant,
    state: {
      ...alloc.state,
      revealGrants: [...existing, grant],
    },
  };
}

/**
 * Returns true if at least one member of `group` still occupies `mission_stack` in `group.environId`.
 */
export function hasSurvivingMissionGroupMember(
  board: StarSystemBoardState,
  group: MissionGroupState,
): boolean {
  return group.memberIds.some((id) => {
    const op = board.operatives[id];
    return (
      op !== undefined &&
      op.role === group.role &&
      (board.province && group.location?.kind === "orbit" ? op.planetId === group.location.planetId : op.environId === group.environId) &&
      op.lane === "mission_stack"
    );
  });
}

/**
 * Returns true if a mission group is neither aborted nor completed and has a valid active actor
 * (either an insurgent camp or >=1 surviving member in `mission_stack`).
 */
export function isMissionGroupActive(
  board: StarSystemBoardState,
  group: MissionGroupState,
): boolean {
  if (group.aborted || group.completed) return false;
  if (group.isCamp) return true;
  return hasSurvivingMissionGroupMember(board, group);
}

/**
 * Prunes operatives that have left `mission_stack` (eliminated, captured, or transferred) from
 * active non-camp mission groups, marking emptied groups `aborted` (R-P1-1).
 */
export function pruneMissionGroupsToActiveMembers(state: GameState, context?: RuleContext): GameState {
  const board = state.board;
  if (board === undefined) return state;
  let changed = false;
  const nextGroups: Record<EntityId, MissionGroupState> = { ...board.missionGroups };
  for (const group of Object.values(board.missionGroups)) {
    if (group.isCamp || group.aborted || group.completed) continue;
    const survivors = group.memberIds.filter((id) => {
      const op = board.operatives[id];
      return (
        op !== undefined &&
        op.role === group.role &&
        (board.province && group.location?.kind === "orbit" ? op.planetId === group.location.planetId : op.environId === group.environId) &&
        op.lane === "mission_stack"
      );
    });
    if (survivors.length !== group.memberIds.length || survivors.length === 0) {
      changed = true;
      nextGroups[group.id] = {
        ...group,
        memberIds: survivors,
        aborted: survivors.length === 0 ? true : group.aborted,
      };
    }
  }
  if (!changed) return state;
  let next: GameState = { ...state, board: { ...board, missionGroups: nextGroups } };
  if (board.province) {
    for (const group of Object.values(board.missionGroups).sort(byCreation)) {
      if (group.aborted || !nextGroups[group.id]?.aborted) continue;
      if (context) {
        const b = requireBoard(next);
        const pending = { ...next, board: { ...b, missionGroups: { ...b.missionGroups,
          [group.id]: { ...b.missionGroups[group.id]!, aborted: false } } } };
        const result = dispatchProvinceAbort(pending, group, { ruleContext: context, actorRole: group.role }, false);
        next = result.state;
        if (result.remainingEffects !== undefined || result.pendingFrames.length) {
          const after = requireBoard(next);
          const deferred = { ...after.missionGroups[group.id]!, pendingAbort: {
            sideEffects: result.sideEffects, pendingFrames: result.pendingFrames,
            remainingEffects: result.remainingEffects ?? [],
            ...(result.boundBaseController && { boundBaseController: result.boundBaseController }),
          } };
          next = { ...next, board: { ...after, missionGroups: { ...after.missionGroups, [group.id]: deferred } } };
        }
      } else {
        next = finalizeSummonSovereignOutcome(next, group.id);
      }
    }
  }
  return next;
}

/**
 * Applies Environ-wide mission_stack detection contagion (SS-DET-01).
 */
export function applyEnvironDetectionContagion(
  state: GameState,
  environId: EnvironId,
  role: Role,
): GameState {
  const board = requireBoard(state);
  const missionOps = getOperativesInEnviron(board, environId, role, "mission_stack");
  const anyDetected = missionOps.some((o) => o.detected);
  if (!anyDetected) {
    return state;
  }
  let changed = false;
  const nextOps = { ...board.operatives };
  for (const op of missionOps) {
    if (!op.detected) {
      nextOps[op.id] = { ...op, detected: true };
      changed = true;
    }
  }
  if (!changed) return state;
  return {
    ...state,
    board: {
      ...board,
      operatives: nextOps,
    },
  };
}

/**
 * Removes insurgent camps on a planet if loyalty reaches dissent (-1) / unrest (-2) or rebellion.
 */
export function enforceCampRemovalForPlanet(state: GameState, planetId: PlanetId): GameState {
  const board = requireBoard(state);
  const planet = board.planets[planetId];
  if (planet === undefined) return state;
  const shouldRemove =
    planet.controlState === "rebellion" ||
    planet.controlState === "insurgent_controlled" ||
    planet.loyalty <= -1;
  if (!shouldRemove) return state;

  let changed = false;
  const nextEnvirons = { ...board.environs };
  for (const envId of planet.environIds) {
    const env = nextEnvirons[envId];
    if (env !== undefined && env.hasInsurgentCamp) {
      nextEnvirons[envId] = { ...env, hasInsurgentCamp: false, campUsableTurn: null };
      changed = true;
    }
  }
  if (!changed) return state;
  return {
    ...state,
    board: {
      ...board,
      environs: nextEnvirons,
    },
  };
}

/**
 * Checks Control Matrix Note 3: the instant ONLY Hegemony military occupies a
 * `rebellion_stopped` planet, it immediately transitions to `hegemony_controlled`.
 */
export function checkRebellionStoppedNote3(state: GameState, planetId: PlanetId): GameState {
  const board = requireBoard(state);
  const planet = board.planets[planetId];
  if (planet === undefined || planet.controlState !== "rebellion_stopped") {
    return state;
  }
  const counts = getPlanetMilitaryCounts(board, planetId);
  if (counts.hegemony > 0 && counts.insurgent === 0) {
    const updatedPlanet: PlanetState = {
      ...planet,
      controlState: "hegemony_controlled",
    };
    return {
      ...state,
      board: {
        ...board,
        planets: {
          ...board.planets,
          [planetId]: updatedPlanet,
        },
      },
    };
  }
  return state;
}

export function resolveChooserRole(
  chooser: "phasing" | "non_phasing" | "owner" | "random",
  actorRole: Role,
): Role {
  if (chooser === "non_phasing") {
    return oppositeRole(actorRole);
  }
  return actorRole;
}

function provinceGuardPresent(board: ProvinceBoard, prisoner: OperativeState, guard: OperativeState | UnitState): boolean {
  if (guard.environId !== null) return guard.environId === prisoner.environId;
  if (prisoner.environId !== null) return false;
  if (guard.driftSystemId != null) {
    return guard.driftSystemId === prisoner.driftSystemId &&
      Object.values(board.province.driftStacks ?? {}).some(stack =>
        stack.driftSystemId === guard.driftSystemId && stack.operativeIds.includes(prisoner.id) &&
        ("lane" in guard ? stack.operativeIds : stack.memberUnitIds).includes(guard.id));
  }
  return guard.planetId != null && guard.planetId === prisoner.planetId;
}

/**
 * Clears `guardedById` to `null` on any prisoner whose guard is no longer a valid
 * co-located (or in-transit) opposing operative or military unit.
 * Preserves `lane: "prisoner"` so `StabilizationFrame` can reconcile custody
 * (`custody.assignGuard` or automatic prisoner release).
 */
export function clearDanglingPrisonerGuards(state: GameState): GameState {
  const board = state.board;
  if (board === undefined) return state;
  let changed = false;
  const nextOps = { ...board.operatives };
  for (const op of Object.values(board.operatives)) {
    if (op.lane !== "prisoner" || op.guardedById === null) continue;
    const guardOp = board.operatives[op.guardedById];
    const guardUnit = board.units[op.guardedById];
    let valid = false;
    if (guardOp !== undefined) {
      const validLane =
        guardOp.lane === "military_stack" ||
        guardOp.lane === "mission_stack" ||
        guardOp.lane === "in_transit";
      valid =
        guardOp.role !== op.role &&
        validLane &&
        (guardOp.lane === "in_transit" || (board.province
          ? provinceGuardPresent(board as ProvinceBoard, op, guardOp) : guardOp.environId === op.environId));
    } else if (guardUnit !== undefined) {
      const validStatus =
        guardUnit.status === "on_map" || guardUnit.status === "in_transit" ||
        (board.province !== undefined && (guardUnit.status === "in_orbit" || guardUnit.status === "in_drift"));
      valid =
        guardUnit.role !== op.role &&
        validStatus &&
        (guardUnit.status === "in_transit" || (board.province
          ? provinceGuardPresent(board as ProvinceBoard, op, guardUnit) : guardUnit.environId === op.environId));
    }
    if (!valid) {
      nextOps[op.id] = { ...op, guardedById: null };
      changed = true;
    }
  }
  if (!changed) return state;
  return {
    ...state,
    board: {
      ...board,
      operatives: nextOps,
    },
  };
}

export type ReorganizePayloadClassification =
  | { readonly kind: "pass" }
  | { readonly kind: "reorganize" }
  | { readonly kind: "invalid"; readonly reason: string };

/**
 * Shared validator for `ops.reorganize` payloads ensuring `pass: true` is strictly
 * mutually exclusive with environ and operative stack assignment fields (F10).
 */
export function classifyReorganizePayload(
  payload: Readonly<Record<string, unknown>>,
): ReorganizePayloadClassification {
  const passVal = payload["pass"];
  if (passVal !== undefined && typeof passVal !== "boolean") {
    return { kind: "invalid", reason: "Reorganize pass must be a boolean." };
  }
  const hasReorgFields =
    payload["environId"] !== undefined ||
    payload["missionStackOperativeIds"] !== undefined ||
    payload["militaryStackOperativeIds"] !== undefined;
  if (passVal === true) {
    if (hasReorgFields) {
      return {
        kind: "invalid",
        reason: "pass: true cannot be combined with environId or stack assignment fields.",
      };
    }
    return { kind: "pass" };
  }
  return { kind: "reorganize" };
}

export function byCreation(a: { creationOrdinal?: number }, b: { creationOrdinal?: number }): number {
  return (a.creationOrdinal ?? 0) - (b.creationOrdinal ?? 0);
}

export function accumulateGroupBonusDrawDelta(current: number | undefined, delta: number): number {
  return Math.max(-16, Math.min(16, (current ?? 0) + delta));
}

export function resolveEligibleDeclaredMissionMode(state: GameState, possessionId: PossessionId,
  ctx: EffectEvalContext & { readonly possessionModeUsesThisPhase?: Readonly<Record<string, Readonly<Record<string, number>>>> }) {
  const pos = requireBoard(state).possessions[possessionId];
  if (!pos?.ownerOperativeId || ("inoperative" in pos && pos.inoperative) ||
      (ctx.memberIds && !ctx.memberIds.includes(pos.ownerOperativeId))) return;
  const check = { trigger: "on_declare_mission", currentPhase: "mission",
    activeTurnRole: state.activeTurnRole ?? ctx.actorRole, evalContext: ctx } as const;
  for (const mode of findPossessionDef(ctx.ruleContext.campaign, possessionId)?.modes ?? []) {
    const uses = ctx.possessionModeUsesThisPhase?.[possessionId]?.[mode.id];
    if (mode.durability.usesPerPhase !== undefined && (uses ?? 0) >= mode.durability.usesPerPhase) continue;
    if (!canActivatePossessionMode(state, possessionId, mode.id, check).ok) continue;
    const snapshotOnly = mode.trigger === "passive" && mode.durability.kind === "permanent" &&
      mode.durability.usesPerPhase === undefined &&
      mode.effects.every(e => e.kind === "modify_stat" || e.kind === "modify_bonus_draws");
    return { mode, snapshotOnly, check, possessionId, owner: pos.ownerOperativeId };
  }
}

export function selectSubversionSpawnTemplate(...args: Parameters<typeof selectTemplate>) {
  const [templates, role, category, terrain, pool] = args;
  return selectTemplate(templates.filter(t => t.environCombat > 0), role, category, terrain, pool);
}

export function missionForGroup(context: RuleContext, group: MissionGroupState) {
  const { campaign, ruleset } = context;
  if (ruleset.config.tier !== "province") return findMissionDef(campaign, group.missionCode, group.role, ruleset.config.tier);
  return campaign.missions.find(m => m.code === group.missionCode && m.role === group.role &&
    m.availableTiers.includes("province") && (group.missionDefId ? m.id === group.missionDefId :
      (m.locationScope ?? "environ") === (group.location?.kind === "orbit" ? "orbit_prisoner" : "environ")));
}

export function resolveEffectiveMissionMinLetters(def: MissionDef, board: StarSystemBoardState, environId: EnvironId, campaign: CampaignPack) {
  if (board.province && def.code === "E") {
    const sovereign = campaign.sovereigns?.find(s => s.homeEnvironId === environId);
    const runtime = Object.values((board as ProvinceBoard).province.sovereigns ?? {}).find(s => s.homeEnvironId === environId);
    if ((runtime?.alignmentEligibility ?? sovereign?.sovereignConfig.alignmentEligibility)?.length === 2) return 2;
  }
  return def.minLetters;
}

export function finalizeSummonSovereignOutcome(state: GameState, id: EntityId): GameState {
  const board = requireBoard(state);
  const g = board.missionGroups[id];
  if (!board.province || g?.missionCode !== "E" || g.completed || g.banked) return state;
  const planet = board.planets[board.environs[g.environId]?.planetId ?? ""];
  const active = planet && planet.controlState !== "rebellion" && planet.controlState !== "insurgent_controlled";
  const missionGroups = { ...board.missionGroups, [id]: { ...g, completed: true } };
  if (!active) return { ...state, board: { ...board, missionGroups } };
  const loyalty = clampLoyalty(planet.loyalty + (g.role === "insurgent" ? 1 : -1));
  const province = (board as ProvinceBoard).province;
  const record = province.planets?.[planet.id];
  const updated = record ? { ...province, planets: { ...province.planets, [planet.id]: { ...record, loyalty } } } : province;
  return { ...state, board: { ...board, missionGroups, province: updated,
    planets: { ...board.planets, [planet.id]: { ...planet, loyalty } } } };
}

export function dispatchProvinceAbort(state: GameState, group: MissionGroupState, ctx: EffectEvalContext,
  randomEvent: boolean): EffectExecutionResult {
  const board = requireBoard(state);
  const empty = { state, sideEffects: [], pendingFrames: [], events: [] };
  const current = board.missionGroups[group.id];
  if (!current || current.aborted || current.completed || current.banked || !board.province || group.completed || group.banked || group.aborted) return empty;
  if (randomEvent && resolveVariants(ctx.ruleContext.ruleset.config).active["VAR-EO-05"] &&
      (("abortShieldActive" in current && current.abortShieldActive) || ("abortShieldActive" in group && group.abortShieldActive))) {
    const ev = appendDomainEvent(state, "mission.abort_shield_absorbed", group.role, group.role, { groupId: group.id });
    return { ...empty, state: ev.state, events: [ev.event] };
  }
  const next = finalizeSummonSovereignOutcome({ ...state, board: { ...board, missionGroups: {
    ...board.missionGroups, [group.id]: { ...board.missionGroups[group.id]!, aborted: true } } } }, group.id);
  const ev = appendDomainEvent(next, "mission.aborted", group.role, "public",
    { environId: group.environId, abortedGroupIds: [group.id] });
  const result = executeEffects(missionForGroup(ctx.ruleContext, group)?.onAbortEffects ?? [], ev.state,
    { ...ctx, groupId: group.id, actorRole: group.role, missionCode: group.missionCode, environId: group.environId,
      memberIds: group.memberIds, deferPlayerChoices: true });
  return { ...result, events: [ev.event, ...result.events] };
}

export function eligibleSubstitutes(state: GameState, ctx: EffectEvalContext) {
  const board = requireBoard(state);
  const { campaign, ruleset } = ctx.ruleContext;
  const role = ctx.actorRole;
  if (!board.province || !campaign.substituteTemplates?.length) return [];
  const templates = campaign.substituteTemplates.filter(t => t.role === role);
  const roster = Object.values(board.operatives).filter(o => o.role === role);
  const retired = board.retiredSubstituteCountByRole?.[role] ?? 0;
  const result = evaluateSubstitutePoolEligibility({
    role, recruitmentSource: ctx.eventTags?.includes("gain_ally") ? "gain_ally" : ctx.missionCode === "G" ? "mission_G" : "other",
    roster: roster.map(o => ({ operativeId: o.id, role, lane: o.lane === "mission_stack" || o.lane === "military_stack" ? "on_map" : o.lane, isSubstitute: !!o.isSubstitute })),
    totalEliminatedForRole: retired + roster.filter(o => o.lane === "eliminated").length,
    totalSubstitutesRecruitedForRole: retired + roster.filter(o => o.isSubstitute).length,
    substituteTemplateIds: templates.map(t => t.id),
    ...(campaign.substituteCapsByRole && { substituteCapsByRole: campaign.substituteCapsByRole }),
  }, resolveVariants(ruleset.config));
  return result.canRecruitSubstitute ? templates : [];
}
