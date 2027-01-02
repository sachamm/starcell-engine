import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_STAR_SYSTEM_RULESET_CONFIG } from "../../../engine/core/config.js";
import { TIER2_DECISION_KINDS, type DecisionKind } from "../../../engine/core/decisions.js";
import type { ObservedState } from "../../../engine/core/client.js";
import { createIntentKernel } from "../../../engine/rules/legal/index.js";
import { buildLegalActionSpace, wrapLegacyLegalActionSet } from "../../../engine/rules/forward-model/legal-space.js";
import type { AgentRng, ObservedStateV2, PublicRules, LegalActionSpace } from "../../../engine/rules/forward-model/types.js";

type Data = Record<string, unknown>;
function random(): AgentRng {
  let seed = 17;
  return { nextU32() { return seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; },
    nextFloat() { return this.nextU32() / 2 ** 32; }, nextInt(n) { return Math.floor(this.nextFloat() * n); }, fork: random };
}
function consistent(space: LegalActionSpace, limit = 16) {
  const choices = space.enumerate(limit);
  assert.ok(choices.length > 0);
  assert.deepEqual(space.enumerate(0), []);
  assert.deepEqual(space.enumerate(1), choices.slice(0, 1));
  for (const a of choices) assert.ok(space.contains(a), JSON.stringify(a));
  const rng = random();
  for (let i = 0; i < 10; i++) assert.ok(space.contains(space.sample(rng)));
  return choices;
}

function op(id: string, extra: Data = {}) {
  return { id, role: "insurgent", lane: "mission_stack", environId: "e", wounds: 0, disabledThisPhase: false,
    transportId: null, ownedPossessionIds: [], ...extra };
}
function mission(code: string, ...assignPrerequisites: Data[]) {
  return { code, role: "insurgent", availableTiers: ["province"], maxLetters: 2, allowedForCamp: true, assignPrerequisites };
}
const actor = { kind: "actor_min_stat", stat: "intelligence", min: 4 };
const reach = (codes: string[], level = -2) => ({ kind: "co_assigned_mission_can_reach_loyalty", codes, level });
const item = (id: string, trigger = "passive", when?: Data) => ({ id, name: id,
  classificationByProfile: { faq: {}, as_printed: {} }, modes: ["x", "y"].map(mode =>
    ({ id: mode, trigger, effects: [], when, durability: { kind: "persistent" } })) });
function fixture(ops = [op("a"), op("b"), op("c")], missions = [mission("D")], loyalty = -1,
  patch: Data = {}, definitions: Data = {}) {
  const ruleset = { ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG, tier: "province", hqMode: "relocatable_extension" };
  const site = { id: "e", planetId: "p", resourceRating: 3, size: 10, environType: "urban", hasInsurgentCamp: false,
    military: [], operatives: ops, missionGroups: [] };
  const p = { id: "p", isProvincialCapital: true, actualController: "insurgent", controlState: "hegemony_controlled",
    loyalty, pdbStatus: "down", pdbLevel: 1, environs: [site, { ...site, id: "f", operatives: [] }] };
  const rules = { ruleset, catalog: { ruleset, systems: [{ id: "s", planets: [p],
    spaceRoutes: [{ toSystemId: "t", jumpDistance: 1 }] }, { id: "t", planets: [{ id: "q", environs: [] }] }],
    units: [], factions: [], characters: ops.map(o => ({ id: o.id, name: o.id, intelligence: o.id === "b" ? 4 : 1,
      leadership: 1, navigation: 2 })), possessions: [], transports: [{ id: "ship", passengers: 3 }],
    missions, ...definitions } } as unknown as PublicRules;
  const obs = { tier: "province", viewerRole: "insurgent", activeTurnRole: "insurgent", phase: "active_missions",
    turn: 1, terminalOutcome: null, planets: [p], hq: { mode: "relocatable_extension", role: "insurgent",
      locationPlanetId: "p", locationEnvironId: "e", privateBalance: 5 }, ...patch } as unknown as ObservedStateV2;
  const space = (kind: DecisionKind, context: Data = {}) => buildLegalActionSpace(obs, rules, { kind, context });
  return { obs, rules, space };
}

test("twenty searchers have exact membership without constructing a power set", () => {
  const ids = Array.from({ length: 20 }, (_, i) => "op_" + i);
  const { space } = fixture(ids.map(id => op(id)));
  const s = space("search.declare", { environId: "e", remainingSearchTypes: ["operative"] });
  consistent(s, 5);
  assert.equal(s.categories()[0]?.count, 2 ** 20);
  const has = (searcherIds: string[]) => s.contains({ type: "search.declare", data: { searchType: "operative", searcherIds } });
  assert.ok(has(ids));
  assert.ok(!has([...ids, ids[0]!]) && !has([]) && !has(["other"]));
});

const group = (missionCode: string, ...memberIds: string[]) => ({ environId: "e", missionCode, memberIds });
const plan = (...assignments: Data[]) => ({ type: "missions.assign", data: { assignments } });

test("mission eligibility depends on the primary actor and supports multiple declarations", () => {
  const { space } = fixture([op("a"), op("b", { ownedPossessionIds: ["i", "j", "k"] })], [mission("D", actor)], -1,
    { inoperativePossessionIds: ["k"] }, { possessions: [item("i"), item("j", "on_declare_mission"), item("k")] });
  const s = space("missions.assign", { environId: "e" });
  const both = plan({ ...group("D", "b", "a"), declaredPossessionIds: ["i", "j"] });
  assert.ok(s.contains(both));
  assert.ok(s.contains(plan(group("D", "b"))));
  assert.ok(!s.contains(plan(group("D", "a", "b"))));
  assert.ok(!s.contains(plan({ ...group("D", "b"), declaredPossessionIds: ["k"] })));
  assert.ok(consistent(s).some(a => JSON.stringify(a) === JSON.stringify(both)));
});

test("one and two disjoint carriers qualify a complete plan independently of assignment order", () => {
  const { space } = fixture(undefined, [mission("R", reach(["D"])), mission("D")]);
  const d = group("D", "a"), r = group("R", "b");
  const one = space("missions.assign");
  assert.ok(one.contains(plan(d, r)) && one.contains(plan(r, d)) && !one.contains(plan(r)));
  for (const prerequisite of [reach(["C", "D"]), { kind: "all_of", conditions: [reach(["C"], 0), reach(["D"], 0)] }]) {
    const two = fixture(undefined, [mission("R", prerequisite), mission("C"), mission("D")], 2).space("missions.assign");
    const c = group("C", "c");
    assert.ok(two.contains(plan(c, d, r)) && two.contains(plan(r, c, d)));
    assert.ok(!two.contains(plan(d, r)) && !two.contains(plan(group("C", "a"), d, r)));
    assert.ok(consistent(two, 500).some(a => (a.data?.["assignments"] as Data[])?.length === 3));
  }
});

test("selection continuation carries authorized possession eligibility, exclusions, passing and existing groups", () => {
  const { obs, rules } = fixture(undefined, [mission("P", { kind: "possession_deck_nonempty" }), mission("D")]);
  const selection = { stage: "assign_environ" as const, selectedEnvironId: "e", missionCodesByEnviron: {
    e: { eligibleMissionCodes: ["P", "D"], eligibleCampMissionCodes: [], excludedMissionCodes: ["D"] } } };
  const s = buildLegalActionSpace({ ...obs, missionSelectionContinuation: selection }, rules);
  assert.ok(s.contains(plan(group("P", "b"))) && !s.contains(plan(group("D", "a"))));
  assert.ok(s.contains({ type: "missions.assign", data: { pass: true } }));
  consistent(s);
  for (const stage of ["choose_environ", "resolve_existing"] as const) {
    const choose = buildLegalActionSpace({ ...obs, missionSelectionContinuation: { stage, remainingEnvironIds: ["f"] } }, rules);
    assert.equal(choose.contains({ type: "missions.chooseEnviron", data: { pass: true } }), stage === "choose_environ");
    assert.ok(choose.contains({ type: "missions.chooseEnviron", data: { environId: "f" } }));
  }
});

test("counted targets and subversion validate atomic groups and legacy singletons", () => {
  const { space } = fixture();
  const eligibleTargetIds = Array.from({ length: 250 }, (_, i) => "u" + i);
  const type = "missions.chooseTarget";
  const targets = (requiredCount: number, extra = {}) => space(type, { targetKind: "unit", eligibleTargetIds, requiredCount, ...extra });
  consistent(targets(125), 3);
  assert.ok(targets(250).contains({ type, data: { unitIds: eligibleTargetIds } }));
  assert.ok(!targets(251).enumerate(1).length);
  const scalar = { type, data: { targetId: "u0" } };
  assert.ok(targets(1).contains(scalar) && !targets(2).contains(scalar));
  const s = targets(1, { subvertOptions: [{ count: 1, unitIds: ["u0"] }, { count: 2, unitIds: ["u1", "u2"] }] });
  assert.equal(consistent(s).length, 2);
  assert.ok(!s.contains(scalar));
  for (const unitIds of [["u1"], ["u0", "u1"], ["u1", "u1"]]) assert.ok(!s.contains({ type, data: { unitIds } }));
});

test("active defenders, squad restrictions, explicit modes, and wound bounds", () => {
  const { space } = fixture([op("a", { ownedPossessionIds: ["i", "j"] }), op("b", { disabledThisPhase: true })],
    [], 0, {}, { possessions: [item("i"), item("j", "passive", actor)] });
  const type = "opcombat.posture";
  const s = space(type, { environId: "e", defenderIds: ["a", "b"] });
  consistent(s);
  const has = (activeDefenderIds: string[], extra = {}) => s.contains({ type, data: { activeDefenderIds, ...extra } });
  assert.ok(has(["a"], { declaredItemIds: ["i"], declaredItemModes: { i: "y" } }));
  assert.ok(!has(["b"]) && !has([]) && !has(["a", "b"]) && !has(["a", "a"]));
  assert.ok(!has(["a"], { declaredItemIds: ["j"] }) && !has(["a"], { declaredItemModes: { i: "x" } }));
  assert.ok(consistent(space("opcombat.engage", { source: "squad", environId: "e" }))
    .every(a => a.data?.["mode"] === "firefight" && !a.data["declaredItemIds"]));
  consistent(space("opcombat.allocateWounds", { requiredWounds: 100, targetOperativeIds: ["a", "b"] }));
  assert.equal(space("opcombat.allocateWounds", { requiredWounds: 101, targetOperativeIds: ["a"] }).enumerate().length, 0);
});

test("personal movement and reaction count companions even when inoperative", () => {
  const party = [op("a", { transportId: "ship", ownedPossessionIds: ["i", "k"] }), op("b"), op("c")];
  const companion = { ...item("k"), classificationByProfile: { faq: { countsAsPassenger: true }, as_printed: { countsAsPassenger: true } } };
  const defs = { possessions: [item("i"), companion] };
  const { space } = fixture(party, [], 0, { inoperativePossessionIds: ["k"] }, defs);
  const type = "space.hyperjump";
  const jump = space(type);
  const mover = { kind: "personal_transport", pilotId: "a", transportId: "ship", passengerIds: ["b"], declaredItemIds: ["i"] };
  const data = { fromSystemId: "s", toSystemId: "t", destination: { kind: "orbit", planetId: "q" }, mover };
  assert.ok(jump.contains({ type, data }));
  assert.ok(!jump.contains({ type, data: { ...data, declaredItemIds: ["i"] } }));
  for (const extra of [{ passengerIds: ["b", "c"] }, { declaredItemIds: ["k"] }])
    assert.ok(!jump.contains({ type, data: { ...data, mover: { ...mover, ...extra } } }));
  consistent(jump);
  consistent(space("ops.move"));
  const orbit = fixture([], [], 0, { orbits: { p: { planetId: "p", operatives: party, military: [] } } },
    { ...defs, characters: [{ id: "a", navigation: 2 }] });
  for (const build of [space, orbit.space]) {
    const reaction = build("reaction.move", { eligibleDestinationIds: ["f"] });
    const payload = { operativeId: "a", transportId: "ship", destinationEnvironId: "f", passengerIds: ["b"], declaredItemIds: ["i"] };
    assert.ok(reaction.contains({ type: "reaction.move", data: payload }));
    assert.ok(!reaction.contains({ type: "reaction.move", data: { ...payload, passengerIds: ["b", "c"] } }));
    consistent(reaction);
  }
});

test("hub dispatch includes alternatives without widening single prompts", () => {
  const { space } = fixture();
  const action = { type: "space.reorganizeOrbit", data: { planetId: "p" } };
  const hub = space("space.rakeFire", { planetId: "p", availableKinds: ["space.reorganizeOrbit"] });
  assert.ok(hub.contains(action));
  assert.ok(consistent(hub).some(a => a.type === action.type));
  assert.ok(!space("space.rakeFire", { planetId: "p" }).contains(action));
});

for (const kind of TIER2_DECISION_KINDS) test("province intent parity for " + kind, () => {
  const role = kind === "hq.sweep" ? "hegemony" : "insurgent";
  const pilot = op("a", { role, transportId: "ship" });
  const { obs, rules, space } = fixture([pilot], [], 0, { viewerRole: role,
    sovereigns: [{ sovereignId: "sov", environId: "e", activated: true, activeRole: role }],
    driftStacks: [{ id: "drift", systemId: "s", role, operatives: [], military: [
      { kind: "revealed_unit", role, unitId: "d", templateId: "mobile", mobile: true }] }],
  }, { sovereigns: [{ id: "sov", homeEnvironId: "e", sovereignConfig: { alignmentEligibility: [role] } }],
    units: [{ id: "mobile", role, mobile: true, spaceCapable: true, environCombat: 1, spaceCombat: 1,
      availableTiers: ["province"], forcePointCost: 1 }] });
  const context = { role, turn: 1, availableFp: 0, planetId: "p", environId: "e", battleId: "battle",
    eligibleUnitIds: [kind === "space.recoverDrift" ? "d" : "u"], eligibleEnvironIds: ["e"],
    eligibleOperativeIds: ["a"], lossCeiling: 1, maxFeasibleRemoval: 1, transportId: "ship", crossingId: "cross",
    sovereignId: "sov", eligibleTargetStackIds: ["vh_t_1"], eligiblePdbPlanetIds: ["p"] };
  const s = space(kind, context);
  const kernel = createIntentKernel();
  for (const action of consistent(s)) {
    assert.equal(action.type, kind);
    assert.ok(kernel.validateIntent(obs as unknown as ObservedState, { kind, role, promptId: "p", context },
      { kind, payload: action.data! }, rules.catalog).valid, JSON.stringify(action));
  }
  assert.ok(!s.contains({ type: kind, data: { invalid: true } }));
});

test("weighted losses and composed menus retain choices beyond prior cutoffs", () => {
  const ids = Array.from({ length: 300 }, (_, i) => "id_" + i);
  const losses = fixture().space("loss.allocate", { eligibleUnitIds: ids, maxFeasibleRemoval: 1 });
  assert.equal(losses.enumerate().length, 300);
  assert.ok(losses.contains({ type: "loss.allocate", data: { unitIds: ["id_299"] } }));
  const s = wrapLegacyLegalActionSet({ mode: "composed", builder: { kind: "combat.order",
    describe: d => ({ step: "environId", options: d["environId"] ? [] : ids.map(id => ({ id, enabled: true, label: id })),
      canCommit: !!d["environId"] }),
    build: d => ids.includes(String(d["environId"])) ? { kind: "combat.order", payload: d } : null } });
  assert.equal(s.enumerate().length, 300);
  assert.ok(s.contains({ type: "combat.order", data: { environId: "id_299" } }));
});

test("bonus fallback only permutes unspent groups and clears a blocked batch", () => {
  const { obs, rules } = fixture();
  const state = { ...obs, activeDecisionKind: "missions.bonusOrder" as const, missionDraw: {
    environId: "e", drawCount: 2, drawLimit: 2, remainingBonusGroupIds: ["b", "c", "d"] } };
  const s = buildLegalActionSpace(state, rules);
  assert.equal(consistent(s).length, 6);
  assert.ok(!s.contains({ type: "missions.bonusOrder", data: { groupIds: ["a", "b", "c"] } }));
  const blocked = buildLegalActionSpace({ ...state, bonusOrderContext: { blockBonusDraws: true } }, rules);
  assert.deepEqual(blocked.enumerate(), [{ type: "missions.bonusOrder", data: { groupIds: [] } }]);
});

test("HQ and ordinary searches share consumption, both sweep modes, and declaration eligibility", () => {
  const role = "hegemony";
  const party = [op("a", { role, ownedPossessionIds: ["i", "j"] }), op("b", { role })];
  const { obs, rules } = fixture(party, [], 0, { viewerRole: role }, { possessions: [item("i"), item("j")] });
  const planet = obs.planets[0]!;
  const e = { ...planet.environs[0]!, military: [{ kind: "revealed_unit", role, unitId: "u", templateId: "t", environCombat: 2, mobile: true }] };
  const state = { ...obs, planets: [{ ...planet, environs: [e] }] } as ObservedStateV2;
  const hq = { type: "hq.sweep", data: { environId: "e", mode: "character", operativeIds: ["a"], declaredItemIds: ["i", "j"] } };
  const leader = { type: "search.declare", data: { environId: "e", searchType: "military", leaderId: "a" } };
  for (const consumed of [[], ["a"]]) {
    const view = { ...state, consumedSearcherIds: consumed };
    const sweep = buildLegalActionSpace(view, rules, { kind: "hq.sweep", context: { eligibleEnvironIds: ["e"] } });
    const ordinary = buildLegalActionSpace(view, rules, { kind: "search.declare", context: { environId: "e" } });
    assert.equal(sweep.contains(hq), !consumed.length);
    assert.equal(ordinary.contains(leader), !consumed.length);
    assert.equal(sweep.categories()[0]?.count, consistent(sweep, 100).length);
    assert.ok(sweep.contains({ type: "hq.sweep", data: { environId: "e", mode: "military" } }));
    assert.ok(buildLegalActionSpace({ ...view, phase: "opposing_search" }, rules).contains(hq) === !consumed.length);
  }
});

test("military jumps accept escort items only in the mover and drift never activates items", () => {
  const { obs, rules } = fixture([op("a", { ownedPossessionIds: ["i"] })], [], 0, {}, {
    units: [{ id: "t", mobile: true, spaceCapable: true, spaceCombat: 2, environCombat: 1 }], possessions: [item("i")] });
  const p = obs.planets[0]!;
  const e = { ...p.environs[0]!, military: [{ kind: "revealed_unit", role: "insurgent", unitId: "u", templateId: "t",
    mobile: true, environCombat: 1, spaceCombat: 2 }] };
  const view = { ...obs, planets: [{ ...p, environs: [e] }] } as ObservedStateV2;
  const type = "space.hyperjump";
  const s = buildLegalActionSpace(view, rules, { kind: type, context: {} });
  const mover = { kind: "military_stack", unitIds: ["u"], escortOperativeIds: ["a"], declaredItemIds: ["i"] };
  const data = { mover, fromSystemId: "s", toSystemId: "t", destination: { kind: "orbit", planetId: "q" } };
  assert.ok(s.contains({ type, data }));
  assert.ok(!s.contains({ type, data: { ...data, declaredItemIds: ["i"] } }));
  assert.ok(consistent(s).some(a => (a.data?.["mover"] as Data)?.["declaredItemIds"]));
  assert.ok(!buildLegalActionSpace(view, rules, { kind: "space.recoverDrift", context: {} })
    .contains({ type: "space.recoverDrift", data: { mover, targetSystemId: "t", destination: data.destination } }));
});

test("large fleet losses resolve the exact weighted sum without visiting smaller subsets", () => {
  const { obs, rules } = fixture([], [], 0, {}, { units: [{ id: "t", spaceCombat: 2, mobile: true }] });
  const eligibleUnitIds = Array.from({ length: 80 }, (_, i) => "u" + i);
  const military = eligibleUnitIds.map(unitId => ({ kind: "revealed_unit", role: "insurgent", unitId, templateId: "t",
    mobile: true, environCombat: 1, spaceCombat: 2 }));
  const view = { ...obs, orbits: { p: { planetId: "p", military, operatives: [], transports: [], missionGroups: [] } } } as ObservedStateV2;
  const s = buildLegalActionSpace(view, rules, { kind: "space.allocateLosses",
    context: { eligibleUnitIds, battleId: "b", lossCeiling: 81, maxFeasibleRemoval: 80 } });
  assert.ok(consistent(s, 3).every(a => (a.data?.["selectedUnitIds"] as string[]).length === 40));
});

test("camp carrier preserves the sole operative and specialists cannot attack alone", () => {
  const { obs, rules } = fixture([op("b")], [mission("D"), mission("R", reach(["D"]))], -1, {},
    { units: [{ id: "special", unitClass: "specialist_ambush" }] });
  const planet = obs.planets[0]!;
  const e = { ...planet.environs[0]!, hasInsurgentCamp: true, military: [{ kind: "revealed_unit",
    role: "insurgent", templateId: "special", unitId: "u", mobile: true, environCombat: 0 }] };
  const view = { ...obs, planets: [{ ...planet, environs: [e] }] } as ObservedStateV2;
  const s = buildLegalActionSpace(view, rules, { kind: "missions.assign", context: {
    eligibleCampMissionCodes: ["D"], eligibleMissionCodes: ["R"], usableCampEnvironIds: ["e"] } });
  assert.ok(s.contains(plan(group("R", "b"), { ...group("D"), isCamp: true })));
  assert.ok(!s.contains(plan(group("D", "b"))));
  const combat = buildLegalActionSpace(view, rules, { kind: "combat.declare", context: { environId: "e" } });
  assert.ok(!combat.contains({ type: "combat.declare", data: { attack: true } }));
  assert.ok(combat.contains({ type: "combat.declare", data: { attack: false } }));
});

test("full roster checks the maximal group after reserving both carriers", () => {
  const ids = Array.from({ length: 64 }, (_, i) => i === 0 ? "b" : "op_" + i);
  const { space } = fixture(ids.map(id => op(id)), [
    mission("C", actor), mission("D"), mission("R", reach(["C", "D"]),
      { kind: "group_any_min_stat", stat: "intelligence", min: 4 }),
  ], 2);
  const s = space("missions.assign");
  assert.ok(!s.contains(plan(group("C", "b"), group("D", "op_1"), group("R", "op_2"))));
  consistent(s, 4);
});

test("search response rejects committed, exhausted, false-condition and inoperative items", () => {
  const extra = { ownedPossessionIds: ["i", "j", "k", "m", "n"], possessionModeUsesThisPhase: { m: { x: 1, y: 1 } } };
  const limited = item("m");
  const { space } = fixture([op("a", extra)], [], 0, { inoperativePossessionIds: ["n"] }, {
    possessions: [item("i"), item("j", "on_search_attempt", actor), item("k"),
      { ...limited, modes: limited.modes.map(m => ({ ...m, durability: { usesPerPhase: 1 } })) }, item("n")] });
  const type = "search.respond";
  const s = space(type, { environId: "e", declaredSearcherItemIds: ["k"] });
  assert.equal(consistent(s).length, 4);
  for (const id of ["j", "k", "m", "n"]) assert.ok(!s.contains({ type, data: { declaredItemIds: [id] } }));
  assert.ok(s.contains({ type, data: { declaredItemIds: ["i"], declaredItemModes: { i: "y" } } }));
});

test("summoned sovereigns can lead military combat at their observed location", () => {
  const { space } = fixture([], [], 0, {
    sovereigns: [{ sovereignId: "sov", activated: true, activeRole: "insurgent", environId: "e" }],
  }, { sovereigns: [{ id: "sov", groundLeadership: 1 }] });
  const type = "combat.nameLeader";
  const action = { type, data: { leaderId: "sov" } };
  assert.ok(space(type, { environId: "e" }).contains(action));
  assert.ok(!space(type, { environId: "f" }).contains(action));
});
