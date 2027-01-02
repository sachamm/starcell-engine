import assert from "node:assert/strict";
import test from "node:test";
import type { DecisionWindow } from "../../engine/core/decisions.js";
import type { GameState, StarSystemBoardState, OperativeState, UnitState } from "../../engine/core/state.js";
import type { Role } from "../../engine/core/ids.js";
import { LocalGameHost } from "../../engine/core/host.js";
import { createRngForTier, nextUint32Routed } from "../../engine/core/rng-adapter.js";
import { computeStateHashV3, decodeScv3SaveEnvelope } from "../../engine/core/replay.js";
import { foldObservations } from "../../engine/core/observation.js";
import { checkStateInvariants } from "../../engine/core/invariants.js";
import { createInitialProvinceClock } from "../../engine/rules/province/fsm.js";
import { composeProvinceKernel } from "../../engine/rules/province/kernel.js";
import { createMockIntentKernel, createMockRuleContext } from "../fixtures/mock-kernels/index.js";
import { loadCampaignPackFromDir } from "../../engine/loader/node.js";
import { createStarSystemSession } from "../../engine/rules/star-system.js";

const loaded = loadCampaignPackFromDir("examples/minimal-sandbox");
assert.ok(loaded.ok);
const campaign = loaded.value;
const scenario = campaign.scenarios[0]!;
const header = { slotId: "slot", publicationId: "province_test_01", generation: 1 };
const roles = ["insurgent", "hegemony"] as const;
const frame = { kind: "province_interplanetary_move", frameId: "phase_prompt_hub" } as const;
const phase = "interplanetary_movement";
const clock = { ...createInitialProvinceClock(), strategicStage: "player_turn", phase, activeRole: "insurgent" } as const;
const mock = createMockRuleContext();
const ruleset = { ...mock.ruleset, config: { ...mock.ruleset.config, tier: "province" } } as const;
const kernel = composeProvinceKernel({ ruleset, campaign: { ...mock.campaign, scenarios: [{
  ...scenario, victoryConditionAst: {
    instantPredicates: [], terminalPrecedence: ["score"], endOfGameScoring: {
      id: "score", turnDeadline: 9, evaluationWindow: "end_of_game_turn", tieBreaker: "insurgent",
      deadlineScoreThreshold: { role: "insurgent", minScore: 19 },
      schedules: [{ scoringRole: "insurgent", metric: "operatives_captured", weight: 4,
        subject: { kind: "all_role_operatives", role: "hegemony" } }],
    },
  },
}] } });

function windowAt(n: number, simultaneous: boolean): DecisionWindow {
  if (simultaneous) return { mode: "simultaneous", barrierId: "pair_" + n, prompts: [
    { role: "insurgent", kind: "loss.allocate", promptId: "left_" + n, context: {} },
    { role: "hegemony", kind: "loss.allocate", promptId: "right_" + n, context: {} },
  ] };
  return { mode: "single", prompt: { role: "insurgent", kind: "ops.reorganize", promptId: "ask_" + n,
    context: { frameId: frame.frameId, availableKinds: ["ops.reorganize", "ops.prisoners"] } } };
}

function makeHost(overrides: Partial<StarSystemBoardState> = {}, pairAfter = Infinity) {
  const board: StarSystemBoardState = {
    activeTurnPhase: phase, province: { clock }, turnLimit: 9, planets: {}, environs: {}, units: {},
    operatives: {}, possessions: {}, transports: {}, missionGroups: {}, intelObjective: { insurgent: false, hegemony: false },
    startingOperativeCountByRole: { insurgent: 0, hegemony: 0 }, queuedReinforcements: [],
    oncePerGameCreaturesUsed: [], itemRespondOptOutsByRole: { insurgent: [], hegemony: [] }, outcome: null,
    allocators: { nextEntitySeq: 20, nextEventSeq: 1, nextFrameSeq: 2, nextPromptSeq: 2, nextGrantSeq: 1 },
    ...overrides,
  };
  const state: GameState = {
    campaignId: mock.campaign.manifest.id, scenarioId: scenario.id, revision: 0, turn: 1, phase,
    activeTurnRole: "insurgent", rng: createRngForTier("province", 23), pendingDecisions: [],
    secretBase: { locationId: null, revealed: false }, actionLog: [], viewRevisions: { insurgent: 0, hegemony: 0 },
    actionDeck: { drawPile: ["card"], discardPile: [], resolving: [], reservedBonusBatches: {} },
    frameStack: [frame], activeDecisionWindow: null, events: [], board,
  };
  const host = new LocalGameHost(state, { kernel: {
    ...kernel, intents: createMockIntentKernel(), phaseDriver: {
      advance(s, _services, input) {
        const data = input?.kind === "action" ? input.action.payload : {};
        const next = s.revision + (input ? 1 : 0);
        const nextPhase = data["pass"] ? (s.phase === phase ? "character_movement" : phase) : s.board!.activeTurnPhase;
        const turn = s.turn + (data["turn"] ? 1 : 0);
        const province = s.board!.province!;
        return {
          state: { ...s, turn, phase: nextPhase,
            ...(data["rng"] === true && { rng: nextUint32Routed(s.rng, { legacyStream: "dice", v3Domain: "combat" }).next }),
            ...(data["disclose"] === true && { secretBase: { locationId: "revealed", revealed: true } }),
            ...(data["card"] === true && { actionDeck: { drawPile: [], discardPile: [], resolving: [], reservedBonusBatches: {} } }),
            board: { ...s.board!, activeTurnPhase: nextPhase, province: { ...province,
              clock: { ...province.clock, gameTurn: turn, phase: nextPhase as typeof phase } } },
          },
          step: { kind: "await", frame, decision: windowAt(next, next >= pairAfter) },
        };
      },
    },
  } });
  assert.ok(checkStateInvariants(state).ok, JSON.stringify(checkStateInvariants(state)));
  assert.deepEqual(host.bootstrap(), { ok: true });
  return host;
}

function submit(host: LocalGameHost, payload: Record<string, unknown> = {}, role: Role = "insurgent") {
  const prompt = host.getWireDecisionRequest(role)!;
  const result = host.submitSessionDecision(role, {
    decisionToken: prompt.decisionToken, action: { kind: prompt.kind, payload },
  });
  assert.ok(result.ok, JSON.stringify(result));
}

function checkpoint(host: LocalGameHost) {
  const cp = decodeScv3SaveEnvelope(host.exportScv3Save(header));
  assert.equal(cp.tierBodyKind, "province_checkpoint_suffix");
  return cp;
}

test("post-bootstrap checkpoint, repeated restore and stale token rejection", () => {
  const host = makeHost();
  const initial = checkpoint(host);
  const fresh = makeHost();
  fresh.importScv3Save(host.exportScv3Save(header));
  assert.equal(fresh.getStateHash(), host.getStateHash());
  assert.equal(fresh.getWireDecisionRequest("insurgent")!.promptOrdinal, 1);
  const catalog = fresh.getRoleView("insurgent").catalog;
  assert.deepEqual(catalog.scheduledReinforcements, scenario.reinforcements);
  assert.ok(catalog.entrySystems && catalog.startingForceCountsByRole && catalog.startingForceAffinitiesByRole);
  assert.equal(fresh.getReplayHeader().rng.initializationVersion, 3);
  assert.equal(initial.checkpointBaseState.revision, 0);
  assert.ok(initial.checkpointBaseState.activeDecisionWindow);
  assert.deepEqual(initial.recentActionSuffix, []);
  submit(host);
  assert.equal(checkpoint(host).recentActionSuffix.length, 1);
  const save = host.exportScv3Save(header);
  const tokens = new Set<string>();
  for (let i = 0; i < 3; i++) {
    const before = host.getWireDecisionRequest("insurgent")!;
    tokens.add(before.decisionToken);
    host.importScv3Save(save);
    const after = host.getWireDecisionRequest("insurgent")!;
    assert.equal(after.promptOrdinal, before.promptOrdinal);
    assert.ok(!tokens.has(after.decisionToken));
    for (const decisionToken of tokens) assert.equal(host.submitSessionDecision("insurgent", {
      decisionToken, action: { kind: before.kind, payload: {} },
    }).ok, false);
  }
  const hash = host.getStateHash();
  assert.throws(() => host.importScv3Save(save.slice(0, -2) + "xx"));
  assert.equal(host.getStateHash(), hash);
  submit(host);
});

test("hub, undo, pass, rewind, reload and fresh replay synchronize both seats", async () => {
  const host = makeHost();
  const seat = host.createSeatClient("insurgent");
  const original = host.getWireDecisionRequest("insurgent")!;
  const hash = host.getStateHash();
  assert.ok(host.focusHubTab("insurgent", "ops.prisoners"));
  assert.equal(host.getStateHash(), hash);
  assert.equal(host.getWireDecisionRequest("insurgent")!.decisionToken, original.decisionToken);
  assert.equal((await seat.getView()).observed.visiblePrompts![0]!.draftResumeKey, original.draftResumeKey);
  submit(host);
  assert.equal(host.getActionLog()[0]?.gameAction?.kind, "ops.prisoners");
  assert.ok((await seat.undo((await seat.getView()).view)).ok);
  submit(host, { pass: true });
  assert.ok((await seat.getUndoStatus()).phaseRewindAvailable);
  const before = roles.map(role => host.getViewRevision(role));
  const seq = roles.map(role => host.getObservedStateV2(role).obsSeq);
  assert.ok((await seat.rewindPhase!((await seat.getView()).view)).ok);
  assert.equal(host.getActionLog().at(-1)?.action.type, "system.phaseRewind");
  roles.forEach((role, i) => {
    assert.equal(host.getViewRevision(role), before[i]! + 1);
    assert.ok(host.getObservedStateV2(role).obsSeq > seq[i]!);
    assert.equal(host.getObservedStateV2(role).phase, phase);
  });
  host.focusHubTab("insurgent", "ops.prisoners");
  host.importScv3Save(host.exportScv3Save(header));
  submit(host);
  const fresh = makeHost();
  for (const rec of host.getActionLog()) assert.ok(fresh.replayRecordedAction(rec).ok);
  assert.equal(fresh.getStateHash(), host.getStateHash());
});

test("only empty phases without irreversible transitions can be rewound", () => {
  for (const barrier of ["rng", "card", "disclose", "turn", "prior"]) {
    const host = makeHost();
    if (barrier === "prior") submit(host);
    submit(host, { pass: true, [barrier]: true });
    assert.equal(host.getUndoStatusForRole("insurgent").phaseRewindAvailable, false, barrier);
  }
});

test("64 actions compact the prefix and preserve undo with an empty suffix", async () => {
  const host = makeHost();
  for (let n = 1; n <= 64; n++) submit(host);
  const cp = checkpoint(host);
  assert.equal(cp.checkpointBaseState.revision, 64);
  assert.deepEqual(cp.checkpointBaseState.events, []);
  assert.deepEqual(cp.checkpointBaseState.eventVisibilityBySeq, {});
  assert.deepEqual(cp.recentActionSuffix, []);
  assert.ok(cp.checkpointBaseContinuation["interveningAction"]);
  assert.equal(cp.checkpointBaseHash, computeStateHashV3(cp.checkpointBaseState, { eventPrefixDigest: cp.eventPrefixDigest }));
  const fresh = makeHost();
  fresh.importScv3Save(host.exportScv3Save(header));
  const seat = fresh.createSeatClient("insurgent");
  const window = await seat.getRetainedPlaybackWindow!();
  assert.deepEqual(foldObservations(window.baseObservation, window.v2Deltas), fresh.getObservedStateV2("insurgent"));
  assert.equal(fresh.getObservationBatch("insurgent", 0).events[0]?.kind, "resync_snapshot");
  assert.ok((await seat.undo((await seat.getView()).view)).ok);
  assert.ok(fresh.concede("hegemony").ok);
  assert.equal(fresh.getPostMatchDisclosure("insurgent")?.totalAuthoritativeActions, 66);
});

test("simultaneous commitments straddle rollover in either seat order", () => {
  for (const first of roles) {
    const second = first === "insurgent" ? "hegemony" : "insurgent";
    for (const start of [62, 63]) {
      const host = makeHost({}, start);
      for (let n = 0; n < start; n++) submit(host);
      submit(host, {}, first);
      const fresh = makeHost({}, start);
      fresh.importScv3Save(host.exportScv3Save(header));
      assert.equal(fresh.getWireDecisionRequest(first), null);
      submit(fresh, {}, second);
      submit(host, {}, second);
      assert.equal(fresh.getStateHash(), host.getStateHash());
      if (start === 62) submit(fresh, {}, first);
    }
  }
});

const surface: Partial<StarSystemBoardState> = {
  planets: { p: { id: "p", controlState: "hegemony_controlled", loyalty: 1, coupMarker: false,
    pdbLevel: 1, pdbStatus: "up", popularSurgeEnvironId: null, environIds: ["e"] } },
  environs: { e: { id: "e", planetId: "p", hasInsurgentCamp: false, campUsableTurn: null,
    reactionEligible: false, reactionUsed: false, missionPhaseFlags: {
      blockEnemySearch: false, blockCreatures: false, blockBonusDraws: false,
      extraBonusDraws: 0, usedFirstIgnoreEventTagsByGroup: {},
    } } },
};
const unit: UnitState = {
  id: "unit_1", templateId: "ship", role: "insurgent", environId: "e", status: "on_map",
  originEnvironId: null, movedThisSegment: false, reactedThisSegment: false, revealed: true,
};

test("Province aliases authorize only projected handles and replay uses canonical actions", () => {
  const board = { ...surface, units: { unit_1: unit } };
  const host = makeHost(board);
  const view = host.getRoleView("insurgent");
  const entry = view.observed.planets![0]!.environs[0]!.military[0]!;
  assert.equal(entry.kind, "revealed_unit");
  assert.match(entry.unitId, /^vh_u_/);
  const request = host.getWireDecisionRequest("insurgent")!;
  for (const unitId of ["unit_1", "vh_u_999", "vh_g_1"]) {
    assert.equal(host.submitSessionDecision("insurgent", { decisionToken: request.decisionToken,
      action: { kind: request.kind, payload: { unitId } } }).ok, false);
  }
  submit(host, { unitId: entry.unitId });
  const record = host.getActionLog()[0]!;
  assert.equal(record.gameAction!.payload["unitId"], "unit_1");
  const fresh = makeHost(board);
  assert.ok(fresh.replayRecordedAction(record).ok);
  assert.equal(fresh.getStateHash(), host.getStateHash());
});

test("concession freezes scoring before returning space entities and preserves surface custody", () => {
  const guard: OperativeState = { id: "guard", role: "insurgent", lane: "mission_stack", environId: "e",
    wounds: 0, detected: false, actedThisTurn: false, disabledThisPhase: false, movedThisSegment: false,
    transportId: "shuttle", guardedById: null, activeModifiers: [] };
  const shuttle = { id: "shuttle", role: "insurgent", zone: "on_map", environId: "e", ownerOperativeId: "guard",
    pendingNonRepairableReturnAtCheckpoint: true, damaged: true, movedThisSegment: false } as const;
  const pilot = { ...guard, id: "pilot", environId: null, planetId: "p", transportId: "courier" };
  const prisoner = { ...guard, id: "prisoner", role: "hegemony", lane: "prisoner",
    guardedById: "guard", transportId: null } as const;
  const board: Partial<StarSystemBoardState> = { ...surface,
    units: { unit_1: unit, unit_2: { ...unit, id: "unit_2", status: "in_orbit", planetId: "p", environId: null },
      unit_3: { ...unit, id: "unit_3", status: "in_drift", driftSystemId: "s", environId: null },
      unit_4: { ...unit, id: "unit_4", status: "loaded_cargo", carrierUnitId: "unit_2", environId: null },
      unit_5: { ...unit, id: "unit_5", status: "off_map_reserve", environId: null },
      unit_6: { ...unit, id: "unit_6", status: "in_transit", environId: null } },
    operatives: { guard, pilot, prisoner,
      flying: { ...guard, id: "flying", lane: "in_transit", environId: null, transportId: "flight" },
      captive: { ...prisoner, id: "captive", environId: null, planetId: "p", guardedById: "pilot" },
      lost: { ...guard, id: "lost", lane: "eliminated", environId: null, transportId: null },
      drift: { ...guard, id: "drift", environId: null, driftSystemId: "s", transportId: null } },
    transports: { shuttle, flight: { ...shuttle, id: "flight", zone: "in_transit",
      environId: null, ownerOperativeId: "flying" }, courier: { ...shuttle, id: "courier", ownerOperativeId: "pilot",
      zone: "in_orbit", environId: null, planetId: "p" } },
    province: { clock, economy: { poolRemainingByTemplate: { ship: 3 }, pendingPurchases: ["order"] },
      hq: { mode: "relocatable_extension", locationEnvironId: "e", locationPlanetId: "p", destroyed: false,
        hqRevealed: true, inTransit: null, cooldownRemainingPlayerTurns: 0, excludedPlanetIds: [], nextFactSeq: 2,
        hegemonyImmutableFacts: [{ id: "hq_fact_1", kind: "hq_confirmed", text: "Located", turn: 1, playerTurnOrdinal: 1 }] } },
  };
  const host = makeHost(board);
  const result = host.concede("insurgent");
  assert.ok(result.ok);
  const state = host.getStateSnapshot();
  assert.deepEqual(checkStateInvariants(state), { ok: true });
  const terminal = state.board!;
  assert.equal(result.outcome.insurgentVp, 8);
  assert.equal(result.outcome.vpThreshold, 19);
  assert.equal(result.outcome.terminalCapturedCountsByRole!.hegemony, 2);
  assert.equal(result.outcome.terminalScoreContributions!.captives, 8);
  assert.equal(result.outcome.endedAtPhase, phase);
  assert.equal(result.outcome.endedAtTurn, 1);
  assert.equal(result.outcome.endedAtTurnSlot, clock.turnSlot);
  assert.equal(result.outcome.endedAtActiveTurnRole, "insurgent");
  assert.equal(terminal.province!.clock.strategicStage, "game_over");
  assert.equal(terminal.province!.economy!.poolRemainingByTemplate!["ship"], 8);
  assert.deepEqual(terminal.units["unit_1"], unit);
  for (const id of ["unit_2", "unit_3", "unit_4", "unit_5", "unit_6"]) assert.equal(terminal.units[id]!.status, "pool");
  for (const id of ["drift", "pilot", "captive", "flying"]) assert.equal(terminal.operatives[id]!.lane, "reserve");
  assert.equal(terminal.operatives["lost"]!.lane, "eliminated");
  assert.deepEqual(terminal.operatives["guard"], guard);
  assert.deepEqual(terminal.operatives["prisoner"], prisoner);
  assert.deepEqual(terminal.transports["shuttle"], { ...shuttle, pendingNonRepairableReturnAtCheckpoint: false });
  assert.equal(terminal.transports["flight"]!.zone, "deck");
  assert.equal(terminal.transports["courier"]!.zone, "deck");
  assert.equal(terminal.transports["courier"]!.pendingNonRepairableReturnAtCheckpoint, false);
  const pilotFlag = (h: LocalGameHost) => h.getObservedStateV2("insurgent").planets[0]!.environs[0]!
    .operatives.find(o => o.id === "guard")!.transportPendingNonRepairableReturnAtCheckpoint;
  assert.equal(pilotFlag(host), false);
  const disclosure = host.getPostMatchDisclosure("hegemony")!;
  assert.equal(disclosure.secretBaseLocationId, "e");
  assert.equal(disclosure.secretBaseRevealed, true);
  assert.equal(disclosure.provinceDisclosure!.hqHistory.length, 1);
  const restored = makeHost(board);
  restored.importScv3Save(host.exportScv3Save(header));
  assert.deepEqual(restored.getPostMatchDisclosure("hegemony"), disclosure);
  assert.equal(pilotFlag(restored), false);
  assert.equal(restored.getStateHash(), host.getStateHash());
});

test("legacy wrapper preserves original text and rotates only live tokens", () => {
  const host = createStarSystemSession(campaign, scenario.id, "seed").host;
  const role = roles.find(r => host.getWireDecisionRequest(r))!;
  assert.equal(host.getRoleView(role).catalog.entrySystems, undefined);
  assert.equal(host.getWireDecisionRequest(role)?.draftResumeKey, undefined);
  const blob = host.exportSave();
  const save = host.exportScv3Save(header);
  const cp = decodeScv3SaveEnvelope(save);
  assert.equal(cp.tierBodyKind, "star_system_full_genesis");
  assert.equal(host.exportScv3Save({ header, scv2Blob: cp.scv2Blob }), save);
  const tokens = new Set<string>();
  for (const restore of [() => host.importSave(blob), () => host.importScv3Save(save), () => host.importSave(blob)]) {
    const before = host.getWireDecisionRequest(role)!;
    tokens.add(before.decisionToken);
    restore();
    const after = host.getWireDecisionRequest(role)!;
    assert.equal(after.promptOrdinal, before.promptOrdinal);
    assert.ok(!tokens.has(after.decisionToken));
    assert.deepEqual(host.exportSave(), blob);
  }
  assert.throws(() => host.exportScv3Save({ header, scv2Blob: "scv2:" + "A".repeat(12 * 1024 * 1024) }),
    { code: "SAVE_TOO_LARGE" });
});

test("byte rollover and resync use viewer sequence numbers", () => {
  const host = makeHost();
  submit(host, { note: "x".repeat(32769) });
  assert.equal(checkpoint(host).checkpointBaseState.revision, 1);
  submit(host, { pass: true, turn: true });
  const batch = host.getObservationBatch("insurgent", 0);
  assert.equal(batch.events[0]?.kind, "resync_snapshot");
  assert.equal(batch.toSeq, host.getObservedStateV2("insurgent").obsSeq);
});

test("long alternating rewind lineage survives private and public rollover on both parities", () => {
  const host = makeHost();
  const rewind = (h: LocalGameHost) => {
    const result = h.rewindPhaseForRole("insurgent", h.getRoleView("insurgent").view);
    assert.ok(result.ok, JSON.stringify(result));
  };
  for (let n = 0; n < 1000; n++) {
    submit(host, { pass: true });
    if (n === 999) {
      const resumed = makeHost();
      resumed.importScv3Save(host.exportScv3Save(header));
      rewind(resumed);
      rewind(host);
      assert.equal(resumed.getStateHash(), host.getStateHash());
    } else rewind(host);
  }
  const cp = checkpoint(host);
  assert.ok(cp.eventPrefixDigest.lastCompactedSeq > 0);
  assert.equal(cp.eventPrefixDigest.lastCompactedSeq, cp.checkpointBaseState.board!.allocators.nextEventSeq - 1);
  assert.equal(cp.checkpointBaseState.events!.length, 0);
  const fresh = makeHost();
  fresh.importScv3Save(host.exportScv3Save(header));
  assert.equal(fresh.getStateHash(), host.getStateHash());
  assert.equal(host.exportFullGenesisReplay().actions.length, 2000);
  for (const role of roles) {
    const window = host.getRetainedPlaybackWindowForRole(role);
    assert.ok(window.replayFloorObsSeq > 0);
    assert.equal(host.getRoleView(role).replayFloor?.obsSeq, window.replayFloorObsSeq);
    assert.equal(host.getObservationBatch(role, window.replayFloorObsSeq - 1).events[0]?.kind, "resync_snapshot");
    assert.notEqual(host.getObservationBatch(role, window.replayFloorObsSeq).events[0]?.kind, "resync_snapshot");
    assert.deepEqual(foldObservations(window.baseObservation, window.v2Deltas), host.getObservedStateV2(role));
  }
});

test("rollover undo retains intervening barriers and monotone event offsets", () => {
  const host = makeHost();
  submit(host);
  assert.ok(host.undoForRole("insurgent", host.getRoleView("insurgent").view).ok);
  for (let n = 2; n < 64; n++) submit(host);
  const cp = checkpoint(host);
  assert.equal(cp.eventPrefixDigest.lastCompactedSeq, 1);
  assert.deepEqual((cp.checkpointBaseContinuation["undoState"] as { interveningBarrierSummary: unknown }).interveningBarrierSummary,
    { rngDrawDelta: 0, cardDrawn: false, hiddenDisclosure: false, phaseBoundaryCrossed: false, opponentVisibleEventDelta: 0 });
  const fresh = makeHost();
  fresh.importScv3Save(host.exportScv3Save(header));
  assert.ok(fresh.undoForRole("insurgent", fresh.getRoleView("insurgent").view).ok);
  assert.equal(fresh.getObservedState("insurgent").eventCursor, 2);
  assert.equal(fresh.getEventsForRole("insurgent", 1)[0]!.seq, 2);
  assert.equal(fresh.getObservedState("hegemony").eventCursor, 0);
});
