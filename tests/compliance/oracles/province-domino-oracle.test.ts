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

// Live Province decisions
import type { CampaignPack, ScenarioDef } from "../../../engine/core/campaign.js";
import type { GameState, MissionGroupState } from "../../../engine/core/state.js";
import { LocalGameHost } from "../../../engine/core/host.js";
import { loadCampaignPackFromDir } from "../../../engine/loader/node.js";
import { compileRuleset } from "../../../engine/rules/compile.js";
import { handleMissionCleanupFrame } from "../../../engine/rules/missions/handlers.js";
import { createDominoTrigger, enqueueDominoTrigger } from "../../../engine/rules/province/domino.js";
import { composeProvinceKernel } from "../../../engine/rules/province/kernel.js";
import { createProvinceInitialState } from "../../../engine/rules/province/session.js";
import { applySovereignGrant, finalizeSummonSovereignOutcome } from "../../../engine/rules/province/sovereigns-and-repair.js";
import type { ProvinceBoard } from "../../../engine/rules/province/types.js";

const loaded = loadCampaignPackFromDir("examples/minimal-sandbox");
assert.ok(loaded.ok);
const sandbox = loaded.value;

function live(options: { renamed?: boolean; propagation?: boolean; substitution?: boolean;
  mission?: "D" | "C" | "E"; stop?: boolean; family?: 1 | 2 | 3; source?: string } = {}) {
  const [first, second] = options.renamed ? ["aa", "zz"] as const : ["zz", "aa"] as const;
  const system = sandbox.galaxy.systems[0]!;
  const template = system.planets[0]!;
  const planets = (ids: string[]) => ids.map(id => ({ ...template, id, forcePointValue: 2,
    isProvincialCapital: id === "capital", isCentralGovernmentSeat: id === "seat",
    starFaringPopulations: id === "bare" ? [] : ["p"],
    environs: [{ ...template.environs[0]!, id: id + "_e", isHqEligible: id === "held", resourceRating: 2 }] }));
  const local = planets(["source", first, second, "peer", "bare", "unrest", "capital", "seat", "locked", "held"]);
  const remote = planets(["colony", "other", "home"]);
  const empty = { units: [], operativeIds: [], transportIds: [] };
  const scenario: ScenarioDef = { ...sandbox.scenarios[0]!, activeSystemIds: ["one", "two"],
    activeSovereignIds: ["royal"], setupMode: "early_uprising", turnLimit: 5,
    ruleset: { ...defaults, tier: "province", hqMode: "relocatable_extension",
      variantFlags: { ...defaults.variantFlags, expandedSovereignActivationAndPolitics: options.mission === "E",
        rebellionPropagationEligibility: !!options.propagation, alternateHomeworldPropagation: !!options.substitution } },
    provinceSetup: { recurringFpSchedule: { mode: "controlled_planet_fp_sum" }, insurgentZeroControlledStartPolicy: "reject" },
    startingForces: { insurgent: { ...empty, possessionIds: [] }, hegemony: empty }, reinforcements: [],
    planetOverrides: Object.fromEntries([...local, ...remote].map(({ id }) => [id, {
      controlState: id === "held" ? "insurgent_controlled" :
        [first, second, "locked"].includes(id) || (id === "source" && options.stop) ? "rebellion" : "hegemony_controlled",
      pdbStatus: id === "locked" ? "down" : "up",
      loyalty: id === "unrest" || (id === "source" && options.mission === "E") ? -2 : 0,
    }])) };
  const role = options.stop ? "hegemony" : "insurgent";
  const campaign: CampaignPack = { ...sandbox, scenarios: [scenario],
    galaxy: { ...sandbox.galaxy, populationHomeworlds: { p: ["home"] },
      systems: [{ ...system, id: "one", provinceId: "region", planets: local },
        { ...system, id: "two", provinceId: "region", planets: remote }] },
    sovereigns: [{ id: "royal", name: "Royal", homePlanetId: "source", homeEnvironId: "source_e", provinceId: "region",
      sovereignConfig: { activationThreshold: 2, alignmentEligibility: ["hegemony", "insurgent"] } }],
    characters: [{ ...sandbox.characters[0]!, id: "actor", role }],
    units: [{ id: "local", name: "Local", role: "insurgent", category: "line", unitClass: "ground", mobile: false,
      spaceCombat: 0, environCombat: 1, forcePointCost: 1, hiddenStrength: false,
      availableTiers: ["province"], recruitmentSources: ["sovereign_local"] }],
    factions: { ...sandbox.factions, factions: sandbox.factions.factions.map(f => ({ ...f, provinceUnitPoolLimits: { local: 4 } })) } };
  const kernel = composeProvinceKernel({ campaign, ruleset: compileRuleset(scenario.ruleset) });
  const initial = createProvinceInitialState({ campaign, scenarioId: scenario.id, seed: 27 });
  const checkpoint = !options.family && !options.mission;
  const phase = checkpoint ? "control_checkpoint_recheck" : "active_missions";
  const activeTurnRole = checkpoint ? "hegemony" : role;
  const { province } = initial.board;
  let board: ProvinceBoard = { ...initial.board, activeTurnPhase: phase,
    province: { ...province, hq: { ...province.hq, locationPlanetId: "held", locationEnvironId: "held_e", cooldownRemainingPlayerTurns: 2 },
      clock: { ...province.clock, phase, activeRole: activeTurnRole,
        strategicStage: checkpoint ? "control_checkpoint" : "player_turn",
        segment: checkpoint ? "control_checkpoint" : options.stop ? "hegemony_turn" : "insurgent_turn",
        turnSlot: activeTurnRole === "insurgent" ? 1 : 2, playerTurnOrdinal: activeTurnRole === "insurgent" ? 1 : 2 } } };
  if (options.family) {
    const trigger = createDominoTrigger(board, kernel.context, "trigger", options.family, role, options.source ?? "source");
    board = enqueueDominoTrigger(board, kernel.context, trigger);
  }
  const state = (): GameState => ({ ...initial, board, phase, activeTurnRole, frameStack: [] });
  let start: GameState;
  if (options.mission) {
    const mission = campaign.missions.find(m => m.code === options.mission && m.role === role);
    const group: MissionGroupState = { id: "group", role, missionCode: options.mission, memberIds: ["actor"],
      ...(mission && { missionDefId: mission.id }),
      environId: "source_e", isCamp: false, targetOperativeId: null, declaredPossessionIds: [], accumulatedLetters: 2,
      banked: false, aborted: false, searchedThisPhase: false, completed: false };
    board = { ...board, missionGroups: { group }, operatives: { actor: { id: "actor", role, lane: "mission_stack",
      environId: "source_e", wounds: 0, detected: false, actedThisTurn: false, disabledThisPhase: false,
      movedThisSegment: false, guardedById: null, transportId: null, activeModifiers: [] } } };
    if (options.mission === "E") {
      const summoned = finalizeSummonSovereignOutcome(board, kernel.context, group);
      const granted = applySovereignGrant(summoned, kernel.context, scenario.id, []);
      assert.ok(granted);
      board = granted;
      start = state();
    } else {
      const result = handleMissionCleanupFrame(state(), { kind: "mission_cleanup", frameId: "cleanup",
        environId: "source_e", deferredCompletionGroupIds: [], outstandingFailureRollGroupIds: [],
        cardsRestored: false, finalReshuffleDone: false }, kernel, { kind: "enter" });
      assert.equal(result.step.kind, "complete");
      start = result.state;
      assert.equal(board.planets["source"]!.loyalty, 0);
      assert.equal(start.board!.planets["source"]!.loyalty, -2);
      assert.equal(start.board!.planets["source"]!.coupMarker, options.mission === "C");
    }
  } else start = state();
  const host = new LocalGameHost(start, { kernel });
  assert.deepEqual(host.bootstrap(), { ok: true });
  return { host, first, second };
}

const boardOf = (host: LocalGameHost) => host.getStateSnapshot().board as ProvinceBoard;
const pass = { pass: true };
const systemPick = (targetId: string) => ({ targetId, quotaSource: "system" });
function act(host: LocalGameHost, payload: Record<string, unknown>, kind = "missions.chooseTarget") {
  const role = host.getWireDecisionRequest("insurgent") ? "insurgent" : "hegemony";
  const request = host.getWireDecisionRequest(role);
  assert.equal(request?.kind, kind);
  const result = host.submitSessionDecision(role, { decisionToken: request.decisionToken, action: { kind: request.kind, payload } });
  assert.ok(result.ok, JSON.stringify(result));
}
function prompt(host: LocalGameHost, family: number, source: string, role: "insurgent" | "hegemony" = "insurgent") {
  const request = host.getWireDecisionRequest(role);
  assert.equal(request?.kind, "missions.chooseTarget");
  const c = request.context;
  assert.equal(c["targetKind"], "domino_targets");
  assert.equal(c["family"], family);
  assert.equal(c["sourcePlanetId"], source);
  assert.equal(c["canPass"], true);
  return c;
}

check(35, "two-space Diplomacy and Coup shifts permit declining F1", () => {
  const hosts = (["D", "C"] as const).map(mission => live({ mission }).host);
  assert.deepEqual(hosts.map(host => host.getWireDecisionRequest("insurgent")?.kind),
    ["missions.chooseTarget", "missions.chooseTarget"]);
  for (const host of hosts) {
    prompt(host, 1, "source");
    act(host, pass);
    assert.equal(boardOf(host).planets["peer"]!.loyalty, 0);
    assert.deepEqual(boardOf(host).province.pendingDominoQueue, []);
  }
});

check(36, "Start and Stop Rebellion allow partial F2 selection", () => {
  for (const stop of [false, true]) {
    const { host } = live({ mission: "E", stop });
    const role = stop ? "hegemony" : "insurgent";

    if (!stop) act(host, { environId: "source_e", unitTemplateIds: [] }, "rebellion.purchase");
    assert.equal(boardOf(host).planets["source"]!.controlState, stop ? "rebellion_stopped" : "rebellion");
    prompt(host, 2, "source", role);
    act(host, systemPick("peer"));
    prompt(host, 2, "source", role);
    act(host, pass);
    const b = boardOf(host);
    assert.equal(b.planets["peer"]!.loyalty, stop ? 1 : -1);
    assert.equal(b.planets["bare"]!.loyalty, 0);
    assert.deepEqual(b.province.pendingDominoQueue, []);
  }
});

check(37, "checkpoint drains both originating F3 decisions before spawning and F2", () => {
  const { host, first, second } = live();
  for (const id of [first, second]) assert.equal(boardOf(host).planets[id]!.controlState, "insurgent_controlled");
  prompt(host, 3, first);
  act(host, systemPick("unrest"));
  act(host, pass);
  prompt(host, 3, second);
  assert.equal(boardOf(host).planets["unrest"]!.controlState, "hegemony_controlled");
  act(host, pass);
  act(host, { environId: "unrest_e", unitTemplateIds: [] }, "rebellion.purchase");
  prompt(host, 2, "unrest");
  act(host, pass);
  assert.equal(boardOf(host).planets["unrest"]!.controlState, "rebellion");
  assert.equal(boardOf(host).province.clock.gameTurn, 2);
});

check(38, "checkpoint F3 skips both inactive loyalty tracks", () => {
  const { host, first } = live();
  const ids = prompt(host, 3, first)["eligibleTargetIds"];
  assert.ok(Array.isArray(ids) && ids.includes("peer"));
  for (const [id, control] of [["locked", "rebellion"], ["held", "insurgent_controlled"]] as const) {
    assert.equal(boardOf(host).planets[id]!.controlState, control);
    assert.ok(!ids.includes(id));
  }
  act(host, systemPick("peer"));
  assert.equal(boardOf(host).planets["peer"]!.loyalty, -1);
  for (const id of ["locked", "held"]) assert.equal(boardOf(host).planets[id]!.loyalty, 0);
});

check(39, "F3 follows declaration order under reversed identifiers", () => {
  for (const renamed of [false, true]) {
    const { host, first, second } = live({ renamed });
    for (const id of [first, second]) {
      prompt(host, 3, id);
      act(host, systemPick("peer"));
      act(host, pass);
    }
    assert.equal(boardOf(host).planets["peer"]!.loyalty, -2);
    assert.equal(boardOf(host).province.clock.gameTurn, 2);
  }
});


check(40, "overlap spends only the selected quota and deduplicates across channels", () => {
  for (const system of [true, false]) {
    const { host } = live({ family: 1 });
    const request = host.getWireDecisionRequest("insurgent")!;
    assert.equal(host.submitSessionDecision("insurgent", { decisionToken: request.decisionToken,
      action: { kind: "missions.chooseTarget", payload: { targetId: "peer" } } }).ok, false);
    act(host, { targetId: "peer", quotaSource: system ? "system" : { populationId: "p" } });
    const c = prompt(host, 1, "source");
    assert.equal(c["systemTargetsRemaining"], system ? 0 : 1);
    assert.deepEqual(c["colonyQuotasByPopulation"], { p: system ? 1 : 0 });
    const ids = c["eligibleTargetIds"];
    assert.ok(Array.isArray(ids) && !ids.includes("peer"));
    const repeat = host.getWireDecisionRequest("insurgent")!;
    assert.equal(host.submitSessionDecision("insurgent", { decisionToken: repeat.decisionToken,
      action: { kind: "missions.chooseTarget", payload: { targetId: "peer",
        quotaSource: system ? { populationId: "p" } : "system" } } }).ok, false);
    act(host, system ? { targetId: "colony", quotaSource: { populationId: "p" } } : systemPick("bare"));
    assert.equal(boardOf(host).planets["peer"]!.loyalty, -1);
    assert.equal(boardOf(host).planets[system ? "colony" : "bare"]!.loyalty, -1);
    assert.deepEqual(boardOf(host).province.pendingDominoQueue, []);
  }
});

check(41, "VAR-OB-03 chains Start Rebellion at Unrest", () => {
  for (const propagation of [false, true]) {
    const { host } = live({ mission: "E", propagation });
    act(host, { environId: "source_e", unitTemplateIds: [] }, "rebellion.purchase");
    const ids = prompt(host, 2, "source")["eligibleTargetIds"];
    assert.ok(Array.isArray(ids));
    assert.equal(ids.includes("unrest"), propagation);
    if (propagation) act(host, systemPick("unrest"));
    act(host, pass);
    if (propagation) {
      act(host, { environId: "unrest_e", unitTemplateIds: [] }, "rebellion.purchase");
      prompt(host, 2, "unrest");
      act(host, pass);
    }
    assert.equal(boardOf(host).planets["unrest"]!.controlState, propagation ? "rebellion" : "hegemony_controlled");
  }
});

check(42, "VAR-EO-09 trades both colony shifts for one homeworld shift", () => {
  for (const substitution of [false, true]) {
    const { host } = live({ family: 2, substitution });
    const before = prompt(host, 2, "source");
    assert.deepEqual(before["homeworldSubstitutionEligiblePopIds"], substitution ? ["p"] : []);
    assert.deepEqual(before["colonyQuotasByPopulation"], { p: 2 });
    if (!substitution) continue;
    act(host, { homeworldSubstitution: { populationId: "p", homeworldPlanetId: "home" } });
    const next = prompt(host, 2, "source");
    assert.deepEqual(next["colonyQuotasByPopulation"], { p: 0 });
    assert.deepEqual(next["homeworldSubstitutionEligiblePopIds"], []);
    assert.equal(next["systemTargetsRemaining"], before["systemTargetsRemaining"]);
    assert.equal(boardOf(host).planets["home"]!.loyalty, -1);
    assert.equal(boardOf(host).province.planets["home"]!.loyalty, -1);
  }
});

check(43, "Capital and Central Seat immunity and source exceptions span all families", () => {
  for (const family of [1, 2, 3] as const) {
    const { host } = live({ family });
    const ids = prompt(host, family, "source")["eligibleTargetIds"];
    assert.ok(Array.isArray(ids) && ids.includes("peer") && !ids.includes("capital") && !ids.includes("seat"));
    for (const [source, target] of [["capital", "seat"], ["seat", "capital"]] as const) {
      const other = live({ family, source }).host;
      const eligible = prompt(other, family, source)["eligibleTargetIds"];
      assert.ok(Array.isArray(eligible) && eligible.includes(target));
      act(other, systemPick(target));
      assert.equal(boardOf(other).planets[target]!.loyalty, -1);
    }
  }
});

check(44, "interrupted checkpoint resumes once after save, import and replay", () => {
  const { host, first, second } = live();
  act(host, systemPick("peer"));
  assert.equal(prompt(host, 3, first)["continuationStage"], "control_checkpoint_domino");
  assert.deepEqual(host.getStateSnapshot().frameStack?.map(f => f.kind),
    ["province_control_checkpoint", "province_domino_cascade"]);
  assert.equal(boardOf(host).province.clock.phase, "control_checkpoint_cleanup");
  assert.equal(boardOf(host).province.hq.cooldownRemainingPlayerTurns, 2);
  const copy = live().host;
  const save = host.exportScv3Save({ slotId: "slot", publicationId: "domino_checkpoint", generation: 1 });
  assert.match(save, /^scv3:/);
  copy.importScv3Save(save);
  assert.equal(copy.getStateHash(), host.getStateHash());
  for (const h of [host, copy]) {
    assert.deepEqual(boardOf(h).province.pendingDominoQueue?.[0]?.shiftedPlanetIds, ["peer"]);
    act(h, pass);
    prompt(h, 3, second);
    act(h, pass);
    const b = boardOf(h);
    assert.equal(b.planets["peer"]!.loyalty, -1);
    assert.deepEqual(b.province.pendingDominoQueue, []);
    assert.equal(b.province.hq.cooldownRemainingPlayerTurns, 1);
    assert.equal(b.province.clock.gameTurn, 2);
    assert.equal(b.province.clock.phase, "reinforcements_and_fp");
  }
  assert.equal(copy.getStateHash(), host.getStateHash());
  const replay = live().host;
  assert.equal(host.getActionLog().length, 3);
  for (const record of host.getActionLog()) assert.ok(replay.replayRecordedAction(record).ok);
  assert.equal(replay.getStateHash(), host.getStateHash());
});
