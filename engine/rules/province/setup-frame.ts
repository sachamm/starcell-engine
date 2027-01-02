import type { GameState, OperativeState, PossessionState, TransportState } from "../../core/state.js";
import { nextIntRouted } from "../../core/rng-adapter.js";
import type { FrameHandler } from "../contracts.js";
import { selectSetupHq } from "../hq/relocatable.js";
import { advanceProvinceClock } from "./fsm.js";
import {
  deployBatch, economyPrompt, expireProvinceTreasury, hasSetupPurchase, pendingBatch,
  provinceEconomyContext, purchaseBatch, setupHqSites, setupPlanets, type EconomyContext,
} from "./economy.js";
import type { PendingOffMapEntry, ProvinceBoard } from "./types.js";

function placeRoster(state: GameState, board: ProvinceBoard, ctx: EconomyContext) {
  const { scenario, campaign } = ctx;
  const operatives: Record<string, OperativeState> = {};
  const transports: Record<string, TransportState> = {};
  const possessions: Record<string, PossessionState> = {};
  const pending: Partial<Record<"insurgent" | "hegemony", PendingOffMapEntry>> = {};
  let seq = board.allocators.nextEntitySeq;
  for (const role of ["hegemony", "insurgent"] as const) {
    const forces = scenario.startingForces[role];
    const site = setupPlanets(board, ctx, role).flatMap(id => board.planets[id]!.environIds)[0] ?? null;
    if (!site && (forces.operativeIds.length || forces.transportIds.length)) {
      pending[role] = { operativeIds: forces.operativeIds, transportIds: forces.transportIds };
    }
    for (const id of forces.operativeIds) {
      operatives[id] = {
        id, role, creationOrdinal: seq++, environId: site, lane: site ? "mission_stack" : "in_transit",
        wounds: 0, detected: false, actedThisTurn: false, disabledThisPhase: false, movedThisSegment: false,
        guardedById: null, transportId: null, activeModifiers: [],
      };
    }
    for (const def of campaign.possessions.transports.filter(t => t.role === role)) {
      const starting = forces.transportIds.includes(def.id);
      const owner = def.ownerOperativeId ?? def.exclusivePilotId ??
        campaign.characters.find(c => c.signatureTransportId === def.id)?.id;
      const pilot = starting && owner && forces.operativeIds.includes(owner) ? owner : null;
      if (pilot) operatives[pilot] = { ...operatives[pilot]!, transportId: def.id };
      transports[def.id] = {
        id: def.id, role, creationOrdinal: seq++, zone: starting ? site ? "on_map" : "in_transit" : "deck",
        environId: starting ? site : null, ownerOperativeId: pilot, damaged: false, movedThisSegment: false,
        nonRepairable: !!def.nonRepairable,
      };
    }
  }
  let rng = state.rng;
  const { operativeIds, possessionIds } = scenario.startingForces.insurgent;
  const deck = campaign.possessions.possessions.map(p => p.id).filter(id => !possessionIds.includes(id));
  const owned = [...possessionIds];
  for (let i = 0; i < 2 && deck.length && operativeIds.length; i++) {
    const draw = nextIntRouted(rng, 0, deck.length - 1, { legacyStream: "deck", v3Domain: "setup" });
    rng = draw.next;
    owned.push(deck.splice(draw.value, 1)[0]!);
  }
  for (const { id } of campaign.possessions.possessions) {
    const index = owned.indexOf(id);
    const owner = index >= 0 ? operativeIds[index % operativeIds.length] ?? null : null;
    possessions[id] = { id, zone: owner ? "owned" : "deck", ownerOperativeId: owner,
      confiscatedByRole: null, usedThisPhaseCount: {}, declaredInContext: null };
  }
  const roster = pending.insurgent;
  const empty = { operativeIds: [], transportIds: [] };
  return { rng, board: { ...board, operatives, transports, possessions,
    pendingOffMapRoster: { insurgent: roster ?? empty, hegemony: pending.hegemony ?? empty },
    allocators: { ...board.allocators, nextEntitySeq: seq },
    province: { ...board.province, pendingOffMapEntryByRole: pending } } };
}

function advance(board: ProvinceBoard): ProvinceBoard {
  const clock = advanceProvinceClock(board.province.clock, board.province);
  return { ...board, activeTurnPhase: clock.phase, province: { ...board.province, clock } };
}

export const handleProvinceSetupStageFrame: FrameHandler<"province_setup_stage"> = (state, frame, services, input) => {
  const fault = { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } } as const;
  if (state.board?.province?.clock.strategicStage !== "setup") return fault;
  let board = state.board as ProvinceBoard;
  const ctx = provinceEconomyContext(services.context, state.scenarioId);
  if (input.kind === "action") {
    const { role, action } = input;
    const { clock } = board.province;
    const payload = action.payload;
    if (role !== clock.activeRole || (payload["role"] !== undefined && payload["role"] !== role)) return fault;
    if (clock.phase === "setup_hq_select") {
      const site = setupHqSites(board, ctx).find(s => s.planetId === payload["planetId"] && s.environId === payload["environId"]);
      if (!site || action.kind !== "hq.setupSelect" || payload["pass"]) return fault;
      const selected = selectSetupHq(board.province.hq, site);
      if (!selected.ok) return fault;
      board = advance({ ...board, province: { ...board.province, hq: selected.state } });
    } else if (clock.phase === "setup_purchase_deploy") {
      if (pendingBatch(board)) {
        const deployed = deployBatch(board, ctx, action);
        if (!deployed || payload["pass"]) return fault;
        board = deployed;
      } else if (action.kind === "province.purchaseUnits" && payload["pass"] === true) {
        if (role === "hegemony" && hasSetupPurchase(board, ctx)) return fault;
        board = advance(board);
      } else {
        const purchased = purchaseBatch(board, ctx, action);
        if (!purchased) return fault;
        board = purchased;
      }
    } else return fault;
  } else if (input.kind !== "enter") return fault;

  while (board.province.clock.phase === "setup_purchase_deploy") {
    const role = board.province.clock.activeRole;
    const batch = pendingBatch(board);
    if (batch) return economyPrompt(state, board, frame, "province.deployReinforcements", {
      role,
      deploymentKind: batch.occurrenceId ? "scheduled_reinforcement" : "staged_purchase",
      instanceId: batch.occurrenceId ?? batch.id,
      queuedReinforcementCount: batch.unitIds.length,
      ...(batch.fixed ? { isFixedStartingBatch: true } : {}),
    });
    if (hasSetupPurchase(board, ctx)) return economyPrompt(state, board, frame, "province.purchaseUnits",
      { role, availableFp: board.province.economy.forcePointsByRole[role], turn: 1 });
    board = advance(board);
  }
  if (board.province.clock.phase === "setup_characters_possessions") {
    const roster = placeRoster(state, board, ctx);
    state = { ...state, rng: roster.rng };
    board = advance(roster.board);
  }
  if (board.province.clock.phase === "setup_hq_select") {
    const eligibleEnvironIds = setupHqSites(board, ctx).map(s => s.environId);
    if (!eligibleEnvironIds.length) return fault;
    return economyPrompt(state, board, frame, "hq.setupSelect", { eligibleEnvironIds });
  }
  board = expireProvinceTreasury(board);
  return { state: { ...state, board, activeTurnRole: "insurgent", phase: board.activeTurnPhase },
    step: { kind: "complete", result: { ...frame, status: "completed", payload: {} } } };
};
