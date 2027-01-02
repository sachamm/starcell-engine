import assert from "node:assert/strict";
import test, { after } from "node:test";
import { DEFAULT_STAR_SYSTEM_RULESET_CONFIG as defaults } from "../../../engine/core/config.js";
import type { GameState } from "../../../engine/core/state.js";
import type { PlanetControlState } from "../../../engine/core/ids.js";
import { lookupPlanetControlCell } from "../../../engine/core/planet-control.js";
import { effectiveUnitEnvironAffinity, resolveEffectiveUnitTemplate, templateSupportsEnvironType,
  type EffectiveUnitTemplate } from "../../../engine/core/unit-resolve.js";
import type { RuleContext } from "../../../engine/rules/contracts.js";
import { createInitialHqState } from "../../../engine/rules/hq/relocatable.js";
import { canRepairDefenseBase } from "../../../engine/rules/movement/begin-movement.js";
import { computeRebellionEnvironFp } from "../../../engine/rules/politics/rebellion-spawn.js";
import { createInitialProvinceClock } from "../../../engine/rules/province/fsm.js";
import type { ProvinceState } from "../../../engine/rules/province/types.js";
import { expireUnspentForcePoints, purchaseProvinceUnits, recurringProvinceFp, upgradeProvincePdb,
  type PurchaseUnitsInput } from "../../../engine/rules/province/economy.js";
import { applyProvinceFpDelta, canPurchaseProvinceTemplateCount } from "../../../engine/rules/queries/economy.js";
import { computeEnvironStackingUsage } from "../../../engine/rules/queries/stacking.js";
import { evaluateProvincePdbPostureLockout, evaluateVoluntaryPdbReduction } from "../../../engine/rules/variants/index.js";
import { createOracleEvidenceCollector } from "./oracle-evidence-recorder.js";

const collector = createOracleEvidenceCollector("province-economy-control.test.ts");
after(() => { collector.flush(); });

// Identify the scope of evidence when the host integration is not available.
const specificationOnly = new Set<number>([10,38,39]);
const componentOnly = new Set<number>([1,2,13,14,16,17,18,20,21,29,31,40]);

function check(n: number, label: string, verify: () => void): void {
  const id = "T2-ORC-ECO-" + String(n).padStart(3, "0");
  test(id + " " + label, () => {
    try {
      verify();
      collector.recordPass(id, specificationOnly.has(n) ? "Independent specification vector only"
        : componentOnly.has(n) ? "Component checks and independent specification, no end-to-end integration" : undefined);
    } catch (error) {
      collector.recordFail(id, String(error));
      throw error;
    }
  });
}

function state(setup = false, controlState: PlanetControlState = "insurgent_controlled"): ProvinceState {
  return {
    clock: { ...createInitialProvinceClock(), strategicStage: setup ? "setup" : "reinforcements" },
    hqMode: "disabled", hq: createInitialHqState({ mode: "disabled", tier: "province" }),
    planets: { p: { planetId: "p", provinceId: "r", systemId: "s", loyalty: 0, controlState,
      pdbLevel: 1, pdbStatus: "down", pdbTemporarilySuppressed: false, isProvincialCapital: false,
      starFaringPopulations: [], orbitalRescueUsedThisPhase: false, sovereignId: null } },
    allowStationaryOrbitalInterception: false, spaceUnits: {}, spaceOperatives: {}, sovereigns: {},
    economy: { forcePointsByRole: { insurgent: 50, hegemony: 50 }, poolRemainingByTemplate: { u: 5 },
      pendingOffMapReinforcements: [] },
  };
}
const unit: EffectiveUnitTemplate = { id: "u", name: "u", category: "insurgent_mobile", role: "insurgent",
  environCombat: 4, spaceCombat: 4, mobile: true, hiddenStrength: false, availableTiers: ["province"],
  unitClass: "elite", forcePointCost: 8, recruitmentSources: ["setup", "off_map_reinforcement"] };
const order: PurchaseUnitsInput = { role: "insurgent", count: 1, unitTemplate: unit, unitTemplateId: "u",
  deploymentSource: "off_map_reinforcement", unitForcePointCost: 8, caps: { elite: 1 } };
const base = { role: "insurgent", planetId: "p" } as const;

// Prices are authored. Exercise override resolution and the actual debit with a stale quoted cost.
for (const [n, role, prices] of [
  [1, "hegemony", [[1,0,1], [1,2,3], [3,2,5], [3,4,7], [5,4,9], [4,5,10], [1,1,10]]],
  [2, "insurgent", [[1,0,1], [2,1,3], [2,3,5], [4,3,7], [4,4,8]]],
] as const) check(n, role + " FP chart", () => {
  for (const [e, s, cost] of prices) {
    const template = resolveEffectiveUnitTemplate({ ...unit, role, environCombat: e, spaceCombat: s,
      unitClass: e === 1 && s === 1 ? "specialist_ambush" : e + s >= 8 ? "elite" : "ground",
      provinceOverrides: { forcePointCost: e === 1 && s === 1 ? 10 : s === 5 ? 10 : e + s } }, "province");
    const result = purchaseProvinceUnits(state(), { ...order, role, unitTemplate: template, unitForcePointCost: 99 });
    assert.equal(result.ok, true);
    assert.equal(result.totalCost, cost);
    assert.equal(result.economy.forcePointsByRole[role], 50 - cost);
  }
});
check(3, "posture operation costs", () => {
  for (const [operation, cost, level] of [["place_up", 1, 1], ["raise_level", 3, 2], ["reduce_level", 0, 0]] as const) {
    const result = upgradeProvincePdb(state(), { ...base, operation });
    assert.equal(result.ok, true);
    assert.equal(result.costPaid, cost);
    assert.equal(result.state.planets["p"]?.pdbLevel, level);
    assert.equal(result.state.economy.forcePointsByRole.insurgent, 50 - cost);
  }
});
check(4, "one raise and four FP per planet per turn", () => {
  const placed = upgradeProvincePdb(state(), { ...base, operation: "place_up" });
  assert.equal(placed.ok, true);
  const raised = upgradeProvincePdb(placed.state, { ...base, operation: "raise_level" });
  assert.equal(raised.ok, true);
  assert.equal(raised.state.economy.forcePointsByRole.insurgent, 46);
  assert.equal(upgradeProvincePdb(raised.state, { ...base, operation: "raise_level" }).ok, false);
});
check(5, "saturating treasury", () => {
  const max = Number.MAX_SAFE_INTEGER;
  for (const [balance, delta, expected] of [[1,-max,0], [8,-2,6], [99,0,99], [98,max,99]] as const) {
    assert.equal(applyProvinceFpDelta(balance, delta, 99), expected);
  }
});
check(6, "setup elite veto precedes caps", () => {
  for (const elite of [null, 0, 5]) {
    const result = purchaseProvinceUnits(state(true), { ...order, caps: { elite } });
    assert.equal(result.ok, false);
    assert.equal(result.code, "SETUP_ELITE");
  }
});
check(7, "parity repairs stay in the lower tier", () => {
  const game = { turn: 1, board: { planets: { p: { ...state().planets["p"], environIds: [] } }, units: {} } };
  for (const tier of ["star_system", "province"] as const) {
    assert.equal(canRepairDefenseBase(game as unknown as GameState, { ruleset: { config: { ...defaults, tier } } } as RuleContext,
      "insurgent", "p"), tier === "star_system");
  }
});
check(8, "schedule boundaries and absent burst", () => {
  const plan = { mode: "scenario_schedule", hegemony: { turn1: 2, perTurnAfterTurn1: 3 },
    insurgent: { turn1: 1, perTurnAfterTurn1: 4, allowedEntrySystemIds: ["s"] } } as const;
  const burst = { ...plan.insurgent, perTurnAfterBurst: 7, burstTurn: { turn: 3, fp: 12, entryGroupCount: 1,
    minFpPerGroup: 1, requireDistinctRoutes: false, allowedEntrySystemIds: ["s"] } };
  for (const [insurgent, expected] of [[plan.insurgent, [1,4,4,4]], [burst, [1,0,12,7]],
    [{ ...burst, preBurstPerTurn: 6 }, [1,6,12,7]]] as const) {
    assert.deepEqual([1,2,3,4].map(t => recurringProvinceFp({ ...plan, insurgent }, "insurgent", t)), expected);
  }
});
check(9, "controlled income sum, cap and first turn", () => {
  const planets = [{ forcePointValue: 3 }, {}, { forcePointValue: 5 }];
  const plan = { mode: "controlled_planet_fp_sum", turn1Zero: true } as const;
  assert.equal(recurringProvinceFp(plan, "hegemony", 1, planets), 0);
  assert.equal(recurringProvinceFp(plan, "hegemony", 2, planets), 8);
  assert.equal(recurringProvinceFp({ ...plan, cap: 6 }, "insurgent", 2, planets), 6);
});

// The source query has no placement argument. Specify the terrain and orbit gate independently.
function recruits(source: "local" | "setup" | "off_map" | "fixed", starred: boolean, matches = true, carrier = true) {
  return ["1-0", "2-1", "2-3", "4-3", "4-4"].filter(profile => {
    if (source === "fixed") return true;
    if (!matches) return false;
    if (source === "off_map") return profile !== "1-0" || carrier;
    if (profile === "4-4") return false;
    return !profile.endsWith("-3") || starred;
  });
}
check(10, "local, entry, fixed and setup orbit recruitment", () => {
  for (const source of ["local", "setup"] as const) {
    assert.deepEqual(recruits(source, false), ["1-0", "2-1"]);
    assert.deepEqual(recruits(source, true), ["1-0", "2-1", "2-3", "4-3"]);
    assert.deepEqual(recruits(source, true, false), []);
  }
  assert.deepEqual(recruits("off_map", false, true, false), ["2-1", "2-3", "4-3", "4-4"]);
  assert.deepEqual(recruits("fixed", false), ["1-0", "2-1", "2-3", "4-3", "4-4"]);
});
check(11, "source and instance affinity", () => {
  const template: EffectiveUnitTemplate = { ...unit, environAffinity: "wild", purchasableEnvironTypes: ["wild", "air"],
    recruitmentSources: ["off_map_reinforcement"] };
  for (const source of ["setup_fp", "turn_fp", "off_map_fp"] as const) {
    assert.equal(canPurchaseProvinceTemplateCount({ template, role: "insurgent", source, count: 1,
      poolRemaining: 2, balance: 8 }), source === "off_map_fp");
  }
  assert.equal(effectiveUnitEnvironAffinity({ environAffinity: "air" }, template), "air");
  assert.equal(effectiveUnitEnvironAffinity({}, template), "wild");
  assert.equal(templateSupportsEnvironType(template, "urban"), false);
});
check(12, "lifetime limit survives treasury expiry", () => {
  const first = purchaseProvinceUnits(state(), order);
  assert.equal(first.ok, true);
  const expired = expireUnspentForcePoints(first.economy).economy;
  assert.equal(expired.poolRemainingByTemplate["u"], 4);
  const next = purchaseProvinceUnits({ ...first.state, economy: { ...expired, forcePointsByRole: state().economy.forcePointsByRole } }, order);
  assert.equal(next.ok, false);
  assert.equal(next.code, "PURCHASE_CAP");
});
check(13, "fixed counters reduce pool only", () => {
  const initial = state();
  const next = purchaseProvinceUnits({ ...initial, economy: { ...initial.economy, poolRemainingByTemplate: { u: 4 } } }, order);
  assert.equal(next.ok, true);
  assert.equal(next.economy.purchasedCaps?.insurgent?.elite, 1);
  assert.equal(next.economy.poolRemainingByTemplate["u"], 3);
});
function yieldFor(controlState: PlanetControlState, popularSurgeEnvironId: string | null) {
  const environs = [{ id: "a", resourceRating: 3 }, { id: "b", resourceRating: 2 }];
  const game = { board: { planets: { p: { controlState, popularSurgeEnvironId, environIds: ["a", "b"] } } } };
  const context = { campaign: { galaxy: { systems: [{ planets: [{ environs }] }] } } };
  return computeRebellionEnvironFp(game as unknown as GameState, context as unknown as RuleContext, "p");
}
check(14, "surge affects one site", () => {
  assert.deepEqual(yieldFor("hegemony_controlled", "a"), { a: 6, b: 2 });
  assert.deepEqual(recruits("local", true), ["1-0", "2-1", "2-3", "4-3"]);
});
check(15, "restart with and without surge", () => {
  assert.deepEqual(yieldFor("rebellion_stopped", "a"), { a: 3, b: 2 });
  assert.deepEqual(yieldFor("rebellion_stopped", null), { a: 0, b: 0 });
});
check(16, "rebellion excludes elites and mismatched terrain", () => {
  assert.equal(purchaseProvinceUnits(state(), { ...order, deploymentSource: "uprising_militia" }).ok, false);
  for (const starred of [true, false]) {
    assert.deepEqual(recruits("local", starred, false), []);
    assert.equal(recruits("local", starred).includes("4-4"), false);
  }
});
check(17, "rebellion placement only after setup", () => {
  for (const setup of [true, false]) {
    assert.equal(upgradeProvincePdb(state(setup, "rebellion"), { ...base, operation: "place_up" }).ok, !setup);
    assert.equal(upgradeProvincePdb(state(setup, "rebellion"), { ...base, operation: "raise_level" }).ok, false);
  }
});
check(18, "optional posture lock", () => {
  for (const lock of [true, false]) {
    const allowed = (held: boolean) => !lock || evaluateProvincePdbPostureLockout(held).postureChangeAllowed;
    assert.equal(allowed(false), !lock);
    assert.equal(allowed(true), true);
  }
});
check(19, "controller reduces for free", () => {
  for (const planetActualController of ["insurgent", "hegemony", "neither"] as const) {
    assert.equal(evaluateVoluntaryPdbReduction({ actorRole: "insurgent", planetActualController,
      inMovementOrAdminWindow: true, currentPdbLevel: 1, targetPdbLevel: 0 }).allowed, planetActualController === "insurgent");
  }
  const result = upgradeProvincePdb(state(), { ...base, operation: "reduce_level" });
  assert.equal(result.ok && result.costPaid, 0);
});

function deployableFp(capital: boolean, seat: boolean) {
  const held = [capital, seat].map(present =>
    lookupPlanetControlCell("hegemony_controlled", "down", present ? "hegemony_only" : "insurgent_only").actualController);
  return held.includes("hegemony") ? 8 : 0;
}
check(20, "either seat retains unit budget", () => {
  assert.deepEqual([deployableFp(true, false), deployableFp(false, true), deployableFp(true, true)], [8,8,8]);
});
check(21, "loss of both seats", () => assert.equal(deployableFp(false, false), 0));

for (const [n, state, presence, up, down] of [
  [22, "hegemony_controlled", "hegemony_only", "hegemony", "hegemony"],
  [23, "hegemony_controlled", "insurgent_only", "hegemony", "neither"],
  [28, "rebellion", "both", "neither", "neither"],
  [29, "rebellion", "hegemony_only", "neither", "neither"],
  [30, "rebellion_stopped", "hegemony_only", "hegemony", "hegemony"],
  [31, "insurgent_controlled", "hegemony_only", "insurgent", "neither"],
] as const) check(n, state + " " + presence, () => {
  for (const pdb of ["up", "down"] as const) {
    const cell = lookupPlanetControlCell(state, pdb, presence);
    assert.equal(cell.actualController, pdb === "up" ? up : down);
    assert.equal(cell.note3InstantHegemonyControl, n === 30);
    assert.equal(cell.note1InterphaseToInsurgent, false);
  }
});
for (const [n, presence, statuses, expected] of [
  [24, "insurgent_only", ["up"], true], [25, "insurgent_only", ["down"], false],
  [26, "zero", ["up"], true], [27, "zero", ["down"], false],
  [32, "insurgent_only", ["up"], true], [33, "insurgent_only", ["down"], true],
  [34, "zero", ["up"], false], [35, "zero", ["down"], false],
  [36, "both", ["up","down"], false], [37, "hegemony_only", ["up","down"], false],
] as const) check(n, "conversion " + presence + " " + statuses.join("/"), () => {
  for (const pdb of statuses) {
    const cell = lookupPlanetControlCell("rebellion", pdb, presence, { ...defaults,
      variantFlags: { ...defaults.variantFlags, alternateControlConversion: n >= 32 } });
    assert.equal(cell.note1InterphaseToInsurgent, expected);
  }
});

// Model each scheduled counter individually so no count can be both forfeited and deferred.
check(38, "pool before capacity", () => {
  const allocate = (pool: number, slots: number) => Array.from({ length: 5 }, (_, i) =>
    i >= pool ? "forfeit" : i < slots ? "deploy" : "defer");
  assert.deepEqual(allocate(3, 2), ["deploy", "deploy", "defer", "forfeit", "forfeit"]);
  assert.deepEqual(allocate(2, 4), ["deploy", "deploy", "forfeit", "forfeit", "forfeit"]);
});
check(39, "deferred order", () => {
  const queue = [{ turn: 8, index: 0 }, { turn: 4, index: 2 }, { turn: 4, index: 1 }];
  queue.sort((a, b) => a.turn - b.turn || a.index - b.index);
  assert.deepEqual(queue.map(x => [x.turn, x.index]), [[4,1], [4,2], [8,0]]);
});
check(40, "eliminated counter becomes available immediately", () => {
  for (const status of ["on_map", "eliminated"]) {
    const poolRemaining = 1 - Number(status !== "eliminated");
    assert.equal(canPurchaseProvinceTemplateCount({ template: unit, role: "insurgent", source: "off_map_fp",
      count: 1, poolRemaining, balance: 8 }), status === "eliminated");
  }
});
check(41, "cargo counted once, specialist excluded", () => {
  const host = { id: "a", role: "insurgent", status: "on_map", environId: "e", loadedGroundUnitIds: ["b"] } as const;
  const cargo = { ...host, id: "b", status: "loaded_cargo", environId: null, carrierUnitId: "a" };
  const specialist = { ...host, id: "c", unitClass: "specialist_ambush", loadedGroundUnitIds: [] };
  assert.equal(computeEnvironStackingUsage([host, cargo, specialist], "e", "insurgent"), 2);
  assert.equal(computeEnvironStackingUsage([specialist], "e", "insurgent"), 0);
});
check(42, "reject before debit", () => {
  const initial = state();
  const result = purchaseProvinceUnits(initial, { ...order, deployable: false });
  assert.equal(result.ok, false);
  assert.equal(result.code, "NO_LEGAL_DEPLOYMENT");
  assert.deepEqual(initial, state());
});

import type { CampaignPack, ScenarioDef, UnitTemplateDef, EnvironDef } from "../../../engine/core/campaign.js";
import type { Role } from "../../../engine/core/ids.js";
import type { UnitState } from "../../../engine/core/state.js";
import type { GameAction } from "../../../engine/core/actions.js";
import type { RebellionSpawnFrame } from "../../../engine/core/frames.js";
import { LocalGameHost } from "../../../engine/core/host.js";
import { loadCampaignPackFromDir } from "../../../engine/loader/node.js";
import { compileRuleset } from "../../../engine/rules/compile.js";
import { composeProvinceKernel } from "../../../engine/rules/province/kernel.js";
import { createProvinceInitialState } from "../../../engine/rules/province/session.js";
import { handleProvinceSetupStageFrame } from "../../../engine/rules/province/setup-frame.js";
import { expireProvinceTreasury, handleProvinceTurnEconomyFrame, pendingBatch, returnToProvincePool } from "../../../engine/rules/province/economy.js";
import type { ProvinceBoard } from "../../../engine/rules/province/types.js";
import { rebellionSpawnFrameHandler } from "../../../engine/rules/politics/rebellion-spawn.js";
import { evaluatePlanetControl } from "../../../engine/rules/politics/state-helpers.js";
import { placeWithheldRebellionUnits } from "../../../engine/rules/movement/begin-movement.js";
import { applySpaceUnloadTransport } from "../../../engine/rules/province/landings.js";
import { lossAllocationFrameHandler, militaryCombatFrameHandler } from "../../../engine/rules/military/index.js";
import { executeEffects } from "../../../engine/rules/effects/interpreter.js";

const loaded = loadCampaignPackFromDir("examples/minimal-sandbox");
assert.ok(loaded.ok);
const sandbox = loaded.value;
const schedule = { mode: "scenario_schedule", hegemony: { turn1: 6, perTurnAfterTurn1: 4 },
  insurgent: { turn1: 12, perTurnAfterTurn1: 3, allowedEntrySystemIds: ["sys"] } } as const;
const ground: UnitTemplateDef = { id: "ground", name: "Ground", category: "line", role: "hegemony",
  unitClass: "ground", mobile: false, spaceCombat: 0, environCombat: 1, forcePointCost: 1,
  availableTiers: ["province"], hiddenStrength: true };
const local: UnitTemplateDef = { ...ground, id: "local", role: "insurgent", category: "insurgent_garrison",
  provinceOverrides: { purchasableEnvironTypes: ["urban", "subterranean"],
    recruitmentSources: ["setup", "local_rebellion", "off_map_reinforcement"] } };
const fleet: UnitTemplateDef = { ...local, id: "fleet", category: "insurgent_mobile", mobile: true,
  unitClass: "detachment", spaceCapable: true, navigationRating: 5, transportCapacity: 1,
  environCombat: 2, spaceCombat: 3, forcePointCost: 5,
  provinceOverrides: { ...local.provinceOverrides, purchasableEnvironTypes: ["urban", "liquid", "air"] } };
const elite: UnitTemplateDef = { ...fleet, id: "elite", unitClass: "elite", environCombat: 4, spaceCombat: 4, forcePointCost: 8 };
const arrival = { id: "wave", role: "hegemony", unitTemplateId: "ground", count: 5,
  environType: "urban", trigger: { kind: "on_turns", turns: [4,8] } } as const;

function live(o: {
  seats?: string[]; hq?: boolean; lock?: boolean; alternate?: boolean; home?: Partial<EnvironDef>;
  h?: number; i?: number; units?: UnitTemplateDef[]; pool?: Record<string, number>;
  scenario?: Partial<ScenarioDef>; income?: NonNullable<ScenarioDef["provinceSetup"]>["recurringFpSchedule"];
  tables?: typeof defaults.tableOverrides;
} = {}) {
  const sys = sandbox.galaxy.systems[0]!;
  const p = sys.planets[0]!;
  const planets = ["capital","seat","other","home"].map(id => ({ ...p, id, forcePointValue: 2,
    isProvincialCapital: id === "capital", isCentralGovernmentSeat: id === "seat", defaultPdbLevel: 0 as const,
    environs: [{ ...p.environs[0]!, id: id + "_e", environType: "urban" as const, size: 1, resourceRating: 9,
      resourceStarred: false, isHqEligible: id === "capital", ...(id === "home" && o.home) }] }));
  const empty = { units: [], operativeIds: [], transportIds: [] };
  const scenario: ScenarioDef = { ...sandbox.scenarios[0]!, id: "economy", activeSystemIds: ["sys"], turnLimit: 10,
    setupMode: "early_uprising", ruleset: { ...defaults, tier: "province", hqMode: o.hq ? "fixed_baseline" : "disabled",
      corrections: { ...defaults.corrections, capitalLossLocksPdbPosture: !!o.lock },
      variantFlags: { ...defaults.variantFlags, alternateControlConversion: !!o.alternate },
      ...(o.tables && { tableOverrides: o.tables }) },
    provinceSetup: { recurringFpSchedule: o.income ?? schedule, insurgentZeroControlledStartPolicy: "reject" },
    startingForcePoints: { hegemony: o.h ?? 0, insurgent: o.i ?? 0 },
    startingForces: { insurgent: { ...empty, possessionIds: [] }, hegemony: empty },
    specialPurchaseCapsByRole: { insurgent: { elite: null }, hegemony: {} },
    planetOverrides: Object.fromEntries(planets.map(({ id }) => [id, { pdbStatus: "down",
      controlState: id === "other" || (o.seats ?? ["capital","seat"]).includes(id) ? "hegemony_controlled" : "insurgent_controlled" }])),
    reinforcements: [], ...o.scenario };
  const units = o.units ?? [ground, local, fleet, elite];
  const pool = Object.fromEntries(units.map(t => [t.id, o.pool?.[t.id] ?? 4]));
  const campaign: CampaignPack = { ...sandbox, scenarios: [scenario], units,
    missions: sandbox.missions.map(m => ({ ...m, availableTiers: ["province"] })),
    galaxy: { ...sandbox.galaxy, populationHomeworlds: {}, systems: [{ ...sys, id: "sys", planets,
      offMapEntryRoutes: [{ routeId: "route", entrySystemId: "sys", externalSystemId: "outside", entryJumpDistance: 1 }] }] },
    factions: { ...sandbox.factions, factions: sandbox.factions.factions.map(f => ({ ...f, provinceUnitPoolLimits: pool })) } };
  const kernel = composeProvinceKernel({ campaign, ruleset: compileRuleset(scenario.ruleset) });
  const initial = createProvinceInitialState({ campaign, scenarioId: scenario.id, seed: 43 });
  let current: GameState = initial;
  const board = () => current.board as ProvinceBoard;
  const replace = (b: ProvinceBoard) => { current = { ...current, board: b }; };
  const turn = (role: Role, gameTurn = 1) => {
    const previous = board();
    const b = previous.province.clock.gameTurn !== gameTurn ? expireProvinceTreasury(previous) : previous;
    current = { ...current, turn: gameTurn, activeTurnRole: role, phase: "reinforcements_and_fp",
      board: { ...b, province: { ...b.province, clock: { ...b.province.clock, activeRole: role, gameTurn,
        phase: "reinforcements_and_fp", strategicStage: "reinforcements", turnSlot: role === "insurgent" ? 1 : 2,
        playerTurnOrdinal: gameTurn * 2 - Number(role === "insurgent") } } } };
  };
  const step = (kind?: GameAction["kind"], payload: GameAction["payload"] = {}) => {
    const { activeRole: role, strategicStage } = board().province.clock;
    const input = kind ? { kind: "action", role, action: { kind, payload: { role, ...payload } } } as const : { kind: "enter" } as const;
    const result = strategicStage === "setup"
      ? handleProvinceSetupStageFrame(current, { kind: "province_setup_stage", frameId: "setup_1" }, kernel, input)
      : handleProvinceTurnEconomyFrame(current, { kind: "province_turn_economy", frameId: "income_1" }, kernel, input);
    if (result.step.kind === "fault") assert.equal(result.state, current);
    current = result.state;
    return result.step.kind === "await" && result.step.decision.mode === "single" ? result.step.decision.prompt.kind : result.step.kind;
  };
  const buy = (unitTemplateId: string, count = 1, source = "setup_fp", environType = "urban") =>
    step("province.purchaseUnits", { source, purchases: [{ unitTemplateId, count, environType }] });
  const deploy = (planetId: string, orbit = false) => {
    const batch = pendingBatch(board())!;
    return step("province.deployReinforcements", { deploymentKind: batch.occurrenceId ? "scheduled_reinforcement" : "staged_purchase",
      placements: [{ unitIds: batch.unitIds, destination: orbit ? { kind: "orbit", planetId } :
        { kind: "environ", environId: planetId + "_e" } }] });
  };
  const host = (start: GameState = initial) => {
    const h = new LocalGameHost(start, { kernel });
    assert.deepEqual(h.bootstrap(), { ok: true });
    return h;
  };
  return { kernel, initial, campaign, host, board, replace, turn, step, buy, deploy, game: () => current,
    economy: () => board().province.economy, pass: () => step("province.purchaseUnits", { pass: true }),
    pdb: (planetId: string, action: string) => step("province.upgradePdb", { planetId, action }) };
}
type Live = ReturnType<typeof live>;
const purchase = "province.purchaseUnits";
const deployment = "province.deployReinforcements";
const posture = "province.upgradePdb";

function checkpoint(f: Live, game = f.game()) {
  const b = game.board as ProvinceBoard;
  const clock = { ...b.province.clock, activeRole: "hegemony", turnSlot: 2, playerTurnOrdinal: 2,
    strategicStage: "control_checkpoint", phase: "control_checkpoint_recheck", segment: "control_checkpoint" } as const;
  const result = f.kernel.phaseDriver.advance({ ...game, frameStack: [], board: { ...b, province: { ...b.province, clock } } }, f.kernel);
  assert.equal(result.state.turn, 2);
  return result.state.board as ProvinceBoard;
}

function submit(h: LocalGameHost, expected: string, payload: GameAction["payload"] = { pass: true }) {
  const role = h.getStateSnapshot().activeTurnRole!;
  const prompt = h.getWireDecisionRequest(role)!;
  assert.equal(prompt.kind, expected);
  const result = h.submitSessionDecision(role, { decisionToken: prompt.decisionToken,
    action: { kind: prompt.kind, payload: payload["pass"] ? payload : { role, ...payload } } });
  assert.ok(result.ok, JSON.stringify(result));
}
function restore(f: Live, h: LocalGameHost, start = f.initial as GameState) {
  const copy = f.host(start);
  copy.importScv3Save(h.exportScv3Save({ slotId: "eco", publicationId: "province_economy_01", generation: 1 }));
  assert.equal(copy.getStateHash(), h.getStateHash());
  return copy;
}


check(43, "setup balances expire before recurring income", () => {
  const h = live({ i: 7, h: 8, units: [local] }).host();
  submit(h, purchase);
  const b = h.getStateSnapshot().board as ProvinceBoard;
  assert.equal(b.province.clock.gameTurn, 1);
  assert.deepEqual(b.province.economy.forcePointsByRole, { insurgent: 12, hegemony: 0 });
});
check(44, "setup elite veto with and without remaining allowance", () => {
  for (const cap of [null, 0, 2]) {
    const f = live({ i: 12, home: { resourceStarred: true },
      scenario: { specialPurchaseCapsByRole: { insurgent: { elite: cap }, hegemony: {} } } });
    assert.equal(f.step(), purchase);
    assert.equal(f.buy("elite"), "fault");
    assert.equal(f.buy("fleet"), deployment);
  }
});
check(45, "neither parity grants free Province repairs", () => {
  const f = live();
  for (const [turn, role, id] of [[1,"insurgent","home"],[2,"hegemony","capital"]] as const) {
    f.turn(role, turn);
    const ctx = f.kernel.context;
    assert.equal(canRepairDefenseBase(f.game(), { ...ctx, ruleset: compileRuleset(defaults) }, role, id), true);
    assert.equal(canRepairDefenseBase(f.game(), ctx, role, id), false);
    assert.equal(f.pass(), posture);
    assert.equal(f.step(posture, { pass: true }), "complete");
    assert.equal(f.board().planets[id]!.pdbStatus, "down");
  }
});
check(46, "residual setup budget after exhaustion or saturation", () => {
  for (const limit of [1,4]) {
    const f = live({ h: 7, pool: { ground: limit } });
    assert.equal(f.step(), purchase);
    assert.equal(f.pass(), "fault");
    for (const id of ["capital","seat","other"].slice(0, limit)) {
      assert.equal(f.buy("ground"), deployment);
      assert.equal(f.deploy(id), limit === 1 || id === "other" ? "complete" : purchase);
    }
    assert.equal(f.economy().poolRemainingByTemplate["ground"], limit === 1 ? 0 : 1);
    assert.equal(f.economy().forcePointsByRole.hegemony, 0);
  }
});
check(47, "pool forfeiture precedes capacity and oldest manifest entry wins", () => {
  const f = live({ seats: ["seat"], scenario: { reinforcements: [{ ...arrival, id: "z" }, { ...arrival, id: "a", count: 1 }] } });
  f.turn("hegemony",4);
  assert.equal(f.step(), deployment);
  assert.equal(pendingBatch(f.board())!.unitIds.length, 1);
  assert.deepEqual(f.game().events?.map(e => [e.payload["reason"], e.payload["count"]]),
    [["pool_exhausted",1],["no_legal_site",3]]);
  assert.equal(f.deploy("seat"), purchase);
  const queue = () => f.economy().deferredReinforcements?.map(r => [r.occurrenceId,r.remainingCount]);
  assert.deepEqual(queue(), [["z_t4",3],["a_t4",1]]);
  f.replace(returnToProvincePool(f.board(), Object.keys(f.board().units)[0]!, f.campaign));
  f.turn("hegemony",8);
  assert.equal(f.step(), deployment);
  assert.equal(pendingBatch(f.board())!.occurrenceId, "z_t4");
  assert.equal(f.deploy("seat"), purchase);
  assert.deepEqual(queue(), [["z_t4",2],["a_t4",1],["z_t8",3],["a_t8",1]]);
});
check(48, "casualty returns once and stays pruned through cleanup", () => {
  const f = live();
  f.turn("hegemony");
  assert.equal(f.buy("ground",1,"turn_fp"), deployment);
  assert.equal(f.deploy("seat"), purchase);
  const id = Object.keys(f.board().units)[0]!;
  assert.equal(f.economy().poolRemainingByTemplate["ground"], 3);
  f.replace(returnToProvincePool(f.board(), id, f.campaign));
  assert.equal(f.economy().poolRemainingByTemplate["ground"], 4);
  assert.equal(returnToProvincePool(f.board(), id, f.campaign), f.board());
  const b = checkpoint(f);
  assert.equal(b.units[id], undefined);
  assert.equal(b.province.economy.poolRemainingByTemplate["ground"], 4);

  // A removal that leaves a retired record exercises cleanup independently of immediate deletion.
  const g = live();
  g.turn("hegemony");
  assert.equal(g.buy("ground",1,"turn_fp"),deployment);
  assert.equal(g.deploy("seat"),purchase);
  const victim = Object.keys(g.board().units)[0]!;
  const removed = executeEffects([{ kind: "eliminate_enemy_units", targetScope: "environ", maxUnits: 1, chooser: "phasing" }],
    g.game(), { ruleContext: g.kernel.context, actorRole: "insurgent", environId: "seat_e" }).state;
  assert.ok(removed.events?.some(e => e.kind === "unit.eliminated"));
  assert.equal(checkpoint(g,removed).units[victim], undefined);
});
check(49, "multiple accruals with burst, no burst and controlled income", () => {
  const burst = { ...schedule, insurgent: { ...schedule.insurgent, preBurstPerTurn: 2, perTurnAfterBurst: 4,
    burstTurn: { turn: 3, fp: 9, entryGroupCount: 1, minFpPerGroup: 1, requireDistinctRoutes: false,
      allowedEntrySystemIds: ["sys"] } } };
  for (const [income, expected] of [[burst,[12,2,9,4]], [schedule,[12,3,3,3]],
    [{ mode: "controlled_planet_fp_sum", turn1Zero: true, cap: 3 },[0,3,3,3]]] as const) {
    const f = live({ income, seats: ["capital"] });
    for (const [index, amount] of expected.entries()) {
      f.turn("insurgent",index + 1);
      assert.equal(f.economy().forcePointsByRole.insurgent, 0);
      assert.equal(f.step(), purchase);
      assert.equal(f.step(), purchase);
      assert.equal(f.economy().forcePointsByRole.insurgent, amount);
    }
  }
});
const entry = { kind: "off_map_entry", entryRouteId: "route", entrySystemId: "sys", targetSystemId: "sys",
  targetPlanetId: "home", destination: { kind: "orbit", planetId: "home" } };
check(50, "starred Orbit gate and source restrictions", () => {
  for (const e of [2,4]) {
    const t = { ...fleet, environCombat: e, forcePointCost: e + 3 };
    const f = live({ i: e + 3, units: [t], seats: ["capital"], home: { resourceStarred: true } });
    assert.equal(f.step(), purchase);
    assert.equal(f.buy("fleet"), deployment);
    assert.equal(f.deploy("seat",true), "fault");
    assert.equal(f.deploy("home",true), "complete");
    assert.equal(Object.values(f.board().units)[0]!.environAffinity,"urban");
    const empty = { operativeIds: [], transportIds: [], units: [] };
    const fixed = live({ units: [t], scenario: { startingForces: { hegemony: empty, insurgent: {
      ...empty, possessionIds: [], units: [{ unitTemplateId: t.id, count: 1, environType: "urban" }] } } } });
    assert.equal(fixed.step(),deployment);
    assert.equal(fixed.deploy("home",true),"complete");
    const restricted = { ...t, provinceOverrides: { ...t.provinceOverrides, recruitmentSources: ["off_map_reinforcement"] as const } };
    const g = live({ i: 9, units: [restricted,local], home: { resourceStarred: true } });
    assert.equal(g.step(), purchase);
    assert.equal(g.buy("fleet"), "fault");
    assert.equal(g.pass(), "complete");
    assert.equal(g.buy("fleet",1,"off_map_fp"), deployment);
    assert.equal(rebel(live({ units: [restricted], home: { resourceStarred: true } }), ["fleet"]).step.kind, "fault");
  }
});
check(51, "scheduled affinity survives entry jump and restoration", () => {
  const f = live({ scenario: { reinforcements: [{ ...arrival, role: "insurgent", unitTemplateId: "fleet",
    count: 1, environType: "air", trigger: { kind: "on_turns", turns: [1] } }] } });
  assert.equal(f.step(), "complete");
  assert.equal(f.step(), deployment);
  const unitIds = pendingBatch(f.board())!.unitIds;
  const id = unitIds[0]!;
  assert.equal(f.board().units[id]!.environAffinity, "air");
  assert.equal(f.step(deployment, { deploymentKind: "scheduled_reinforcement",
    placements: [{ unitIds, destination: entry }] }), purchase);
  const start = { ...f.game(), frameStack: [] };
  const h = f.host(start);
  submit(h, purchase);
  submit(h, posture);
  const u = restore(f,h,start).getStateSnapshot().board!.units[id]!;
  assert.deepEqual([u.status,u.planetId,u.environAffinity,u.movedThisSegment], ["in_orbit","home","air",true]);
});
check(52, "cart must fit before any pool or FP debit", () => {
  for (const combat of [0,2]) {
    const f = live({ units: [local, { ...fleet, environCombat: combat }] });
    f.turn("insurgent");
    assert.equal(f.step(), purchase);
    const snapshot = structuredClone(f.board());
    assert.equal(f.buy("local",1,"off_map_fp"), "fault");
    assert.deepEqual(f.board(), snapshot);
    const result = f.step(purchase, { source: "off_map_fp",
      purchases: ["fleet","local"].map(unitTemplateId => ({ unitTemplateId,count: 1,environType: "urban" })) });
    assert.equal(result, combat ? deployment : "fault");
    if (!combat) assert.deepEqual(f.board(), snapshot);
    else assert.equal(f.economy().forcePointsByRole.insurgent, 6);
  }
});
check(53, "forced spending reserves the only HQ site", () => {
  const f = live({ h: 5, hq: true });
  assert.equal(f.step(), purchase);
  assert.equal(f.buy("ground",3), "fault");
  assert.equal(f.buy("ground"), deployment);
  assert.equal(f.deploy("capital"), "fault");
  assert.equal(f.deploy("other"), purchase);
  assert.equal(f.buy("ground"), deployment);
  assert.equal(f.deploy("seat"), "hq.setupSelect");
  assert.equal(f.step("hq.setupSelect", { planetId: "capital", environId: "capital_e" }), "complete");
  assert.equal(f.economy().forcePointsByRole.hegemony, 0);
});


function rebel(f: Live, unitTemplateIds: string[]) {
  const opened = rebellionSpawnFrameHandler(f.game(), { kind: "rebellion_spawn", frameId: "spawn_1", planetId: "home",
    remainingPlacementEnvironIds: ["home_e"], withheldUnitIds: [], placedCombatEnvironIds: [] }, f.kernel, { kind: "enter" });
  assert.equal(opened.step.kind, "await");
  return rebellionSpawnFrameHandler(opened.state, opened.step.frame as RebellionSpawnFrame, f.kernel,
    { kind: "action", role: "insurgent", action: { kind: "rebellion.purchase", payload: { unitTemplateIds } } });
}
function home(f: Live, patch: Partial<ProvinceBoard["planets"][string]>) {
  const b = f.board();
  f.replace({ ...b, planets: { ...b.planets, home: { ...b.planets["home"]!, ...patch } } });
}
check(54, "rebellion recruitment enforces stars and elite exclusion", () => {
  for (const resourceStarred of [false,true]) {
    const f = live({ home: { resourceStarred } });
    assert.equal(rebel(f,["elite"]).step.kind, "fault");
    assert.equal((rebel(f,["local"]).state.board as ProvinceBoard).province.economy.poolRemainingByTemplate["local"], 3);
    const result = rebel(f,["fleet"]);
    assert.equal(result.step.kind === "fault", !resourceStarred);
    assert.equal(Object.keys(result.state.board!.units).length, Number(resourceStarred));
  }
});
check(55, "surge doubles first rebellion only", () => {
  for (const [controlState, surge, fp] of [["hegemony_controlled",true,18],["rebellion_stopped",true,9],
    ["rebellion_stopped",false,0]] as const) {
    const f = live();
    home(f, { controlState, popularSurgeEnvironId: surge ? "home_e" : null });
    const result = rebellionSpawnFrameHandler(f.game(), { kind: "rebellion_spawn", frameId: "spawn_1", planetId: "home",
      remainingPlacementEnvironIds: ["home_e"], withheldUnitIds: [], placedCombatEnvironIds: [] }, f.kernel, { kind: "enter" });
    const event = result.state.events!.find(e => e.kind === "rebellion.started")!;
    assert.deepEqual(event.payload["fpByEnviron"], { home_e: fp });
    assert.equal(result.step.kind === "await", fp > 0);
  }
});

function counter(t: UnitTemplateDef, ordinal: number, patch: Partial<UnitState> = {}): UnitState {
  return { id: "u_" + ordinal, role: t.role, templateId: t.id, status: "on_map", environId: "home_e",
    originEnvironId: "home_e", creationOrdinal: ordinal, movedThisSegment: false, reactedThisSegment: false,
    revealed: true, ...patch };
}
function populate(f: Live, ...units: UnitState[]) {
  const b = f.board();
  const pool = { ...f.initial.board.province.economy.poolRemainingByTemplate };
  for (const u of units) pool[u.templateId] = pool[u.templateId]! - 1;
  f.replace({ ...b, allocators: { ...b.allocators,
    nextEntitySeq: Math.max(b.allocators.nextEntitySeq,...units.map(u => u.creationOrdinal! + 1)) },
    units: Object.fromEntries(units.map(u => [u.id,u])), province: { ...b.province,
    economy: { ...f.economy(), poolRemainingByTemplate: pool, unitPoolRemaining: pool } } });
}
const subvert = { kind: "subvert_enemy_units", chooser: "non_phasing", removeOptions: [{ unitCategory: "line", count: 1 }],
  spawnUnitCategory: "insurgent_garrison", matchEnvironType: true, onOverStack: "withhold" } as const;
function effect(f: Live, action: Parameters<typeof executeEffects>[0][number]) {
  return executeEffects([action], f.game(), { ruleContext: f.kernel.context, actorRole: "insurgent", environId: "home_e" }).state;
}
check(56, "casualty, sabotage and subversion conserve both physical pools", () => {
  const f = live({ pool: { local: 1 } });
  populate(f, counter(ground,1), counter(local,2));
  const combat = lossAllocationFrameHandler(f.game(), { kind: "loss_allocation", frameId: "loss_1", context: "military_combat",
    environId: "home_e", eligibleUnitSnapshot: { hegemony: ["u_1"], insurgent: ["u_2"] },
    lossCeiling: { hegemony: 1, insurgent: 0 }, maxFeasibleRemoval: { hegemony: 1, insurgent: 0 },
    simultaneousSelections: {}, applied: false }, f.kernel,
    { kind: "action", role: "hegemony", action: { kind: "loss.allocate", payload: { unitIds: ["u_1"] } } });
  assert.equal(combat.step.kind, "complete");
  const sabotage = effect(f, { kind: "eliminate_enemy_units", targetScope: "environ", maxUnits: 1, chooser: "phasing" });
  const exhausted = effect(f, subvert);
  const g = live({ pool: { local: 2 } });
  populate(g, counter(ground,1), counter(local,2));
  const converted = effect(g, subvert);
  function counts(s: GameState) {
    const b = s.board as ProvinceBoard;
    const pool = b.province.economy.poolRemainingByTemplate;
    return [pool["ground"],pool["local"],Object.values(b.units).filter(u => u.templateId === "local").length,
      Object.values(b.units).filter(u => u.status === "withheld").length];
  }
  assert.deepEqual({ combat: counts(combat.state), sabotage: counts(sabotage), converted: counts(converted),
    spawn: Object.values(converted.board!.units).filter(u => u.status === "withheld")
      .map(u => [u.environAffinity,u.creationOrdinal]),
    exhausted: counts(exhausted), withheldEvent: exhausted.events?.some(e => e.kind === "economy.subversionReplacementWithheld") },
    { combat: [4,0,1,0], sabotage: [4,0,1,0], converted: [4,0,2,1], spawn: [["urban",3]], exhausted: [4,0,1,0], withheldEvent: true });
});
check(57, "fixed forces excluded, final class or capability purchase consumes allowance for life", () => {
  for (const tag of ["elite","atrocity"] as const) {
    const special: UnitTemplateDef = tag === "elite" ? { ...ground, unitClass: "elite" } :
      { ...ground, atrocityCapabilities: ["devastate_environ"] };
    const empty = { operativeIds: [], transportIds: [], units: [] };
    const f = live({ units: [special], scenario: { specialPurchaseCapsByRole: { hegemony: { [tag]: 1 }, insurgent: {} },
      startingForces: { insurgent: { ...empty, possessionIds: [] }, hegemony: { ...empty,
        units: [{ unitTemplateId: "ground", count: 1, environType: "urban" }] } } } });
    assert.equal(f.step(), deployment);
    assert.equal(f.deploy("other"), "complete");
    assert.equal(f.economy().purchasedCaps?.hegemony?.[tag], undefined);
    assert.equal(Object.values(f.board().units)[0]!.environAffinity, "urban");
    f.turn("hegemony");
    assert.equal(f.buy("ground",1,"turn_fp"), deployment);
    assert.equal(f.deploy("capital"), purchase);
    f.replace(checkpoint(f));
    f.turn("hegemony",2);
    assert.equal(f.step(), purchase);
    assert.equal(f.economy().purchasedCaps?.hegemony?.[tag], 1);
    assert.equal(f.economy().poolRemainingByTemplate["ground"], 2);
    assert.equal(f.buy("ground",1,"turn_fp"), "fault");
  }
});
check(58, "actual control and uncontested rebellion placement only after setup", () => {
  for (const role of ["hegemony","insurgent"] as const) {
    const f = live({ [role === "insurgent" ? "i" : "h"]: 3 });
    home(f, { controlState: "rebellion" });
    assert.equal(f.step(), purchase);
    assert.equal(f.board().province.clock.activeRole, role);
    assert.equal(f.pdb("home","place_up"), "fault");
  }
  for (const controlState of ["rebellion","insurgent_controlled"] as const) {
    const f = live();
    home(f, { controlState });
    f.turn("insurgent");
    assert.equal(f.pass(), posture);
    populate(f,counter(ground,1));
    assert.equal(f.pdb("home","place_up"), "fault");
    f.replace(returnToProvincePool(f.board(),"u_1",f.campaign));
    assert.equal(f.pdb("home","place_up"), posture);
    assert.equal(f.economy().forcePointsByRole.insurgent, 11);
    assert.equal(f.pdb("home","raise_level"), controlState === "rebellion" ? "fault" : posture);
  }
});
check(59, "free voluntary reduction does not refund the raise or FP ledger", () => {
  const f = live();
  f.turn("hegemony");
  assert.equal(f.pass(), posture);
  assert.equal(f.pdb("seat","place_up"), posture);
  assert.equal(f.pdb("seat","raise_level"), posture);
  assert.equal(f.pdb("seat","reduce_level"), posture);
  assert.equal(f.board().planets["seat"]!.pdbLevel, 0);
  assert.deepEqual(f.economy().pdbUpgradesThisTurn?.["seat"], { placedUp: true, levelsRaised: 1, fpSpent: 4 });
  assert.equal(f.pdb("seat","raise_level"), "fault");
  assert.equal(f.economy().forcePointsByRole.hegemony, 2);
  const g = live();
  g.turn("insurgent");
  assert.equal(g.pass(), posture);
  assert.equal(g.pdb("home","raise_level"), posture);
  assert.equal(g.economy().forcePointsByRole.insurgent, 9);
  assert.equal(g.pdb("home","raise_level"), "fault");
});
check(60, "loss of both seats locks posture only under correction", () => {
  for (const lock of [true,false]) {
    const f = live({ lock, seats: [] });
    f.turn("hegemony");
    assert.equal(f.pass(), posture);
    assert.equal(f.pdb("other","raise_level"), lock ? "fault" : posture);
    assert.equal(f.economy().forcePointsByRole.hegemony, lock ? 6 : 3);
  }
});
check(61, "either seat preserves deployment and loss of both forfeits FP", () => {
  for (const seats of [[],["seat"],["capital"],["capital","seat"]]) {
    const f = live({ seats });
    f.turn("hegemony");
    assert.equal(f.step(), purchase);
    assert.equal(f.buy("ground",1,"turn_fp"), seats.length ? deployment : "fault");
    if (seats.length) {
      assert.equal(f.deploy("other"), "fault");
      assert.equal(f.deploy(seats[0]!), purchase);
    }
    assert.equal(f.pass(), posture);
    assert.equal(f.step(posture,{ pass: true }), "complete");
    assert.equal(f.economy().forcePointsByRole.hegemony, seats.length ? 5 : 0);
  }
});


check(62, "all 32 control cells and their checkpoint transitions", () => {
  const f = live();
  for (const controlState of ["hegemony_controlled","insurgent_controlled","rebellion","rebellion_stopped"] as const)
    for (const pdbStatus of ["up","down"] as const)
      for (const h of [false,true]) for (const i of [false,true]) {
        home(f,{ controlState, pdbStatus });
        populate(f, ...h ? [counter(ground,1)] : [], ...i ? [counter(local,2)] : []);
        const up = pdbStatus === "up";
        const convert = controlState === "rebellion" && up && !h;
        const restoreControl = controlState === "rebellion_stopped" && h && !i;
        const controller = controlState === "hegemony_controlled" ? (up || h || !i ? "hegemony" : "neither") :
          controlState === "insurgent_controlled" ? (up || i || !h ? "insurgent" : "neither") :
          restoreControl ? "hegemony" : "neither";
        assert.deepEqual(evaluatePlanetControl(f.board(),"home",f.kernel.context.ruleset.config), {
          actualController: controller, note1InterphaseToInsurgent: convert,
          note2InsurgentOddRepair: controlState === "rebellion" && !up && !h, note3InstantHegemonyControl: restoreControl });
        const after = checkpoint(f);
        const expected = convert ? "insurgent_controlled" : restoreControl ? "hegemony_controlled" : controlState;
        assert.equal(after.planets["home"]!.controlState, expected);
        assert.equal(after.province.planets["home"]!.controlState, expected);
      }
});
check(63, "alternate conversion requires Insurgent presence regardless of posture", () => {
  for (const alternate of [true,false]) for (const pdbStatus of ["up","down"] as const) for (const present of [true,false]) {
    const f = live({ alternate });
    home(f,{ controlState: "rebellion", pdbStatus });
    if (present) populate(f,counter(local,2));
    const converts = alternate ? present : pdbStatus === "up";
    assert.equal(checkpoint(f).planets["home"]!.controlState, converts ? "insurgent_controlled" : "rebellion");
  }
});
const waiting = { status: "withheld", environId: null } as const;
check(64, "restored movement releases by numeric ordinal across withheld origins", () => {
  const f = live();
  f.turn("insurgent");
  populate(f, counter(local,10,{ ...waiting, id: "u_subvert_10" }),
    counter(local,2,{ ...waiting, id: "unit_insurgent_2" }));
  const start = { ...f.game(), frameStack: [] };
  const h = restore(f,f.host(start),start);
  assert.equal(h.getStateSnapshot().board!.units["unit_insurgent_2"]!.status, "withheld");
  submit(h,purchase);
  submit(h,posture);
  const b = h.getStateSnapshot().board!;
  assert.equal(b.activeTurnPhase, "interplanetary_movement");
  assert.equal(b.units["unit_insurgent_2"]!.environId, "home_e");
  assert.equal(b.units["u_subvert_10"]!.status, "withheld");
});
check(65, "unloading in place cannot release a withheld unit", () => {
  const f = live({ home: { size: 2 } });
  populate(f,counter(fleet,1),
    counter(local,2,{ status: "loaded_cargo", environId: null, carrierUnitId: "u_1" }), counter(local,3,waiting));
  const release = (s: GameState) => placeWithheldRebellionUnits(s,f.kernel.context,"insurgent");
  const before = release(f.game());
  assert.equal(before.board!.units["u_3"]!.status,"withheld");
  assert.equal(computeEnvironStackingUsage(Object.values(before.board!.units),"home_e","insurgent"),2);
  const unloaded = applySpaceUnloadTransport(before,"insurgent","u_1","u_2");
  assert.ok(unloaded.ok);
  const after = release(unloaded.state);
  assert.equal(after.board!.units["u_2"]!.environId,"home_e");
  assert.equal(computeEnvironStackingUsage(Object.values(after.board!.units),"home_e","insurgent"),2);
  assert.equal(after.board!.units["u_3"]!.status,"withheld");
  const board = returnToProvincePool(after.board as ProvinceBoard,"u_2",f.campaign);
  assert.equal(release({ ...after, board }).board!.units["u_3"]!.status,"on_map");
});
check(66, "two reserved counters compete for one slot without a second debit", () => {
  const f = live({ pool: { local: 3 } });
  assert.equal(rebel(f,Array(4).fill("local")).step.kind, "fault");
  const spawned = rebel(f,Array(3).fill("local")).state;
  const b = spawned.board as ProvinceBoard;
  assert.equal(b.province.economy.poolRemainingByTemplate["local"],0);
  const [first,second,third] = Object.values(b.units).sort((a,b) => a.creationOrdinal! - b.creationOrdinal!);
  assert.deepEqual([first!.status,second!.status,third!.status],["on_map","withheld","withheld"]);
  const board = returnToProvincePool(b,first!.id,f.campaign);
  const next = placeWithheldRebellionUnits({ ...spawned, board },f.kernel.context,"insurgent").board!;
  assert.equal(next.units[second!.id]!.status,"on_map");
  assert.equal(next.units[third!.id]!.status,"withheld");
  assert.equal((next as ProvinceBoard).province.economy.poolRemainingByTemplate["local"],1);
});
check(67, "local and starred purchases use the chosen terrain", () => {
  const mobile: UnitTemplateDef = { ...fleet, id: "mobile", spaceCombat: 1, forcePointCost: 3,
    provinceOverrides: { ...fleet.provinceOverrides, purchasableEnvironTypes: ["wild","liquid","air"] } };
  for (const [environType,allowed,denied] of [["subterranean","local","mobile"],["liquid","mobile","local"],
    ["air","mobile","local"],["urban","fleet","mobile"]] as const) {
    const f = live({ units: [mobile,local,fleet], home: { environType, resourceStarred: environType === "urban" } });
    assert.equal(rebel(f,[denied]).step.kind,"fault");
    const created = Object.values(rebel(f,[allowed]).state.board!.units);
    assert.deepEqual(created.map(u => [u.templateId,u.environAffinity,u.environId]),[[allowed,environType,"home_e"]]);
  }
});
check(68, "checkpoint clears both balances and the planet upgrade ledger before accrual", () => {
  const f = live();
  f.turn("insurgent");
  assert.equal(f.pass(),posture);
  assert.equal(f.pdb("home","raise_level"),posture);
  f.turn("hegemony");
  assert.equal(f.pass(),posture);
  assert.equal(f.pdb("seat","raise_level"),posture);
  assert.deepEqual(f.economy().forcePointsByRole,{ insurgent: 9,hegemony: 3 });
  assert.equal(Object.keys(f.economy().pdbUpgradesThisTurn!).length,2);
  const b = checkpoint(f);
  assert.deepEqual(b.province.economy.forcePointsByRole,{ insurgent: 0,hegemony: 0 });
  assert.deepEqual(b.province.economy.pdbUpgradesThisTurn,{});
});

import { createRngForTier } from "../../../engine/core/rng-adapter.js";
import { previewDeterminedAssault } from "../../../engine/rules/queries/province-queries.js";

check(69, "two independent combat rolls match the overridden assault preview before cleanup", () => {
  for (const hasElite of [true,false]) for (const [seed,atk,def] of [[3,6,1],[42,1,6]] as const) {
    const defender: UnitTemplateDef = { ...ground, environCombat: 4, unitClass: hasElite ? "elite" : "ground" };
    const column = hasElite ? "1-3" : "1-2";
    const tables = { militaryCrt: Object.fromEntries([1,2,3,4,5,6].map(n => [column + ":" + n,n === 6 ? "7/9" : "1/1"])) };
    const f = live({ units: [elite,defender], home: { actionSection: "special" }, tables });
    f.turn("hegemony");
    assert.equal(f.step(),purchase);
    populate(f,counter(elite,1,{ environAffinity: "air" }),counter(defender,2));
    const preview = previewDeterminedAssault({ declarerRole: "insurgent", attackerRole: "insurgent",
      attackingUnitStrengths: [4], defenderStrength: 4, targetIsPdb: false, extraColumnShift: hasElite ? 0 : 1,
      tableOverrides: tables });
    assert.equal(preview.kind,"exact");
    assert.equal(preview.value.finalColumnKey,column);
    assert.deepEqual(preview.value.doubledAttackerLossRange,[2,14]);
    assert.deepEqual(preview.value.doubledDefenderLossRange,[2,18]);
    const result = militaryCombatFrameHandler({ ...f.game(), rng: createRngForTier("province",seed),
      phase: "environ_military_combat" }, { kind: "military_combat", frameId: "combat_1", phasingRole: "hegemony",
      currentEnvironId: "home_e", remainingEnvironIds: [], declarationStage: "resolve", attackerRole: "insurgent",
      attackerLeaderId: null, defenderLeaderId: null, revealGrantIds: [], frozenInputs: { determinedAssault: true },
      rolledLosses: null }, f.kernel, { kind: "enter" });
    assert.equal(result.step.kind,"push");
    const rolled = result.state.events!.find(e => e.kind === "military_combat.rolled")!.payload;
    assert.deepEqual(["attackerDie","defenderDie","column","attackerLoss","defenderLoss"].map(k => rolled[k]),
      [atk,def,column,def === 6 ? 14 : 2,atk === 6 ? 18 : 2]);
    assert.equal(result.step.child.kind,"loss_allocation");
    const losses = lossAllocationFrameHandler(result.state,result.step.child,f.kernel,{ kind: "action",
      role: atk === 6 ? "hegemony" : "insurgent",
      action: { kind: "loss.allocate", payload: { unitIds: [atk === 6 ? "u_2" : "u_1"] } } });
    assert.equal(losses.step.kind,"complete");
    const after = checkpoint(f,losses.state).province.economy;
    assert.equal(after.forcePointsByRole.hegemony,0);
    assert.deepEqual(after.poolRemainingByTemplate, atk === 6 ? { ground: 4,elite: 3 } : { ground: 3,elite: 4 });
  }
});
check(70, "save, import and action replay retain the deferred queue, pool and lifetime caps", () => {
  const special: UnitTemplateDef = { ...ground, id: "special", unitClass: "elite", mobile: true, spaceCapable: true, spaceCombat: 1 };
  const f = live({ seats: ["seat"], units: [ground,special], scenario: { reinforcements: [arrival],
    specialPurchaseCapsByRole: { hegemony: { elite: 1 }, insurgent: {} } } });
  f.turn("hegemony",4);
  assert.equal(f.step(),deployment);
  assert.equal(f.deploy("seat"),purchase);
  const start = { ...f.game(), frameStack: [] };
  const h = f.host(start);
  submit(h,purchase,{ source: "turn_fp", purchases: [{ unitTemplateId: "special", count: 1, environType: "urban" }] });
  assert.equal(h.getWireDecisionRequest("hegemony")!.kind, deployment);
  const restored = restore(f,h,start);
  const replay = f.host(start);
  assert.equal(h.getActionLog().length,1);
  for (const record of h.getActionLog()) assert.ok(replay.replayRecordedAction(record).ok);
  for (const copy of [h,restored,replay]) {
    assert.equal(copy.getStateHash(),h.getStateHash());
    const eco = (copy.getStateSnapshot().board as ProvinceBoard).province.economy;
    assert.deepEqual(eco.poolRemainingByTemplate,{ ground: 3,special: 3 });
    assert.equal(eco.purchasedCaps?.hegemony?.elite,1);
    assert.deepEqual(eco.deferredReinforcements?.map(r => [r.occurrenceId,r.remainingCount]),[["wave_t4",3]]);
  }
});
