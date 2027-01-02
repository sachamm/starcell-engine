import assert from "node:assert/strict";
import test from "node:test";
import type { CampaignPack, ScenarioDef } from "../../../engine/core/campaign.js";
import { LocalGameHost } from "../../../engine/core/host.js";
import { runScheduler } from "../../../engine/core/scheduler/runner.js";
import type { GameState, OperativeState } from "../../../engine/core/state.js";
import { projectPromptContext } from "../../../engine/core/projection/prompt-allowlist.js";
import { loadCampaignPackFromDir } from "../../../engine/loader/node.js";
import { compileRuleset } from "../../../engine/rules/compile.js";
import { composeProvinceKernel } from "../../../engine/rules/province/kernel.js";
import { createProvinceInitialState } from "../../../engine/rules/province/session.js";
import type { ProvinceBoard } from "../../../engine/rules/province/types.js";
import { createMockIntentKernel } from "../../fixtures/mock-kernels/index.js";

const loaded = loadCampaignPackFromDir("examples/minimal-sandbox");
assert.ok(loaded.ok);
const base = loaded.value;
const system = base.galaxy.systems[0]!;
const planet = system.planets[0]!;
const planets = ["home", "capital", "frontier"].map(id => ({ ...planet, id, forcePointValue: 2,
  isProvincialCapital: id === "capital", environs: [{ ...planet.environs[0]!, id: id + "_e", isHqEligible: true }] }));

function fixture(alternate = false, window?: "end_of_hegemony_player_turn" | "end_of_game_turn", roster = false) {
  const source = base.scenarios[0]!;
  const scenario: ScenarioDef = { ...source, id: "province_test", activeSystemIds: [system.id],
    ruleset: { ...source.ruleset, tier: "province", hqMode: "relocatable_extension",
      allowStationaryOrbitalInterception: !alternate,
      variantFlags: { ...source.ruleset.variantFlags, alternateControlConversion: alternate } },
    startingForcePoints: { insurgent: 7, hegemony: 9 },
    provinceSetup: { recurringFpSchedule: { mode: "controlled_planet_fp_sum" },
      insurgentZeroControlledStartPolicy: "reject" },
    planetOverrides: { home: { controlState: "insurgent_controlled" }, frontier: { controlState: "rebellion", pdbStatus: "up" },
      capital: { controlState: "hegemony_controlled" } },
    startingForces: { insurgent: { units: [], operativeIds: roster ? ["medic"] : [], transportIds: [], possessionIds: [] },
      hegemony: { units: [], operativeIds: [], transportIds: [] } },
    reinforcements: [], turnLimit: 2,
    victoryConditionAst: {
      terminalPrecedence: window ? ["control", "deadline"] : ["deadline"],
      instantPredicates: window ? [{ id: "control", winner: "insurgent", evaluationWindow: window,
        condition: { kind: "any_planet_controlled", role: "insurgent" } }] : [],
      endOfGameScoring: { id: "deadline", evaluationWindow: "end_of_game_turn", turnDeadline: 2,
        tieBreaker: "hegemony", deadlineScoreThreshold: { role: "insurgent", minScore: 2 },
        schedules: [{ scoringRole: "insurgent", metric: "planets_in_control_state", weight: 1,
          controlStates: ["insurgent_controlled"], subject: { kind: "all_planets" } }] },
    } };
  const campaign: CampaignPack = { ...base, scenarios: [scenario], units: [],
    characters: [{ ...base.characters[0]!, id: "medic", role: "insurgent", traits: [{
      id: "heal", label: "Heal", boostable: false, trigger: "turn_start",
      effects: [{ kind: "heal_operatives", amount: "all", scope: "same_stack" }],
    }] }],
    missions: base.missions.map(m => ({ ...m, availableTiers: ["province"] })),
    galaxy: { ...base.galaxy, populationHomeworlds: {}, systems: [{ ...system, planets }] } };
  const initial = createProvinceInitialState({ campaign, scenarioId: scenario.id, seed: 27 });
  const kernel = composeProvinceKernel({ campaign, ruleset: compileRuleset(scenario.ruleset) });
  return { initial, kernel };
}

function makeHost(...args: Parameters<typeof fixture>) {
  const { initial, kernel } = fixture(...args);
  // Isolate the shared intent builder. All scheduler, frame, projection and replay paths are live.
  const host = new LocalGameHost(initial, { kernel: { ...kernel, intents: createMockIntentKernel() } });
  assert.deepEqual(host.bootstrap(), { ok: true });
  return host;
}

test("unmodified Province kernel restores its first private setup decision", () => {
  const { initial, kernel } = fixture();
  const host = new LocalGameHost(initial, { kernel });
  assert.deepEqual(host.bootstrap(), { ok: true });
  const request = host.getWireDecisionRequest("insurgent")!;
  assert.equal(request.kind, "hq.setupSelect");
  assert.equal(host.getWireDecisionRequest("hegemony"), null);
  const restored = new LocalGameHost(initial, { kernel });
  assert.deepEqual(restored.bootstrap(), { ok: true });
  restored.importScv3Save(host.exportScv3Save({ slotId: "setup", publicationId: "province_setup_01", generation: 1 }));
  assert.equal(restored.getStateHash(), host.getStateHash());
  assert.deepEqual(restored.getWireDecisionRequest("insurgent")!.context, request.context);
});

test("character and mission passes return to the Province clock", () => {
  const host = makeHost(false, undefined, true);
  for (const expected of ["hq.setupSelect", "province.purchaseUnits", "province.upgradePdb", "space.move",
    "ops.move", "landing.surfaceMove", "missions.assign"]) assert.equal(act(host), expected);
  const next = host.getStateSnapshot();
  assert.equal(next.phase, "reinforcements_and_fp");
  assert.equal(next.activeTurnRole, "hegemony");
});

test("scheduled off-map deployment reaches orbit before voluntary movement and is counted once", () => {
  const { kernel: template } = fixture();
  const pack = template.context.campaign;
  const scenario: ScenarioDef = { ...pack.scenarios[0]!, startingForcePoints: { insurgent: 0, hegemony: 0 },
    reinforcements: [{ id: "arrival", role: "insurgent", unitTemplateId: "ship", count: 1,
      trigger: { kind: "on_turns", turns: [1] } }] };
  const campaign: CampaignPack = { ...pack, scenarios: [scenario],
    galaxy: { ...pack.galaxy, systems: pack.galaxy.systems.map(s => ({ ...s, offMapEntryRoutes: [
      { routeId: "route", externalSystemId: "outside", entrySystemId: s.id, entryJumpDistance: 1 },
    ] })) },
    factions: { ...pack.factions, factions: pack.factions.factions.map(f => ({ ...f, provinceUnitPoolLimits: { ship: 1 } })) },
    units: [{ id: "ship", name: "Ship", role: "insurgent", category: "line", mobile: true,
      spaceCombat: 4, spaceCapable: true, environCombat: 1, forcePointCost: 1, hiddenStrength: true,
      availableTiers: ["province"] }] };
  const kernel = composeProvinceKernel({ campaign, ruleset: template.context.ruleset });
  let state: GameState = createProvinceInitialState({ campaign, scenarioId: scenario.id, seed: 27 });
  const advance = (payload?: Record<string, unknown>) => {
    const window = state.activeDecisionWindow;
    const result = runScheduler(state, kernel,
      payload && window?.mode === "single" ? { kind: "action", role: "insurgent",
        action: { kind: window.prompt.kind, payload: { role: "insurgent", ...payload } } } : undefined);
    assert.ok(result.ok, result.ok ? "" : result.message);
    state = result.state;
    return state.activeDecisionWindow?.mode === "single" ? state.activeDecisionWindow.prompt.kind : undefined;
  };
  assert.equal(advance(), "hq.setupSelect");
  assert.equal(advance({ planetId: "home", environId: "home_e" }), "province.deployReinforcements");
  const unitIds = Object.keys(state.board!.units);
  assert.equal(advance({ deploymentKind: "scheduled_reinforcement", placements: [{ unitIds, destination: {
    kind: "off_map_entry", entryRouteId: "route", entrySystemId: system.id, targetSystemId: system.id,
    targetPlanetId: "home", destination: { kind: "orbit", planetId: "home" },
  } }] }), "province.purchaseUnits");
  assert.equal(state.board!.publicScheduledReinforcementsDeliveredByTemplate?.insurgent["ship"], undefined);
  assert.equal(advance({ pass: true }), "province.upgradePdb");
  assert.equal(advance({ pass: true }), "space.move");
  const board = state.board as ProvinceBoard;
  assert.equal(board.units[unitIds[0]!]!.status, "in_orbit");
  assert.equal(board.units[unitIds[0]!]!.movedThisSegment, true);
  assert.deepEqual(board.province.committedEntryOrders, []);
  assert.equal(board.publicScheduledReinforcementsDeliveredByTemplate?.insurgent["ship"], 1);
});

function act(host: LocalGameHost) {
  const state = host.getStateSnapshot();
  const { clock } = (state.board as ProvinceBoard).province;
  assert.deepEqual([state.turn, state.phase, state.activeTurnRole, state.board!.activeTurnPhase],
    [clock.gameTurn, clock.phase, clock.activeRole, clock.phase]);
  const role = clock.activeRole;
  const prompt = host.getWireDecisionRequest(role)!;
  assert.ok(prompt, clock.phase);
  const payload = prompt.kind === "hq.setupSelect" ? { planetId: "home", environId: "home_e" } : { role, pass: true };
  const result = host.submitSessionDecision(role, { decisionToken: prompt.decisionToken, action: { kind: prompt.kind, payload } });
  assert.ok(result.ok, prompt.kind + " " + JSON.stringify(result));
  return prompt.kind;
}

for (const alternate of [false, true]) test("live Province setup, checkpoint, turn two and deadline, alternate=" + alternate, () => {
  const host = makeHost(alternate);
  assert.equal(act(host), "hq.setupSelect");
  const board = () => host.getStateSnapshot().board as ProvinceBoard;
  assert.deepEqual(board().province.economy.forcePointsByRole, { insurgent: 2, hegemony: 0 });
  const sequence = ["province.purchaseUnits", "province.upgradePdb", "space.move", "landing.surfaceMove"];
  for (const role of ["insurgent", "hegemony"]) {
    assert.equal(board().province.clock.activeRole, role);
    for (const kind of sequence) assert.equal(act(host), kind);
  }
  assert.equal(board().province.clock.gameTurn, 2);
  assert.equal(board().province.clock.playerTurnOrdinal, 3);
  assert.equal(board().province.clock.phase, "reinforcements_and_fp");
  assert.equal(board().planets["frontier"]!.controlState, alternate ? "rebellion" : "insurgent_controlled");
  assert.deepEqual(board().province.economy.forcePointsByRole, { insurgent: alternate ? 2 : 4, hegemony: 0 });
  assert.deepEqual(board().province.economy.pdbUpgradesThisTurn, {});
  const fresh = makeHost(alternate);
  const save = host.exportScv3Save({ slotId: "slot", publicationId: "province_test_01", generation: 1 });
  fresh.importScv3Save(save);
  assert.equal(fresh.getStateHash(), host.getStateHash());
  for (const kind of [...sequence, ...sequence]) {
    assert.equal(act(host), kind);
    assert.equal(act(fresh), kind);
    assert.equal(fresh.getStateHash(), host.getStateHash());
  }
  assert.equal(board().province.clock.phase, "game_over");
  assert.equal(board().outcome?.winner, alternate ? "hegemony" : "insurgent");
  assert.equal(board().outcome?.winningPredicateId, "deadline");
  assert.equal(board().outcome?.endedAtTurn, 2);
  const replay = makeHost(alternate);
  for (const record of host.getActionLog()) assert.ok(replay.replayRecordedAction(record).ok);
  assert.equal(replay.getStateHash(), host.getStateHash());
});

for (const window of ["end_of_hegemony_player_turn", "end_of_game_turn"] as const)
  test("checkpoint evaluates " + window + " before the deadline", () => {
    const host = makeHost(false, window);
    for (let i = 0; i < 9; i++) act(host);
    const outcome = host.getStateSnapshot().board!.outcome;
    assert.equal(outcome?.winningPredicateId, "control");
    assert.equal(outcome?.endedAtTurn, 1);
    assert.equal(outcome?.endedAtTurnSlot, 2);
  });

test("Province prompt fields are closed, typed and tier scoped", () => {
  const options = { isProvince: true };
  const battle = { targetKind: "open_fleet", mandatory: false };
  assert.deepEqual(projectPromptContext("space.declareBattle", battle), {});
  assert.deepEqual(projectPromptContext("space.declareBattle", { ...battle, private: true }, options), battle);
  assert.deepEqual(projectPromptContext("space.declareBattle", { targetKind: "hidden", mandatory: 1 }, options), {});
  assert.deepEqual(projectPromptContext("landing.blockadeSelect", { landingUnitIds: ["u", {}],
    publicEnemyBlockCandidateCount: 251, targetEnvironId: null, hiddenBlockers: ["a"] }, options), {});
  assert.deepEqual(projectPromptContext("space.allocateLosses", { source: { kind: "raking_fire", crossingId: "x",
    secret: true }, lossBudget: 2 }, options), { source: { kind: "raking_fire", crossingId: "x" }, lossBudget: 2 });
});

test("active healing stays within one surface, orbital or drift stack and honors maintenance", () => {
  const { initial, kernel } = fixture();
  const { province } = initial.board;
  const clock = { ...province.clock, phase: "active_healing", activeRole: "insurgent",
    strategicStage: "player_turn", playerTurnOrdinal: 3, gameTurn: 2 } as const;
  const op = (id: string, location: Partial<OperativeState>): OperativeState => ({
    id, role: "insurgent", lane: "mission_stack", wounds: 1, environId: null, guardedById: null,
    transportId: null, detected: false, actedThisTurn: false, movedThisSegment: false, disabledThisPhase: false,
    activeModifiers: [], ...location,
  });
  const drift = (operativeIds: string[]) => ({ operativeIds, memberUnitIds: [], transportIds: [],
    enteredPlayerTurnOrdinal: 1, driftSystemId: system.id, originSystemId: system.id, severity: "minor" as const });
  for (const [location, other] of [
    [{ environId: "home_e" }, { environId: "frontier_e" }],
    [{ planetId: "home", orbitalStackKind: "unintercepted" }, { planetId: "home", orbitalStackKind: "interception" }],
    [{ driftSystemId: system.id }, { driftSystemId: system.id }],
  ] as const) {
    const state = { ...initial, frameStack: [], board: { ...initial.board, operatives: {
      medic: op("medic", location), patient: op("patient", location), other: op("other", other),
    }, province: { ...province, clock, driftStacks: { drift_1: drift(["medic", "patient"]), drift_2: drift(["other"]) } } } };
    const offer = kernel.phaseDriver.advance(state, kernel);
    assert.equal(offer.step.kind, "await");
    assert.equal(offer.state.phase, "active_healing");
    const result = kernel.phaseDriver.advance(offer.state, kernel, { kind: "action", role: "insurgent",
      action: { kind: "turn.heal", payload: { medicOperativeId: "medic" } } });
    assert.equal(result.state.board!.operatives["patient"]!.wounds, 0);
    assert.equal(result.state.board!.operatives["other"]!.wounds, 1);
    assert.equal(result.state.phase, "interplanetary_movement");
    if ("driftSystemId" in location) {
      const config = kernel.context.ruleset.config;
      const ruleset = compileRuleset({ ...config, corrections: { ...config.corrections, driftAllowsMaintenanceActions: false } });
      const skipped = kernel.phaseDriver.advance(state, { ...kernel, context: { ...kernel.context, ruleset } });
      assert.equal(skipped.state.phase, "interplanetary_movement");
      assert.equal(skipped.state.board!.operatives["patient"]!.wounds, 1);
    }
  }
});
