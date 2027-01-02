import assert from "node:assert/strict";
import test from "node:test";
import type { CampaignPack, ScenarioDef, UnitTemplateDef } from "../../../engine/core/campaign.js";
import type { GameAction } from "../../../engine/core/actions.js";
import type { GameState } from "../../../engine/core/state.js";
import { checkStateInvariants } from "../../../engine/core/invariants.js";
import type { Role } from "../../../engine/core/ids.js";
import { DEFAULT_STAR_SYSTEM_RULESET_CONFIG as defaults } from "../../../engine/core/config.js";
import { loadCampaignPackFromDir } from "../../../engine/loader/node.js";
import { compileRuleset } from "../../../engine/rules/compile.js";
import type { HandlerServices } from "../../../engine/rules/contracts.js";
import { createProvinceInitialState } from "../../../engine/rules/province/session.js";
import { handleProvinceSetupStageFrame } from "../../../engine/rules/province/setup-frame.js";
import { expireProvinceTreasury, handleProvinceTurnEconomyFrame, pendingBatch, recurringProvinceFp,
  returnToProvincePool, recordProvinceEntryDeparture } from "../../../engine/rules/province/economy.js";
import type { ProvinceBoard } from "../../../engine/rules/province/types.js";

const loaded = loadCampaignPackFromDir("examples/minimal-sandbox");
assert.ok(loaded.ok);
const base = loaded.value;
const schedule = {
  mode: "scenario_schedule", hegemony: { turn1: 6, perTurnAfterTurn1: 4, overridesByTurn: { "8": 9 } },
  insurgent: { turn1: 8, preBurstPerTurn: 1, perTurnAfterBurst: 3, overridesByTurn: { "6": 0 },
    allowedEntrySystemIds: ["sys"], burstTurn: { turn: 4, fp: 10, entryGroupCount: 1,
      minFpPerGroup: 1, requireDistinctRoutes: false, allowedEntrySystemIds: ["sys"] } },
} as const;
const ground: UnitTemplateDef = {
  id: "ground", name: "Ground", role: "hegemony", category: "line", unitClass: "ground",
  mobile: false, spaceCombat: 0, environCombat: 1, forcePointCost: 1, hiddenStrength: true,
  availableTiers: ["province"], provinceOverrides: { purchasableEnvironTypes: ["urban", "wild"] },
};
const ship: UnitTemplateDef = { ...ground, id: "ship", role: "insurgent", mobile: true, spaceCapable: true,
  spaceCombat: 3, environCombat: 2, forcePointCost: 5, transportCapacity: 1 };
const elite: UnitTemplateDef = { ...ship, id: "elite", unitClass: "elite" };

function fixture(options: { fixed?: boolean; starred?: boolean; lock?: boolean; seats?: string[];
  policy?: "off_map_entry_turn1" | "designated_planets" | "reject"; reinforcements?: ScenarioDef["reinforcements"];
  orbitalOnly?: boolean; hq?: boolean; fp?: number; roster?: boolean } = {}) {
  const system = base.galaxy.systems[0]!;
  const planet = system.planets[0]!;
  const env = planet.environs[0]!;
  const seats = options.seats ?? ["capital", "seat"];
  const planets = ["capital", "seat", "other", "home"].map(id => ({
    ...planet, id, isProvincialCapital: id === "capital", isCentralGovernmentSeat: id === "seat",
    defaultPdbLevel: 0 as const, forcePointValue: 2,
    environs: [{ ...env, id: id + "_e", environType: "urban" as const, size: 1,
      resourceStarred: id === "home" && !!options.starred, isHqEligible: id === "capital" }],
  }));
  const ruleset = { ...defaults, tier: "province" as const,
    hqMode: options.hq ? "fixed_baseline" as const : "disabled" as const,
    corrections: { ...defaults.corrections, capitalLossLocksPdbPosture: !!options.lock } };
  const scenario: ScenarioDef = {
    ...base.scenarios[0]!, id: "scenario", ruleset, activeSystemIds: ["sys"], turnLimit: 10,
    setupMode: "early_uprising", startingForcePoints: { hegemony: options.fp ?? 0, insurgent: options.fp ?? 0 },
    provinceSetup: { recurringFpSchedule: schedule, insurgentZeroControlledStartPolicy: options.policy ?? "reject" },
    specialPurchaseCapsByRole: { insurgent: { elite: null }, hegemony: {} },
    startingInsurgentDeploymentPlanetIds: ["home"],
    planetOverrides: Object.fromEntries(planets.map(p => [p.id, {
      controlState: options.policy || p.id === "other" || seats.includes(p.id) ? "hegemony_controlled" : "insurgent_controlled",
    }])),
    startingForces: {
      hegemony: { operativeIds: [], transportIds: [], units: options.fixed ? [
        { unitTemplateId: "ground", count: 1, environType: "urban" }] : [] },
      insurgent: { operativeIds: options.roster ? ["pilot"] : [], transportIds: options.roster ? ["craft"] : [],
        possessionIds: [], units: options.fixed ? [{ unitTemplateId: "elite", count: 1, environType: "urban" }] : [] },
    },
    reinforcements: options.reinforcements ?? [],
  };
  const campaign: CampaignPack = { ...base, scenarios: [scenario],
    characters: [{ ...base.characters[0]!, id: "pilot", role: "insurgent", navigation: 2 }],
    possessions: { possessions: base.possessions.possessions.slice(0, 4),
      transports: [{ id: "craft", name: "Craft", passengers: 5, role: "insurgent", maneuver: 1, ownerOperativeId: "pilot" }] },
    galaxy: { ...base.galaxy, populationHomeworlds: {}, systems: [{ ...system, id: "sys", planets,
      offMapEntryRoutes: [{ routeId: "route", externalSystemId: "outside", entrySystemId: "sys", entryJumpDistance: 1 }] }] },
    units: [ground, { ...ship, environCombat: options.orbitalOnly ? 0 : 2 }, elite, { ...ground, id: "cargo", role: "insurgent" }],
    factions: { ...base.factions, factions: base.factions.factions.map(f => ({ ...f,
      provinceUnitPoolLimits: { ground: 4, ship: 2, elite: 2, cargo: 2 } })) },
  };
  const services: HandlerServices = { context: { campaign, ruleset: compileRuleset(ruleset) },
    profiles: {}, modifiers: { all: [], forHook: () => [] } };
  const initial = () => createProvinceInitialState({ campaign, scenarioId: scenario.id, seed: 43,
    startingCampEnvironIds: options.fixed ? ["home_e"] : [] });
  let state: GameState = initial();
  const board = () => state.board as ProvinceBoard;
  const turn = (role: Role, gameTurn: number) => {
    const b = expireProvinceTreasury(board());
    state = { ...state, turn: gameTurn, activeTurnRole: role, phase: "reinforcements_and_fp",
      board: { ...b, province: { ...b.province, clock: { ...b.province.clock,
        gameTurn, activeRole: role, playerTurnOrdinal: gameTurn * 2 - (role === "insurgent" ? 1 : 0),
        strategicStage: "reinforcements", turnSlot: role === "insurgent" ? 1 : 2, phase: "reinforcements_and_fp" } } } };
  };
  const step = (kind?: GameAction["kind"], payload: Record<string, unknown> = {}, role = board().province.clock.activeRole) => {
    const input = kind ? { kind: "action", role, action: { kind, payload: { role, ...payload } } } as const : { kind: "enter" } as const;
    const before = state;
    const result = board().province.clock.strategicStage === "setup"
      ? handleProvinceSetupStageFrame(state, { kind: "province_setup_stage", frameId: "province_setup_1" }, services, input)
      : handleProvinceTurnEconomyFrame(state, { kind: "province_turn_economy", frameId: "province_econ_2" }, services, input);
    state = result.state;
    if (result.step.kind === "fault") assert.equal(state, before);
    return result.step.kind === "await" && result.step.decision.mode === "single"
      ? result.step.decision.prompt.kind : result.step.kind;
  };
  const buy = (id: string, count = 1, source = "setup_fp") => step("province.purchaseUnits", {
    source, purchases: [{ unitTemplateId: id, count, environType: "urban" }],
  });
  const deploy = (id: string, orbit = false) => {
    const b = pendingBatch(board())!;
    return step("province.deployReinforcements", {
      deploymentKind: b.occurrenceId ? "scheduled_reinforcement" : "staged_purchase",
      placements: [{ unitIds: b.unitIds, destination: orbit ? { kind: "orbit", planetId: id } : { kind: "environ", environId: id + "_e" } }],
    });
  };
  return { initial, board, turn, step, buy, deploy, campaign, events: () => state.events,
    replace: (b: ProvinceBoard) => { state = { ...state, board: b }; } };
}

test("manifest-order setup is deterministic, fixed units preserve affinity and bypass caps", () => {
  const f = fixture({ fixed: true, roster: true });
  assert.deepEqual(f.initial(), f.initial());
  assert.deepEqual(checkStateInvariants(f.initial()), { ok: true });
  assert.deepEqual(Object.values(f.board().units).map(u => [u.role, u.creationOrdinal, u.environAffinity]),
    [["hegemony", 1, "urban"], ["insurgent", 3, "urban"]]);
  assert.equal(f.step(), "province.deployReinforcements");
  assert.equal(f.step("province.purchaseUnits", { pass: true }, "insurgent"), "fault");
  assert.equal(f.deploy("capital"), "province.deployReinforcements");
  assert.equal(f.board().province.clock.activeRole, "insurgent");
  assert.equal(f.deploy("home", true), "complete");
  assert.equal(f.board().province.economy.purchasedCaps?.insurgent?.elite, undefined);
  assert.equal(f.board().province.economy.poolRemainingByTemplate["elite"], 1);
  assert.equal(Object.values(f.board().possessions).filter(p => p.ownerOperativeId === "pilot").length, 2);
  assert.equal(f.board().operatives["pilot"]?.transportId, "craft");
  assert.equal(f.board().environs["home_e"]?.campUsableTurn, 1);
  assert.equal(f.board().province.clock.playerTurnOrdinal, 1);
});

test("HQ feasibility reserves the final site, forces spending and auto-advances with residual setup FP", () => {
  const f = fixture({ fp: 7, hq: true });
  assert.equal(f.step(), "province.purchaseUnits");
  assert.equal(f.step("province.upgradePdb", { planetId: "other", action: "raise_level" }), "fault");
  assert.equal(f.step("province.purchaseUnits", { pass: true }), "fault");
  assert.equal(f.buy("ground", 3), "fault");
  assert.equal(f.buy("ground"), "province.deployReinforcements");
  assert.equal(f.deploy("capital"), "fault");
  assert.equal(f.deploy("other"), "province.purchaseUnits");
  assert.equal(f.buy("ground"), "province.deployReinforcements");
  assert.equal(f.deploy("seat"), "province.purchaseUnits");
  assert.equal(f.board().province.clock.activeRole, "insurgent");
  assert.equal(f.buy("elite"), "fault");
  assert.equal(f.buy("ship"), "fault");
  assert.equal(f.step("province.purchaseUnits", { pass: true }), "hq.setupSelect");
  assert.equal(f.step("hq.setupSelect", { planetId: "capital", environId: "capital_e" }), "complete");
  assert.deepEqual(f.board().province.economy.forcePointsByRole, { insurgent: 0, hegemony: 0 });
  assert.equal(f.board().province.hq.insurgentPrivateBalance, 0);
  assert.equal(f.step(), "province.purchaseUnits");
  assert.equal(f.board().province.economy.forcePointsByRole.insurgent, 8);
});

test("starred setup ships require the matching resource even in orbit", () => {
  const f = fixture({ fp: 5, starred: true, seats: ["capital"] });
  for (const id of ["capital", "other"]) {
    assert.equal(f.buy("ground"), "province.deployReinforcements");
    f.deploy(id);
  }
  assert.equal(f.buy("ship"), "province.deployReinforcements");
  assert.equal(f.deploy("seat", true), "fault");
  assert.equal(f.deploy("home", true), "complete");
});

test("schedules handle overrides, burst boundaries, no burst, cap and turn-one exclusion", () => {
  assert.deepEqual([1, 2, 4, 5, 6].map(t => recurringProvinceFp(schedule, "insurgent", t)), [8, 1, 10, 3, 0]);
  assert.deepEqual([1, 2, 8].map(t => recurringProvinceFp(schedule, "hegemony", t)), [6, 4, 9]);
  assert.equal(recurringProvinceFp({ ...schedule, insurgent: { turn1: 0, perTurnAfterTurn1: 2, allowedEntrySystemIds: [] } },
    "insurgent", 3), 2);
  const sum = { mode: "controlled_planet_fp_sum", cap: 4, turn1Zero: true } as const;
  assert.deepEqual([1, 2].map(t => recurringProvinceFp(sum, "hegemony", t, [{ forcePointValue: 5 }])), [0, 4]);
});

test("defer only the placeable pool remainder, retry turn 4 ahead of turn 8, and return a casualty exactly once", () => {
  const f = fixture({ seats: ["seat"], reinforcements: [{ id: "wave", role: "hegemony", unitTemplateId: "ground",
    count: 5, environType: "urban", trigger: { kind: "on_turns", turns: [4, 8] } }] });
  f.turn("hegemony", 4);
  assert.equal(f.step(), "province.deployReinforcements");
  assert.equal(pendingBatch(f.board())?.unitIds.length, 1);
  assert.equal(f.board().province.economy.deferredReinforcements?.[0]?.remainingCount, 3);
  assert.deepEqual(f.events()?.map(e => [e.payload["reason"], e.payload["count"]]),
    [["pool_exhausted", 1], ["no_legal_site", 3]]);
  assert.equal(f.deploy("seat"), "province.purchaseUnits");
  assert.equal(f.board().publicScheduledReinforcementsDeliveredByAffinity?.hegemony["ground"]?.urban, 1);
  const id = Object.keys(f.board().units)[0]!;
  const returned = returnToProvincePool(f.board(), id, f.campaign);
  assert.equal(returnToProvincePool(returned, id, f.campaign), returned);
  assert.equal(returned.province.economy.poolRemainingByTemplate["ground"], 4);
  assert.equal(returned.publicEliminatedUnitCountsByTemplate?.hegemony["ground"], 1);
  f.replace(returned);
  f.turn("hegemony", 8);
  f.step();
  assert.equal(pendingBatch(f.board())?.occurrenceId, "wave_t4");
  f.deploy("seat");
  assert.deepEqual(f.board().province.economy.deferredReinforcements?.map(x => [x.occurrenceId, x.remainingCount]),
    [["wave_t4", 2], ["wave_t8", 3]]);
});

test("either seat retains military FP, total loss allows only unlocked PDB spending and forfeits the rest", () => {
  for (const id of ["seat", "capital"]) {
    const f = fixture({ seats: [id] });
    f.turn("hegemony", 1);
    assert.equal(f.buy("ground", 1, "turn_fp"), "province.deployReinforcements");
    assert.equal(f.deploy(id), "province.purchaseUnits");
  }
  for (const lock of [true, false]) {
    const f = fixture({ seats: [], lock });
    f.turn("hegemony", 1);
    f.step();
    assert.equal(f.buy("ground", 1, "turn_fp"), "fault");
    f.step("province.purchaseUnits", { pass: true });
    assert.equal(f.step("province.upgradePdb", { action: "raise_level", planetId: "other" }), lock ? "fault" : "province.upgradePdb");
    assert.equal(f.board().province.economy.forcePointsByRole.hegemony, lock ? 6 : 3);
    assert.equal(f.step("province.upgradePdb", { pass: true }), "complete");
    assert.equal(f.board().province.economy.forcePointsByRole.hegemony, 0);
    assert.deepEqual(expireProvinceTreasury(f.board()).province.economy.pdbUpgradesThisTurn, {});
  }
});

const entry = { kind: "off_map_entry", entryRouteId: "route", entrySystemId: "sys", targetSystemId: "sys",
  targetPlanetId: "home", destination: { kind: "orbit", planetId: "home" } };

test("off-map cargo requires a surface-capable carrier and disjoint orders", () => {
  for (const orbitalOnly of [true, false]) {
    const f = fixture({ orbitalOnly });
    f.turn("insurgent", 1);
    f.step();
    const result = f.step("province.purchaseUnits", { source: "off_map_fp",
      purchases: ["ship", "cargo"].map(unitTemplateId => ({ unitTemplateId, count: 1, environType: "urban" })) });
    if (orbitalOnly) { assert.equal(result, "fault"); continue; }
    assert.equal(result, "province.deployReinforcements");
    const unitIds = pendingBatch(f.board())!.unitIds;
    const destination = { ...entry, cargoAssignments: [{ carrierUnitId: unitIds[0], groundUnitId: unitIds[1] }] };
    const placement = { unitIds, destination };
    assert.equal(f.step("province.deployReinforcements", { deploymentKind: "staged_purchase", placements: [placement, placement] }), "fault");
    assert.equal(f.step("province.deployReinforcements", { deploymentKind: "staged_purchase", placements: [placement] }), "province.purchaseUnits");
    assert.equal(f.board().province.committedEntryOrders?.length, 1);
  }
});

test("off-map scheduled counters become public only upon departure", () => {
  const f = fixture({ reinforcements: [{ id: "fleet", role: "insurgent", unitTemplateId: "ship",
    count: 1, environType: "urban", trigger: { kind: "on_turns", turns: [1] } }] });
  f.turn("insurgent", 1);
  f.step();
  const unitIds = pendingBatch(f.board())!.unitIds;
  f.step("province.deployReinforcements", { deploymentKind: "scheduled_reinforcement", placements: [{ unitIds, destination: entry }] });
  assert.equal(f.board().publicScheduledReinforcementsDeliveredByTemplate?.insurgent["ship"], undefined);
  const departed = recordProvinceEntryDeparture(f.board(), unitIds, f.campaign);
  assert.equal(recordProvinceEntryDeparture(departed, unitIds, f.campaign).publicScheduledReinforcementsDeliveredByAffinity?.insurgent["ship"]?.urban, 1);
});

test("zero-controlled setup rejects, designates or commits a personal-only manifest", () => {
  assert.throws(() => fixture({ policy: "reject" }), /starting planet/);
  const designated = fixture({ policy: "designated_planets", roster: true });
  assert.equal(designated.step(), "complete");
  assert.equal(designated.board().operatives["pilot"]?.environId, "home_e");
  const f = fixture({ policy: "off_map_entry_turn1", roster: true });
  assert.equal(f.step(), "complete");
  assert.equal(f.step("province.purchaseUnits", { pass: true }), "province.deployReinforcements");
  const personalEntryOrders = [{ transportId: "craft", pilotId: "pilot", passengerIds: [] }];
  assert.equal(f.step("province.deployReinforcements", { deploymentKind: "personal_off_map_manifest",
    placements: [], personalEntryOrders }), "province.upgradePdb");
  assert.deepEqual(f.board().province.committedPersonalEntryOrders, personalEntryOrders);
});
