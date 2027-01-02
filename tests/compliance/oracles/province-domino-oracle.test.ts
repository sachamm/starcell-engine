import assert from "node:assert/strict";
import test, { after } from "node:test";
import { DEFAULT_STAR_SYSTEM_RULESET_CONFIG as defaults } from "../../../engine/core/config.js";
import { evaluateDominoCascade, type DominoPlanetNode as Planet, type DominoContext,
  type DominoTriggerFamily, type DominoTriggerEvent } from "../../../engine/rules/province/domino.js";
import { previewDominoCascade } from "../../../engine/rules/queries/province-queries.js";
import { evaluateHomeworldSubstitution, resolveVariants } from "../../../engine/rules/variants/index.js";
import { createOracleEvidenceCollector } from "./oracle-evidence-recorder.js";

const collector = createOracleEvidenceCollector("province-domino-oracle.test.ts");
after(() => { collector.flush(); });

// Identify the scope of evidence when the host integration is not available.
const specificationOnly = new Set<number>([26,27,33]);
const componentOnly = new Set<number>([]);

function check(n: number, label: string, verify: () => void): void {
  const id = "T2-ORC-DOM-" + String(n).padStart(3, "0");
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

const f1 = "diplomacy_or_coup_shift_gte_2";
const f2 = "rebellion_start_or_stop";
const f3 = "insurgent_control_acquired";
const families = [f1, f2, f3] as const;
function planet(planetId: string, props: Partial<Planet> = {}): Planet {
  return { planetId, systemId: "local", provinceId: "near", loyalty: 0, controlState: "hegemony_controlled",
    isProvincialCapital: false, starFaringPopulations: [], ...props };
}
function event(family: DominoTriggerFamily, reverse = false): DominoTriggerEvent {
  return { family, sourcePlanetId: "src", shiftMagnitude: 2,
    direction: reverse ? "toward_hegemony" : "toward_insurgent" };
}
function cascade(family: DominoTriggerFamily, targets: Planet[], reverse = false,
  source: Partial<Planet> = {}, options: Partial<DominoContext> = {}) {
  return evaluateDominoCascade(event(family, reverse), {
    planets: [planet("src", source), ...targets], populationHomeworlds: {}, ...options,
  });
}
const pop = { starFaringPopulations: ["p"] };
const colony = (id: string, populations = ["p"]) =>
  planet(id, { systemId: "remote", starFaringPopulations: populations });

// Each row gives the complete ordered target set for an unpopulated, colony and home source.
for (const [start, family, reverse, sets] of [
  [1, f1, false, ["a", "ac", "acde"]],
  [4, f2, false, ["ab", "abcd", "abcde"]],
  [7, f2, true, ["ab", "abcd", "abcde"]],
  [10, f3, false, ["ab", "abcd", "abcdef"]],
] as const) {
  sets.forEach((ids, i) => check(start + i, family + " reach " + ids, () => {
    const targets = [planet("a"), planet("b"), colony("c"), colony("d"), colony("e"),
      { ...colony("f"), provinceId: "far" }];
    if (i === 1) targets.unshift(colony("home"));
    const result = cascade(family, targets, reverse, i ? pop : {},
      { populationHomeworlds: { p: [i === 2 ? "src" : "home"] } });
    assert.deepEqual(result.shifts.map(s => [s.targetPlanetId, s.afterLoyalty]),
      [...ids].map(id => [id, reverse ? 1 : -1]));
  }));
}
for (const [n, props, reason] of [
  [13, { controlState: "rebellion" }, "loyalty_locked"],
  [14, { controlState: "insurgent_controlled" }, "loyalty_locked"],
  [15, { loyalty: 2 }, "loyalty_locked"],
  [18, { isProvincialCapital: true }, "provincial_capital_protected"],
  [19, { isCentralSeat: true }, "provincial_capital_protected"],
] as const) check(n, reason, () => {
  for (const family of families) {
    const result = cascade(family, [planet("x", props)]);
    assert.deepEqual(result.shifts, []);
    assert.ok(result.skipped.some(s => s.planetId === "x" && s.reason === reason));
  }
});
for (const [n, family, ids] of [[16, f1, ["neutral"]], [17, f2, ["dissent", "neutral"]]] as const) {
  check(n, "reverse loyalty cutoff", () => {
    const result = cascade(family, [planet("unrest", { loyalty: -2 }), planet("dissent", { loyalty: -1 }),
      planet("r", { controlState: "rebellion" }), planet("i", { controlState: "insurgent_controlled" }),
      planet("neutral")], true);
    assert.deepEqual(result.shifts.map(s => s.targetPlanetId), ids);
  });
}
check(20, "capital and seat bypass immunity", () => {
  for (const source of [{ isCentralSeat: true }, { isProvincialCapital: true }]) {
    for (const target of [{ isCentralSeat: true }, { isProvincialCapital: true }]) {
      assert.equal(cascade(f1, [planet("x", target)], false, source).shifts.length, 1);
    }
  }
});
for (const [n, family, enabled, reverse, starts] of [
  [21, f1, false, false, false], [22, f2, false, false, false], [23, f3, false, false, true],
  [24, f2, true, false, true], [25, f2, true, true, false],
] as const) check(n, "rebellion threshold", () => {
  const result = cascade(family, [planet("x", { loyalty: -2 }), planet("y", { controlState: "rebellion" })],
    reverse, {}, { rebellionPropagationEligibility: enabled });
  assert.deepEqual(result.shifts.map(s => [s.targetPlanetId, s.afterLoyalty]), starts ? [["x", -2]] : []);
  assert.deepEqual(result.delayedSecondaryTriggers, starts ? [{
    family: f2, sourcePlanetId: "x", direction: "toward_insurgent", isSecondaryCascade: true,
  }] : []);
});

// The cascade API accepts only qualifying events. Specify the upstream transition filter separately.
function conversions(entries: readonly (readonly [string, string | null, string])[]) {
  return entries.filter(([, from, to]) => from === "rebellion" && to === "insurgent_controlled")
    .map(([id]) => ({ ...event(f3), sourcePlanetId: id }));
}
check(26, "hegemony control gain", () => {
  assert.deepEqual(conversions([["x", "rebellion_stopped", "hegemony_controlled"]]), []);
});
check(27, "initial control", () => {
  assert.deepEqual(conversions([["x", null, "insurgent_controlled"]]), []);
});
const p = { populationId: "p" };
check(28, "deduplicate across channels", () => {
  const result = cascade(f2, [planet("x", pop)], false, pop, { selections: [
    { planetId: "x", quotaSource: "system" }, { planetId: "x", quotaSource: p },
  ] });
  assert.equal(result.shifts.length, 1);
  assert.equal(result.skipped[0]?.reason, "already_targeted_deduplicated");
});
check(29, "independent population budgets", () => {
  const result = cascade(f1, [colony("x", ["p", "q"]), colony("y"), colony("z", ["q"])],
    false, { starFaringPopulations: ["p", "q"] });
  assert.deepEqual(result.shifts.map(s => [s.targetPlanetId, s.quotaSource]), [["x", p], ["z", { populationId: "q" }]]);
});
check(30, "explicit attribution preserves system slot", () => {
  const result = cascade(f1, [planet("x", pop), planet("y"), colony("z")], false, pop, { selections: [
    { planetId: "x", quotaSource: p }, { planetId: "y", quotaSource: "system" }, { planetId: "z", quotaSource: p },
  ] });
  assert.deepEqual(result.shifts.map(s => [s.targetPlanetId, s.quotaSource]), [["x", p], ["y", "system"]]);
});
function substitute(count: number, ids: string[]) {
  return evaluateHomeworldSubstitution({ ...p, homeworldPlanetId: "home", eligibleDistinctPlanetIds: ids,
    grantedShiftCountForPopulation: count }, resolveVariants({ ...defaults, tier: "province",
      variantFlags: { ...defaults.variantFlags, alternateHomeworldPropagation: true } }));
}
check(31, "two distinct eligible planets required", () => {
  assert.equal(substitute(1, ["a", "b"]).substitutionAllowed, false);
  assert.equal(substitute(2, ["a", "a"]).substitutionAllowed, false);
  assert.equal(substitute(2, ["a", "b"]).substitutionAllowed, true);
});
check(32, "substitution cost", () => {
  const result = substitute(3, ["a", "b", "c"]);
  assert.equal(result.consumesDistinctPlanetShifts, 2);
  assert.deepEqual(result.homeworldSubstitution, { ...p, homeworldPlanetId: "home" });
});
check(33, "manifest order survives renaming", () => {
  for (const ids of [["z", "a"], ["a", "z"]]) {
    assert.deepEqual(conversions(ids.map(id => [id, "rebellion", "insurgent_controlled"])).map(e => e.sourcePlanetId), ids);
  }
});
check(34, "preview direction and immunity", () => {
  for (const reverse of [false, true]) {
    const result = previewDominoCascade({ ...event(f2, reverse), populationHomeworlds: {},
      planets: [planet("src"), planet("x"), planet("y", { isCentralSeat: true })] });
    assert.equal(result.kind, "exact");
    assert.deepEqual(result.value.protectedPlanetIds, ["y"]);
    assert.deepEqual(result.value.affectedPlanets, [{ planetId: "x", beforeLoyalty: 0,
      afterLoyalty: reverse ? 1 : -1, sharedPopulations: [] }]);
  }
});
