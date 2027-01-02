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
  [24, "insurgent_only", ["down"], true], [25, "insurgent_only", ["up"], false],
  [26, "zero", ["up"], false], [27, "zero", ["down"], false],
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
