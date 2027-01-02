import type { ProvinceBoard } from "./province/types.js";
import { markParticipantActed } from "./operatives/combat.js";
import { normalizeMissionAssignDeclarations } from "./legal/mission-prerequisites.js";
import { planOrbitalArrival } from "../core/arrival.js";
import { checkedIncrementSafeInt, MAX_PUBLIC_ENTITY_SEQ } from "../core/allocators.js";
import { compareOrdinal } from "../core/canonical.js";
import type {
  MilitaryCombatFrame,
  MissionEnvironFrame,
  MovementFrame,
  ReactionFrame,
  SearchFrame,
  StabilizationFrame,
} from "../core/frames.js";
import type {
  EntityId,
  EnvironId,
  MissionCode,
  OperativeId,
  PlanetId,
  PossessionId,
  Role,
  SystemId,
  TransportId,
  UnitId,
} from "../core/ids.js";
import type {
  EnvironState,
  GameState,
  MissionGroupState,
  OperativeState,
  PlanetState,
  StarSystemBoardState,
  TransportState,
  UnitState,
} from "../core/state.js";
import { resolveEffectiveUnitTemplate } from "../core/unit-resolve.js";
import type { FrameStepInput, PhaseDriver, RuleContext } from "./contracts.js";
import {
  allocateCreationOrdinal,
  classifyReorganizePayload,
  pruneMissionGroupsToActiveMembers,
} from "./effects/helpers.js";
import { expireModifiersForPhase } from "./effects/interpreter.js";
import { runInterphase } from "./interphase.js";
import { isInsurgentCampUsable, resolveCampSweep } from "./missions/camp-sweep.js";
import { buildMissionProfile } from "./missions/profiles.js";
import {
  applyBeginMovementDecision,
  applyPrisonerReassignment,
  type BeginMovementPayload,
  canRepairDefenseBase,
  collectDueReinforcements,
  isLegalReinforcementEnviron,
  placeWithheldRebellionUnits,
} from "./movement/begin-movement.js";

type ExtendedBoardState = StarSystemBoardState & {
  readonly reorganizedEnvironIds?: readonly EnvironId[];
  readonly currentReorgEnvironId?: EnvironId | null;
  readonly completedMissionEnvironIds?: readonly EnvironId[];
  readonly selectedMissionEnvironId?: EnvironId | null;
  readonly rejectedMissionCodesByEnviron?: Readonly<Record<EnvironId, readonly MissionCode[]>>;
  readonly missionAssignRetryCount?: number;
};
import { computeEligibleReactionDestinations } from "./movement/reaction.js";
import {
  applyStartOfTurnActiveHealing,
  isEligibleForActiveHealing,
} from "./operatives/healing.js";
import {
  allocateFrameId,
  appendDomainEvent,
  applyMissionStackContagion,
  findCharacterDef,
  findEnvironDef,
  findScenarioDef,
  findTransportDef,
  findUnitTemplate,
  getControlledPlanetIds,
  getOnMapUnitsInEnviron,
  getOperativesInEnviron,
  makePrompt,
  opponentOf,
  requireBoard,
} from "./politics/state-helpers.js";
import { resetPossessionPhaseCounters } from "./possessions/activation.js";
import {
  findEligibleEliteOfficerTransportRecipients,
  grantReplacementStandardTransport,
  rearrangePossessionsAndTransports,
} from "./possessions/disposal.js";
import { activationPhaseOf } from "./queries/province-phases.js";
import { evaluateInstantVictory } from "./victory.js";

function isPendingOffMapOperative(
  board: StarSystemBoardState,
  operativeId: OperativeId,
): boolean {
  if (board.province === undefined || board.pendingOffMapRoster === undefined) {
    return false;
  }
  const insOps = board.pendingOffMapRoster.insurgent?.operativeIds;
  if (insOps !== undefined && insOps.includes(operativeId)) return true;
  const hegOps = board.pendingOffMapRoster.hegemony?.operativeIds;
  return hegOps !== undefined && hegOps.includes(operativeId);
}

function isPendingOffMapTransport(
  board: StarSystemBoardState,
  transportId: TransportId,
): boolean {
  if (board.province === undefined || board.pendingOffMapRoster === undefined) {
    return false;
  }
  const insTr = board.pendingOffMapRoster.insurgent?.transportIds;
  if (insTr !== undefined && insTr.includes(transportId)) return true;
  const hegTr = board.pendingOffMapRoster.hegemony?.transportIds;
  return hegTr !== undefined && hegTr.includes(transportId);
}

function hasProvinceGuardableLocation(op: OperativeState): boolean {
  return (
    op.environId !== null ||
    (op.planetId !== null && op.planetId !== undefined) ||
    (op.driftSystemId !== null && op.driftSystemId !== undefined)
  );
}

function isProvinceGuardAtPrisonerLocation(
  prisoner: OperativeState,
  guard: {
    readonly environId: EnvironId | null;
    readonly planetId?: PlanetId | null;
    readonly driftSystemId?: SystemId | null;
  },
): boolean {
  if (prisoner.driftSystemId !== null && prisoner.driftSystemId !== undefined) {
    return guard.driftSystemId === prisoner.driftSystemId;
  }
  if (prisoner.environId !== null) {
    return guard.environId === prisoner.environId;
  }
  if (prisoner.planetId !== null && prisoner.planetId !== undefined) {
    return (
      guard.environId === null &&
      guard.planetId === prisoner.planetId &&
      (guard.driftSystemId === null || guard.driftSystemId === undefined)
    );
  }
  return false;
}

function countProvinceEligibleGuards(
  board: StarSystemBoardState,
  prisoner: OperativeState,
  captorRole: Role,
): number {
  let count = 0;
  for (const gOp of Object.values(board.operatives)) {
    if (
      gOp.role === captorRole &&
      !isPendingOffMapOperative(board, gOp.id) &&
      (gOp.lane === "mission_stack" || gOp.lane === "military_stack") &&
      isProvinceGuardAtPrisonerLocation(prisoner, gOp)
    ) {
      count += 1;
    }
  }
  for (const gUnit of Object.values(board.units)) {
    if (gUnit.role !== captorRole) continue;
    const validStatus =
      prisoner.driftSystemId !== null && prisoner.driftSystemId !== undefined
        ? gUnit.status === "in_drift"
        : prisoner.environId !== null
          ? gUnit.status === "on_map"
          : gUnit.status === "in_orbit";
    if (validStatus && isProvinceGuardAtPrisonerLocation(prisoner, gUnit)) {
      count += 1;
    }
  }
  return count;
}

function hasValidProvinceGuard(
  board: StarSystemBoardState,
  prisoner: OperativeState,
  captorRole: Role,
): boolean {
  const guardId = prisoner.guardedById;
  if (guardId === null) return false;
  const gOp = board.operatives[guardId];
  if (gOp !== undefined) {
    return (
      gOp.role === captorRole &&
      !isPendingOffMapOperative(board, gOp.id) &&
      (gOp.lane === "mission_stack" || gOp.lane === "military_stack") &&
      isProvinceGuardAtPrisonerLocation(prisoner, gOp)
    );
  }
  const gUnit = board.units[guardId];
  if (gUnit !== undefined) {
    const validStatus =
      prisoner.driftSystemId !== null && prisoner.driftSystemId !== undefined
        ? gUnit.status === "in_drift"
        : prisoner.environId !== null
          ? gUnit.status === "on_map"
          : gUnit.status === "in_orbit";
    return (
      gUnit.role === captorRole &&
      validStatus &&
      isProvinceGuardAtPrisonerLocation(prisoner, gUnit)
    );
  }
  return false;
}

function buildManifestEnvironIndex(context: RuleContext): ReadonlyMap<EnvironId, number> {
  const index = new Map<EnvironId, number>();
  let ordinal = 0;
  for (const sys of context.campaign.galaxy.systems) {
    for (const planet of sys.planets) {
      for (const env of planet.environs) {
        index.set(env.id, ordinal);
        ordinal += 1;
      }
    }
  }
  return index;
}

function findContestedMilitaryEnvirons(state: GameState): readonly EnvironId[] {
  const board = requireBoard(state);
  return Object.keys(board.environs)
    .sort(compareOrdinal)
    .filter((envId) => {
      const ins = getOnMapUnitsInEnviron(board, envId, "insurgent");
      const heg = getOnMapUnitsInEnviron(board, envId, "hegemony");
      return ins.length > 0 && heg.length > 0;
    });
}

function findOverflowEnvirons(state: GameState, context: RuleContext): readonly EnvironId[] {
  const board = requireBoard(state);
  return Object.keys(board.environs)
    .sort(compareOrdinal)
    .filter((envId) => {
      const def = findEnvironDef(context.campaign, envId);
      if (def === undefined) return false;
      const ins = getOnMapUnitsInEnviron(board, envId, "insurgent").length;
      const heg = getOnMapUnitsInEnviron(board, envId, "hegemony").length;
      return ins > def.size || heg > def.size;
    });
}

/**
 * Natural Healing at End-of-Player-Turn (SS-HEAL-01 & ERR-21):
 * Any wounded operative of `role` (including wounded prisoners of `role`) with
 * `actedThisTurn === false` erases all wounds.
 */
export function applyNaturalHealing(state: GameState, role: Role): GameState {
  const board = requireBoard(state);
  if (
    board.province !== undefined &&
    board.activeTurnPhase !== "end_of_player_turn" &&
    board.activeTurnPhase !== "turn_end_heal" &&
    activationPhaseOf(board.activeTurnPhase) !== "none" &&
    activationPhaseOf(board.activeTurnPhase) !== "mission"
  ) {
    return state;
  }
  const nextOps: Record<OperativeId, OperativeState> = { ...board.operatives };
  const healedIds: OperativeId[] = [];

  for (const op of Object.values(board.operatives)) {
    if (isPendingOffMapOperative(board, op.id)) {
      continue;
    }
    if (
      op.role === role &&
      op.wounds > 0 &&
      !op.actedThisTurn &&
      (op.lane === "mission_stack" ||
        op.lane === "military_stack" ||
        op.lane === "prisoner")
    ) {
      nextOps[op.id] = { ...op, wounds: 0 };
      healedIds.push(op.id);
    }
  }

  if (board.province) {
    for (const op of Object.values(nextOps)) if (op.actedThisTurn) nextOps[op.id] = { ...op, actedThisTurn: false };
    if (!healedIds.length) return { ...state, board: { ...board, operatives: nextOps } };
  }
  if (healedIds.length === 0) {
    return state;
  }

  let nextState: GameState = {
    ...state,
    board: { ...board, operatives: nextOps },
  };
  nextState = appendDomainEvent(nextState, {
    kind: "turn.natural_healing",
    actorRole: role,
    visibility: "public",
    payload: { role, healedOperativeIds: board.province ? healedIds : healedIds.sort(compareOrdinal) },
  });
  return nextState;
}

/**
 * End-of-Hegemony-Turn Elite Officer Transport Replacement (SS-POS-13 & ERR-20):
 * If Hegemony transports in play < starting scenario count, an `eliteOfficer` on a
 * Hegemony-controlled planet receives a standard Hegemony transport from the reusable pool.
 */
export function applyEliteOfficerTransportReplacement(
  state: GameState,
  context: RuleContext,
): GameState {
  const board = requireBoard(state);
  const scenario = findScenarioDef(context.campaign, state.scenarioId);
  const startingCount = scenario.startingForces.hegemony.transportIds.length;
  const activeCount = Object.values(board.transports).filter(
    (t) => t.role === "hegemony" && t.zone === "on_map",
  ).length;
  if (activeCount >= startingCount) {
    return state;
  }

  const controlledPlanets = new Set(
    getControlledPlanetIds(board, "hegemony", context.ruleset.config),
  );
  if (controlledPlanets.size === 0) {
    return state;
  }

  const eligibleOfficer = Object.values(board.operatives)
    .sort((a, b) => compareOrdinal(a.id, b.id))
    .find((op) => {
      if (op.role !== "hegemony" || op.environId === null || op.transportId !== null) {
        return false;
      }
      if (op.lane !== "mission_stack" && op.lane !== "military_stack") {
        return false;
      }
      const env = board.environs[op.environId];
      if (env === undefined || !controlledPlanets.has(env.planetId)) {
        return false;
      }
      const def = findCharacterDef(context.campaign, op.id);
      return def?.eliteOfficer === true;
    });

  if (eligibleOfficer === undefined || eligibleOfficer.environId === null) {
    return state;
  }

  const replacement = Object.values(board.transports)
    .sort((a, b) => compareOrdinal(a.id, b.id))
    .find((t) => {
      if (t.role !== "hegemony" || t.zone !== "deck") return false;
      const tDef = findTransportDef(context.campaign, t.id);
      return tDef?.reusableReplacementPool === true;
    });

  if (replacement === undefined) {
    return state;
  }

  const nextTransports: Record<TransportId, TransportState> = {
    ...board.transports,
    [replacement.id]: {
      ...replacement,
      zone: "on_map",
      environId: eligibleOfficer.environId,
      ownerOperativeId: eligibleOfficer.id,
      damaged: false,
    },
  };
  const nextOps: Record<OperativeId, OperativeState> = {
    ...board.operatives,
    [eligibleOfficer.id]: {
      ...eligibleOfficer,
      transportId: replacement.id,
    },
  };

  let nextState: GameState = {
    ...state,
    board: {
      ...board,
      transports: nextTransports,
      operatives: nextOps,
    },
  };
  nextState = appendDomainEvent(nextState, {
    kind: "turn.elite_officer_transport_replaced",
    actorRole: "hegemony",
    visibility: "public",
    payload: {
      operativeId: eligibleOfficer.id,
      transportId: replacement.id,
      environId: eligibleOfficer.environId,
    },
  });
  return nextState;
}

function resetPhaseScopedState(
  state: GameState,
  context: RuleContext,
  role: Role,
): GameState {
  // R2-P3 & R2-P2-1: Reset possession phase counters, clear disabledThisPhase, and expire phase modifiers
  let nextState = resetPossessionPhaseCounters(state);
  const board = requireBoard(nextState);
  let opsChanged = false;
  const nextOps: Record<OperativeId, OperativeState> = { ...board.operatives };
  for (const [id, op] of Object.entries(board.operatives)) {
    if (op.disabledThisPhase) {
      nextOps[id] = { ...op, disabledThisPhase: false };
      opsChanged = true;
    }
  }
  if (opsChanged) {
    nextState = {
      ...nextState,
      board: { ...board, operatives: nextOps },
    };
  }
  const exp = expireModifiersForPhase(nextState, ["phase", "until_next_same_segment"], {
    ruleContext: context,
    actorRole: role,
  });
  return exp.state;
}

function resetPopularSurgeOnAllPlanets(state: GameState): GameState {
  // R2-P2-4: Reset popular_surge at Mission Phase end
  const board = requireBoard(state);
  let changed = false;
  const nextPlanets: Record<PlanetId, PlanetState> = { ...board.planets };
  for (const [pid, planet] of Object.entries(board.planets)) {
    if (planet.popularSurgeEnvironId !== null) {
      nextPlanets[pid] = { ...planet, popularSurgeEnvironId: null };
      changed = true;
    }
  }
  if (!changed) return state;
  return {
    ...state,
    board: { ...board, planets: nextPlanets },
  };
}

function resetRoleEndOfTurnFlags(state: GameState, role: Role): GameState {
  let nextState = resetPossessionPhaseCounters(resetPopularSurgeOnAllPlanets(state));
  const board = requireBoard(nextState);
  const nextUnits: Record<UnitId, UnitState> = { ...board.units };
  for (const [id, unit] of Object.entries(board.units)) {
    if (unit.role === role && (unit.movedThisSegment || unit.reactedThisSegment)) {
      nextUnits[id] = {
        ...unit,
        movedThisSegment: false,
        reactedThisSegment: false,
        originEnvironId: null,
      };
    }
  }
  const nextOps: Record<OperativeId, OperativeState> = { ...board.operatives };
  for (const [id, op] of Object.entries(board.operatives)) {
    if (op.role === role) {
      nextOps[id] = {
        ...op,
        actedThisTurn: false,
        disabledThisPhase: false,
        movedThisSegment: false,
      };
    }
  }
  const nextTransports: Record<TransportId, TransportState> = { ...board.transports };
  for (const [id, tr] of Object.entries(board.transports)) {
    if (tr.role === role && tr.movedThisSegment) {
      nextTransports[id] = { ...tr, movedThisSegment: false };
    }
  }
  const nextEnvirons: Record<EnvironId, EnvironState> = {};
  for (const [id, env] of Object.entries(board.environs)) {
    nextEnvirons[id] = {
      ...env,
      reactionEligible: false,
      reactionUsed: false,
      searchedThisTurn: false,
      missionPhaseFlags: {
        blockEnemySearch: false,
        blockCreatures: false,
        blockBonusDraws: false,
        extraBonusDraws: 0,
        usedFirstIgnoreEventTagsByGroup: {},
      },
    };
  }
  nextState = {
    ...nextState,
    board: {
      ...board,
      units: nextUnits,
      operatives: nextOps,
      transports: nextTransports,
      environs: nextEnvirons,
      missionGroups: {},
      itemRespondOptOutsByRole: {
        ...board.itemRespondOptOutsByRole,
        [role]: [],
      },
    },
  };
  return nextState;
}

function findNextSearchableEnviron(
  state: GameState,
  searchingRole: Role,
): { readonly environId: EnvironId; readonly searchTypes: readonly ("military" | "operative")[] } | null {
  const board = requireBoard(state);
  const hidingRole = opponentOf(searchingRole);
  for (const envId of Object.keys(board.environs).sort(compareOrdinal)) {
    const env = board.environs[envId]!;
    // R2-P2-6: Check dedicated searchedThisTurn flag instead of missionPhaseFlags.blockEnemySearch!
    if (env.searchedThisTurn === true) continue;
    const detectedEnemies = getOperativesInEnviron(board, envId, hidingRole, "mission_stack").filter(
      (op) => op.detected,
    );
    if (detectedEnemies.length === 0) continue;

    const searchTypes: ("military" | "operative")[] = [];
    if (getOnMapUnitsInEnviron(board, envId, searchingRole).length > 0) {
      searchTypes.push("military");
    }
    const friendlyOps = getOperativesInEnviron(board, envId, searchingRole).filter(
      (op) =>
        (op.lane === "mission_stack" || op.lane === "military_stack") && !op.disabledThisPhase,
    );
    if (friendlyOps.length > 0) {
      searchTypes.push("operative");
    }
    if (searchTypes.length > 0) {
      return { environId: envId, searchTypes };
    }
  }
  return null;
}

function findAllActiveMissionEnvirons(
  state: GameState,
  phasingRole: Role,
): readonly { readonly environId: EnvironId; readonly groupIds: readonly EntityId[] }[] {
  const board = requireBoard(state);
  const groupsByEnv = new Map<EnvironId, EntityId[]>();
  for (const g of Object.values(board.missionGroups).sort((a, b) => board.province ?
    (a.creationOrdinal ?? 0) - (b.creationOrdinal ?? 0) : compareOrdinal(a.id, b.id))) {
    if (g.role === phasingRole && !g.aborted && !g.completed) {
      const list = groupsByEnv.get(g.environId) ?? [];
      list.push(g.id);
      groupsByEnv.set(g.environId, list);
    }
  }
  return [...groupsByEnv.keys()]
    .sort(compareOrdinal)
    .map((environId) => ({ environId, groupIds: groupsByEnv.get(environId)! }));
}

function selectDefaultMissionCode(
  state: GameState,
  context: RuleContext,
  environId: EnvironId,
  role: Role,
): MissionCode {
  const board = requireBoard(state);
  const env = board.environs[environId];
  const planet = env !== undefined ? board.planets[env.planetId] : undefined;
  const availableCodes = new Set(
    context.campaign.missions.filter((m) => m.role === role).map((m) => m.code),
  );
  if (role === "insurgent") {
    if (planet?.loyalty === -2 && planet.controlState !== "rebellion" && availableCodes.has("R")) {
      return "R";
    }
    if (availableCodes.has("D")) return "D";
    if (availableCodes.has("G")) return "G";
  } else {
    if (
      planet !== undefined &&
      (planet.controlState === "rebellion" || planet.controlState === "insurgent_controlled") &&
      availableCodes.has("R")
    ) {
      return "R";
    }
    if (availableCodes.has("D")) return "D";
    if (availableCodes.has("P")) return "P";
  }
  const first = [...availableCodes].sort(compareOrdinal)[0];
  return (first ?? "D") as MissionCode;
}

function buildSetupPlaceForcesContext(
  board: StarSystemBoardState,
  activeRole: Role,
  context: RuleContext,
): Readonly<Record<string, unknown>> {
  const controlledPlanetIds = getControlledPlanetIds(
    board,
    activeRole,
    context.ruleset.config,
  ).sort(compareOrdinal);
  const controlledSet = new Set(controlledPlanetIds);
  const eligibleEnvironIds = Object.values(board.environs)
    .filter((env) => controlledSet.has(env.planetId))
    .map((env) => env.id)
    .sort(compareOrdinal);
  const rawStagingUnits = Object.values(board.units).filter(
    (u) => u.role === activeRole && u.status === "pool",
  );
  const stagingUnits =
    board.province !== undefined
      ? [...rawStagingUnits]
          .sort((a, b) => (a.creationOrdinal ?? 0) - (b.creationOrdinal ?? 0))
          .map((u) => {
            const rawTpl = findUnitTemplate(context.campaign, u.templateId);
            const effTpl =
              rawTpl !== undefined
                ? resolveEffectiveUnitTemplate(rawTpl, context.ruleset.config.tier)
                : undefined;
            const environAffinity = u.environAffinity ?? effTpl?.environAffinity;
            return {
              unitId: u.id,
              templateId: u.templateId,
              concealed: !u.revealed,
              ...(environAffinity !== undefined ? { environAffinity } : {}),
              ...(effTpl !== undefined ? { spaceCombat: effTpl.spaceCombat } : {}),
            };
          })
      : [...rawStagingUnits]
          .sort((a, b) => compareOrdinal(a.id, b.id))
          .map((u) => ({
            unitId: u.id,
            templateId: u.templateId,
            concealed: !u.revealed,
          }));
  const stagingOperatives = Object.values(board.operatives)
    .filter(
      (o) =>
        o.role === activeRole &&
        !isPendingOffMapOperative(board, o.id) &&
        (o.lane === "mission_stack" || o.lane === "in_transit"),
    )
    .sort((a, b) => compareOrdinal(a.id, b.id))
    .map((o) => ({
      operativeId: o.id,
      lane: o.lane === "in_transit" ? "in_transit" : "mission_stack",
      transportId: o.transportId,
    }));

  return {
    role: activeRole,
    controlledPlanetIds,
    eligibleEnvironIds,
    entersFromSpace: controlledPlanetIds.length === 0,
    remainingUnits: stagingUnits.length,
    stagingUnits,
    stagingOperatives,
  };
}

/**
 * Full Star System Phase Driver sequencing:
 * Setup (Hegemony -> Insurgent) -> Insurgent Turn -> Hegemony Turn -> Interphase -> Turn N+1 / Terminal Victory.
 */
export function createStarSystemPhaseDriver(): PhaseDriver {
  return {
    advance(initialState, services, initialInput) {
      let state = initialState;
      let input: FrameStepInput | undefined = initialInput;

      for (let iter = 0; iter < 32; iter += 1) {
        const board = requireBoard(state);
        const activeRole: Role = state.activeTurnRole ?? "insurgent";

        if (board.activeTurnPhase === "game_over" && board.outcome !== null) {
          return {
            state,
            step: { kind: "terminal", outcome: board.outcome },
          };
        }

        // --- SETUP PHASE ---
        if (board.activeTurnPhase === "setup") {
          if (input?.kind === "action" && input.action.kind === "setup.assignPossessions") {
            const rawMap =
              (input.action.payload["assignments"] as Readonly<Record<PossessionId, OperativeId>> | undefined) ??
              {};
            // The legal builder checks limits on the final allocation. Apply a swap
            // as one order so neither recipient temporarily exceeds a carrying limit.
            const nextPoss = { ...board.possessions };
            for (const [posId, targetOpId] of Object.entries(rawMap)) {
              const pos = nextPoss[posId];
              const op = board.operatives[targetOpId];
              if (
                pos !== undefined &&
                (pos.zone === "deck" || pos.zone === "owned") &&
                op !== undefined &&
                op.role === "insurgent" &&
                (op.lane === "mission_stack" || op.lane === "in_transit")
              ) {
                nextPoss[posId] = { ...pos, zone: "owned", ownerOperativeId: targetOpId };
              }
            }
            state = {
              ...state,
              phase: "turn_start_heal",
              activeTurnRole: "insurgent",
              board: {
                ...board,
                activeTurnPhase: "turn_start_heal",
                possessions: nextPoss,
              },
            };
            input = undefined;
            continue;
          }

          if (input?.kind === "action" && input.action.kind === "setup.placeForces") {
            const payload = input.action.payload;
            const placements =
              (payload["unitPlacements"] as
                | readonly { readonly unitId: UnitId; readonly environId: EnvironId }[]
                | undefined) ?? [];
            const rawOperativePlacements = payload["operativePlacements"] as
              | readonly { readonly operativeId: OperativeId; readonly environId: EnvironId }[]
              | undefined;
            const preferredEnvId =
              (payload["operativeEnvironId"] as EnvironId | null | undefined) ??
              (payload["environId"] as EnvironId | null | undefined) ??
              null;

            const controlledPlanets = new Set(
              getControlledPlanetIds(board, activeRole, services.context.ruleset.config),
            );
            const isAllowedSetupEnv = (eid: EnvironId): boolean => {
              const env = board.environs[eid];
              if (env === undefined) return false;
              return controlledPlanets.size > 0 && controlledPlanets.has(env.planetId);
            };
            const canPlaceUnitInEnv = (
              unitsMap: Readonly<Record<UnitId, UnitState>>,
              unit: UnitState,
              eid: EnvironId,
            ): boolean => {
              if (!isAllowedSetupEnv(eid)) return false;
              const envDef = findEnvironDef(services.context.campaign, eid);
              if (envDef === undefined) return false;
              // R2-P2-12: Enforce stacking & environ affinity on BOTH explicit and auto setup placements
              const tpl = findUnitTemplate(services.context.campaign, unit.templateId);
              if (
                tpl !== undefined &&
                tpl.environAffinity !== undefined &&
                tpl.environAffinity !== envDef.environType
              ) {
                return false;
              }
              const currentCount = Object.values(unitsMap).filter(
                (u) => u.role === activeRole && u.status === "on_map" && u.environId === eid,
              ).length;
              return currentCount < envDef.size;
            };

            const nextUnits: Record<UnitId, UnitState> = { ...board.units };
            for (const p of placements) {
              const u = nextUnits[p.unitId];
              if (u !== undefined && u.role === activeRole && u.status === "pool" && canPlaceUnitInEnv(nextUnits, u, p.environId)) {
                nextUnits[p.unitId] = { ...u, status: "on_map", environId: p.environId };
              }
            }

            // Auto-place remaining pool units strictly within controlled territory respecting stacking & affinity
            const controlledEnvIds = Object.keys(board.environs)
              .sort(compareOrdinal)
              .filter((eid) => isAllowedSetupEnv(eid));
            const validPreferredEnvId =
              preferredEnvId !== null && isAllowedSetupEnv(preferredEnvId) ? preferredEnvId : null;
            const candidateEnvIds = [
              ...(validPreferredEnvId !== null ? [validPreferredEnvId] : []),
              ...controlledEnvIds,
            ].filter((eid, idx, arr) => arr.indexOf(eid) === idx);

            for (const unit of Object.values(nextUnits).sort((a, b) => compareOrdinal(a.id, b.id))) {
              if (unit.role !== activeRole || unit.status !== "pool") continue;
              const targetEnv = candidateEnvIds.find((eid) => canPlaceUnitInEnv(nextUnits, unit, eid));
              if (targetEnv !== undefined) {
                nextUnits[unit.id] = { ...unit, status: "on_map", environId: targetEnv };
              }
            }

            const nextOps: Record<OperativeId, OperativeState> = { ...board.operatives };
            const nextTransports: Record<TransportId, TransportState> = { ...board.transports };
            const explicitOpEnv = new Map<OperativeId, EnvironId>();
            let firstExplicitOpEnv: EnvironId | null = null;
            if (Array.isArray(rawOperativePlacements)) {
              for (const p of rawOperativePlacements) {
                if (
                  p === null ||
                  typeof p !== "object" ||
                  typeof p.operativeId !== "string" ||
                  typeof p.environId !== "string"
                ) {
                  continue;
                }
                const op = nextOps[p.operativeId];
                if (
                  op !== undefined &&
                  op.role === activeRole &&
                  op.lane === "mission_stack" &&
                  isAllowedSetupEnv(p.environId)
                ) {
                  explicitOpEnv.set(p.operativeId, p.environId);
                  if (firstExplicitOpEnv === null) {
                    firstExplicitOpEnv = p.environId;
                  }
                }
              }
            }
            const resolvedOpEnv = validPreferredEnvId ?? controlledEnvIds[0] ?? null;
            const unownedTransportEnv =
              validPreferredEnvId ?? firstExplicitOpEnv ?? controlledEnvIds[0] ?? null;
            for (const op of Object.values(nextOps)) {
              if (op.role === activeRole && op.lane === "mission_stack") {
                const targetOpEnv = explicitOpEnv.get(op.id) ?? resolvedOpEnv;
                if (targetOpEnv !== null) {
                  nextOps[op.id] = { ...op, environId: targetOpEnv };
                }
              }
            }
            for (const t of Object.values(nextTransports)) {
              if (t.role === activeRole && t.zone === "on_map") {
                const ownerEnv =
                  t.ownerOperativeId !== null
                    ? (nextOps[t.ownerOperativeId]?.environId ?? null)
                    : null;
                const targetTransportEnv = ownerEnv ?? unownedTransportEnv;
                if (targetTransportEnv !== null) {
                  nextTransports[t.id] = { ...t, environId: targetTransportEnv };
                }
              }
            }

            if (activeRole === "hegemony") {
              const nextState: GameState = {
                ...state,
                activeTurnRole: "insurgent",
                board: {
                  ...board,
                  units: nextUnits,
                  operatives: nextOps,
                  transports: nextTransports,
                },
              };
              const prompted = makePrompt(
                nextState,
                "insurgent",
                "setup.placeForces",
                buildSetupPlaceForcesContext(requireBoard(nextState), "insurgent", services.context),
              );
              const allocated = makePhasePromptFrame(prompted.state);
              return {
                state: allocated.state,
                step: {
                  kind: "await",
                  frame: allocated.frame,
                  decision: { mode: "single", prompt: prompted.prompt },
                },
              };
            }

            // Human seats may review auto-assigned gear. Older commands and AI
            // seats still proceed directly when all starting gear has an owner.
            const updatedSetupState: GameState = {
              ...state,
              board: {
                ...board,
                units: nextUnits,
                operatives: nextOps,
                transports: nextTransports,
              },
            };
            const scenarioDef = findScenarioDef(services.context.campaign, state.scenarioId);
            const startingItems = scenarioDef.startingForces.insurgent.possessionIds
              .filter((pid) => board.possessions[pid]?.zone === "deck" ||
                (payload["reviewPossessions"] === true && board.possessions[pid]?.zone === "owned"))
              .sort(compareOrdinal);
            const activeInsurgentOps = Object.values(nextOps)
              .filter(
                (o) =>
                  o.role === "insurgent" &&
                  (o.lane === "mission_stack" || o.lane === "in_transit"),
              )
              .map((o) => o.id)
              .sort(compareOrdinal);
            if (startingItems.length > 0 && activeInsurgentOps.length > 0) {
              const initialAssignments = Object.fromEntries(startingItems.flatMap((id) => {
                const owner = board.possessions[id]?.ownerOperativeId;
                return owner && activeInsurgentOps.includes(owner) ? [[id, owner]] : [];
              }));
              const prompted = makePrompt(updatedSetupState, "insurgent", "setup.assignPossessions", {
                role: "insurgent",
                possessionIds: startingItems,
                operativeIds: activeInsurgentOps,
                initialAssignments,
              });
              const allocated = makePhasePromptFrame(prompted.state);
              return {
                state: allocated.state,
                step: {
                  kind: "await",
                  frame: allocated.frame,
                  decision: { mode: "single", prompt: prompted.prompt },
                },
              };
            }

            // Insurgent finished placing forces -> Turn 1 Insurgent turn_start_heal
            state = {
              ...updatedSetupState,
              phase: "turn_start_heal",
              activeTurnRole: "insurgent",
              board: {
                ...requireBoard(updatedSetupState),
                activeTurnPhase: "turn_start_heal",
              },
            };
            input = undefined;
            continue;
          }

          const prompted = makePrompt(
            state,
            activeRole,
            "setup.placeForces",
            buildSetupPlaceForcesContext(board, activeRole, services.context),
          );
          const allocated = makePhasePromptFrame(prompted.state);
          return {
            state: allocated.state,
            step: {
              kind: "await",
              frame: allocated.frame,
              decision: { mode: "single", prompt: prompted.prompt },
            },
          };
        }

        // --- TURN START HEAL (R2-P1-9: wire turn.heal + applyStartOfTurnActiveHealing) ---
        if (board.activeTurnPhase === "turn_start_heal") {
          let nextState = state;
          if (input?.kind === "action" && input.action.kind === "turn.heal") {
            const payload = input.action.payload;
            if (payload["pass"] !== true) {
              const medicId = payload["medicOperativeId"] as OperativeId | undefined;
              const posId = payload["possessionId"] as PossessionId | undefined;
              if (medicId !== undefined) {
                nextState = applyStartOfTurnActiveHealing(
                  nextState,
                  activeRole,
                  { kind: "medic", operativeId: medicId },
                  services.context,
                ).state;
              } else if (posId !== undefined) {
                const posDef = services.context.campaign.possessions.possessions.find((p) => p.id === posId);
                const modeId =
                  (payload["modeId"] as string | undefined) ??
                  posDef?.modes.find((m) => m.trigger === "turn_start")?.id;
                if (modeId !== undefined) {
                  nextState = applyStartOfTurnActiveHealing(
                    nextState,
                    activeRole,
                    { kind: "possession", possessionId: posId, modeId },
                    services.context,
                  ).state;
                }
              }
            }
          } else {
            // Check if any wounded friendly operative is eligible for start-of-turn active healing
            const eligibleTargets = Object.values(board.operatives)
              .filter(
                (o) =>
                  o.role === activeRole &&
                  o.wounds > 0 &&
                  isEligibleForActiveHealing(state, o.id, services.context),
              )
              .map((o) => o.id)
              .sort(compareOrdinal);
            if (eligibleTargets.length > 0) {
              const prompted = makePrompt(state, activeRole, "turn.heal", {
                role: activeRole,
                eligibleTargetOperativeIds: eligibleTargets,
              });
              const allocated = makePhasePromptFrame(prompted.state);
              return {
                state: allocated.state,
                step: {
                  kind: "await",
                  frame: allocated.frame,
                  decision: { mode: "single", prompt: prompted.prompt },
                },
              };
            }
          }

          nextState = placeWithheldRebellionUnits(nextState, services.context, activeRole);
          const b2 = requireBoard(nextState);
          nextState = resetPhaseScopedState(
            {
              ...nextState,
              phase: "movement",
              board: { ...b2, activeTurnPhase: "movement" },
            },
            services.context,
            activeRole,
          );
          const dueReinforcements = collectDueReinforcements(nextState, services.context, activeRole);
          const eligiblePdbPlanetIds = Object.keys(requireBoard(nextState).planets)
            .sort(compareOrdinal)
            .filter((pid) => canRepairDefenseBase(nextState, services.context, activeRole, pid));
          const eligibleDestinationIds = Object.keys(requireBoard(nextState).environs)
            .sort(compareOrdinal)
            .filter((eid) => isLegalReinforcementEnviron(nextState, services.context, activeRole, eid));
          const queuedReinforcementCount = dueReinforcements.reduce((sum, r) => sum + r.count, 0);
          const prompted = makePrompt(nextState, activeRole, "ops.begin_movement", {
            role: activeRole,
            turn: nextState.turn,
            eligiblePdbPlanetIds,
            queuedReinforcementCount,
            dueReinforcements: dueReinforcements.map((r) => ({
              id: r.id,
              unitTemplateId: r.unitTemplateId,
              count: r.count,
              ...(r.alternateIfPdbRepairedUnitTemplateId !== undefined
                ? { alternateIfPdbRepairedUnitTemplateId: r.alternateIfPdbRepairedUnitTemplateId }
                : {}),
              source: r.source,
            })),
            eligibleDestinationIds,
          });
          const allocated = makePhasePromptFrame(prompted.state);
          return {
            state: allocated.state,
            step: {
              kind: "await",
              frame: allocated.frame,
              decision: { mode: "single", prompt: prompted.prompt },
            },
          };
        }

        // --- MOVEMENT PHASE ---
        if (board.activeTurnPhase === "movement") {
          const listMovedIds = (st: GameState): readonly EntityId[] => {
            const bCur = requireBoard(st);
            const ids: EntityId[] = [];
            for (const o of Object.values(bCur.operatives)) {
              if (o.role === activeRole && o.movedThisSegment) ids.push(o.id);
            }
            for (const u of Object.values(bCur.units)) {
              if (u.role === activeRole && u.movedThisSegment) ids.push(u.id);
            }
            return ids.sort(compareOrdinal);
          };

          // Retain the original prompt payload in the command log so old
          // hashes remain stable. The seat projection prices companion seats
          // for new orders, as does every frame of a shared landing.
          const nextEntry = (st: GameState, shared = false) => {
            if (st.turn !== 1) return null;
            const { campaign, ruleset } = services.context;
            return planOrbitalArrival(requireBoard(st), activeRole, {
              characters: campaign.characters,
              transports: campaign.possessions.transports,
              possessions: campaign.possessions.possessions,
            }, shared ? ruleset.config.corrections.possessionClassification : undefined);
          };

          const entryContext = (st: GameState) => {
            const flight = nextEntry(st);
            if (!flight) return { hasInTransitOperatives: false };
            return {
              hasInTransitOperatives: true,
              memberIds: flight.paxIds,
              ...(flight.trId ? { transportId: flight.trId, pilotId: flight.pilotId } : {}),
            };
          };

          const buildInTransitFrame = (
            targetEnvId: EnvironId,
            declaredItemIds: readonly PossessionId[] = [],
            sharedLanding = false,
          ): { readonly state: GameState; readonly frame: MovementFrame } | null => {
            const flight = nextEntry(state, sharedLanding || board.sharedLandingEnvironId !== undefined);
            if (!flight) return null;
            const { trId, paxIds, mvMode } = flight;
            let b2 = requireBoard(state);
            // An independent arrival cannot deliver an unflown ship at the
            // end of movement. Clear both links privately before it lands.
            const owner = mvMode === "foot" ? b2.operatives[paxIds[0]!] : undefined;
            const ship = owner?.transportId ? b2.transports[owner.transportId] : undefined;
            if (owner && ship && flight.grounded.includes(ship.id)) {
              b2 = {
                ...b2,
                operatives: { ...b2.operatives, [owner.id]: { ...owner, transportId: null } },
                transports: { ...b2.transports, [ship.id]: {
                  ...ship, zone: "deck", ownerOperativeId: null, environId: null, damaged: false,
                } },
              };
            }
            const { frameId, allocators } = allocateFrameId(b2, "move");
            return {
              state: {
                ...state,
                board: { ...b2, allocators, ...(sharedLanding && { sharedLandingEnvironId: targetEnvId }) },
              },
              frame: {
                kind: "movement",
                frameId,
                role: activeRole,
                originEnvironId: null,
                destinationEnvironId: targetEnvId,
                cohortIds: [],
                passengerIds: paxIds,
                escortUnitIds: [],
                transportId: trId,
                mode: mvMode,
                stage: "in_transit",
                consumedMovementEntityIds: [],
                declaredItemIds,
              },
            };
          };

          if (input?.kind === "child_complete") {
            // A single order covers every starting flight. Let the scheduler
            // return here after each arrival, even if the lead ship was lost.
            if (board.sharedLandingEnvironId !== undefined) {
              const { sharedLandingEnvironId, ...finished } = board;
              const next = buildInTransitFrame(sharedLandingEnvironId);
              if (next) return { state: next.state, step: { kind: "continue", frame: next.frame } };
              state = { ...state, board: finished };
            }
            const prompted = makePrompt(state, activeRole, "ops.move", {
              role: activeRole,
              movedEntityIds: listMovedIds(state),
              ...entryContext(state),
            });
            const allocated = makePhasePromptFrame(prompted.state);
            return {
              state: allocated.state,
              step: {
                kind: "await",
                frame: allocated.frame,
                decision: { mode: "single", prompt: prompted.prompt },
              },
            };
          }

          if (input?.kind === "action") {
            if (input.action.kind === "ops.begin_movement") {
              const nextState = applyBeginMovementDecision(
                state,
                services.context,
                activeRole,
                input.action.payload as BeginMovementPayload,
              );
              // R2-P1-9: Wire ops.prisoners when activeRole guards enemy prisoners with >=2 guard options
              const bAfter = requireBoard(nextState);
              const allowPrisonerReassign =
                bAfter.province === undefined || activationPhaseOf(bAfter.activeTurnPhase) === "movement";
              const guardedPrisoners = allowPrisonerReassign
                ? Object.values(bAfter.operatives)
                    .filter((o) => {
                      if (o.lane !== "prisoner" || o.role === activeRole) {
                        return false;
                      }
                      if (bAfter.province !== undefined) {
                        if (isPendingOffMapOperative(bAfter, o.id) || !hasProvinceGuardableLocation(o)) {
                          return false;
                        }
                        return countProvinceEligibleGuards(bAfter, o, activeRole) >= 2;
                      }
                      if (o.environId === null) {
                        return false;
                      }
                      const friendlyGuardCount =
                        getOperativesInEnviron(bAfter, o.environId, activeRole).filter(
                          (g) => g.lane === "mission_stack" || g.lane === "military_stack",
                        ).length + getOnMapUnitsInEnviron(bAfter, o.environId, activeRole).length;
                      return friendlyGuardCount >= 2;
                    })
                    .map((o) => o.id)
                    .sort(compareOrdinal)
                : [];
              if (guardedPrisoners.length > 0) {
                const prompted = makePrompt(nextState, activeRole, "ops.prisoners", {
                  role: activeRole,
                  prisonerIds: guardedPrisoners,
                });
                const allocated = makePhasePromptFrame(prompted.state);
                return {
                  state: allocated.state,
                  step: {
                    kind: "await",
                    frame: allocated.frame,
                    decision: { mode: "single", prompt: prompted.prompt },
                  },
                };
              }
              const prompted = makePrompt(nextState, activeRole, "ops.move", {
                role: activeRole,
                movedEntityIds: listMovedIds(nextState),
                ...entryContext(nextState),
              });
              const allocated = makePhasePromptFrame(prompted.state);
              return {
                state: allocated.state,
                step: {
                  kind: "await",
                  frame: allocated.frame,
                  decision: { mode: "single", prompt: prompted.prompt },
                },
              };
            }

            if (input.action.kind === "ops.prisoners") {
              const assignments =
                (input.action.payload["assignments"] as
                  | readonly { readonly prisonerId: OperativeId; readonly guardId: string }[]
                  | undefined) ?? [];
              const nextState = applyPrisonerReassignment(state, activeRole, assignments);
              const prompted = makePrompt(nextState, activeRole, "ops.move", {
                role: activeRole,
                movedEntityIds: listMovedIds(nextState),
                ...entryContext(nextState),
              });
              const allocated = makePhasePromptFrame(prompted.state);
              return {
                state: allocated.state,
                step: {
                  kind: "await",
                  frame: allocated.frame,
                  decision: { mode: "single", prompt: prompted.prompt },
                },
              };
            }

            if (input.action.kind === "ops.move") {
              const payload = input.action.payload;
              const destEnvId =
                (payload["destinationEnvironId"] as EnvironId | undefined) ??
                (payload["environId"] as EnvironId | undefined);
              const explicitDone =
                payload["done"] === true ||
                payload["pass"] === true ||
                payload["select_move"] === "end_movement";

              if (!explicitDone) {
                if (destEnvId === undefined || board.environs[destEnvId] === undefined) {
                  const prompted = makePrompt(state, activeRole, "ops.move", {
                    role: activeRole,
                    movedEntityIds: listMovedIds(state),
                    ...entryContext(state),
                  });
                  const allocated = makePhasePromptFrame(prompted.state);
                  return {
                    state: allocated.state,
                    step: {
                      kind: "await",
                      frame: allocated.frame,
                      decision: { mode: "single", prompt: prompted.prompt },
                    },
                  };
                }

                let originEnvironId =
                  (payload["originEnvironId"] as EnvironId | null | undefined) ?? null;
                let cohortIds = (payload["cohortIds"] as readonly string[] | undefined) ?? [];
                let passengerIds =
                  (payload["passengerIds"] as readonly OperativeId[] | undefined) ?? [];
                let escortUnitIds =
                  (payload["escortUnitIds"] as readonly UnitId[] | undefined) ?? [];
                let transportId =
                  (payload["transportId"] as TransportId | null | undefined) ?? null;
                let mode =
                  (payload["mode"] as "foot" | "transport" | "military_escort" | undefined) ??
                  "foot";
                const declaredItemIds =
                  (payload["declaredItemIds"] as readonly PossessionId[] | undefined) ?? [];

                // If caller supplied only a destination environ, pick a legal unmoved mover automatically
                if (
                  cohortIds.length === 0 &&
                  passengerIds.length === 0 &&
                  escortUnitIds.length === 0
                ) {
                  if (state.turn === 1) {
                    const inTransitBuilt = buildInTransitFrame(
                      destEnvId, declaredItemIds, payload["sharedLanding"] === true,
                    );
                    if (inTransitBuilt !== null) {
                      return {
                        state: inTransitBuilt.state,
                        step: { kind: "continue", frame: inTransitBuilt.frame },
                      };
                    }
                  }

                  const destPlanetId = board.environs[destEnvId]!.planetId;
                  const destDef = findEnvironDef(services.context.campaign, destEnvId);
                  const destUnitCount = getOnMapUnitsInEnviron(board, destEnvId, activeRole).length;

                  const movableUnit =
                    destDef !== undefined && destUnitCount < destDef.size
                      ? Object.values(board.units)
                          .filter((u) => {
                            if (
                              u.role !== activeRole ||
                              u.status !== "on_map" ||
                              u.movedThisSegment ||
                              u.environId === null ||
                              u.environId === destEnvId ||
                              board.environs[u.environId]?.planetId !== destPlanetId
                            ) {
                              return false;
                            }
                            // R2-P2-10: Enforce template mobile flag in movement!
                            const tpl = findUnitTemplate(services.context.campaign, u.templateId);
                            return tpl?.mobile === true;
                          })
                          .sort((a, b) => compareOrdinal(a.id, b.id))[0]
                      : undefined;
                  if (movableUnit !== undefined) {
                    originEnvironId = movableUnit.environId;
                    escortUnitIds = [movableUnit.id];
                    cohortIds = [movableUnit.id];
                    mode = "military_escort";
                  } else {
                    const movableOp = Object.values(board.operatives)
                      .filter(
                        (o) =>
                          o.role === activeRole &&
                          o.lane === "mission_stack" &&
                          !o.disabledThisPhase &&
                          !o.movedThisSegment &&
                          o.environId !== null &&
                          o.environId !== destEnvId &&
                          board.environs[o.environId]?.planetId === destPlanetId,
                      )
                      .sort((a, b) => compareOrdinal(a.id, b.id))[0];
                    if (movableOp !== undefined) {
                      originEnvironId = movableOp.environId;
                      passengerIds = [movableOp.id];
                      mode = "foot";
                    }
                  }
                }

                if (
                  cohortIds.length > 0 ||
                  passengerIds.length > 0 ||
                  escortUnitIds.length > 0
                ) {
                  const b2 = requireBoard(state);
                  const { frameId, allocators } = allocateFrameId(b2, "move");
                  const moveFrame: MovementFrame = {
                    kind: "movement",
                    frameId,
                    role: activeRole,
                    originEnvironId,
                    destinationEnvironId: destEnvId,
                    cohortIds,
                    passengerIds,
                    escortUnitIds,
                    transportId,
                    mode,
                    stage: "in_transit",
                    consumedMovementEntityIds: [],
                    declaredItemIds,
                  };
                  return {
                    state: { ...state, board: { ...b2, allocators } },
                    step: { kind: "continue", frame: moveFrame },
                  };
                }

                // No feasible mover for the chosen destination: re-prompt ops.move instead of ending movement
                const prompted = makePrompt(state, activeRole, "ops.move", {
                  role: activeRole,
                  movedEntityIds: listMovedIds(state),
                  ...entryContext(state),
                });
                const allocated = makePhasePromptFrame(prompted.state);
                return {
                  state: allocated.state,
                  step: {
                    kind: "await",
                    frame: allocated.frame,
                    decision: { mode: "single", prompt: prompted.prompt },
                  },
                };
              }

              // On Turn 1 only, route any remaining from-space in_transit operatives through MovementFrame
              if (state.turn === 1) {
                const controlledPlanets = new Set(
                  getControlledPlanetIds(board, activeRole, services.context.ruleset.config),
                );
                const enemyRole = opponentOf(activeRole);
                const sortedEnvs = Object.keys(board.environs).sort(compareOrdinal);
                const landingEnvId =
                  sortedEnvs.find((eid) => controlledPlanets.has(board.environs[eid]!.planetId)) ??
                  sortedEnvs.find((eid) => getOnMapUnitsInEnviron(board, eid, enemyRole).length === 0) ??
                  sortedEnvs[0];
                if (landingEnvId !== undefined) {
                  const inTransitBuilt = buildInTransitFrame(landingEnvId);
                  if (inTransitBuilt !== null) {
                    return {
                      state: inTransitBuilt.state,
                      step: { kind: "continue", frame: inTransitBuilt.frame },
                    };
                  }
                }
              }

              // Reconcile any remaining unowned Turn-1 in_transit transports to owner's environ or deck
              let endMoveBoard = board;
              if (state.turn === 1) {
                let reconciled = false;
                const nextTransports: Record<TransportId, TransportState> = { ...board.transports };
                for (const tr of Object.values(nextTransports)) {
                  if (tr.role === activeRole && tr.zone === "in_transit") {
                    const owner = tr.ownerOperativeId !== null ? board.operatives[tr.ownerOperativeId] : undefined;
                    if (owner !== undefined && owner.environId !== null) {
                      nextTransports[tr.id] = { ...tr, zone: "on_map", environId: owner.environId };
                    } else {
                      nextTransports[tr.id] = {
                        ...tr,
                        zone: "deck",
                        environId: null,
                        ownerOperativeId: null,
                      };
                    }
                    reconciled = true;
                  }
                }
                if (reconciled) {
                  endMoveBoard = { ...board, transports: nextTransports };
                }
              }

              // R2-P1-9 / R-P2-4: Wire ops.reorganize when activeRole has an Environ with both operatives & military units
              const reorgEnvs = Object.keys(endMoveBoard.environs)
                .sort(compareOrdinal)
                .filter((eid) => {
                  const hasMil = getOnMapUnitsInEnviron(endMoveBoard, eid, activeRole).length > 0;
                  const hasOps = getOperativesInEnviron(endMoveBoard, eid, activeRole).some(
                    (o) => o.lane === "mission_stack" || o.lane === "military_stack",
                  );
                  return hasMil && hasOps;
                });
              if (reorgEnvs.length > 0) {
                const firstEnvId = reorgEnvs[0]!;
                const stateBeforeReorg: GameState = {
                  ...state,
                  board: {
                    ...endMoveBoard,
                    reorganizedEnvironIds: [],
                    currentReorgEnvironId: firstEnvId,
                  } as ExtendedBoardState,
                };
                const prompted = makePrompt(stateBeforeReorg, activeRole, "ops.reorganize", {
                  role: activeRole,
                  environId: firstEnvId,
                  planetId: endMoveBoard.environs[firstEnvId]!.planetId,
                  eligibleEnvironIds: reorgEnvs,
                });
                const allocated = makePhasePromptFrame(prompted.state);
                return {
                  state: allocated.state,
                  step: {
                    kind: "await",
                    frame: allocated.frame,
                    decision: { mode: "single", prompt: prompted.prompt },
                  },
                };
              }

              // Done moving -> stabilize stacking overflow & custody -> Reaction phase
              const {
                reorganizedEnvironIds: _clearedReorg1,
                currentReorgEnvironId: _clearedReorgEnv1,
                ...cleanEndMoveBoard
              } = endMoveBoard as ExtendedBoardState;
              const stabilizedBase: GameState = resetPhaseScopedState(
                {
                  ...state,
                  phase: "reaction",
                  board: { ...cleanEndMoveBoard, activeTurnPhase: "reaction" },
                },
                services.context,
                activeRole,
              );
              const stabBuilt = buildLiveStabilizationFrame(stabilizedBase, services.context);
              return {
                state: stabBuilt.state,
                step: { kind: "continue", frame: stabBuilt.frame },
              };
            }

            if (input.action.kind === "ops.reorganize") {
              const payload = input.action.payload;
              const extReorgBoard = board as ExtendedBoardState;
              const prevDone = extReorgBoard.reorganizedEnvironIds ?? [];
              const expectedReorgEnvId = extReorgBoard.currentReorgEnvironId ?? null;
              const envId = payload["environId"] as EnvironId | undefined;
              const missionStackIds =
                (payload["missionStackOperativeIds"] as readonly OperativeId[] | undefined) ?? [];
              const militaryStackIds =
                (payload["militaryStackOperativeIds"] as readonly OperativeId[] | undefined) ?? [];
              const reorgClass = classifyReorganizePayload(payload);
              const confirmAll = reorgClass.kind === "pass";

              // TB-P2-3 & F10: Enforce exact prompted environId and mutually exclusive pass: true
              // to prevent 2-environ round-trip detection clearing or mixed pass/action bypasses.
              if (
                reorgClass.kind === "invalid" ||
                (!confirmAll &&
                  (envId === undefined ||
                    !Object.hasOwn(board.environs, envId) ||
                    (expectedReorgEnvId !== null && envId !== expectedReorgEnvId) ||
                    prevDone.includes(envId)))
              ) {
                const retryDoneSet = new Set(prevDone);
                const remainingReorgEnvs = Object.keys(board.environs)
                  .sort(compareOrdinal)
                  .filter((eid) => {
                    if (retryDoneSet.has(eid)) return false;
                    const hasMil = getOnMapUnitsInEnviron(board, eid, activeRole).length > 0;
                    const hasOps = getOperativesInEnviron(board, eid, activeRole).some(
                      (o) => o.lane === "mission_stack" || o.lane === "military_stack",
                    );
                    return hasMil && hasOps;
                  });
                const retryEnvId =
                  expectedReorgEnvId !== null && remainingReorgEnvs.includes(expectedReorgEnvId)
                    ? expectedReorgEnvId
                    : remainingReorgEnvs[0];
                if (retryEnvId !== undefined) {
                  const prompted = makePrompt(state, activeRole, "ops.reorganize", {
                    role: activeRole,
                    environId: retryEnvId,
                    planetId: board.environs[retryEnvId]!.planetId,
                    eligibleEnvironIds: remainingReorgEnvs,
                  });
                  const allocated = makePhasePromptFrame(prompted.state);
                  return {
                    state: allocated.state,
                    step: {
                      kind: "await",
                      frame: allocated.frame,
                      decision: { mode: "single", prompt: prompted.prompt },
                    },
                  };
                }
                const {
                  reorganizedEnvironIds: _clearedInvalidReorg,
                  currentReorgEnvironId: _clearedInvalidReorgEnv,
                  ...cleanBoardOnInvalidReorg
                } = board as ExtendedBoardState;
                const nextState: GameState = resetPhaseScopedState(
                  {
                    ...state,
                    phase: "reaction",
                    board: { ...cleanBoardOnInvalidReorg, activeTurnPhase: "reaction" },
                  },
                  services.context,
                  activeRole,
                );
                const stabBuilt = buildLiveStabilizationFrame(nextState, services.context);
                return {
                  state: stabBuilt.state,
                  step: { kind: "continue", frame: stabBuilt.frame },
                };
              }

              const nextOps: Record<OperativeId, OperativeState> = { ...board.operatives };
              const touchedEnvIds = new Set<EnvironId>();
              if (!confirmAll && envId !== undefined) {
                touchedEnvIds.add(envId);
                for (const opId of missionStackIds) {
                  const op = nextOps[opId];
                  if (
                    op !== undefined &&
                    op.role === activeRole &&
                    op.environId === envId &&
                    (op.lane === "military_stack" || op.lane === "mission_stack")
                  ) {
                    // R-P2-4: Clear detected ONLY when previous lane was military_stack (never erase detection from mission_stack!)
                    const nextDetected = op.lane === "military_stack" ? false : op.detected;
                    nextOps[opId] = { ...op, lane: "mission_stack", detected: nextDetected };
                  }
                }
                for (const opId of militaryStackIds) {
                  const op = nextOps[opId];
                  if (
                    op !== undefined &&
                    op.role === activeRole &&
                    op.environId === envId &&
                    (op.lane === "military_stack" || op.lane === "mission_stack")
                  ) {
                    nextOps[opId] = { ...op, lane: "military_stack" };
                  }
                }
              }
              let updatedBoard: StarSystemBoardState = { ...board, operatives: nextOps };
              for (const tid of [...touchedEnvIds].sort(compareOrdinal)) {
                updatedBoard = applyMissionStackContagion(updatedBoard, tid, activeRole);
              }
              const prunedAfterReorg = pruneMissionGroupsToActiveMembers({
                ...state,
                board: updatedBoard,
              });
              updatedBoard = requireBoard(prunedAfterReorg);

              if (!confirmAll && envId !== undefined) {
                const nextDone = prevDone.includes(envId) ? prevDone : [...prevDone, envId];
                const doneSet = new Set(nextDone);
                const remainingReorgEnvs = Object.keys(updatedBoard.environs)
                  .sort(compareOrdinal)
                  .filter((eid) => {
                    if (doneSet.has(eid)) return false;
                    const hasMil = getOnMapUnitsInEnviron(updatedBoard, eid, activeRole).length > 0;
                    const hasOps = getOperativesInEnviron(updatedBoard, eid, activeRole).some(
                      (o) => o.lane === "mission_stack" || o.lane === "military_stack",
                    );
                    return hasMil && hasOps;
                  });
                if (remainingReorgEnvs.length > 0) {
                  const nextEnvId = remainingReorgEnvs[0]!;
                  const reorgState: GameState = {
                    ...prunedAfterReorg,
                    board: {
                      ...updatedBoard,
                      reorganizedEnvironIds: nextDone,
                      currentReorgEnvironId: nextEnvId,
                    } as ExtendedBoardState,
                  };
                  const prompted = makePrompt(reorgState, activeRole, "ops.reorganize", {
                    role: activeRole,
                    environId: nextEnvId,
                    planetId: updatedBoard.environs[nextEnvId]!.planetId,
                    eligibleEnvironIds: remainingReorgEnvs,
                  });
                  const allocated = makePhasePromptFrame(prompted.state);
                  return {
                    state: allocated.state,
                    step: {
                      kind: "await",
                      frame: allocated.frame,
                      decision: { mode: "single", prompt: prompted.prompt },
                    },
                  };
                }
              }

              const {
                reorganizedEnvironIds: _clearedReorg2,
                currentReorgEnvironId: _clearedReorgEnv2,
                ...cleanBoardAfterReorg
              } = updatedBoard as ExtendedBoardState;
              const nextState: GameState = resetPhaseScopedState(
                {
                  ...prunedAfterReorg,
                  phase: "reaction",
                  board: { ...cleanBoardAfterReorg, activeTurnPhase: "reaction" },
                },
                services.context,
                activeRole,
              );
              const stabBuilt = buildLiveStabilizationFrame(nextState, services.context);
              return {
                state: stabBuilt.state,
                step: {
                  kind: "continue",
                  frame: stabBuilt.frame,
                },
              };
            }
          }

          // Default: prompt ops.move if entered without action
          const prompted = makePrompt(state, activeRole, "ops.move", {
            role: activeRole,
            movedEntityIds: listMovedIds(state),
            ...entryContext(state),
          });
          const allocated = makePhasePromptFrame(prompted.state);
          return {
            state: allocated.state,
            step: {
              kind: "await",
              frame: allocated.frame,
              decision: { mode: "single", prompt: prompted.prompt },
            },
          };
        }

        // --- REACTION PHASE ---
        if (board.activeTurnPhase === "reaction") {
          const eligibleDestinations = computeEligibleReactionDestinations(state, activeRole);
          const nextState: GameState = resetPhaseScopedState(
            {
              ...state,
              phase: "military_combat",
              board: { ...board, activeTurnPhase: "military_combat" },
            },
            services.context,
            activeRole,
          );
          const justFinishedReaction =
            input?.kind === "child_complete" && input.result.kind === "reaction";
          if (eligibleDestinations.length > 0 && !justFinishedReaction) {
            const { frameId, allocators } = allocateFrameId(requireBoard(nextState), "reaction");
            const reactionFrame: ReactionFrame = {
              kind: "reaction",
              frameId,
              reactingRole: opponentOf(activeRole),
              eligibleDestinationIds: eligibleDestinations,
              consumedDestinationIds: [],
              currentDestinationId: null,
              usedMoverIds: [],
              reactionAllowed: false,
            };
            return {
              state: { ...nextState, board: { ...requireBoard(nextState), allocators } },
              step: { kind: "continue", frame: reactionFrame },
            };
          }
          state = nextState;
          input = undefined;
          continue;
        }

        // --- MILITARY COMBAT PHASE ---
        if (board.activeTurnPhase === "military_combat") {
          // R2-P1-8: Run stabilization after military_combat before entering search
          if (input?.kind === "child_complete" && input.result.kind === "military_combat") {
            const stabBuilt = buildLiveStabilizationFrame(state, services.context);
            return {
              state: stabBuilt.state,
              step: { kind: "continue", frame: stabBuilt.frame },
            };
          }
          if (input?.kind === "child_complete" && input.result.kind === "stabilization") {
            const nextState = resetPhaseScopedState(
              {
                ...state,
                phase: "search",
                board: { ...board, activeTurnPhase: "search" },
              },
              services.context,
              activeRole,
            );
            state = nextState;
            input = undefined;
            continue;
          }

          const contested = findContestedMilitaryEnvirons(state);
          if (contested.length > 0) {
            const { frameId, allocators } = allocateFrameId(board, "mil_combat");
            const combatFrame: MilitaryCombatFrame = {
              kind: "military_combat",
              frameId,
              phasingRole: activeRole,
              remainingEnvironIds: contested,
              currentEnvironId: null,
              declarationStage: "select_environ",
              attackerRole: null,
              attackerLeaderId: null,
              defenderLeaderId: null,
              revealGrantIds: [],
              frozenInputs: null,
              rolledLosses: null,
            };
            return {
              state: { ...state, board: { ...board, allocators } },
              step: { kind: "continue", frame: combatFrame },
            };
          }

          state = resetPhaseScopedState(
            {
              ...state,
              phase: "search",
              board: { ...board, activeTurnPhase: "search" },
            },
            services.context,
            activeRole,
          );
          input = undefined;
          continue;
        }

        // --- SEARCH PHASE (R2-P1-4: Non-phasing side searches! R2-P2-6: searchedThisTurn; R2-P1-8: stabilize after every search!) ---
        if (board.activeTurnPhase === "search") {
          const searchingRole = opponentOf(activeRole);
          if (input?.kind === "child_complete" && input.result.kind === "search") {
            let searchState = state;
            const doneEnvId = input.result.payload["environId"] as EnvironId | undefined;
            if (doneEnvId !== undefined && board.environs[doneEnvId] !== undefined) {
              const doneEnv = board.environs[doneEnvId]!;
              const updatedDoneEnv: EnvironState = {
                ...doneEnv,
                searchedThisTurn: true,
              };
              searchState = {
                ...state,
                board: {
                  ...board,
                  environs: {
                    ...board.environs,
                    [doneEnvId]: updatedDoneEnv,
                  },
                },
              };
            }
            const stabBuilt = buildLiveStabilizationFrame(searchState, services.context);
            return {
              state: stabBuilt.state,
              step: { kind: "continue", frame: stabBuilt.frame },
            };
          }

          const searchable = findNextSearchableEnviron(state, searchingRole);
          if (searchable !== null) {
            const b2 = requireBoard(state);
            const { frameId, allocators } = allocateFrameId(b2, "search");
            const searchFrame: SearchFrame = {
              kind: "search",
              frameId,
              searchingRole,
              targetEnvironId: searchable.environId,
              targetGroupId: null,
              remainingSearchTypes: searchable.searchTypes,
              chosenOrder: [],
              detachedOperativeIds: [],
              revealedMilitaryGrantIds: [],
              consumedSearcherIds: [],
              returnStage: "choose_order",
            };
            return {
              state: { ...state, board: { ...b2, allocators } },
              step: { kind: "continue", frame: searchFrame },
            };
          }

          state = resetPhaseScopedState(
            {
              ...state,
              phase: "mission",
              board: { ...requireBoard(state), activeTurnPhase: "mission" },
            },
            services.context,
            activeRole,
          );
          input = undefined;
          continue;
        }

        // --- MISSION PHASE (R-P2-6: rearrange -> camp.sweep -> per-Environ loop: chooseEnviron -> C1 assign -> C2 -> C3 -> Cleanup -> stabilize -> next Environ) ---
        if (board.activeTurnPhase === "mission") {
          const finishMissionPhase = (curState: GameState): GameState => {
            const clearedSurge = resetPopularSurgeOnAllPlanets(curState);
            const clearedBoard = requireBoard(clearedSurge) as ExtendedBoardState;
            const {
              attemptedCampSweepEnvironIds: _clearedSweeps,
              completedMissionEnvironIds: _clearedMissionEnvs,
              selectedMissionEnvironId: _clearedSelectedEnv,
              rejectedMissionCodesByEnviron: _clearedRejectedCodes,
              missionAssignRetryCount: _clearedAssignRetries,
              ...restBoard
            } = clearedBoard;
            return resetPhaseScopedState(
              {
                ...clearedSurge,
                phase: "turn_end_heal",
                board: { ...restBoard, activeTurnPhase: "turn_end_heal" },
              },
              services.context,
              activeRole,
            );
          };

          const findEligibleMissionEnvirons = (curState: GameState): readonly EnvironId[] => {
            const curBoard = requireBoard(curState) as ExtendedBoardState;
            const completed = new Set(curBoard.completedMissionEnvironIds ?? []);
            return Object.keys(curBoard.environs)
              .sort(compareOrdinal)
              .filter((eid) => {
                if (completed.has(eid)) return false;
                const hasOp = getOperativesInEnviron(curBoard, eid, activeRole, "mission_stack").some(
                  (op) => !op.disabledThisPhase,
                );
                if (hasOp) return true;
                return activeRole === "insurgent" && isInsurgentCampUsable(curState, eid);
              });
          };

          const promptAssignForEnviron = (
            curState: GameState,
            targetEnvId: EnvironId,
          ): ReturnType<PhaseDriver["advance"]> => {
            const curBoard = requireBoard(curState) as ExtendedBoardState;
            const envOps = (curBoard.province ? Object.values(curBoard.operatives).filter(o =>
              o.role === activeRole && o.environId === targetEnvId && o.lane === "mission_stack")
              .sort((a,b) => (a.creationOrdinal ?? 0) - (b.creationOrdinal ?? 0)) :
              getOperativesInEnviron(curBoard, targetEnvId, activeRole, "mission_stack")).filter(
              (op) => !op.disabledThisPhase,
            );
            const campUsableHere =
              activeRole === "insurgent" && isInsurgentCampUsable(curState, targetEnvId);
            const reservePoolNonEmpty = Object.values(curBoard.operatives).some(
              (o) => o.role === activeRole && o.lane === "reserve",
            );
            const possessionDeckNonEmpty = Object.values(curBoard.possessions).some(
              (p) => p.zone === "deck",
            );
            const activeOpCount = Object.values(curBoard.operatives).filter(
              (o) => o.role === activeRole && o.lane !== "eliminated" && o.lane !== "reserve",
            ).length;
            const activeOperativesLteStartingCount =
              activeOpCount <= curBoard.startingOperativeCountByRole[activeRole];
            const excludedMissionCodes = [
              ...(curBoard.rejectedMissionCodesByEnviron?.[targetEnvId] ?? []),
            ].sort(compareOrdinal);
            const excludedSet = new Set<MissionCode>(excludedMissionCodes);
            const roleMissions = services.context.campaign.missions.filter(
              (m) => m.role === activeRole && m.availableTiers.includes(services.context.ruleset.config.tier),
            );
            const canCoAssign = envOps.length >= 2 || (envOps.length >= 1 && campUsableHere);
            const isProvinceMissionEligible = (
              code: MissionCode,
              coAssignedCodesInEnviron?: readonly MissionCode[],
            ): boolean => {
              if (envOps.length === 0) return false;
              for (const primary of envOps) {
                if (
                  buildMissionProfile(
                    curState,
                    {
                      environId: targetEnvId,
                      missionCode: code,
                      role: activeRole,
                      memberIds: [primary.id],
                      isCamp: false,
                      ...(coAssignedCodesInEnviron !== undefined ? { coAssignedCodesInEnviron } : {}),
                    },
                    services.context,
                  ).eligible
                ) {
                  return true;
                }
                if (
                  envOps.length > 1 &&
                  buildMissionProfile(
                    curState,
                    {
                      environId: targetEnvId,
                      missionCode: code,
                      role: activeRole,
                      memberIds: [primary.id, ...envOps.filter((o) => o.id !== primary.id).map((o) => o.id)],
                      isCamp: false,
                      ...(coAssignedCodesInEnviron !== undefined ? { coAssignedCodesInEnviron } : {}),
                    },
                    services.context,
                  ).eligible
                ) {
                  return true;
                }
              }
              return false;
            };
            const baseCoCodes: readonly MissionCode[] = canCoAssign
              ? roleMissions
                  .filter((m) => (m.code === "D" || m.code === "C") && !excludedSet.has(m.code))
                  .filter((m) =>
                    curBoard.province
                      ? (envOps.length > 0 && isProvinceMissionEligible(m.code)) ||
                        (campUsableHere &&
                          m.allowedForCamp &&
                          buildMissionProfile(
                            curState,
                            {
                              environId: targetEnvId,
                              missionCode: m.code,
                              role: activeRole,
                              memberIds: [],
                              isCamp: true,
                            },
                            services.context,
                          ).eligible)
                      : buildMissionProfile(
                          curState,
                          {
                            environId: targetEnvId,
                            missionCode: m.code,
                            role: activeRole,
                            memberIds: envOps.map((o) => o.id),
                            isCamp: envOps.length === 0,
                          },
                          services.context,
                        ).eligible,
                  )
                  .map((m) => m.code)
              : [];
            const eligibleMissionCodes: MissionCode[] = [];
            const eligibleCampMissionCodes: MissionCode[] = [];
            for (const m of roleMissions) {
              if (excludedSet.has(m.code) || (curBoard.province && (["H", "Q"].includes(m.code) ||
                  (m.locationScope ?? "environ") !== "environ"))) continue;
              const coCodes = baseCoCodes.filter((c) => c !== m.code);
              if (
                envOps.length > 0 &&
                (curBoard.province
                  ? isProvinceMissionEligible(m.code, coCodes)
                  : buildMissionProfile(
                      curState,
                      {
                        environId: targetEnvId,
                        missionCode: m.code,
                        role: activeRole,
                        memberIds: envOps.map((o) => o.id),
                        isCamp: false,
                        coAssignedCodesInEnviron: coCodes,
                      },
                      services.context,
                    ).eligible)
              ) {
                eligibleMissionCodes.push(m.code);
              }
              if (
                campUsableHere &&
                m.allowedForCamp &&
                buildMissionProfile(
                  curState,
                  {
                    environId: targetEnvId,
                    missionCode: m.code,
                    role: activeRole,
                    memberIds: [],
                    isCamp: true,
                    coAssignedCodesInEnviron: coCodes,
                  },
                  services.context,
                ).eligible
              ) {
                eligibleCampMissionCodes.push(m.code);
              }
            }
            const stateWithSelection: GameState = {
              ...curState,
              board: {
                ...curBoard,
                selectedMissionEnvironId: targetEnvId,
              } as ExtendedBoardState,
            };
            const prompted = makePrompt(stateWithSelection, activeRole, "missions.assign", {
              role: activeRole,
              environId: targetEnvId,
              planetId: curBoard.environs[targetEnvId]!.planetId,
              eligibleEnvironIds: [targetEnvId],
              eligibleOperativeIds: curBoard.province ? envOps.map(o => o.id) : envOps.map((o) => o.id).sort(compareOrdinal),
              usableCampEnvironIds: campUsableHere ? [targetEnvId] : [],
              reservePoolNonEmpty,
              ...(!curBoard.province ? { possessionDeckNonEmpty } : {}),
              activeOperativesLteStartingCount,
              eligibleMissionCodes: eligibleMissionCodes.sort(compareOrdinal),
              eligibleCampMissionCodes: eligibleCampMissionCodes.sort(compareOrdinal),
              excludedMissionCodes,
            });
            const allocated = makePhasePromptFrame(prompted.state);
            return {
              state: allocated.state,
              step: {
                kind: "await",
                frame: allocated.frame,
                decision: { mode: "single", prompt: prompted.prompt },
              },
            };
          };

          const promptNextMissionEnvironOrAssign = (
            curState: GameState,
            chosenEnvId?: EnvironId,
          ): ReturnType<PhaseDriver["advance"]> | null => {
            const eligibleEnvs = findEligibleMissionEnvirons(curState);
            if (eligibleEnvs.length === 0) return null;
            if (chosenEnvId === undefined && eligibleEnvs.length >= 2) {
              const prompted = makePrompt(curState, activeRole, "missions.chooseEnviron", {
                role: activeRole,
                eligibleEnvironIds: eligibleEnvs,
                remainingEnvironIds: eligibleEnvs,
              });
              const allocated = makePhasePromptFrame(prompted.state);
              return {
                state: allocated.state,
                step: {
                  kind: "await",
                  frame: allocated.frame,
                  decision: { mode: "single", prompt: prompted.prompt },
                },
              };
            }
            const targetEnvId =
              chosenEnvId !== undefined && eligibleEnvs.includes(chosenEnvId)
                ? chosenEnvId
                : eligibleEnvs[0]!;
            return promptAssignForEnviron(curState, targetEnvId);
          };

          const promptCampSweepOrAssignOrFinish = (
            curState: GameState,
            afterRearrange: boolean,
            afterCampSweep: boolean,
          ): ReturnType<PhaseDriver["advance"]> | null => {
            const curBoard = requireBoard(curState);

            // 1. missions.rearrange (start of mission phase)
            if (!afterRearrange) {
              const hasRearrangeable = Object.keys(curBoard.environs).some((eid) => {
                const ops = getOperativesInEnviron(curBoard, eid, activeRole).filter(
                  (o) => o.lane === "mission_stack" || o.lane === "military_stack",
                );
                if (ops.length < 2) return false;
                if (activeRole === "insurgent") {
                  const hasPoss = ops.some((o) =>
                    Object.values(curBoard.possessions).some(
                      (p) => p.zone === "owned" && p.ownerOperativeId === o.id,
                    ),
                  );
                  if (hasPoss) return true;
                }
                const hasReassignableTransport = ops.some((o) => {
                  if (o.transportId === null) return false;
                  const tDef = findTransportDef(services.context.campaign, o.transportId);
                  return tDef?.exclusivePilotId === undefined;
                });
                return hasReassignableTransport;
              });
              if (hasRearrangeable) {
                const prompted = makePrompt(curState, activeRole, "missions.rearrange", {
                  role: activeRole,
                });
                const allocated = makePhasePromptFrame(prompted.state);
                return {
                  state: allocated.state,
                  step: {
                    kind: "await",
                    frame: allocated.frame,
                    decision: { mode: "single", prompt: prompted.prompt },
                  },
                };
              }
            }

            // 2. camp.sweep (strictly AFTER missions.rearrange and BEFORE missions.assign on Insurgent turn)
            if (!afterCampSweep && activeRole === "insurgent") {
              const attemptedSet = new Set(curBoard.attemptedCampSweepEnvironIds ?? []);
              const sweepableCampEnvIds = (curBoard.province ? services.context.campaign.galaxy.systems
                .flatMap(s => s.planets.flatMap(p => p.environs.map(e => e.id))).filter(id => curBoard.environs[id]) :
                Object.keys(curBoard.environs).sort(compareOrdinal))
                .filter((eid) => {
                  if (attemptedSet.has(eid)) return false;
                  const env = curBoard.environs[eid]!;
                  return env.hasInsurgentCamp && getOnMapUnitsInEnviron(curBoard, eid, "hegemony").length > 0;
                });
              if (sweepableCampEnvIds.length > 0) {
                const prompted = makePrompt(curState, "hegemony", "camp.sweep", {
                  eligibleEnvironIds: sweepableCampEnvIds,
                });
                const allocated = makePhasePromptFrame(prompted.state);
                return {
                  state: allocated.state,
                  step: {
                    kind: "await",
                    frame: allocated.frame,
                    decision: { mode: "single", prompt: prompted.prompt },
                  },
                };
              }
            }

            // 3. R-P2-6: Per-Environ Mission Loop (chooseEnviron -> C1 assign for that Environ only)
            return promptNextMissionEnvironOrAssign(curState);
          };

          const launchNextMissionEnviron = (
            curState: GameState,
            chosenEnvId?: EnvironId,
          ): ReturnType<PhaseDriver["advance"]> | null => {
            const activeEnvs = findAllActiveMissionEnvirons(curState, activeRole);
            if (activeEnvs.length === 0) return null;
            if (chosenEnvId === undefined && activeEnvs.length >= 2) {
              const prompted = makePrompt(curState, activeRole, "missions.chooseEnviron", {
                role: activeRole,
                eligibleEnvironIds: activeEnvs.map((e) => e.environId),
              });
              const allocated = makePhasePromptFrame(prompted.state);
              return {
                state: allocated.state,
                step: {
                  kind: "await",
                  frame: allocated.frame,
                  decision: { mode: "single", prompt: prompted.prompt },
                },
              };
            }
            const target =
              chosenEnvId !== undefined
                ? (activeEnvs.find((e) => e.environId === chosenEnvId) ?? activeEnvs[0]!)
                : activeEnvs[0]!;
            const b2 = requireBoard(curState);
            const { frameId, allocators } = allocateFrameId(b2, "mission_env");
            const envDef = findEnvironDef(services.context.campaign, target.environId);
            const group = b2.province ? b2.missionGroups[target.groupIds[0]!] as
              (MissionGroupState & { sovereignIds?: readonly string[] }) | undefined : undefined;
            const missionEnvFrame: MissionEnvironFrame = {
              ...(group?.location && { location: group.location }),
              ...(group?.missionDefId && { missionDefId: group.missionDefId }),
              ...(group?.sovereignIds && { sovereignIds: group.sovereignIds }),
              kind: "mission_environ",
              frameId,
              phasingRole: activeRole,
              environId: target.environId,
              remainingGroupIds: target.groupIds,
              drawLimit: group?.location?.kind === "orbit" ? 0 : envDef?.size ?? 1,
              drawCount: 0,
              stopReason: null,
              bonusEligible: true,
              seenEventIds: [],
              resolvedConflictGroups: [],
            };
            return {
              state: { ...curState, board: { ...b2, allocators } },
              step: { kind: "continue", frame: missionEnvFrame },
            };
          };

          // R2-P1-8: Run stabilization after EVERY mission_environ frame!
          if (input?.kind === "child_complete" && input.result.kind === "mission_environ") {
            const stabBuilt = buildLiveStabilizationFrame(state, services.context);
            return {
              state: stabBuilt.state,
              step: { kind: "continue", frame: stabBuilt.frame },
            };
          }

          if (input?.kind === "child_complete" && input.result.kind === "stabilization") {
            const nextActiveGroupStep = launchNextMissionEnviron(state);
            if (nextActiveGroupStep !== null) return nextActiveGroupStep;
            const nextEnvAssignStep = promptNextMissionEnvironOrAssign(state);
            if (nextEnvAssignStep !== null) return nextEnvAssignStep;
            state = finishMissionPhase(state);
            input = undefined;
            continue;
          }

          if (input?.kind === "action" && input.action.kind === "missions.rearrange") {
            const posMap =
              (input.action.payload["possessionAssignments"] as
                | Readonly<Record<PossessionId, OperativeId>>
                | undefined) ?? {};
            const trMap =
              (input.action.payload["transportAssignments"] as
                | Readonly<Record<TransportId, OperativeId>>
                | undefined) ?? {};
            let nextState = state;
            if (Object.keys(posMap).length > 0 || Object.keys(trMap).length > 0) {
              const rearranged = rearrangePossessionsAndTransports(
                state,
                activeRole,
                posMap,
                trMap,
                services.context,
              );
              if (rearranged.ok) {
                nextState = rearranged.state;
              }
            }
            const nextPrompt = promptCampSweepOrAssignOrFinish(nextState, true, false);
            if (nextPrompt !== null) return nextPrompt;
            state = finishMissionPhase(nextState);
            input = undefined;
            continue;
          }

          if (input?.kind === "action" && input.action.kind === "camp.sweep") {
            if (board.province && (activeRole !== "insurgent" || input.role !== "hegemony"))
              return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
            let nextState = state;
            const payload = input.action.payload;
            const sweepEnvId = payload["environId"] as EnvironId | undefined;
            const isExplicitOrEmptyPass = payload["pass"] === true || sweepEnvId === undefined;
            if (!isExplicitOrEmptyPass) {
              const revealedUnitIds = (payload["revealedUnitIds"] as readonly UnitId[] | undefined) ?? [];
              if (revealedUnitIds.length > 0) {
                nextState = resolveCampSweep(nextState, sweepEnvId, revealedUnitIds, services.context).state;
              }
              const b2 = requireBoard(nextState);
              const prevAttempted = b2.attemptedCampSweepEnvironIds ?? [];
              if (!prevAttempted.includes(sweepEnvId)) {
                nextState = {
                  ...nextState,
                  board: {
                    ...b2,
                    attemptedCampSweepEnvironIds: [...prevAttempted, sweepEnvId],
                  },
                };
              }
            }
            // FS2-P2-B: Allow sweeping additional camps across remaining unattempted Environs until Hegemony passes or none remain
            const nextPrompt = promptCampSweepOrAssignOrFinish(
              nextState,
              true,
              isExplicitOrEmptyPass,
            );
            if (nextPrompt !== null) return nextPrompt;
            state = finishMissionPhase(nextState);
            input = undefined;
            continue;
          }

          if (input?.kind === "action" && input.action.kind === "missions.chooseEnviron") {
            if (input.action.payload["pass"] === true) {
              state = finishMissionPhase(state);
              input = undefined;
              continue;
            }
            const chosenEnvId = input.action.payload["environId"] as EnvironId | undefined;
            // If groups already exist for chosenEnvId (e.g. pre-populated test), launch them; otherwise C1 assign for chosenEnvId only!
            const activeEnvs = findAllActiveMissionEnvirons(state, activeRole);
            if (chosenEnvId !== undefined && activeEnvs.some((e) => e.environId === chosenEnvId)) {
              const nextStep = launchNextMissionEnviron(state, chosenEnvId);
              if (nextStep !== null) return nextStep;
            }
            const nextAssign = promptNextMissionEnvironOrAssign(state, chosenEnvId);
            if (nextAssign !== null) return nextAssign;
            state = finishMissionPhase(state);
            input = undefined;
            continue;
          }

          if (input?.kind === "action" && input.action.kind === "missions.assign") {
            const payload = input.action.payload;
            const extBoard = board as ExtendedBoardState;
            const selectedEnvId = extBoard.selectedMissionEnvironId ?? undefined;
            const normalized = board.province && payload["pass"] !== true ?
              normalizeMissionAssignDeclarations(payload, services.context.campaign.possessions.possessions, id => {
                const pos = board.possessions[id];
                return pos?.zone === "owned" ? pos.ownerOperativeId : null;
              }) : payload["assignments"];
            if (board.province && normalized === null) return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
            const assignedSovereigns = new Set((board.province ? Object.values(board.missionGroups) : []).flatMap(g =>
              g.aborted ? [] : (g as MissionGroupState & { sovereignIds?: readonly string[] }).sovereignIds ?? []));
            const rawAssignments = normalized as
              | readonly {
                  readonly environId: EnvironId;
                  readonly missionCode: MissionCode;
                  readonly memberIds?: readonly OperativeId[];
                  readonly isCamp?: boolean;
                  readonly targetOperativeId?: OperativeId | null;
                  readonly declaredPossessionIds?: readonly PossessionId[];
                  readonly sovereignIds?: readonly string[];
                  readonly location?: { kind: "orbit"; planetId: string };
                }[]
              | undefined;

            let workingState = state;
            const nextGroups: Record<EntityId, MissionGroupState> = { ...board.missionGroups };
            let nextEntitySeq = board.allocators.nextEntitySeq;
            let nextGroupCreationOrdinal =
              board.province !== undefined ? allocateCreationOrdinal(board) : 0;

            const validMissionCodes = new Set(
              services.context.campaign.missions
                .filter((m) => m.role === activeRole)
                .map((m) => m.code),
            );
            const assignedOpIds = new Set<OperativeId>();
            const usedCodePerEnv = new Set<string>();
            const usedCampPerEnv = new Set<EnvironId>();
            let attemptedCount = 0;
            let rejectedCount = 0;
            let createdCount = 0;
            const createdEnvIds = new Set<EnvironId>();
            const rejectedCodes = new Set<MissionCode>();

            if (Array.isArray(rawAssignments)) {
              // TB-P2-2 Pass 1: Validate structural validity & pre-collect co-assigned codes per environ
              // so [R, D] and [D, R] evaluate identically and the batch commits atomically.
              interface PreparedAssignment {
                readonly environId: EnvironId;
                readonly missionCode: MissionCode;
                readonly validMembers: readonly OperativeId[];
                readonly isCamp: boolean;
                readonly validDeclaredPoss: readonly PossessionId[];
                readonly sovereignIds?: readonly string[];
                readonly location?: { kind: "orbit"; planetId: string };
                readonly targetOpId: OperativeId | null;
              }
              const prepared: PreparedAssignment[] = [];
              const coCodesByEnv = new Map<EnvironId, MissionCode[]>();

              for (const raw of rawAssignments) {
                const orbit = board.province ? raw.location : undefined;
                const asgn = orbit ? { ...raw, environId: orbit.planetId } : raw;
                attemptedCount += 1;
                if (board.province) {
                  const sovereigns = (board as ProvinceBoard).province.sovereigns;
                  const ids = asgn.sovereignIds ?? [];
                  if (["H", "Q"].includes(asgn.missionCode) || (orbit && (orbit.kind !== "orbit" ||
                      asgn.missionCode !== "J" || asgn.isCamp || ids.length ||
                      (selectedEnvId && board.environs[selectedEnvId]?.planetId !== orbit.planetId))) ||
                      !Array.isArray(ids) || new Set(ids).size !== ids.length || ids.some(id => {
                        const s = sovereigns?.[id];
                        return typeof id !== "string" || asgn.isCamp || assignedSovereigns.has(id) ||
                          s?.status !== "summoned" || s.controller !== activeRole ||
                          s.assassinated || s.capturedOrRemoved || s.currentMilitaryUnitId ||
                          s.location?.kind !== "environ" || s.location.environId !== asgn.environId ||
                          s.homeEnvironId !== asgn.environId;
                      })) return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
                  for (const id of ids) assignedSovereigns.add(id);
                }
                if (!orbit && selectedEnvId !== undefined && asgn.environId !== selectedEnvId) {
                  rejectedCount += 1;
                  if (validMissionCodes.has(asgn.missionCode)) rejectedCodes.add(asgn.missionCode);
                  continue;
                }
                if (!validMissionCodes.has(asgn.missionCode)) {
                  rejectedCount += 1;
                  continue;
                }
                const envCodeKey = `${asgn.environId}:${asgn.missionCode}`;
                // R2-P1-7: Enforce one-code-per-environ limit!
                if (usedCodePerEnv.has(envCodeKey) && (!orbit ||
                    services.context.ruleset.config.corrections.enforceSingleOrbitalRescuePerOrbit)) {
                  rejectedCount += 1;
                  rejectedCodes.add(asgn.missionCode);
                  continue;
                }

                const isCamp = asgn.isCamp === true;
                let validMembers: readonly OperativeId[] = [];
                if (isCamp) {
                  if (activeRole !== "insurgent" || usedCampPerEnv.has(asgn.environId)) {
                    rejectedCount += 1;
                    rejectedCodes.add(asgn.missionCode);
                    continue;
                  }
                } else {
                  validMembers = (asgn.memberIds ?? []).filter((id: OperativeId) => {
                    if (assignedOpIds.has(id)) return false;
                    const op = board.operatives[id];
                    return (
                      op !== undefined &&
                      op.role === activeRole &&
                      op.lane === "mission_stack" &&
                      (orbit ? op.planetId === orbit.planetId && !op.environId : op.environId === asgn.environId) &&
                      !op.disabledThisPhase
                    );
                  });
                  if (validMembers.length === 0 || (board.province && validMembers.length !== asgn.memberIds?.length)) {
                    rejectedCount += 1;
                    rejectedCodes.add(asgn.missionCode);
                    continue;
                  }
                }

                // Filter declaredPossessionIds / declaredItemIds to unique owned possessions of group members
                const memberSet = new Set(validMembers);
                const rawAsgnItems =
                  (asgn as { readonly declaredItemIds?: readonly PossessionId[] }).declaredItemIds ??
                  asgn.declaredPossessionIds ??
                  (payload["declaredItemIds"] as readonly PossessionId[] | undefined) ??
                  [];
                const validDeclaredPoss = isCamp
                  ? []
                  : [...new Set<PossessionId>(rawAsgnItems)].filter((pid: PossessionId) => {
                      const pos = board.possessions[pid];
                      return (
                        pos !== undefined &&
                        pos.zone === "owned" &&
                        pos.ownerOperativeId !== null &&
                        memberSet.has(pos.ownerOperativeId)
                      );
                    });

                // Validate targetOperativeId for Assassination (A)
                let targetOpId: OperativeId | null = asgn.targetOperativeId ?? null;
                if (asgn.missionCode === "A") {
                  const enemyRole = opponentOf(activeRole);
                  const detectedEnemies = (board.province ? Object.values(board.operatives)
                    .filter(o => o.environId === asgn.environId && o.role === enemyRole)
                    .sort((a, b) => (a.creationOrdinal ?? 0) - (b.creationOrdinal ?? 0)) :
                    getOperativesInEnviron(board, asgn.environId, enemyRole)).filter(
                    (o) =>
                      (o.lane === "military_stack" || (o.lane === "mission_stack" && o.detected)),
                  );
                  if (targetOpId !== null) {
                    if (!detectedEnemies.some((e) => e.id === targetOpId)) {
                      rejectedCount += 1;
                      rejectedCodes.add(asgn.missionCode);
                      continue;
                    }
                  } else if (detectedEnemies.length > 0) {
                    targetOpId = detectedEnemies[0]!.id;
                  } else {
                    rejectedCount += 1;
                    rejectedCodes.add(asgn.missionCode);
                    continue;
                  }
                }

                for (const id of validMembers) assignedOpIds.add(id);
                usedCodePerEnv.add(envCodeKey);
                if (isCamp) usedCampPerEnv.add(asgn.environId);
                prepared.push({
                  ...(board.province && asgn.sovereignIds?.length && { sovereignIds: asgn.sovereignIds }),
                  ...(orbit && { location: orbit }),
                  environId: asgn.environId,
                  missionCode: asgn.missionCode,
                  validMembers,
                  isCamp,
                  validDeclaredPoss,
                  targetOpId,
                });
                const list = coCodesByEnv.get(asgn.environId) ?? [];
                list.push(asgn.missionCode);
                coCodesByEnv.set(asgn.environId, list);
              }

              // TB-P2-2 Pass 2: Check prerequisites against ALL co-assigned codes in the environ.
              const approved: PreparedAssignment[] = [];
              for (const item of prepared) {
                const coCodes = (coCodesByEnv.get(item.environId) ?? []).filter(
                  (c) => c !== item.missionCode,
                );
                const profile = buildMissionProfile(
                  workingState,
                  {
                    environId: item.environId,
                    ...(board.province && { location: item.location, freeze: true }),
                    missionCode: item.missionCode,
                    role: activeRole,
                    memberIds: item.validMembers,
                    isCamp: item.isCamp,
                    declaredItemIds: item.validDeclaredPoss,
                    coAssignedCodesInEnviron: coCodes,
                  },
                  services.context,
                );
                if (!profile.eligible || (board.province && item.validDeclaredPoss.length !== (profile.selectedModes?.length ?? 0))) {
                  rejectedCount += 1;
                  rejectedCodes.add(item.missionCode);
                  continue;
                }
                approved.push(item);
              }

              // Commit ONLY if every submitted assignment passed validation & prerequisites.
              // F9: Canonically sort approved assignments by (environId, missionCode, isCamp)
              // before allocating generated mission-group IDs so submission order cannot alter RNG.
              if (rejectedCount === 0) {
                if (board.province !== undefined) {
                  const envManifestIndex = buildManifestEnvironIndex(services.context);
                  approved.sort(
                    (a, b) =>
                      (envManifestIndex.get(a.environId) ?? Number.MAX_SAFE_INTEGER) -
                        (envManifestIndex.get(b.environId) ?? Number.MAX_SAFE_INTEGER) ||
                      compareOrdinal(a.missionCode, b.missionCode) ||
                      Number(a.isCamp) - Number(b.isCamp),
                  );
                } else {
                  approved.sort(
                    (a, b) =>
                      compareOrdinal(a.environId, b.environId) ||
                      compareOrdinal(a.missionCode, b.missionCode) ||
                      Number(a.isCamp) - Number(b.isCamp),
                  );
                }
                for (const item of approved) {
                  if (board.province !== undefined && nextEntitySeq > MAX_PUBLIC_ENTITY_SEQ) {
                    throw new RangeError(
                      `Public entity sequence overflow for Province: ${String(nextEntitySeq)} exceeds MAX_PUBLIC_ENTITY_SEQ (${MAX_PUBLIC_ENTITY_SEQ}).`,
                    );
                  }
                  const gid = `grp_${activeRole}_${nextEntitySeq}`;
                  if (Object.hasOwn(nextGroups, gid)) {
                    throw new Error(`Mission group ID collision detected for "${gid}".`);
                  }
                  nextEntitySeq = checkedIncrementSafeInt(nextEntitySeq, "nextEntitySeq");
                  const missionDef = board.province && services.context.campaign.missions.find(m =>
                    m.role === activeRole && m.code === item.missionCode && m.availableTiers.includes("province") &&
                    (m.locationScope ?? "environ") === (item.location ? "orbit_prisoner" : "environ"));
                  const provinceGroupFields =
                    board.province !== undefined
                      ? { creationOrdinal: nextGroupCreationOrdinal,
                          ...(item.location && { location: item.location }),
                          ...(item.sovereignIds && { sovereignIds: item.sovereignIds }),
                          ...(missionDef && { missionDefId: missionDef.id }) }
                      : undefined;
                  if (board.province !== undefined) {
                    nextGroupCreationOrdinal += 1;
                  }
                  nextGroups[gid] = {
                    id: gid,
                    role: activeRole,
                    environId: item.environId,
                    missionCode: item.missionCode,
                    memberIds: item.validMembers,
                    targetOperativeId: item.targetOpId,
                    isCamp: item.isCamp,
                    declaredPossessionIds: item.validDeclaredPoss,
                    accumulatedLetters: 0,
                    banked: false,
                    aborted: false,
                    completed: false,
                    searchedThisPhase: false,
                    ...provinceGroupFields,
                  };
                  if (board.province) for (const id of [...item.validMembers, ...item.sovereignIds ?? []])
                    workingState = markParticipantActed(workingState, id);
                  createdCount += 1;
                  createdEnvIds.add(item.environId);
                }
              }
            } else if (payload["pass"] !== true) {
              const targetEnvId =
                (payload["environId"] as EnvironId | undefined) ?? selectedEnvId;
              const requestedCode = payload["missionCode"] as MissionCode | undefined;
              const explicitSingleAttempt =
                payload["environId"] !== undefined ||
                requestedCode !== undefined ||
                payload["isCamp"] === true ||
                Array.isArray(payload["memberIds"]);
              if (explicitSingleAttempt) {
                attemptedCount += 1;
                if (
                  targetEnvId === undefined ||
                  board.environs[targetEnvId] === undefined ||
                  (selectedEnvId !== undefined && targetEnvId !== selectedEnvId)
                ) {
                  rejectedCount += 1;
                } else {
                  const envOps = getOperativesInEnviron(board, targetEnvId, activeRole, "mission_stack").filter(
                    (o) => !o.disabledThisPhase,
                  );
                  const isCamp = payload["isCamp"] === true;
                  const code =
                    requestedCode !== undefined && validMissionCodes.has(requestedCode)
                      ? requestedCode
                      : requestedCode === undefined
                        ? selectDefaultMissionCode(state, services.context, targetEnvId, activeRole)
                        : null;
                  const requestedMembers = payload["memberIds"] as readonly OperativeId[] | undefined;
                  const memberIds: readonly OperativeId[] = isCamp
                    ? []
                    : Array.isArray(requestedMembers) && requestedMembers.length > 0
                      ? [...new Set<OperativeId>(requestedMembers)].filter((id) =>
                          envOps.some((o) => o.id === id),
                        )
                      : envOps.map((o) => o.id);
                  const memberSet = new Set(memberIds);
                  // RC2-P2-7 & RC3-P1-1: Harmonize declaredItemIds / declaredPossessionIds & filter to group members
                  const rawFallbackItems =
                    (payload["declaredItemIds"] as readonly PossessionId[] | undefined) ??
                    (payload["declaredPossessionIds"] as readonly PossessionId[] | undefined) ??
                    [];
                  const declaredPoss = isCamp
                    ? []
                    : [...new Set<PossessionId>(rawFallbackItems)].filter((pid) => {
                        const pos = board.possessions[pid];
                        return (
                          pos !== undefined &&
                          pos.zone === "owned" &&
                          pos.ownerOperativeId !== null &&
                          memberSet.has(pos.ownerOperativeId)
                        );
                      });
                  // RC2-P2-7: Validate Assassination targetOperativeId in fallback path (reject remote targets!)
                  let targetOpId = (payload["targetOperativeId"] as OperativeId | null | undefined) ?? null;
                  let targetValid = code !== null;
                  if (code === "A") {
                    const enemyRole = opponentOf(activeRole);
                    const detectedEnemies = getOperativesInEnviron(board, targetEnvId, enemyRole).filter(
                      (o) => o.lane === "military_stack" || (o.lane === "mission_stack" && o.detected),
                    );
                    if (targetOpId !== null) {
                      if (!detectedEnemies.some((e) => e.id === targetOpId)) {
                        targetValid = false;
                      }
                    } else if (detectedEnemies.length > 0) {
                      targetOpId = detectedEnemies[0]!.id;
                    } else {
                      targetValid = false;
                    }
                  }

                  if (targetValid && code !== null && (isCamp || memberIds.length > 0)) {
                    const profile = buildMissionProfile(
                      state,
                      {
                        environId: targetEnvId,
                        missionCode: code,
                        role: activeRole,
                        memberIds,
                        isCamp,
                        declaredItemIds: declaredPoss,
                      },
                      services.context,
                    );
                    if (profile.eligible) {
                      if (board.province !== undefined && nextEntitySeq > MAX_PUBLIC_ENTITY_SEQ) {
                        throw new RangeError(
                          `Public entity sequence overflow for Province: ${String(nextEntitySeq)} exceeds MAX_PUBLIC_ENTITY_SEQ (${MAX_PUBLIC_ENTITY_SEQ}).`,
                        );
                      }
                      const gid = `grp_${activeRole}_${nextEntitySeq}`;
                      if (Object.hasOwn(nextGroups, gid)) {
                        throw new Error(`Mission group ID collision detected for "${gid}".`);
                      }
                      nextEntitySeq = checkedIncrementSafeInt(nextEntitySeq, "nextEntitySeq");
                      const provinceGroupFields =
                        board.province !== undefined
                          ? { creationOrdinal: nextGroupCreationOrdinal }
                          : undefined;
                      if (board.province !== undefined) {
                        nextGroupCreationOrdinal += 1;
                      }
                      nextGroups[gid] = {
                        id: gid,
                        role: activeRole,
                        environId: targetEnvId,
                        missionCode: code,
                        memberIds,
                        targetOperativeId: targetOpId,
                        isCamp,
                        declaredPossessionIds: declaredPoss,
                        accumulatedLetters: 0,
                        banked: false,
                        aborted: false,
                        completed: false,
                        searchedThisPhase: false,
                        ...provinceGroupFields,
                      };
                      createdCount += 1;
                      createdEnvIds.add(targetEnvId);
                    } else {
                      rejectedCount += 1;
                      rejectedCodes.add(code);
                    }
                  } else {
                    rejectedCount += 1;
                    if (code !== null) rejectedCodes.add(code);
                  }
                }
              }
            }

            // R-P2-3 / TB-P1-2 / TB-P2-2: Atomic rejection with bounded non-looping re-prompt guard.
            // Never silently drop invalid/ineligible assignments, and never re-issue an identical prompt forever.
            if (attemptedCount > 0 && rejectedCount > 0) {
              const retryEnvId = selectedEnvId ?? findEligibleMissionEnvirons(state)[0];
              if (retryEnvId !== undefined) {
                const prevRejectedMap = extBoard.rejectedMissionCodesByEnviron ?? {};
                const prevForEnv = new Set<MissionCode>(prevRejectedMap[retryEnvId] ?? []);
                for (const c of rejectedCodes) prevForEnv.add(c);
                const nextRetryCount = (extBoard.missionAssignRetryCount ?? 0) + 1;
                const retryState: GameState = {
                  ...state,
                  board: {
                    ...board,
                    rejectedMissionCodesByEnviron: {
                      ...prevRejectedMap,
                      [retryEnvId]: [...prevForEnv].sort(compareOrdinal),
                    },
                    missionAssignRetryCount: nextRetryCount,
                  } as ExtendedBoardState,
                };
                if (nextRetryCount < 4) {
                  return promptAssignForEnviron(retryState, retryEnvId);
                }
                // Guard tripped after repeated identical rejections -> advance past this environ cleanly.
              }
            }

            const prevCompleted = extBoard.completedMissionEnvironIds ?? [];
            const nextCompletedSet = new Set<EnvironId>(prevCompleted);
            if (selectedEnvId !== undefined) {
              nextCompletedSet.add(selectedEnvId);
            }
            for (const eid of createdEnvIds) {
              nextCompletedSet.add(eid);
            }
            const nextCompleted = [...nextCompletedSet].sort(compareOrdinal);
            const {
              rejectedMissionCodesByEnviron: _prevRejCodes,
              missionAssignRetryCount: _prevRetries,
              ...boardWithoutRetryState
            } = (board.province ? requireBoard(workingState) : board) as ExtendedBoardState;
            const nextRejectedMap =
              selectedEnvId !== undefined && _prevRejCodes !== undefined
                ? Object.fromEntries(
                    Object.entries(_prevRejCodes).filter(([eid]) => eid !== selectedEnvId),
                  )
                : undefined;

            const updatedState: GameState = {
              ...state,
              board: {
                ...boardWithoutRetryState,
                missionGroups: nextGroups,
                allocators: { ...board.allocators, nextEntitySeq },
                completedMissionEnvironIds: nextCompleted,
                selectedMissionEnvironId: null,
                ...(nextRejectedMap !== undefined && Object.keys(nextRejectedMap).length > 0
                  ? { rejectedMissionCodesByEnviron: nextRejectedMap }
                  : {}),
              } as ExtendedBoardState,
            };
            const launchEnvId = selectedEnvId ?? [...createdEnvIds].sort(compareOrdinal)[0];
            if (createdCount > 0) {
              const nextStep = launchNextMissionEnviron(updatedState, launchEnvId);
              if (nextStep !== null) return nextStep;
            }

            // Skipped/passed assigning in this Environ -> advance to next eligible Environ in per-Environ loop!
            if (selectedEnvId !== undefined) {
              const nextEnvStep = promptNextMissionEnvironOrAssign(updatedState);
              if (nextEnvStep !== null) return nextEnvStep;
            }

            state = finishMissionPhase(updatedState);
            input = undefined;
            continue;
          }

          // Entering mission phase: rearrange -> camp.sweep -> per-Environ loop (chooseEnviron -> assign)
          const entryPrompt = promptCampSweepOrAssignOrFinish(state, false, false);
          if (entryPrompt !== null) return entryPrompt;

          state = finishMissionPhase(state);
          input = undefined;
          continue;
        }

        // --- TURN END HEAL (R2-P1-9: wire turn.replaceTransport for Hegemony elite officers) ---
        if (
          board.activeTurnPhase === "turn_end_heal" ||
          (board.province !== undefined && board.activeTurnPhase === "end_of_player_turn")
        ) {
          let nextState = state;
          if (input?.kind === "action" && input.action.kind === "turn.replaceTransport") {
            const chosenOpId = (input.action.payload["operativeId"] as OperativeId | null | undefined) ?? null;
            if (chosenOpId !== null) {
              nextState = grantReplacementStandardTransport(nextState, chosenOpId, services.context).state;
            }
          } else {
            nextState = applyNaturalHealing(state, activeRole);
            if (activeRole === "hegemony") {
              const bHealed = requireBoard(nextState);
              const eligibleOfficers = findEligibleEliteOfficerTransportRecipients(
                nextState,
                services.context,
              ).filter((o) => !isPendingOffMapOperative(bHealed, o.id));
              const hasReusableDeckShip = Object.values(bHealed.transports).some((t) => {
                if (t.role !== "hegemony" || t.zone !== "deck") return false;
                return findTransportDef(services.context.campaign, t.id)?.reusableReplacementPool === true;
              });
              if (eligibleOfficers.length > 0 && hasReusableDeckShip) {
                const prompted = makePrompt(nextState, "hegemony", "turn.replaceTransport", {
                  eligibleOperativeIds: eligibleOfficers.map((o) => o.id),
                });
                const allocated = makePhasePromptFrame(prompted.state);
                return {
                  state: allocated.state,
                  step: {
                    kind: "await",
                    frame: allocated.frame,
                    decision: { mode: "single", prompt: prompted.prompt },
                  },
                };
              }
            }
          }

          const instantOutcome = board.province ? null : evaluateInstantVictory(nextState, services.context, "active_turn");
          if (instantOutcome !== null) {
            const b2 = requireBoard(nextState);
            nextState = {
              ...nextState,
              phase: "game_over",
              frameStack: [],
              activeDecisionWindow: null,
              board: { ...b2, activeTurnPhase: "game_over", outcome: instantOutcome },
            };
            return { state: nextState, step: { kind: "terminal", outcome: instantOutcome } };
          }

          nextState = resetRoleEndOfTurnFlags(nextState, activeRole);
          // RC2-P2-4: Expire phase-scoped modifiers at turn end too
          nextState = expireModifiersForPhase(nextState, ["phase", "until_next_same_segment"], {
            ruleContext: services.context,
            actorRole: activeRole,
          }).state;
          const b2 = requireBoard(nextState);
          if (activeRole === "insurgent") {
            state = {
              ...nextState,
              phase: "turn_start_heal",
              activeTurnRole: "hegemony",
              board: { ...b2, activeTurnPhase: "turn_start_heal" },
            };
          } else {
            state = {
              ...nextState,
              phase: "interphase",
              board: { ...b2, activeTurnPhase: "interphase" },
            };
          }
          input = undefined;
          continue;
        }

        // --- INTERPHASE ---
        if (board.activeTurnPhase === "interphase") {
          const res = runInterphase(state, services.context);
          if (res.outcome !== null) {
            return {
              state: res.state,
              step: { kind: "terminal", outcome: res.outcome },
            };
          }
          state = res.state;
          input = undefined;
          continue;
        }

        return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
      }

      return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
    },
  };
}

function makePhasePromptFrame(state: GameState): {
  readonly state: GameState;
  readonly frame: StabilizationFrame;
} {
  const board = requireBoard(state);
  const { frameId, allocators } = allocateFrameId(board, "phase_prompt");
  return {
    state: { ...state, board: { ...board, allocators } },
    frame: {
      kind: "stabilization",
      frameId,
      pendingCustodyIds: [],
      pendingTransportReassignments: [],
      pendingStackOverflowEnvironIds: [],
      controlFixpointPending: false,
      instantVictoryCheckPending: false,
    },
  };
}

/**
 * R2-P1-8: Derives pendingCustodyIds, pendingTransportReassignments, and pendingStackOverflowEnvironIds
 * from live board state so stabilization reconciles custody, transports, stacking, Note 3, and victory.
 */
function buildLiveStabilizationFrame(
  state: GameState,
  context: RuleContext,
): { readonly state: GameState; readonly frame: StabilizationFrame } {
  const board = requireBoard(state);
  const { frameId, allocators } = allocateFrameId(board, "stab");

  const pendingCustodyIds: OperativeId[] = [];
  const checkProvinceCustody =
    board.province !== undefined &&
    (activationPhaseOf(board.activeTurnPhase) !== "none" ||
      board.activeTurnPhase === "end_of_player_turn" ||
      board.activeTurnPhase === "control_checkpoint_recheck" ||
      board.activeTurnPhase === "control_checkpoint_cleanup");
  for (const op of Object.values(board.operatives).sort((a, b) => compareOrdinal(a.id, b.id))) {
    if (op.lane !== "prisoner") continue;
    if (board.province !== undefined) {
      if (!checkProvinceCustody || isPendingOffMapOperative(board, op.id) || !hasProvinceGuardableLocation(op)) {
        continue;
      }
      const captorRole = opponentOf(op.role);
      if (!hasValidProvinceGuard(board, op, captorRole)) {
        pendingCustodyIds.push(op.id);
      }
      continue;
    }
    if (op.environId === null) continue;
    const captorRole = opponentOf(op.role);
    const guardId = op.guardedById;
    let guardValid = false;
    if (guardId !== null) {
      const gOp = board.operatives[guardId];
      const gUnit = board.units[guardId];
      guardValid =
        (gOp !== undefined &&
          gOp.role === captorRole &&
          gOp.environId === op.environId &&
          (gOp.lane === "mission_stack" || gOp.lane === "military_stack")) ||
        (gUnit !== undefined &&
          gUnit.role === captorRole &&
          gUnit.status === "on_map" &&
          gUnit.environId === op.environId);
    }
    if (!guardValid) {
      pendingCustodyIds.push(op.id);
    }
  }

  const pendingTransportReassignments: TransportId[] = [];
  for (const tr of Object.values(board.transports).sort((a, b) => compareOrdinal(a.id, b.id))) {
    if (tr.zone !== "on_map" || tr.environId === null) continue;
    if (isPendingOffMapTransport(board, tr.id)) continue;
    const tDef = findTransportDef(context.campaign, tr.id);
    if (tDef?.exclusivePilotId !== undefined) {
      const pilot = board.operatives[tDef.exclusivePilotId];
      const stackedWithPilot =
        pilot !== undefined &&
        pilot.environId === tr.environId &&
        (pilot.lane === "mission_stack" || pilot.lane === "military_stack");
      if (!stackedWithPilot) {
        pendingTransportReassignments.push(tr.id);
        continue;
      }
    }
    const owner = tr.ownerOperativeId !== null ? board.operatives[tr.ownerOperativeId] : undefined;
    const ownerValid =
      owner !== undefined &&
      owner.environId === tr.environId &&
      (owner.lane === "mission_stack" || owner.lane === "military_stack");
    if (!ownerValid) {
      const hasFriendlyOps = getOperativesInEnviron(board, tr.environId, tr.role).some(
        (o) =>
          (o.lane === "mission_stack" || o.lane === "military_stack") &&
          o.transportId === null,
      );
      const hasFriendlyUnits = getOnMapUnitsInEnviron(board, tr.environId, tr.role).length > 0;
      if (hasFriendlyOps || !hasFriendlyUnits) {
        pendingTransportReassignments.push(tr.id);
      }
    }
  }

  const overflowEnvs = findOverflowEnvirons(state, context);
  return {
    state: { ...state, board: { ...board, allocators } },
    frame: {
      kind: "stabilization",
      frameId,
      pendingCustodyIds,
      pendingTransportReassignments,
      pendingStackOverflowEnvironIds: overflowEnvs,
      controlFixpointPending: true,
      instantVictoryCheckPending: true,
    },
  };
}

export const starSystemPhaseDriver: PhaseDriver = createStarSystemPhaseDriver();
