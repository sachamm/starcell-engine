import assert from "node:assert/strict";
import test from "node:test";
import type { DecisionKind } from "../../engine/core/decisions.js";
import type { GameState, StarSystemBoardState, UnitState } from "../../engine/core/state.js";
import { LocalGameHost } from "../../engine/core/host.js";
import { createRngForTier } from "../../engine/core/rng-adapter.js";
import { decodeScv3SaveEnvelope } from "../../engine/core/replay.js";
import { deflateRaw, inflateRawExact, packPrivateBlock, unpackPrivateBlock,
  PROVINCE_CHECKPOINT_RAW_MAX_BYTES } from "../../engine/core/scv3-codec.js";
import { createInitialProvinceClock } from "../../engine/rules/province/fsm.js";
import { composeProvinceKernel } from "../../engine/rules/province/kernel.js";
import { createMockIntentKernel, createMockRuleContext } from "../fixtures/mock-kernels/index.js";
import { loadCampaignPackFromDir } from "../../engine/loader/node.js";

const loaded = loadCampaignPackFromDir("examples/minimal-sandbox");
assert.ok(loaded.ok);
const campaign = loaded.value;
const scenario = campaign.scenarios[0]!;
const header = { slotId: "slot", publicationId: "province_test_01", generation: 1 };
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

function makeHost(kind: DecisionKind = "ops.reorganize", context: Record<string, unknown> = {},
  mode: "events" | "surface" | "orbit" | "prompt" = "prompt") {
  const role = mode === "prompt" ? "hegemony" : "insurgent";
  const withCargo = mode === "surface" || mode === "orbit";
  const units: Record<string, UnitState> = withCargo ? {
    unit_1: { ...unit, revealed: false, ...(mode === "orbit" && {
      status: "in_orbit", planetId: "p", environId: null,
    }) },
    unit_2: { ...unit, id: "unit_2", status: "loaded_cargo", carrierUnitId: "unit_1", environId: null },
  } : {};
  const board: StarSystemBoardState = {
    activeTurnPhase: phase, province: { clock }, turnLimit: 9, planets: {}, environs: {},
    operatives: {}, possessions: {}, transports: {}, missionGroups: {}, intelObjective: { insurgent: false, hegemony: false },
    startingOperativeCountByRole: { insurgent: 0, hegemony: 0 }, queuedReinforcements: [],
    oncePerGameCreaturesUsed: [], itemRespondOptOutsByRole: { insurgent: [], hegemony: [] }, outcome: null,
    allocators: { nextEntitySeq: 20, nextEventSeq: 1, nextFrameSeq: 2, nextPromptSeq: 2, nextGrantSeq: 1 },
    ...(withCargo && surface), units,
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
        const n = s.revision + (input ? 1 : 0);
        const b = s.board!;
        const seq = b.allocators.nextEventSeq;
        const emit = mode === "events" && input && (n === 1 || n === 66 || n === 521);
        return {
          state: { ...s, ...(emit && {
            events: [...(s.events ?? []), { id: "evt_" + seq, seq, turn: 1, phase,
              kind: "possession.acquired", visibility: "insurgent" as const, actorRole: "insurgent" as const,
              payload: { possessionId: "item_" + seq, operativeId: "op_1" } }],
            board: { ...b, allocators: { ...b.allocators, nextEventSeq: seq + 1 } },
          }), ...(mode === "orbit" && {
            board: { ...b, units: { ...units, unit_1: { ...units["unit_1"]!, revealed: n % 2 === 1 } } },
          }) },
          step: { kind: "await", frame, decision: { mode: "single",
            prompt: { role, kind, promptId: "ask_" + n, context } } },
        };
      },
    },
  } });
  assert.deepEqual(host.bootstrap(), { ok: true });
  return host;
}

function submit(host: LocalGameHost) {
  const prompt = host.getWireDecisionRequest("insurgent")!;
  const result = host.submitSessionDecision("insurgent", {
    decisionToken: prompt.decisionToken, action: { kind: prompt.kind, payload: {} },
  });
  assert.ok(result.ok, JSON.stringify(result));
}

for (const kind of ["event.chooseForce", "event.chooseOption", "missions.chooseTarget"] as const) {
  test(kind + " redacts the phasing seat's private fields on both prompt paths", () => {
    const hidden = { groupId: "group", missionCode: "A", memberIds: ["op"], accumulatedLetters: 1,
      isCamp: true, remainingGroupIds: ["other"], choicePathOrdinal: 1, cardId: "card", eventId: "event" };
    const host = makeHost(kind, { ...hidden, planetId: "p" });
    const wire = host.getWireDecisionRequest("hegemony")!.context;
    assert.equal(wire["planetId"], "p");
    assert.deepEqual(host.getObservedState("hegemony").visiblePrompts![0]!.context, wire);
    for (const key of Object.keys(hidden)) assert.ok(!Object.hasOwn(wire, key), key);
  });
}

test("squad attackers are private and reinforcement details remain available", () => {
  const host = makeHost("opcombat.engage", { source: "squad", attackerIds: ["op"] });
  assert.deepEqual(host.getWireDecisionRequest("hegemony")!.context, { source: "squad" });
  assert.deepEqual(host.getObservedStateV2("hegemony").operativeCombatContext, { source: "squad" });
  const context = { deploymentKind: "queued", instanceId: "instance" };
  assert.deepEqual(makeHost("province.deployReinforcements", context).getWireDecisionRequest("hegemony")!.context, context);
});

test("private checkpoint preserves seat events and disclosures across suffix replay", async () => {
  const host = makeHost("ops.reorganize", {}, "events");
  const seat = host.createSeatClient("insurgent");
  submit(host);
  const first = await seat.getEvents(0);
  assert.equal(first.length, 1);
  for (let n = 2; n <= 65; n++) submit(host);
  assert.deepEqual(await seat.getEvents(0), first);
  assert.deepEqual(host.getEventsForRole("hegemony", 0), []);
  assert.equal(host.getObservedStateV2("insurgent").disclosedPossessionsByRole!.insurgent.length, 1);
  submit(host);
  const save = host.exportScv3Save(header);
  const decoded = decodeScv3SaveEnvelope(save);
  assert.equal(decoded.tierBodyKind, "province_checkpoint_suffix");
  assert.ok(decoded.checkpointBaseState.revision >= 64);
  const fresh = makeHost("ops.reorganize", {}, "events");
  fresh.importScv3Save(save);
  assert.deepEqual(fresh.getObservedStateV2("insurgent"), host.getObservedStateV2("insurgent"));
  assert.deepEqual(fresh.getEventsForRole("insurgent", 0), await seat.getEvents(0));
  assert.equal(fresh.getEventsForRole("insurgent", 1).length, 1);
  assert.deepEqual(fresh.getEventsForRole("hegemony", 0), []);
});

test("public replay rollover retains only post-floor events on import", () => {
  const host = makeHost("ops.reorganize", {}, "events");
  for (let n = 1; n <= 521; n++) submit(host);
  assert.ok(host.getRetainedPlaybackWindowForRole("insurgent").replayFloorObsSeq > 0);
  assert.deepEqual(host.getEventsForRole("insurgent", 0).map(e => e.seq), [3]);
  const save = host.exportScv3Save(header);
  host.importScv3Save(save);
  assert.deepEqual(host.getEventsForRole("insurgent", 0).map(e => e.seq), [3]);
  assert.equal(host.getObservedStateV2("insurgent").disclosedPossessionsByRole!.insurgent.length, 3);
});

test("concealed surface carrier has only a cargo handle across legacy and V2", () => {
  const host = makeHost("ops.reorganize", {}, "surface");
  const legacy = host.getObservedState("hegemony").planets![0]!.environs[0]!.military[0]!;
  assert.equal(legacy.kind, "concealed_stack");
  assert.match(legacy.cargoGroups![0]!.carrierHandle, /^vh_c_/);
  const v2 = host.getObservedStateV2("hegemony").planets[0]!.environs[0]!.military[0]!;
  assert.equal(v2.kind, "concealed_stack");
  assert.deepEqual(v2.cargoGroups, legacy.cargoGroups);
  const decoded = decodeScv3SaveEnvelope(host.exportScv3Save(header));
  assert.equal(decoded.tierBodyKind, "province_checkpoint_suffix");
  const base = decoded.seatStreamBasesByRole.hegemony as {
    aliases: { kind: string; next: number; entries: { rawKey: string }[] }[];
  };
  const aliases = base.aliases.find(a => a.kind === "unit")!;
  assert.equal(aliases.next, 2);
  assert.deepEqual(aliases.entries.map(e => e.rawKey), ["unit_2"]);
});

test("260 orbit contact rotations with cargo use bounded active slots", () => {
  const host = makeHost("ops.reorganize", {}, "orbit");
  const handles = new Set<string>();
  for (let n = 0; n <= 260; n++) {
    if (n) { submit(host); submit(host); }
    const contact = host.getObservedStateV2("hegemony").orbits!["p"]!.military.find(m => m.kind === "concealed_stack")!;
    assert.match(contact.cargoGroups![0]!.carrierHandle, /^vh_c_/);
    handles.add(contact.handle);
  }
  assert.equal(handles.size, 261);
});

test("raw inflation checks stored blocks, literals and overlapping matches before exceeding the budget", () => {
  const stored = Uint8Array.of(1, 2, 0, 253, 255, 65, 66);
  const literal = Uint8Array.of(115, 4, 0);
  const large = new Uint8Array(PROVINCE_CHECKPOINT_RAW_MAX_BYTES + 1);
  for (const [bytes, size] of [[stored, 2], [literal, 1], [deflateRaw(large), large.length]] as const) {
    assert.equal(inflateRawExact(bytes, size).data.length, size);
    assert.throws(() => inflateRawExact(bytes, size - 1), /decoded size/);
  }
  assert.throws(() => unpackPrivateBlock(packPrivateBlock(large)), /decoded size/);
});
