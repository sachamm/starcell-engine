import type { GameOutcome, ResolutionFrame, Tier2FrameKind } from "../../core/frames.js";
import { computeActualController } from "../../core/projection/board.js";
import { resolveEffectiveUnitTemplate } from "../../core/unit-resolve.js";
import type { GameState, OperativeState } from "../../core/state.js";
import type { FrameHandler, FrameStepInput, HandlerServices, PhaseDriver, RuleContext } from "../contracts.js";
import { expireModifiersForPhase } from "../effects/interpreter.js";
import { evaluateCondition } from "../effects/conditions.js";
import { allocateId } from "../effects/helpers.js";
import { createDominoTrigger, enqueueDominoTrigger } from "./domino.js";
import { provinceRepairOptions, type MaintenanceBoard } from "./sovereigns-and-repair.js";
import { decrementHqCooldown, latchProvinceCourierInterruption, resolveProvinceHqOrigin, resolveProvinceHqRecheck } from "../hq/relocatable.js";
import { buildMissionProfile } from "../missions/profiles.js";
import { isInsurgentCampUsable } from "../missions/camp-sweep.js";
import { applyPrisonerReassignment, placeWithheldRebellionUnits } from "../movement/begin-movement.js";
import { computeEligibleReactionDestinations } from "../movement/reaction.js";
import { applyStartOfTurnActiveHealing } from "../operatives/healing.js";
import { starSystemPhaseDriver } from "../phases.js";
import { provinceSpaceGuardIds } from "../politics/stabilization.js";
import { allocateFrameId, appendDomainEvent, evaluatePlanetControl, expireRevealGrants, findEnvironDef,
  getOnMapUnitsInEnviron, getOperativesInEnviron, makePrompt, opponentOf } from "../politics/state-helpers.js";
import { activatePossessionMode, canActivatePossessionMode, resetPossessionPhaseCounters } from "../possessions/activation.js";
import { expireProvinceTreasury, recordProvinceEntryDeparture } from "./economy.js";
import { advanceProvincePhase, resolveEndOfInsurgentPlayerTurn } from "./fsm.js";
import type { ProvinceBoard } from "./types.js";
import { evaluateProvinceVictory } from "../victory.js";
import { evaluateVictoryConditionAst, scoreVictoryConditionAst, scoreVictoryConditionAstContributions, type VictorySnapshot } from "./victory.js";

type Result = ReturnType<PhaseDriver["advance"]>;

export function provinceVictoryData(state: GameState, context: RuleContext) {
  const board = state.board;
  const scenario = context.campaign.scenarios.find(s => s.id === state.scenarioId);
  const ast = scenario?.victoryConditionAst;
  if (!board?.province || !scenario || !ast) return null;
  const { province } = board;
  const operatives = Object.values(board.operatives);
  const captured = { insurgent: 0, hegemony: 0 };
  for (const op of operatives) if (op.lane === "prisoner") captured[op.role]++;
  const galaxy = context.campaign.galaxy;
  const classes = new Map(context.campaign.units.map(t => [t.id, resolveEffectiveUnitTemplate(t, "province").unitClass]));
  const snapshot: VictorySnapshot = {
    clock: province.clock, operatives,
    units: Object.values(board.units).map(u => {
      const unitClass = classes.get(u.templateId);
      return unitClass ? { ...u, unitClass } : u;
    }),
    planets: Object.values(board.planets).map(p => {
      const def = galaxy.systems.flatMap(s => s.planets).find(x => x.id === p.id);
      const initial = scenario.planetOverrides?.[p.id]?.loyalty ??
        (scenario.setupMode === "early_uprising" ? def?.earlyStart : def?.lateStart);
      return {
        planetId: p.id, controlState: p.controlState, loyalty: p.loyalty,
        actualController: computeActualController(p, board.units, context.ruleset.config),
        ...(initial !== undefined && { initialLoyalty: initial }),
        isCentralSeat: def?.isCentralGovernmentSeat ?? false,
        isFirstProvinceCapital: galaxy.provinces?.[0]?.capitalPlanetId === p.id,
        isProvincialCapital: def?.isProvincialCapital ?? galaxy.provinces?.some(x => x.capitalPlanetId === p.id) ?? false,
        isStarFaringHomeworld: Object.values(galaxy.populationHomeworlds ?? {}).some(ids => ids.includes(p.id)),
      };
    }),
    ...(province.hq && "hqRevealed" in province.hq && { hq: province.hq }),
    ...(board.retiredSubstituteCountByRole && { retiredSubstituteCountByRole: board.retiredSubstituteCountByRole }),
    ...(province.intelMissionVpByRole && { intelMissionVpByRole: province.intelMissionVpByRole }),
  };
  const scores = scoreVictoryConditionAst(snapshot, ast);
  const contributions = scoreVictoryConditionAstContributions(snapshot, ast);
  return {
    ast, snapshot,
    summary: {
      insurgentVp: Number(scores.insurgent),
      vpThreshold: ast.endOfGameScoring?.deadlineScoreThreshold?.minScore ?? ast.runningTerritorialSchedule?.threshold ?? 0,
      terminalCapturedCountsByRole: captured,
      terminalScoreContributions: contributions,
    },
  };
}

function sync(state: GameState, board = state.board as ProvinceBoard): GameState {
  const { clock } = board.province;
  return { ...state, phase: clock.phase, turn: clock.gameTurn, activeTurnRole: clock.activeRole,
    board: { ...board, activeTurnPhase: clock.phase } };
}

type FrameSpec<F = ResolutionFrame> = F extends ResolutionFrame ? Omit<F, "frameId"> : never;
function launch(state: GameState, frame: FrameSpec): Result {
  const { frameId, allocators } = allocateFrameId(state.board!, "frame");
  return { state: { ...state, board: { ...state.board!, allocators } },
    step: { kind: "continue", frame: { ...frame, frameId } as ResolutionFrame } };
}

function ask(state: GameState, kind: "turn.heal" | "ops.prisoners" | "province.orbitalRescue", context: Record<string, unknown>): Result {
  const { frameId, allocators } = allocateFrameId(state.board!, "phase_prompt");
  const next = makePrompt({ ...state, board: { ...state.board!, allocators } }, state.activeTurnRole!, kind, context);
  return { state: next.state, step: { kind: "await", decision: { mode: "single", prompt: next.prompt },
    frame: { kind: "stabilization", frameId, pendingCustodyIds: [], pendingTransportReassignments: [],
      pendingStackOverflowEnvironIds: [], controlFixpointPending: false, instantVictoryCheckPending: false } } };
}

function maintenance(context: RuleContext) {
  const { corrections } = context.ruleset.config;
  return corrections.driftAllowsMaintenanceActions ?? corrections.clarificationProfile !== "strict_baseline";
}

function healing(state: GameState, context: RuleContext, input?: FrameStepInput): Result | GameState {
  const board = state.board as ProvinceBoard;
  const role = board.province.clock.activeRole;
  const ops = Object.values(board.operatives).filter(o => o.role === role &&
    (o.lane === "military_stack" || o.lane === "mission_stack") &&
    (o.environId || o.planetId || (o.driftSystemId && maintenance(context))));
  const wounded = ops.filter(o => o.wounds > 0);
  const together = (a: OperativeState, b: OperativeState) => a.lane === b.lane &&
    (a.environId ? a.environId === b.environId : a.planetId ? a.planetId === b.planetId &&
      a.orbitalStackKind === b.orbitalStackKind : Object.values(board.province.driftStacks ?? {})
        .some(d => d.operativeIds.includes(a.id) && d.operativeIds.includes(b.id)));
  const choices = ops.filter(o => !o.disabledThisPhase && wounded.some(w => together(o, w))).flatMap(o => {
    const check = { trigger: "turn_start", activeTurnRole: role, currentPhase: "movement",
      evalContext: { ruleContext: context, actorRole: role, actorOperativeId: o.id,
        ...(o.environId && { environId: o.environId }), ...(o.planetId && { planetId: o.planetId }) } } as const;
    const medic = context.campaign.characters.find(c => c.id === (o.characterDefId ?? o.id))?.traits?.find(t =>
      t.trigger === "turn_start" && t.effects.some(e => e.kind === "heal_operatives") &&
      (!t.when || evaluateCondition(t.when, state, check.evalContext)));
    const items = context.campaign.possessions.possessions.flatMap(p => board.possessions[p.id]?.ownerOperativeId === o.id
      ? p.modes.filter(m => m.trigger === "turn_start" && m.effects.some(e => e.kind === "heal_operatives") &&
        canActivatePossessionMode(state, p.id, m.id, check).ok).map(m => ({
          o, check, effects: m.effects, healer: { kind: "possession", possessionId: p.id, modeId: m.id } as const })) : []);
    return [...items, ...(medic ? [{ o, check, effects: medic.effects,
      healer: { kind: "medic", operativeId: o.id } as const }] : [])];
  });
  if (!choices.length) return state;
  if (input?.kind !== "action") return ask(state, "turn.heal", {
    eligibleHealerIds: [...new Set(choices.map(c => c.o.id))],
    woundedOperativeIds: wounded.filter(w => choices.some(c => together(c.o, w))).map(w => w.id),
  });
  const p = input.action.payload;
  if (input.role !== role || input.action.kind !== "turn.heal")
    return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
  if (p["pass"] === true) return state;
  const choice = choices.find(({ healer: h }) => h.kind === "medic" ? h.operativeId === p["medicOperativeId"] :
    h.possessionId === p["possessionId"] && (!p["modeId"] || p["modeId"] === h.modeId));
  if (!choice)
    return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
  const { healer, o, effects, check } = choice;
  if (o.environId) return applyStartOfTurnActiveHealing(state, role, healer, context).state;
  // The shared heal effect only selects surface stacks. Keep item consumption and durability authoritative.
  if (healer.kind === "possession")
    state = activatePossessionMode(state, healer.possessionId, healer.modeId, check).state;
  const operatives = { ...state.board!.operatives };
  for (const target of wounded.filter(w => together(o, w))) {
    let wounds = target.wounds;
    for (const e of effects) if (e.kind === "heal_operatives")
      wounds = e.amount === "all" ? 0 : Math.max(0, wounds - e.amount);
    operatives[target.id] = { ...operatives[target.id]!, wounds };
  }
  return { ...state, board: { ...state.board!, operatives } };
}

function beginMovement(state: GameState, context: RuleContext): GameState {
  state = placeWithheldRebellionUnits(state, context, state.activeTurnRole!);
  const board = state.board as ProvinceBoard;
  const units = Object.values(board.units).filter(u => u.status === "on_map" || u.status === "in_orbit")
    .sort((a, b) => (a.creationOrdinal ?? 0) - (b.creationOrdinal ?? 0));
  const actors = [...Object.values(board.operatives), ...Object.values(board.transports),
    ...Object.values(board.province.sovereigns).map(s => ({
      id: s.sovereignId, role: s.controller, orbitalStackKind: s.orbitalStackKind,
      environId: s.location?.kind === "environ" ? s.location.environId : null,
      planetId: s.location?.kind === "orbit" ? s.location.planetId : null,
    }))];
  const startOfTurnMilitaryUnitIdsByActor = Object.fromEntries(actors.map(a => [a.id, units.filter(u =>
    u.role === a.role && (a.environId ? u.environId === a.environId : a.planetId && u.planetId === a.planetId &&
      u.orbitalStackKind === a.orbitalStackKind)).map(u => u.id)]));
  return { ...state, board: { ...board, startOfTurnMilitaryUnitIdsByActor } };
}

function driftIds(board: ProvinceBoard) {
  const { clock, driftStacks } = board.province;
  return Object.entries(driftStacks ?? {}).flatMap(([id, d]) => {
    if (d.enteredPlayerTurnOrdinal >= clock.playerTurnOrdinal) return [];
    const unit = board.units[d.memberUnitIds[0] ?? ""];
    const ship = board.transports[d.transportId ?? d.transportIds[0] ?? ""];
    const eligible = clock.phase === "character_movement" ? !unit && ship && !ship.damaged && ship.role === clock.activeRole
      : unit?.role === clock.activeRole;
    return eligible ? [id] : [];
  });
}

// Deployment removes the purchase batch. Feed one committed order at a time to
// the flight handler so later scheduled units stay private during interrupts.
function nextEntry(state: GameState, context: RuleContext): GameState | undefined {
  const board = state.board as ProvinceBoard;
  const { province } = board;
  const role = province.clock.activeRole;
  const batches = province.economy.pendingPurchases ?? [];
  if (batches.some(b => b.role === role && b.committedEntryOrders?.length)) return state;
  const orders = province.committedEntryOrders ?? [];
  const order = orders.find(o => board.units[o.unitIds[0] ?? ""]?.role === role);
  if (!order) return;
  const allocated = allocateId(state, "entity", "batch");
  const departed = recordProvinceEntryDeparture(allocated.state.board as ProvinceBoard, order.unitIds, context.campaign);
  const batch = { id: allocated.id, role, source: "off_map_fp" as const, unitIds: order.unitIds,
    committedEntryOrders: [order] };
  return sync(state, { ...departed, province: { ...departed.province,
    committedEntryOrders: orders.filter(o => o !== order),
    economy: { ...departed.province.economy, pendingPurchases: [...batches, batch] } } });
}

function syncRoster(board: ProvinceBoard): ProvinceBoard {
  const { province } = board;
  const role = province.clock.activeRole;
  const pending = province.pendingOffMapEntryByRole?.[role];
  if (!board.pendingOffMapRoster) return board;
  return { ...board, pendingOffMapRoster: { ...board.pendingOffMapRoster,
    [role]: { operativeIds: pending?.operativeIds ?? [], transportIds: pending?.transportIds ?? [] } },
    province: { ...province, committedPersonalEntryOrders: pending?.committedPersonalEntryOrders ?? [] } };
}

function clearPhase(state: GameState, context: RuleContext) {
  state = resetPossessionPhaseCounters(state);
  const board = state.board!;
  const operatives = Object.fromEntries(Object.values(board.operatives).map(o =>
    [o.id, o.disabledThisPhase ? { ...o, disabledThisPhase: false } : o]));
  return expireModifiersForPhase({ ...state, board: { ...board, operatives } }, ["phase", "until_next_same_segment"],
    { ruleContext: context, actorRole: state.activeTurnRole! }).state;
}

function clearOperations(board: ProvinceBoard): ProvinceBoard {
  const spaceUnits = Object.fromEntries(Object.entries(board.province.spaceUnits).map(([id, u]) =>
    [id, { ...u, movedThisPhase: false, interceptionConsumedThisTurn: false, attackedPdbThisTurn: false }]));
  return { ...board, movedWithMilitaryThisOperationsPhaseIds: [], startOfTurnMilitaryUnitIdsByActor: {},
    units: Object.fromEntries(Object.values(board.units).map(u => [u.id,
      { ...u, movedThisSegment: false, reactedThisSegment: false }])),
    transports: Object.fromEntries(Object.values(board.transports).map(t => [t.id, { ...t, movedThisSegment: false }])),
    operatives: Object.fromEntries(Object.values(board.operatives).map(o => [o.id, { ...o, movedThisSegment: false }])),
    province: { ...board.province, spaceUnits, concealedNav2DeclaredThisSegment: null,
      openFleetBattleFoughtPlanetIds: [], blockingLedgerByPlanet: {}, driftRecoveryEligibleStackIds: [],
      interceptionConsumedUnitIdsThisTurn: [], attackedPdbUnitIdsThisTurn: [],
      preMoveLedger: { loadedPairKeys: [], unloadedPairKeysAtBoundary: [], visitedTransferTargetsByOperative: {} } } };
}

function pruneDanglingRevealGrants(state: GameState): GameState {
  const b = state.board;
  if (!b?.province || !state.revealGrants) return state;
  const records = [b.units, b.operatives, b.transports, b.possessions, b.missionGroups, b.planets, b.environs];
  return { ...state, revealGrants: state.revealGrants.filter(g =>
    records.some(table => Object.hasOwn(table, g.targetEntityId))) };
}

function endTurn(state: GameState, context: RuleContext): GameState {
  state = clearPhase(state, context);
  const board = state.board as ProvinceBoard;
  const { province } = board;
  const role = province.clock.activeRole;
  const operatives = Object.fromEntries(Object.values(board.operatives).map(o => {
    const rest = o.role === role && !o.actedThisTurn && (!o.driftSystemId || maintenance(context)) &&
      (o.lane === "mission_stack" || o.lane === "military_stack" || o.lane === "prisoner");
    return [o.id, { ...o, actedThisTurn: false, wounds: rest ? 0 : o.wounds }];
  }));
  const sovereigns = Object.fromEntries(Object.entries(province.sovereigns).map(([id, s]) => [id, {
    ...s, movedThisTurn: false, performedActiveActionThisTurn: false,
    ...(s.controller === role && s.status === "summoned" && !s.performedActiveActionThisTurn && { wounds: 0 }),
  }]));
  const environs = Object.fromEntries(Object.values(board.environs).map(e => [e.id, {
    ...e, searchedThisTurn: false, reactionEligible: false, reactionUsed: false,
    missionPhaseFlags: { blockEnemySearch: false, blockCreatures: false, blockBonusDraws: false,
      extraBonusDraws: 0, usedFirstIgnoreEventTagsByGroup: {} },
  }]));
  const planets = Object.fromEntries(Object.values(board.planets).map(p => [p.id, { ...p, popularSurgeEnvironId: null }]));
  const { repairLedger, ...rest } = (board as MaintenanceBoard).province;
  const next = { ...board, operatives, environs, planets, missionGroups: {}, attemptedCampSweepEnvironIds: [],
    itemRespondOptOutsByRole: { insurgent: [], hegemony: [] }, closedOrdinarySearchEnvironIds: [],
    closedHqSweepEnvironIds: [], searchersConsumedThisPhase: [], hqSearchGroupsUsedThisPhase: [],
    province: { ...(province.clock.turnSlot === 1 ? resolveEndOfInsurgentPlayerTurn(rest) : rest), sovereigns } };
  return expireRevealGrants(pruneDanglingRevealGrants({ ...state, board: next }), context.campaign, context.ruleset.config,
    { kind: "end_of_turn", turn: state.turn });
}

function conversions(state: GameState, context: RuleContext, interactive = true): GameState {
  let board = expireProvinceTreasury(state.board as ProvinceBoard);
  const planets = { ...board.planets };
  const records = { ...board.province.planets };
  for (const { id } of context.campaign.galaxy.systems.flatMap(s => s.planets)) {
    const p = board.planets[id];
    if (!p) continue;
    const cell = evaluatePlanetControl(board, id, context.ruleset.config);
    const controlState = p.controlState === "rebellion" && cell.note1InterphaseToInsurgent ? "insurgent_controlled" :
      p.controlState === "rebellion_stopped" && cell.note3InstantHegemonyControl ? "hegemony_controlled" : p.controlState;
    planets[id] = { ...p, controlState };
    records[id] = { ...records[id]!, ...planets[id], orbitalRescueUsedThisPhase: false };
    if (interactive && controlState !== p.controlState && controlState === "insurgent_controlled") {
      const { frameId, allocators } = allocateFrameId(state.board!, "domino");
      state = { ...state, board: { ...state.board!, allocators } };
      board = enqueueDominoTrigger(board, context, createDominoTrigger(board, context, frameId, 3, "insurgent", id));
    }
    if (controlState !== p.controlState) state = appendDomainEvent(state, { kind: "planet.control_transition",
      actorRole: null, visibility: "public", payload: { planetId: id, controlState } });
  }
  const units = { ...board.units };
  for (const [id, unit] of Object.entries(units)) {
    if (unit.status === "eliminated") delete units[id];
  }
  return pruneDanglingRevealGrants(sync(state, { ...board, allocators: state.board!.allocators, units, planets,
    province: { ...board.province, planets: records } }));
}

function victory(state: GameState, context: RuleContext): Result | undefined {
  const data = provinceVictoryData(state, context);
  if (!data) return;
  const { ast, snapshot, summary } = data;
  // Both checkpoint windows share a single precedence list. The evaluator gates deadline scoring internally.
  const result = evaluateVictoryConditionAst(snapshot, ast, "end_of_game_turn");
  if (!result) return;
  const { reason: _, finalVp, ...details } = result;
  const outcome: GameOutcome = { ...summary, ...details, turn: state.turn, insurgentVp: finalVp.insurgent,
    reason: result.winningPredicateId === ast.endOfGameScoring?.id ? "turn_limit_vp" : "instant_victory" };
  const board = state.board as ProvinceBoard;
  return { state: sync(state, { ...board, outcome, province: { ...board.province,
    clock: { ...board.province.clock, phase: "game_over", strategicStage: "game_over", interruptStack: [] } } }),
    step: { kind: "terminal", outcome } };
}

export function checkImmediateProvinceVictory(state: GameState, context: RuleContext): Result | null {
  const board = state.board;
  if (!board?.province) return null;
  const { strategicStage, phase } = board.province.clock;
  if (
    state.phase === "game_over" ||
    phase === "game_over" ||
    strategicStage === "setup" ||
    strategicStage === "control_checkpoint" ||
    strategicStage === "game_over"
  ) {
    return null;
  }
  const scenario = context.campaign.scenarios?.find(s => s.id === state.scenarioId);
  if (!scenario?.victoryConditionAst) return null;
  const outcome = evaluateProvinceVictory(state, context, "immediate");
  if (!outcome) return null;
  const provinceBoard = board as ProvinceBoard;
  // Drain frame-dependent mission deck zones before clearing frameStack so
  // DECK_STRANDED_RESOLVING_CARDS cannot fire on mid-mission immediate victory.
  let nextActionDeck = state.actionDeck;
  if (nextActionDeck !== undefined) {
    const stranded: string[] = [...nextActionDeck.resolving];
    const batchKeys = Object.keys(nextActionDeck.reservedBonusBatches);
    for (const key of batchKeys) {
      const cards = nextActionDeck.reservedBonusBatches[key];
      if (cards !== undefined && cards.length > 0) stranded.push(...cards);
    }
    if (stranded.length > 0 || batchKeys.length > 0) {
      nextActionDeck = {
        ...nextActionDeck,
        discardPile: [...nextActionDeck.discardPile, ...stranded],
        resolving: [],
        reservedBonusBatches: {},
      };
    }
  }
  const pendingOps = new Set<string>();
  const pendingTransports = new Set<string>();
  for (const r of ["insurgent", "hegemony"] as const) {
    const roster = provinceBoard.province.pendingOffMapEntryByRole?.[r];
    if (!roster) continue;
    for (const id of roster.operativeIds ?? []) pendingOps.add(id);
    for (const id of roster.heldOperativeIds ?? []) pendingOps.add(id);
    for (const id of roster.transportIds ?? []) pendingTransports.add(id);
    for (const id of roster.heldTransportIds ?? []) pendingTransports.add(id);
  }
  const nextUnits = { ...provinceBoard.units };
  const nextPool = provinceBoard.province.economy?.poolRemainingByTemplate
    ? { ...provinceBoard.province.economy.poolRemainingByTemplate }
    : undefined;
  let unitsChanged = false;
  for (const [uid, u] of Object.entries(nextUnits)) {
    if (u.status !== "in_transit") continue;
    unitsChanged = true;
    nextUnits[uid] = {
      ...u,
      status: "pool",
      environId: null,
      originEnvironId: null,
      planetId: null,
      driftSystemId: null,
      orbitalStackKind: null,
      carrierUnitId: null,
    };
    if (nextPool !== undefined && Object.hasOwn(nextPool, u.templateId)) {
      nextPool[u.templateId] = nextPool[u.templateId]! + 1;
    }
  }
  const nextOperatives = { ...provinceBoard.operatives };
  let opsChanged = false;
  for (const [oid, op] of Object.entries(nextOperatives)) {
    if (op.lane !== "in_transit" || pendingOps.has(oid)) continue;
    opsChanged = true;
    nextOperatives[oid] = {
      ...op,
      lane: "reserve",
      environId: null,
      planetId: null,
      driftSystemId: null,
      orbitalStackKind: null,
      transportId: null,
      currentMilitaryUnitId: null,
    };
  }
  const nextTransports = { ...provinceBoard.transports };
  let transportsChanged = false;
  for (const [tid, tr] of Object.entries(nextTransports)) {
    if (tr.zone !== "in_transit" || pendingTransports.has(tid)) continue;
    transportsChanged = true;
    nextTransports[tid] = {
      ...tr,
      zone: "deck",
      environId: null,
      planetId: null,
      driftSystemId: null,
      ownerOperativeId: null,
      currentMilitaryUnitId: null,
    };
  }
  const cleanedBoard: ProvinceBoard = {
    ...provinceBoard,
    ...(unitsChanged ? { units: nextUnits } : {}),
    ...(opsChanged ? { operatives: nextOperatives } : {}),
    ...(transportsChanged ? { transports: nextTransports } : {}),
    outcome,
    province: {
      ...provinceBoard.province,
      ...(unitsChanged && nextPool !== undefined && provinceBoard.province.economy
        ? {
            economy: {
              ...provinceBoard.province.economy,
              poolRemainingByTemplate: nextPool,
              unitPoolRemaining: nextPool,
            },
          }
        : {}),
      clock: {
        ...provinceBoard.province.clock,
        phase: "game_over",
        strategicStage: "game_over",
        interruptStack: [],
      },
    },
  };
  return {
    state: {
      ...sync(state, cleanedBoard),
      ...(nextActionDeck !== undefined ? { actionDeck: nextActionDeck } : {}),
      frameStack: [],
      activeDecisionWindow: null,
      pendingDecisions: [],
    },
    step: { kind: "terminal", outcome },
  };
}

// The clock is the persisted continuation. A returning cascade has already run cleanup.
export const handleProvinceControlCheckpointFrame: FrameHandler<"province_control_checkpoint"> =
  (state, frame, { context }, input) => {
    const fault = { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } } as const;
    if (!state.board?.province || (input.kind !== "enter" &&
        !(input.kind === "child_complete" && input.result.kind === "province_domino_cascade"))) return fault;
    const board = state.board as ProvinceBoard;
    const { province } = board;
    switch (province.clock.phase) {
      case "control_checkpoint_recheck":
        state = resolveProvinceHqRecheck(state, context);
        break;
      case "control_checkpoint_cleanup": {
        if (input.kind === "enter") state = conversions(state, context);
        const current = state.board as ProvinceBoard;
        if (current.province.pendingDominoQueue?.length) {
          const { frameId, allocators } = allocateFrameId(current, "domino");
          return { state: { ...state, board: { ...current, allocators } },
            step: { kind: "push", parent: frame, child: { kind: "province_domino_cascade", frameId } } };
        }
        break;
      }
      case "control_checkpoint_victory": {
        const terminal = victory(state, context);
        if (terminal) return terminal;
        break;
      }
      case "control_checkpoint_cooldown":
        return { state: sync(state, { ...board, province: advanceProvincePhase({
          ...province, hq: decrementHqCooldown(province.hq),
        }) }), step: { kind: "complete", result: { ...frame, status: "completed", payload: {} } } };
      default: return fault;
    }
    const current = state.board as ProvinceBoard;
    return { state: sync(state, { ...current, province: advanceProvincePhase(current.province) }),
      step: { kind: "continue", frame } };
  };

type MissionBoard = ProvinceBoard & {
  declinedRescuePlanetIds?: readonly string[];
  completedMissionEnvironIds?: readonly string[];
  selectedMissionEnvironId?: string | null;
  rejectedMissionCodesByEnviron?: unknown;
  missionAssignRetryCount?: number;
};

function missions(state: GameState, services: HandlerServices, input?: FrameStepInput): Result | GameState {
  const board = state.board as MissionBoard;
  const role = board.province.clock.activeRole;
  const action = input?.kind === "action" ? input.action : undefined;
  const done = new Set(board.completedMissionEnvironIds);
  if (action?.kind === "missions.assign" && (!Array.isArray(action.payload["assignments"]) ||
      !action.payload["assignments"].length) && board.selectedMissionEnvironId) {
    done.add(board.selectedMissionEnvironId);
    input = undefined;
  }
  const groups = Object.values(board.missionGroups).filter(g => g.role === role && !g.completed && !g.aborted)
    .sort((a, b) => (a.creationOrdinal ?? 0) - (b.creationOrdinal ?? 0));
  const active = groups[0];
  const stabilize = input?.kind === "child_complete" && input.result.kind === "mission_environ";
  const rescue = action?.kind === "province.orbitalRescue";
  if (!stabilize && !active && !board.selectedMissionEnvironId && (!action || rescue)) {
    const { campaign, ruleset } = services.context;
    const ops = Object.values(board.operatives);
    const assigned = new Set(Object.values(board.missionGroups).flatMap(g => g.memberIds));
    for (const { id: planetId } of campaign.galaxy.systems.flatMap(s => s.planets)) {
      if (board.declinedRescuePlanetIds?.includes(planetId) ||
          (ruleset.config.corrections.enforceSingleOrbitalRescuePerOrbit !== false &&
            board.province.planets?.[planetId]?.orbitalRescueUsedThisPhase) ||
          !ops.some(o => o.role === role && o.lane === "prisoner" && !o.environId && o.planetId === planetId)) continue;
      const location = { kind: "orbit", planetId };
      const crew = ops.filter(o => o.role === role && !o.environId && o.planetId === planetId &&
        o.lane === "mission_stack" && !o.disabledThisPhase && !assigned.has(o.id) && o.orbitalStackKind !== "interception");
      const eligibleOperativeIds = crew.map(o => o.id);
      const eligibleGroup = (memberIds: string[]) =>
        buildMissionProfile(state, { role, missionCode: "J", location, memberIds }, services.context).eligible;
      const pilots = crew.filter(o => o.transportId && board.transports[o.transportId]?.orbitalStackKind !== "interception" &&
        eligibleGroup([o.id]));
      if (!pilots.length) continue;
      if (!rescue) return ask(state, "province.orbitalRescue", { planetId, eligibleOperativeIds, canPass: true });
      const d = action.payload;
      if (d["pass"] === true) {
        const declined: MissionBoard = { ...board, declinedRescuePlanetIds: [...board.declinedRescuePlanetIds ?? [], planetId] };
        return missions({ ...state, board: declined }, services);
      }
      const pilot = pilots.find(o => o.id === d["pilotId"] && o.transportId === d["transportId"]);
      const passengers = d["passengerIds"];
      if (!pilot || planetId !== d["planetId"] || !Array.isArray(passengers) ||
          passengers.some(id => !eligibleOperativeIds.includes(id) || id === pilot.id) ||
          new Set(passengers).size !== passengers.length || !eligibleGroup([pilot.id, ...passengers]))
        return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
      input = { kind: "action", role, action: { kind: "missions.assign", payload: { assignments: [
        { missionCode: "J", location, memberIds: [pilot.id, ...passengers] },
      ] } } };
      break;
    }
  }
  if (rescue && (input?.kind !== "action" || input.action.kind !== "missions.assign"))
    return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
  const eligible = services.context.campaign.missions.some(m => m.role === role && m.availableTiers.includes("province")) &&
    Object.keys(board.environs).some(id => !done.has(id) &&
    (getOperativesInEnviron(board, id, role, "mission_stack").some(o => !o.disabledThisPhase) ||
      (role === "insurgent" && isInsurgentCampUsable(state, id))));
  const { declinedRescuePlanetIds, completedMissionEnvironIds, selectedMissionEnvironId, rejectedMissionCodesByEnviron,
    missionAssignRetryCount, ...clean } = board;
  const finished = { ...state, board: { ...clean, province: { ...board.province, resolvingMissionEnvironId: null } } };
  if (!stabilize && ((!active && !eligible && !rescue) || (action?.kind === "missions.chooseEnviron" && action.payload["pass"])))
    return finished;
  if (active && !input) {
    const { environId } = active;
    return launch(sync(state, { ...board, province: { ...board.province, resolvingMissionEnvironId: environId } }),
      { kind: "mission_environ", phasingRole: role, environId, ...(active.location && { location: active.location }),
        remainingGroupIds: groups.filter(g => g.environId === environId).map(g => g.id),
        drawLimit: findEnvironDef(services.context.campaign, environId)?.size ?? 1, drawCount: 0,
        stopReason: null, bonusEligible: true, seenEventIds: [], resolvedConflictGroups: [] });
  }

  // Borrow the shared mission selection and assignment machinery only while it has work.
  const cursor: MissionBoard = { ...board, activeTurnPhase: "mission", completedMissionEnvironIds: [...done] };
  const next = starSystemPhaseDriver.advance({ ...state, board: cursor }, services, input);
  const b = next.state.board as ProvinceBoard;
  if (b.activeTurnPhase !== "mission") return finished;
  const resolving = next.step.kind === "continue" && next.step.frame.kind === "mission_environ"
    ? next.step.frame.environId : next.step.kind === "continue" && next.step.frame.kind === "stabilization"
      ? board.province.resolvingMissionEnvironId ?? null : null;
  const step = rescue && next.step.kind === "continue" && next.step.frame.kind === "mission_environ"
    ? { ...next.step, frame: { ...next.step.frame, directOrbitalRescue: true } }
    : next.step.kind === "continue" && next.step.frame.kind === "stabilization"
    ? { ...next.step, frame: { ...next.step.frame, instantVictoryCheckPending: false } } : next.step;
  return { step, state: sync(next.state, { ...b, province: { ...b.province, resolvingMissionEnvironId: resolving } }) };
}


export const provincePhaseDriver: PhaseDriver = {
  advance(initial, services, input) {
    if (!initial.board?.province) return { state: initial, step: { kind: "fault", code: "UNREGISTERED_FRAME_HANDLER" } };
    let state = latchProvinceCourierInterruption(sync(initial));
    const { context } = services;
    // A caller advancing an isolated economy snapshot can supply just the board clock.
    // Live checkpoints, including restored frames, always use the scheduler.
    const economyOnly = initial.phase !== state.phase && state.phase === "control_checkpoint_recheck" &&
      !context.campaign.scenarios.find(s => s.id === state.scenarioId)?.victoryConditionAst;
    for (let i = 0; i < 32; i++) {
      const board = state.board as ProvinceBoard;
      const { province } = board;
      const { phase, activeRole: role } = province.clock;
      const child = input?.kind === "child_complete" ? input.result : undefined;
      const frame = (kind: Tier2FrameKind) => launch(state, { kind });
      if (!economyOnly && phase.startsWith("control_checkpoint_"))
        return frame("province_control_checkpoint");
      if (phase === "game_over") return { state, step: board.outcome ? { kind: "terminal", outcome: board.outcome } :
        { kind: "fault", code: "INVARIANT_VIOLATION" } };
      const immediateBefore = checkImmediateProvinceVictory(state, context);
      if (immediateBefore) return immediateBefore;
      if ((board as MaintenanceBoard).province.pendingSovereignGrant) return frame("province_sovereign_grant");
      if (province.pendingDominoQueue?.length) return frame("province_domino_cascade");
      switch (phase) {
        case "setup_purchase_deploy":
        case "setup_characters_possessions":
        case "setup_hq_select":
          return frame("province_setup_stage");
        case "reinforcements_and_fp":
          if (child?.kind !== "province_turn_economy") return frame("province_turn_economy");
          break;
        case "active_healing": {
          const result = healing(state, context, input);
          if ("step" in result) {
            if (result.step.kind !== "fault" && result.step.kind !== "terminal") {
              const immediate = checkImmediateProvinceVictory(result.state, context);
              if (immediate) return immediate;
            }
            return result;
          }
          state = result;
          break;
        }
        case "interplanetary_movement":
        case "character_movement": {
          const personal = phase === "character_movement";
          if (child?.kind === "province_interplanetary_move") {
            state = sync(state, syncRoster(board));
            break;
          }
          if (!child && input?.kind !== "action") {
            if (!personal) state = beginMovement(state, context);
            const b = state.board as ProvinceBoard;
            const ids = driftIds(b);
            state = sync(state, { ...b, province: { ...b.province, driftRecoveryEligibleStackIds: ids } });
            if (ids.length) return frame("province_drift_recovery");
          }
          if (!personal) {
            if (child?.kind === "province_offmap_entry") state = sync(state, syncRoster(board));
            const entry = nextEntry(state, context);
            if (entry) return launch(entry, { kind: "province_offmap_entry" });
          }
          if (personal) {
            const prisoners = Object.values(board.operatives).filter(o => o.lane === "prisoner" && o.role !== role &&
              (o.environId || o.planetId || o.driftSystemId));
            if (input?.kind === "action" && input.action.kind === "ops.prisoners") {
              const assignments = (input.action.payload["assignments"] ?? []) as { prisonerId: string; guardId: string }[];
              if (input.role !== role || !Array.isArray(assignments) || assignments.some(a =>
                  !a || typeof a.prisonerId !== "string" || typeof a.guardId !== "string") ||
                  new Set(assignments.map(a => a.prisonerId)).size !== assignments.length ||
                  assignments.some(a => !prisoners.some(o => o.id === a.prisonerId)))
                return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
              const operatives = { ...board.operatives };
              for (const a of assignments) {
                const prisoner = operatives[a.prisonerId]!;
                if (prisoner.environId) continue;
                if (!provinceSpaceGuardIds(board, prisoner).includes(a.guardId))
                  return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
                operatives[prisoner.id] = { ...prisoner, guardedById: a.guardId };
              }
              state = applyPrisonerReassignment({ ...state, board: { ...board, operatives } }, role,
                assignments.filter(a => operatives[a.prisonerId]!.environId));
            } else if (prisoners.length) return ask(state, "ops.prisoners", { prisonerIds: prisoners.map(o => o.id) });
            if (!Object.values(board.operatives).some(o => o.role === role &&
              (o.lane === "mission_stack" || o.lane === "military_stack")) &&
              !province.pendingOffMapEntryByRole?.[role]?.committedPersonalEntryOrders?.length) break;
          }
          return frame("province_interplanetary_move");
        }
        case "stationary_interception":
          if (province.allowStationaryOrbitalInterception && child?.kind !== "province_orbital_intercept")
            return frame("province_orbital_intercept");
          break;
        case "space_combat":
          if (child?.kind !== "province_space_combat") return frame("province_space_combat");
          break;
        case "hq_transit_init":
          if (child?.kind !== "province_hq_transit" && province.hqMode === "relocatable_extension" &&
              role === "insurgent" && Object.values(board.transports).some(t => t.role === role && t.ownerOperativeId &&
                (t.zone === "on_map" || t.zone === "in_orbit")))
            return frame("province_hq_transit");
          break;
        case "surface_movement_and_landings":
          if (child?.kind !== "province_landing_blockade") return frame("province_landing_blockade");
          break;
        case "enemy_reaction": {
          const eligibleDestinationIds = computeEligibleReactionDestinations(state, role);
          if (child?.kind !== "reaction" && eligibleDestinationIds.length)
            return launch(state, { kind: "reaction", reactingRole: opponentOf(role), eligibleDestinationIds,
              consumedDestinationIds: [], currentDestinationId: null, usedMoverIds: [], reactionAllowed: false });
          break;
        }
        case "environ_military_combat": {
          const remainingEnvironIds = Object.keys(board.environs).filter(id =>
            getOnMapUnitsInEnviron(board, id, role).length && getOnMapUnitsInEnviron(board, id, opponentOf(role)).length);
          if (child?.kind !== "military_combat" && remainingEnvironIds.length)
            return launch(state, { kind: "military_combat", phasingRole: role, remainingEnvironIds,
              currentEnvironId: null, declarationStage: "select_environ", attackerRole: null,
              attackerLeaderId: null, defenderLeaderId: null, revealGrantIds: [], frozenInputs: null, rolledLosses: null });
          const origin = province.hq.locationEnvironId;
          if (origin) state = resolveProvinceHqOrigin(state, origin, false, true);
          break;
        }
        case "orbit_reorganization":
          if (child?.kind !== "province_space_combat") return frame("province_space_combat");
          state = clearPhase(sync(state, clearOperations(board)), context);
          break;
        case "opposing_search": {
          const searchingRole = opponentOf(role);
          const environs = { ...board.environs };
          const searched = child?.payload["environId"];
          if (child?.kind === "search" && typeof searched === "string" && environs[searched])
            environs[searched] = { ...environs[searched], searchedThisTurn: true };
          state = { ...state, board: { ...board, environs } };
          for (const e of Object.values(environs)) {
            if (e.searchedThisTurn || board.closedOrdinarySearchEnvironIds?.includes(e.id) ||
                !getOperativesInEnviron(board, e.id, role, "mission_stack").some(o => o.detected)) continue;
            const remainingSearchTypes: ("military" | "operative")[] = [];
            if (getOnMapUnitsInEnviron(board, e.id, searchingRole).length) remainingSearchTypes.push("military");
            if (getOperativesInEnviron(board, e.id, searchingRole).some(o => !o.disabledThisPhase &&
                (o.lane === "mission_stack" || o.lane === "military_stack"))) remainingSearchTypes.push("operative");
            if (remainingSearchTypes.length) return launch(state, { kind: "search", searchingRole,
              targetEnvironId: e.id, targetGroupId: null, remainingSearchTypes, chosenOrder: [],
              detachedOperativeIds: [], revealedMilitaryGrantIds: [], consumedSearcherIds: [], returnStage: "choose_order" });
          }
          if (role === "insurgent" && province.hqMode === "relocatable_extension" &&
              child?.kind !== "province_hq_transit") return frame("province_hq_transit");
          state = clearPhase(state, context);
          break;
        }
        case "active_missions": {
          if ((!input || input.kind === "enter") && provinceRepairOptions(board, context).length) return frame("province_repair_window");
          const result = missions(state, services, input);
          if ("step" in result) {
            if (result.step.kind !== "fault" && result.step.kind !== "terminal") {
              const immediate = checkImmediateProvinceVictory(result.state, context);
              if (immediate) return immediate;
            }
            return result;
          }
          state = result;
          break;
        }
        case "end_of_player_turn":
          state = endTurn(state, context);
          break;
        case "control_checkpoint_recheck":
          state = resolveProvinceHqRecheck(state, context);
          break;
        case "control_checkpoint_cleanup":
          state = conversions(state, context, false);
          break;
        case "control_checkpoint_victory":
          break;
        case "control_checkpoint_cooldown":
          state = sync(state, { ...board, province: { ...province, hq: decrementHqCooldown(province.hq) } });
          break;
      }
      const next = state.board as ProvinceBoard;
      state = latchProvinceCourierInterruption(sync(state, { ...next, province: advanceProvincePhase(next.province) }));
      const immediateAfter = checkImmediateProvinceVictory(state, context);
      if (immediateAfter) return immediateAfter;
      input = undefined;
    }
    return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
  },
};
