import assert from "node:assert/strict";
import test from "node:test";
import type { CampaignPack, ScenarioDef } from "../../../engine/core/campaign.js";
import { LocalGameHost } from "../../../engine/core/host.js";
import { projectPromptContext } from "../../../engine/core/projection/prompt-allowlist.js";
import { loadCampaignPackFromDir } from "../../../engine/loader/node.js";
import { compileRuleset } from "../../../engine/rules/compile.js";
import { composeProvinceKernel } from "../../../engine/rules/province/kernel.js";
import { createProvinceInitialState } from "../../../engine/rules/province/session.js";
import type { MaintenanceBoard } from "../../../engine/rules/province/sovereigns-and-repair.js";
import { DETECTION_COLUMNS } from "../../../engine/rules/queries/tables/detection.js";
import { HIDING_ROWS, SEARCH_COLUMNS } from "../../../engine/rules/queries/tables/search.js";
import { createMockIntentKernel } from "../../fixtures/mock-kernels/index.js";

const loaded = loadCampaignPackFromDir("examples/minimal-sandbox");
assert.ok(loaded.ok);
const base = loaded.value;
const system = base.galaxy.systems[0]!;
const planet = system.planets[0]!;
const source = base.scenarios[0]!;
const scenario: ScenarioDef = { ...source, activeSystemIds: [system.id], activeSovereignIds: ["royal"],
  ruleset: { ...source.ruleset, tier: "province", hqMode: "relocatable_extension", tableOverrides: {
    detection: Object.fromEntries(DETECTION_COLUMNS.flatMap(c => [1,2,3,4,5,6].map(d => [c + ":" + d, "U"]))),
    search: Object.fromEntries(HIDING_ROWS.flatMap(r => SEARCH_COLUMNS.map(c => [r + ":" + c, "Found"]))),
  } },
  turnLimit: 2, startingForcePoints: { insurgent: 3, hegemony: 0 },
  provinceSetup: { recurringFpSchedule: { mode: "controlled_planet_fp_sum" }, insurgentZeroControlledStartPolicy: "reject" },
  planetOverrides: { home: { controlState: "insurgent_controlled" }, frontier: { controlState: "rebellion" },
    peer: { controlState: "hegemony_controlled", loyalty: 0 } },
  startingForces: { insurgent: { units: [], operativeIds: [], transportIds: [], possessionIds: [] },
    hegemony: { units: [], operativeIds: [], transportIds: [] } }, reinforcements: [],
  victoryConditionAst: { terminalPrecedence: ["found", "deadline"],
    instantPredicates: [{ id: "found", winner: "hegemony", evaluationWindow: "end_of_hegemony_player_turn",
      condition: { kind: "hq_revealed" } }],
    endOfGameScoring: { id: "deadline", turnDeadline: 2, evaluationWindow: "end_of_game_turn",
      schedules: [], tieBreaker: "hegemony" } },
};
const campaign: CampaignPack = { ...base, scenarios: [scenario], missions: [],
  galaxy: { ...base.galaxy, populationHomeworlds: {}, systems: [{ ...system,
    planets: ["home", "frontier", "peer"].map(id => ({ ...planet, id, forcePointValue: 2,
      isCentralGovernmentSeat: false, isProvincialCapital: false, starFaringPopulations: [],
      environs: [{ ...planet.environs[0]!, id: id + "_e", isHqEligible: true, resourceRating: 2 }] })) }] },
  sovereigns: [{ id: "royal", name: "Royal", homePlanetId: "home", homeEnvironId: "home_e", provinceId: "region",
    sovereignConfig: { activationThreshold: 2, alignmentEligibility: ["insurgent"] } }],
  factions: { ...base.factions, factions: base.factions.factions.map(f => ({ ...f, provinceUnitPoolLimits: { local: 2 } })) },
  units: [{ id: "local", name: "Local", role: "insurgent", category: "line", unitClass: "ground", mobile: false,
    spaceCombat: 0, environCombat: 1, forcePointCost: 1, hiddenStrength: false,
    availableTiers: ["province"], recruitmentSources: ["sovereign_local"] },
    { id: "guard_type", name: "Guard", role: "hegemony", category: "line", unitClass: "ground", mobile: false,
      spaceCombat: 0, environCombat: 1, forcePointCost: 1, hiddenStrength: false, availableTiers: ["province"] }],
  characters: [{ ...base.characters[0]!, role: "insurgent", id: "pilot", autoRepairAllStacked: true, navigation: 3 },
    { ...base.characters[1]!, role: "hegemony", id: "agent" }],
  possessions: { transports: [{ ...base.possessions.transports[0]!, id: "ship", nonRepairable: false }], possessions: [] },
};
const kernel = composeProvinceKernel({ campaign, ruleset: compileRuleset(scenario.ruleset) });
const initial = createProvinceInitialState({ campaign, scenarioId: scenario.id, seed: 27 });
const pilot = { id: "pilot", role: "insurgent", lane: "mission_stack", environId: "home_e", wounds: 0,
  detected: false, actedThisTurn: false, disabledThisPhase: false, movedThisSegment: false, guardedById: null,
  transportId: "ship", activeModifiers: [] } as const;
const ship = { id: "ship", role: "insurgent", zone: "on_map", environId: "home_e", ownerOperativeId: "pilot",
  damaged: false, movedThisSegment: false } as const;

function start(phase: "environ_military_combat" | "active_missions" | "control_checkpoint_recheck" | "hq_transit_init",
  prepare: (board: MaintenanceBoard) => MaintenanceBoard = b => b) {
  const checkpoint = phase === "control_checkpoint_recheck";
  const { province } = initial.board;
  const board = prepare({ ...initial.board, activeTurnPhase: phase, operatives: { pilot }, transports: { ship },
    province: { ...province, hq: { ...province.hq, locationEnvironId: "home_e", locationPlanetId: "home" },
      clock: { ...province.clock, phase, strategicStage: checkpoint ? "control_checkpoint" : "player_turn",
        segment: checkpoint ? "control_checkpoint" : "insurgent_turn", activeRole: checkpoint ? "hegemony" : "insurgent",
        turnSlot: checkpoint ? 2 : 1, playerTurnOrdinal: checkpoint ? 2 : 1 } } });
  // Exercise the live scheduler and projections independently of the parallel legal-action work.
  const host = new LocalGameHost({ ...initial, board, phase, activeTurnRole: board.province.clock.activeRole, frameStack: [] },
    { kernel: { ...kernel, intents: createMockIntentKernel() } });
  assert.deepEqual(host.bootstrap(), { ok: true });
  return host;
}
const boardOf = (host: LocalGameHost) => host.getStateSnapshot().board as MaintenanceBoard;
function act(host: LocalGameHost, expected: string, payload: Record<string, unknown>) {
  const role = host.getWireDecisionRequest("insurgent") ? "insurgent" : "hegemony";
  const prompt = host.getWireDecisionRequest(role)!;
  assert.equal(prompt?.kind, expected);
  const result = host.submitSessionDecision(role, { decisionToken: prompt.decisionToken, action: { kind: prompt.kind, payload } });
  assert.ok(result.ok, expected + " " + JSON.stringify(result));
}

test("checkpoint resumes after F3 without repeating expiry, conversion or transport return", () => {
  const make = () => start("control_checkpoint_recheck", b => ({ ...b,
    operatives: { pilot: { ...pilot, environId: null, planetId: "home" } },
    transports: { ship: { ...ship, zone: "in_orbit", environId: null, planetId: "home",
      pendingNonRepairableReturnAtCheckpoint: true, damaged: true },
      spare: { ...ship, id: "spare", zone: "in_orbit", planetId: "peer", environId: null, ownerOperativeId: null },
      drift: { ...ship, id: "drift", zone: "in_drift", driftSystemId: system.id, environId: null, ownerOperativeId: null } },
    province: { ...b.province, hq: { ...b.province.hq, cooldownRemainingPlayerTurns: 2 } } }));
  const host = make();
  assert.deepEqual(host.getStateSnapshot().frameStack?.map(f => f.kind), ["province_control_checkpoint", "province_domino_cascade"]);
  const b = boardOf(host);
  assert.equal(b.province.clock.phase, "control_checkpoint_cleanup");
  assert.equal(b.operatives["pilot"]!.environId, "home_e");
  assert.equal(b.transports["ship"]!.zone, "deck");
  assert.equal(b.transports["spare"]!.zone, "in_orbit");
  assert.equal(b.transports["drift"]!.zone, "in_drift");
  assert.equal(b.province.economy.forcePointsByRole.insurgent, 0);
  assert.equal(b.province.hq.cooldownRemainingPlayerTurns, 2);
  assert.equal(b.allocators.nextEventSeq, initial.board.allocators.nextEventSeq + 2);
  const fresh = make();
  fresh.importScv3Save(host.exportScv3Save({ slotId: "slot", publicationId: "checkpoint_test1", generation: 1 }));
  for (const h of [host, fresh]) {
    act(h, "missions.chooseTarget", { targetId: "peer", quotaSource: "system" });
    const next = boardOf(h);
    assert.equal(next.planets["peer"]!.loyalty, -1);
    assert.equal(next.province.hq.cooldownRemainingPlayerTurns, 1);
    assert.equal(next.province.clock.gameTurn, 2);
    assert.equal(next.province.clock.turnSlot, 1);
    assert.equal(next.province.clock.phase, "reinforcements_and_fp");
    for (const kind of ["planet.control_transition", "transport.non_repairable_returned_to_deck"])
      assert.equal(h.getStateSnapshot().events?.filter(e => e.kind === kind).length, 0);
  }
  const replay = make();
  for (const record of host.getActionLog()) assert.ok(replay.replayRecordedAction(record).ok);
  assert.equal(replay.getStateHash(), host.getStateHash());
  assert.equal(fresh.getStateHash(), host.getStateHash());
});

test("F3 at unrest suspends cleanup for rebellion placement before F2", () => {
  const host = start("control_checkpoint_recheck", b => ({ ...b,
    planets: { ...b.planets, peer: { ...b.planets["peer"]!, loyalty: -2 } } }));
  act(host, "missions.chooseTarget", { targetId: "peer", quotaSource: "system" });
  assert.deepEqual(host.getStateSnapshot().frameStack?.map(f => f.kind),
    ["province_control_checkpoint", "province_domino_cascade", "rebellion_spawn"]);
  assert.equal(boardOf(host).province.pendingDominoQueue?.[0]?.family, 2);
  act(host, "rebellion.purchase", { unitTemplateIds: [] });
  assert.equal(boardOf(host).planets["peer"]!.controlState, "rebellion");
  assert.equal(boardOf(host).province.planets["peer"]!.controlState, "rebellion");
  assert.equal(boardOf(host).province.clock.gameTurn, 2);
});

test("mission opening repairs a damaged personal transport and closes the window", () => {
  const host = start("active_missions", b => ({ ...b, transports: { ship: { ...ship, damaged: true } } }));
  act(host, "province.repairPossession", { itemKind: "transport", itemId: "ship",
    repairer: { kind: "operative", operativeId: "pilot" } });
  assert.equal(boardOf(host).transports["ship"]!.damaged, false);
  assert.equal(boardOf(host).province.clock.turnSlot, 2);
});

test("pending sovereign grant spends local budget once", () => {
  const host = start("active_missions", b => ({ ...b, province: { ...b.province,
    sovereigns: { royal: { ...b.province.sovereigns["royal"]!, status: "summoned", controller: "insurgent" } },
    pendingSovereignGrant: { sovereignId: "royal", role: "insurgent", environId: "home_e" } } }));
  act(host, "province.summonSovereign", { sovereignId: "royal", role: "insurgent", environId: "home_e",
    purchases: [{ unitTemplateId: "local", count: 1 }] });
  assert.equal(boardOf(host).province.pendingSovereignGrant, null);
  assert.equal(Object.values(boardOf(host).units)[0]?.environId, "home_e");
});

for (const sweep of [true, false]) test("relocation and checkpoint with sweep=" + sweep, () => {
  const host = start("hq_transit_init", b => ({ ...b, operatives: { pilot,
    agent: { ...pilot, id: "agent", role: "hegemony", transportId: null } } }));
  act(host, "hq.initiateRelocation", { relocate: true, destinationPlanetId: "peer",
    destinationEnvironId: "peer_e", pilotId: "pilot", transportId: "ship" });
  assert.ok(boardOf(host).province.hq.inTransit);
  act(host, "ops.move", { pass: true });
  act(host, "landing.surfaceMove", { pass: true });
  act(host, "hq.sweep", sweep ? { mode: "character", environId: "home_e", operativeIds: ["agent"] } : { pass: true });
  assert.equal(boardOf(host).province.hq.hqRevealed, sweep);
  for (const kind of ["province.purchaseUnits", "province.upgradePdb", "space.move", "ops.move", "landing.surfaceMove"])
    act(host, kind, { pass: true });
  if (sweep) {
    act(host, "reaction.move", { pass: true });
    act(host, "search.declare", { pass: true });
  }
  assert.equal(boardOf(host).province.hq.inTransit, null);
  act(host, "missions.chooseTarget", { pass: true });
  assert.equal(boardOf(host).province.hq.locationPlanetId, sweep ? "home" : "peer");
  assert.equal(boardOf(host).outcome?.winningPredicateId, sweep ? "found" : undefined);
});

test("passive occupation destroys only a revealed undefended origin at segment end", () => {
  for (const hqRevealed of [true, false]) {
    const host = start("environ_military_combat", b => ({ ...b,
      units: { guard: { id: "guard", role: "hegemony", templateId: "guard_type", status: "on_map",
        environId: "home_e", originEnvironId: null, movedThisSegment: false, reactedThisSegment: false, revealed: true } },
      province: { ...b.province, hq: { ...b.province.hq, hqRevealed } } }));
    assert.equal(boardOf(host).province.hq.destroyed, hqRevealed);
    assert.equal(boardOf(host).province.hq.hqRevealed, hqRevealed);
  }
});

test("Province-only prompt fields reject malformed identifiers and private transit data", () => {
  const options = { isProvince: true };
  const grant = { sovereignId: "royal", canPass: true };
  assert.deepEqual(projectPromptContext("province.summonSovereign", grant), {});
  assert.deepEqual(projectPromptContext("province.summonSovereign", grant, options), grant);
  assert.deepEqual(projectPromptContext("province.repairPossession", { canPass: 1, possessionIds: ["a", {}] }, options), {});
  assert.deepEqual(projectPromptContext("hq.sweep", { eligibleEnvironIds: ["home_e"], destinationPlanetId: "peer",
    pilotId: "pilot", inTransit: true }, options), { eligibleEnvironIds: ["home_e"] });
});
