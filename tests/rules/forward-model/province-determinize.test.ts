import assert from "node:assert/strict";
import test from "node:test";
import type { PublicCatalog } from "../../../engine/core/catalog.js";
import type { ObservedMilitaryEntryV2, ObservedStateV2 } from "../../../engine/core/observation.js";
import type { EffectiveUnitTemplate as Unit } from "../../../engine/core/unit-resolve.js";
import {
  determinizeProvinceConcealedStacks as solve, resolveRecurringTurnFpAndRoutes as income,
  type ProvinceStackResult,
} from "../../../engine/rules/forward-model/province-determinize.js";

const role = "hegemony";
const key = "orbit:p:hegemony";
const surface = "e::hegemony";
function unit(id: string, extra: Partial<Unit> = {}): Unit {
  return { id, name: id, role, category: "line", mobile: true, spaceCombat: 2, environCombat: 1,
    forcePointCost: 1, hiddenStrength: true, availableTiers: ["province"], ...extra };
}
const line = unit("line");
const spec = unit("spec", { unitClass: "specialist_ambush", environCombat: 0 });
const elite = unit("elite", { unitClass: "elite" });
const cargo = unit("cargo", { mobile: false, spaceCombat: 0, hiddenStrength: false });
function catalog(units: Unit[], limits: Record<string, number> = {}, size = 8): PublicCatalog {
  const unitPoolLimits = Object.fromEntries(units.map(u => [u.id, limits[u.id] ?? 64]));
  return { units, ruleset: { corrections: { cargoCapacityPolicy: "template_capacity" } },
    factions: [{ role, unitPoolLimits }, { role: "insurgent", unitPoolLimits }],
    systems: [{ planets: [{ id: "p", forcePointValue: 7, environs: [{ id: "e", environType: "urban", size }] }] }],
  } as unknown as PublicCatalog;
}
function hidden(count: number, hasAttachedMilitaryUnits = false) {
  return { kind: "concealed_stack", count, handle: "vh_s_1", role, firstObservedSeq: 1,
    environId: "e", hasAttachedMilitaryUnits } as const;
}
function known(templateId: string, unitId = "u_1") {
  return { kind: "revealed_unit", templateId, unitId, role, mobile: true, environCombat: 1 } as const;
}
function view(military: ObservedMilitaryEntryV2[], ground = false): ObservedStateV2 {
  return { viewerRole: "insurgent", turn: 2, phase: "movement", activeTurnRole: role,
    planets: [{ id: "p", controlState: "hegemony_controlled", environs: [{ id: "e", military: ground ? military : [] }] }],
    orbits: { p: { planetId: "p", military: ground ? [] : military } },
  } as unknown as ObservedStateV2;
}
function ok(result: ProvinceStackResult) {
  assert.ok(result.ok, !result.ok ? result.reason : "");
  return result;
}
function fails(result: ProvinceStackResult, code = "INFEASIBLE_OBSERVATION") {
  assert.ok(!result.ok);
  assert.equal(result.code, code);
}
function counts(hegemony: Record<string, number>) { return { hegemony, insurgent: {} }; }
function capped(units: Unit[], caps: NonNullable<PublicCatalog["specialPurchaseCapsByRole"]>["hegemony"]) {
  return { ...catalog(units), specialPurchaseCapsByRole: { hegemony: caps, insurgent: {} } };
}

test("zero-limit overflow is checked even with no concealed demand", () => {
  fails(solve(view([known("line")]), catalog([line], { line: 0 })));
  fails(solve(view([]), { ...catalog([line], { line: 0 }), startingForceCountsByRole: counts({ line: 1 }) }));
});
test("pins cannot bypass tier, effective zero pool, or effective visibility", () => {
  const c = catalog([unit("open", { provinceOverrides: { hiddenStrength: false } }),
    unit("other", { availableTiers: ["galactic"] }), unit("zero"), line], { zero: 0 });
  const result = ok(solve(view([hidden(3)]), c, { [key]: ["zero", "other", "open"] }));
  assert.deepEqual(result.assignmentsByStackKey[key], ["line", "line", "line"]);
  const malformed = catalog([unit("open", { hiddenStrength: false })]);
  fails(solve(view([hidden(1)]), malformed));
  ok(solve(view([hidden(1)]), malformed, {}, undefined, { strictLaunch: false }));
});
test("fixed lower bounds survive incompatible pin attempts and physical losses return to pool", () => {
  const c = { ...catalog([line, elite]), startingForceCountsByRole: counts({ elite: 3 }) };
  const o = { ...view([hidden(2)]), publicEliminatedUnitCountsByTemplate: counts({ elite: 1 }) };
  const r = ok(solve(o, c, { [key]: ["line", "line"] }));
  assert.deepEqual(r.assignmentsByStackKey[key], ["elite", "elite"]);
  assert.equal(r.remainingPhysicalPool["elite"], 62);
  fails(solve(view([hidden(2)]), c));
});
test("joint marginal bounds across fixed elites and specialist purchases", () => {
  const a = unit("a", { unitClass: "elite" }), b = unit("b", { unitClass: "elite" });
  const c = { ...capped([a, b, spec, line], { elite: 3, specialist_ambush: 3 }),
    startingForceCountsByRole: counts({ a: 2, b: 1 }) };
  for (const preferred of ["a", "b", "spec"]) {
    const r = ok(solve(view([hidden(14)]), c, { [key]: Array(14).fill(preferred) }));
    const ids = r.assignmentsByStackKey[key]!;
    const count = (id: string) => ids.filter(x => x === id).length;
    assert.ok(count("a") <= 5 && count("b") <= 4 && count("a") + count("b") <= 6 && count("spec") <= 3);
    assert.equal(count(preferred), preferred === "a" ? 5 : preferred === "b" ? 4 : 3);
  }
});
test("delivered counters are fixed, eliminations still consume cumulative purchase caps", () => {
  const obs = { ...view([hidden(2)]), publicEliminatedUnitCountsByTemplate: counts({ elite: 2 }),
    publicScheduledReinforcementsDeliveredByTemplate: counts({ elite: 2 }) };
  fails(solve(obs, capped([elite], { elite: 1 })));
  ok(solve(obs, capped([elite], { elite: 2 })));
});
test("mixed local sources leave the bounded subset capped", () => {
  const local = unit("local", { unitClass: "elite", recruitmentSources: ["setup", "local_rebellion"] });
  const r = ok(solve(view([hidden(4)]), capped([elite, local], { elite: 1 }), { [key]: Array(4).fill("elite") }));
  assert.equal(r.assignmentsByStackKey[key]!.filter(x => x === "elite").length, 1);
});
test("overlapping masks obey all three caps including default zero", () => {
  const dual = [elite, spec, line].map(t => ({ ...t, atrocityCapabilities: ["destroy_planet"] as const }));
  fails(solve(view([hidden(1)]), catalog(dual)));
  for (const n of [1, 2, 3, 4]) {
    const c = capped(dual, { elite: 1, specialist_ambush: 1, atrocity: n });
    ok(solve(view([hidden(n)]), c));
    fails(solve(view([hidden(n + 1)]), c));
  }
});
test("surface witness uses remaining ordinary capacity and ignores specialist-only occupancy", () => {
  const c = catalog([spec, line], {}, 1);
  const r = ok(solve(view([hidden(3, true)], true), c, { [surface]: ["spec", "spec", "spec"] }));
  assert.equal(r.assignmentsByStackKey[surface]!.filter(id => id === "line").length, 1);
  fails(solve(view([hidden(1, true)], true), catalog([spec])));
  ok(solve(view([hidden(1)], true), catalog([spec])));
  ok(solve(view([known("line"), hidden(1, true)], true), c));
});
function loaded(loads: number[], count = loads.length) {
  const records: ObservedMilitaryEntryV2[] = [];
  const cargoGroups = loads.map((load, i) => {
    const cargoUnitIds = Array.from({ length: load }, (_, j) => "u_" + i + "_" + j);
    for (const id of cargoUnitIds) records.push({ ...known("cargo", id), mobile: false, status: "loaded_cargo" });
    return { carrierHandle: "vh_c_" + i, cargoUnitIds };
  });
  records.push({ ...hidden(count, true), cargoGroups });
  return records;
}
test("partial loads normalize to capacities 1, 2, 4 without changing group order", () => {
  const ships = [1, 2, 4].map(n => unit("c" + n, { transportCapacity: n }));
  const c = catalog([...ships, cargo], { c1: 1, c2: 1, c4: 1 });
  const r = ok(solve(view(loaded([1, 3, 2])), c, { [key]: ["c4", "c1", "c2"] }));
  assert.deepEqual(r.assignmentsByStackKey[key], ["c1", "c4", "c2"]);
  assert.equal(r.remainingPhysicalPool["cargo"], 58);
  fails(solve(view(loaded([5])), c));
  fails(solve(view(loaded([3, 3])), c));
  fails(solve(view(loaded([2])), c, {}, "one_non_mobile_per_mobile"));
});
test("surface cargo counts once and the carrier itself witnesses the attachment", () => {
  const carrier = unit("ship", { transportCapacity: 2 });
  ok(solve(view(loaded([2]), true), catalog([carrier, cargo], {}, 3)));
  fails(solve(view(loaded([2]), true), catalog([carrier, cargo], {}, 2)));
  fails(solve(view(loaded([1], 0)), catalog([carrier, cargo])));
});
test("loaded units cannot be used as ordinary hosts or claimed twice", () => {
  const entries = loaded([1]);
  const c = catalog([line, cargo, spec]);
  fails(solve(view([entries[0]!, hidden(1, true)], true), c));
  fails(solve(view([entries[0]!, { ...hidden(2), cargoGroups: [
    { carrierHandle: "one", cargoUnitIds: ["u_0_0"] }, { carrierHandle: "two", cargoUnitIds: ["u_0_0"] },
  ] }]), c, {}, "one_non_mobile_per_mobile"));
});
test("unresolved interception reserves an ordinary interceptor across stacks", () => {
  const o = view([hidden(1)]);
  const obs = { ...o, orbits: { p: { ...o.orbits!["p"]!, interceptionStack: { role, unitCount: 1 } } } } as ObservedStateV2;
  const c = catalog([unit("guard", { canInterceptInOrbit: true }), spec], { guard: 1 });
  const r = ok(solve(obs, c, { [key]: ["guard"] }));
  assert.deepEqual(r.assignmentsByStackKey[key], ["spec"]);
  assert.deepEqual(r.assignmentsByStackKey["orbit_interception:p:hegemony"], ["guard"]);
  fails(solve(obs, catalog([spec])));
});

function schedule(units: Unit[], fp: number, routes: string[] = ["p"]) {
  return { ...catalog(units), startingForcePoints: { hegemony: 0, insurgent: 0 }, provinceSetup: {
    insurgentStartsOffMap: false, insurgentZeroControlledStartPolicy: "designated_planets" as const,
    recurringFpSchedule: { mode: "scenario_schedule" as const,
      hegemony: { turn1: fp, perTurnAfterTurn1: fp },
      insurgent: { turn1: fp, perTurnAfterTurn1: fp, allowedEntrySystemIds: routes } },
  } };
}
test("controlled income respects frozen accrual, current control, cap, and first-turn zero", () => {
  const c = schedule([], 1);
  const cat = { ...c, provinceSetup: { ...c.provinceSetup,
    recurringFpSchedule: { mode: "controlled_planet_fp_sum" as const, cap: 5, turn1Zero: true } } };
  assert.equal(income(role, 1, cat, view([])).fp, 0);
  assert.equal(income(role, 2, cat, view([])).fp, 5);
  assert.equal(income("insurgent", 2, cat, view([])).fp, 0);
  assert.equal(income(role, 2, cat, { ...view([]), currentTurnAccrualByRole: { hegemony: 3 } }).fp, 3);
});
test("burst-specific routes override base routes and enforce distinctness and floor", () => {
  const c = schedule([], 1, []);
  const s = c.provinceSetup.recurringFpSchedule;
  const burst = (routes: string[], fp = 6) => ({ ...c, provinceSetup: { ...c.provinceSetup,
    recurringFpSchedule: { ...s, insurgent: { ...s.insurgent, burstTurn: { turn: 2, fp,
      allowedEntrySystemIds: routes, requireDistinctRoutes: true, entryGroupCount: 2, minFpPerGroup: 3 } } } } });
  assert.equal(income("insurgent", 2, burst(["a", "b"])).fp, 6);
  assert.equal(income("insurgent", 2, burst(["a", "a"])).burstBlocked, true);
  assert.equal(income("insurgent", 2, burst(["a", "b"], 5)).burstBlocked, true);
  assert.equal(income("insurgent", 3, burst(["a", "b"])).hasEntryRoute, false);
});
test("closed entry routes bar even free units", () => {
  const u = unit("ship", { role: "insurgent", forcePointCost: 0, recruitmentSources: ["off_map_reinforcement"] });
  const obs = { ...view([{ ...hidden(1), role: "insurgent" }]), viewerRole: "hegemony" as const };
  fails(solve(obs, schedule([u], 0, [])));
  ok(solve(obs, schedule([u], 0)));
});
test("expiring windows require indivisible purchases, not just aggregate FP", () => {
  const u = unit("ship", { forcePointCost: 3, recruitmentSources: ["turn_fp"] });
  const c = schedule([u], 5);
  ok(solve(view([hidden(2)]), c));
  fails(solve(view([hidden(3)]), c));
  fails(solve({ ...view([hidden(2)]), activeTurnRole: "insurgent" }, c));
  fails(solve(view([hidden(1)]), schedule([u], 2)));
});
test("a rejected expensive multiset is repaired and exhaustion remains distinct", () => {
  const c = schedule([unit("costly", { forcePointCost: 3 }), line], 3);
  const o = view([hidden(4)]);
  const result = ok(solve(o, c, { [key]: ["costly", "costly"] }));
  assert.equal(result.assignmentsByStackKey[key]!.filter(id => id === "costly").length, 1);
  assert.ok(result.actualMaxFlowRuns > 2);
  fails(solve(o, c, {}, undefined, { maxSearchNodes: 0 }), "FP_SEARCH_EXHAUSTED");
});
test("setup and recurring FP cannot be pooled for one purchase", () => {
  const c = schedule([unit("ship", { forcePointCost: 4 })], 3);
  fails(solve(view([hidden(1)]), { ...c, startingForcePoints: { hegemony: 3 } }));
  ok(solve(view([hidden(1)]), { ...c, startingForcePoints: { hegemony: 4 } }));
});
test("starting lift respects separate setup and first-entry budgets and finite carrier stock", () => {
  const ship = unit("ship", { role: "insurgent", forcePointCost: 2, transportCapacity: 2 });
  const c = schedule([ship, { ...cargo, role: "insurgent" }], 2);
  const cat = { ...c, provinceSetup: { ...c.provinceSetup, insurgentStartsOffMap: true },
    startingForceCountsByRole: { insurgent: { cargo: 4 }, hegemony: {} } };
  const o = { ...view([]), turn: 1, phase: "setup" };
  fails(solve(o, cat));
  ok(solve(o, { ...cat, startingForcePoints: { insurgent: 2 } }));
  fails(solve(o, { ...cat, startingForcePoints: { insurgent: 2 },
    factions: cat.factions.map(f => ({ ...f, provinceUnitPoolLimits: { ship: 1 } })) }));
});
test("fixed terrain survives delivery and loss, with actual affinity flow accounting", () => {
  const c = { ...catalog([line]), startingForceCountsByRole: counts({ line: 2 }),
    startingForceAffinitiesByRole: { hegemony: { line: { urban: 1, wild: 1 } }, insurgent: {} } };
  const obs = { ...view([{ ...known("line"), environAffinity: "urban" }]),
    publicEliminatedUnitCountsByTemplate: counts({ line: 1 }),
    publicEliminatedUnitCountsByAffinity: { hegemony: { line: { wild: 1 } }, insurgent: {} } };
  assert.ok(ok(solve(obs, c)).actualMaxFlowRuns >= 3);
  fails(solve({ ...obs, publicEliminatedUnitCountsByAffinity: {
    hegemony: { line: { urban: 1 } }, insurgent: {} } }, c));
});
test("large identical-mask supply stays deterministic and completes within 500 ms", () => {
  const units = Array.from({ length: 32 }, (_, i) => unit("template_" + (32 - i), {
    unitClass: "elite", atrocityCapabilities: ["destroy_planet"] }));
  const c = capped([...units, line], { elite: 32, atrocity: 16 });
  const o = view([hidden(64)]);
  const before = JSON.stringify([o, c]);
  const start = performance.now();
  const r = ok(solve(o, c));
  assert.ok(performance.now() - start < 500);
  assert.ok(r.actualMaxFlowRuns <= 25);
  assert.equal(r.assignmentsByStackKey[key]!.filter(id => id !== "line").length <= 16, true);
  assert.deepEqual(solve(o, c), r);
  assert.equal(JSON.stringify([o, c]), before);
});
test("observation order and manifest order are invariant to runtime handle renaming", () => {
  const c = catalog([unit("z"), unit("a")], { z: 1 });
  const run = (handle: string) => ok(solve(view([{ ...hidden(2), handle }]), c)).assignmentsByStackKey;
  assert.deepEqual(run("vh_s_10"), run("vh_s_9"));
  assert.deepEqual(run("vh_s_10")[key], ["z", "a"]);
});

test("an entry can swap with a board counter while keeping the same template totals", () => {
  const a = unit("entry", { role: "insurgent", recruitmentSources: ["off_map_reinforcement"] });
  const b = unit("local", { role: "insurgent", recruitmentSources: ["local_rebellion"] });
  const base = schedule([a, b], 1);
  const c = { ...base, factions: base.factions.map(f => ({ ...f, unitPoolLimits: { entry: 1, local: 1 } })) };
  const o: ObservedStateV2 = { ...view([{ ...hidden(1), role: "insurgent" }]), viewerRole: "hegemony",
    transit: { moverRole: "insurgent", parentContinuationKind: "off_map_entry", planetId: "p",
      destinationEnvironId: "e", cohortCount: 1 } };
  const r = ok(solve(o, c));
  assert.deepEqual(r.assignmentsByStackKey["transit:__transit__:insurgent"], ["entry"]);
  assert.deepEqual(r.assignmentsByStackKey["orbit:p:insurgent"], ["local"]);
});
test("unplaced fixed units reserve stock before deployment", () => {
  const o = { ...view([]), phase: "setup" };
  const c = { ...catalog([line], { line: 2 }), startingForceCountsByRole: counts({ line: 1 }) };
  assert.equal(ok(solve(o, c)).remainingPhysicalPool["line"], 1);
  fails(solve(o, { ...c, startingForceCountsByRole: counts({ line: 3 }) }));
});
test("both dual masks and plain purchases agree with exhaustive integer allocations", () => {
  const both = [elite, spec, line].map(u => ({ ...u, atrocityCapabilities: ["destroy_planet"] as const }));
  const limits = { elite: 2, spec: 2, line: 1 };
  for (let e = 0; e <= 2; e++) for (let s = 0; s <= 2; s++) for (let a = 0; a <= 4; a++) {
    const c = { ...catalog(both, limits), specialPurchaseCapsByRole: {
      hegemony: { elite: e, specialist_ambush: s, atrocity: a }, insurgent: {} } };
    const totals = new Set<number>();
    for (let i = 0; i <= e; i++) for (let j = 0; j <= s; j++) for (let k = 0; k <= 1; k++) {
      if (i + j + k <= a) totals.add(i + j + k);
    }
    for (let n = 1; n <= 5; n++) assert.equal(solve(view([hidden(n)]), c).ok, totals.has(n));
  }
});
