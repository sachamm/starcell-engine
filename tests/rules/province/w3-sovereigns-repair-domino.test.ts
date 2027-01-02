import assert from "node:assert/strict";
import test from "node:test";
import type { CampaignPack, ScenarioDef } from "../../../engine/core/campaign.js";
import type { GameState, MissionGroupState } from "../../../engine/core/state.js";
import type { Role } from "../../../engine/core/ids.js";
import { DEFAULT_STAR_SYSTEM_RULESET_CONFIG as defaults } from "../../../engine/core/config.js";
import { getTotalDrawsAny } from "../../../engine/core/rng-adapter.js";
import { loadCampaignPackFromDir } from "../../../engine/loader/node.js";
import { compileRuleset } from "../../../engine/rules/compile.js";
import type { HandlerServices } from "../../../engine/rules/contracts.js";
import { createProvinceInitialState } from "../../../engine/rules/province/session.js";
import type { ProvinceBoard } from "../../../engine/rules/province/types.js";
import { handleProvinceDominoCascadeFrame, provinceDominoChoices, createDominoTrigger,
  enqueueDominoTrigger } from "../../../engine/rules/province/domino.js";
import { handleProvinceRepairWindowFrame, handleProvinceSovereignGrantFrame, eligibleProvinceSovereign,
  finalizeSummonSovereignOutcome, sovereignDiplomacyDrawDelta, canAssassinateProvinceSovereign,
  applySovereignGrant } from "../../../engine/rules/province/sovereigns-and-repair.js";

const loaded = loadCampaignPackFromDir("examples/minimal-sandbox");
assert.ok(loaded.ok);
const base = loaded.value;

function fixture(options: { expanded?: boolean; propagation?: boolean; substitution?: boolean; drift?: boolean;
  automatic?: boolean; pops?: string[]; home?: string; role?: Role; letters?: number; renamed?: boolean } = {}) {
  const role = options.role ?? "insurgent";
  const sys = base.galaxy.systems[0]!;
  const planet = sys.planets[0]!;
  const [first, second] = options.renamed ? ["aa", "zz"] as const : ["zz", "aa"] as const;
  const planets = (ids: string[]) => ids.map(id => ({ ...planet, id, isProvincialCapital: id === "capital",
    isCentralGovernmentSeat: id === "seat", starFaringPopulations: id === "source" ? options.pops ?? ["p"] :
      id === "bare" ? [] : ["p", "q"],
    environs: [{ ...planet.environs[0]!, id: id + "_e", environType: "urban" as const, size: 4, resourceRating: 2 }],
  }));
  const ruleset = { ...defaults, tier: "province" as const, hqMode: "disabled" as const,
    corrections: { ...defaults.corrections, driftAllowsMaintenanceActions: options.drift ?? true } };
  const scenario: ScenarioDef = { ...base.scenarios[0]!, ruleset, activeSystemIds: ["one", "two"],
    activeSovereignIds: ["royal"], setupMode: "early_uprising", reinforcements: [],
    provinceSetup: { recurringFpSchedule: { mode: "controlled_planet_fp_sum" }, insurgentZeroControlledStartPolicy: "reject" },
    planetOverrides: { [first]: { controlState: "rebellion" }, [second]: { controlState: "insurgent_controlled" } },
    startingForces: { hegemony: { units: [], operativeIds: [], transportIds: [] },
      insurgent: { units: [], operativeIds: [], transportIds: [], possessionIds: [] } } };
  const campaign: CampaignPack = { ...base, scenarios: [scenario],
    galaxy: { ...base.galaxy, populationHomeworlds: { p: ["home"] },
      systems: [{ ...sys, id: "one", provinceId: "region",
        planets: planets(["source", "bare", "peer", first, second, "capital", "seat", "bar", "unrest"]) },
        { ...sys, id: "two", provinceId: "region", planets: planets(["colony", "other", "home"]) }] },
    sovereigns: [{ id: "royal", name: "Royal", homePlanetId: "source", homeEnvironId: "source_e",
      provinceId: "region", spaceLeadership: 1, ...(options.home && { homePopulationId: options.home }),
      sovereignConfig: { activationThreshold: 2, alignmentEligibility: ["insurgent", "hegemony"] } }],
    units: [{ id: "local", name: "Local", role, category: "line", unitClass: "ground", mobile: false,
      spaceCombat: 0, environCombat: 1, forcePointCost: 1, hiddenStrength: false,
      availableTiers: ["province"], recruitmentSources: ["sovereign_local"] }],
    factions: { ...base.factions, factions: base.factions.factions.map(f => ({ ...f, provinceUnitPoolLimits: { local: 4 } })) },
    characters: [{ ...base.characters[0]!, role, id: "actor", intelligence: 6, autoRepairAllStacked: !!options.automatic }],
    possessions: { transports: [], possessions: [{ ...base.possessions.possessions[0]!, id: "item", lifecycleMode: "repairable" }] },
  };
  // Exercise the handlers independently of the kernel's variant registration gate.
  const compiled = compileRuleset(ruleset);
  const config = { ...compiled.config, variantFlags: { ...compiled.config.variantFlags,
    expandedSovereignActivationAndPolitics: !!options.expanded, rebellionPropagationEligibility: !!options.propagation,
    alternateHomeworldPropagation: !!options.substitution } };
  const services: HandlerServices = { context: { campaign, ruleset: { ...compiled, config } },
    profiles: {}, modifiers: { all: [], forHook: () => [] } };
  const initial = createProvinceInitialState({ campaign, scenarioId: scenario.id, seed: 81 });
  const group: MissionGroupState = { id: "group", role, missionCode: "E", memberIds: ["actor"], environId: "source_e",
    isCamp: false, targetOperativeId: null, declaredPossessionIds: [], accumulatedLetters: options.letters ?? 2,
    banked: false, aborted: false, searchedThisPhase: false, completed: false };
  const item = { id: "item", zone: "owned", ownerOperativeId: "actor", confiscatedByRole: null,
    usedThisPhaseCount: {}, declaredInContext: null, inoperative: true } as const;
  const b = initial.board;
  const board: ProvinceBoard = { ...b, missionGroups: { group }, possessions: { item },
    operatives: { actor: { id: "actor", role, lane: "mission_stack", environId: "source_e", wounds: 0, detected: false,
      actedThisTurn: false, disabledThisPhase: false, movedThisSegment: false, guardedById: null, transportId: null, activeModifiers: [] } },
    planets: Object.fromEntries(Object.values(b.planets).map(p => [p.id, { ...p,
      loyalty: p.id === "bar" ? 2 : p.id === "unrest" ? -2 : 0 }])),
    province: { ...b.province, clock: { ...b.province.clock, phase: "active_missions", activeRole: role, strategicStage: "player_turn" } } };
  return { state: { ...initial, board }, board, group, role, services, context: services.context, first, second };
}

test("repair follows owner to surface, orbit and drift, persists attempts, and skips closed windows", () => {
  for (const location of [{ environId: "source_e" }, { environId: null, planetId: "source" },
    { environId: null, driftSystemId: "one" }]) for (const automatic of [true, false]) {
    const { board, state, services, role } = fixture({ automatic });
    const actor = { ...board.operatives["actor"]!, ...location };
    const before = { ...state, board: { ...board, operatives: { actor } } };
    const run = (s: GameState, payload?: Record<string, unknown>) => handleProvinceRepairWindowFrame(s,
      { kind: "province_repair_window", frameId: "repair" }, services, payload ?
        { kind: "action", role, action: { kind: "province.repairPossession", payload } } : { kind: "enter" });
    assert.equal(run(before).step.kind, "await");
    assert.equal(run(before, { pass: true }).state, before);
    const after = run(before, { repairer: { kind: "operative", operativeId: "actor" }, itemKind: "possession", itemId: "item" });
    assert.equal(after.step.kind, "continue");
    assert.deepEqual(after.state.board!.possessions["item"], { ...board.possessions["item"], inoperative: false });
    assert.equal(getTotalDrawsAny(after.state.rng) - getTotalDrawsAny(state.rng), automatic ? 0 : 1);
    assert.equal(run({ ...after.state, board: { ...after.state.board!, possessions: board.possessions } }).step.kind, "complete");
    if ("driftSystemId" in location) assert.equal(handleProvinceRepairWindowFrame(before,
      { kind: "province_repair_window", frameId: "repair" }, fixture({ drift: false }).services, { kind: "enter" }).step.kind, "complete");
  }
});

test("neutral outcomes, abort and actor loss apply exactly one shift across cloned cleanup", () => {
  for (const role of ["hegemony", "insurgent"] as const) for (const letters of [0, 1, 2]) {
    const { board, context, group } = fixture({ role, letters });
    for (const outcome of [group, { ...group, aborted: true }, { ...group, memberIds: [] }]) {
      const next = finalizeSummonSovereignOutcome(board, context, outcome);
      const success = letters === 2 && outcome === group;
      assert.equal(next.planets["source"]!.loyalty, success === (role === "hegemony") ? 1 : -1);
      assert.equal(next.province.sovereigns["royal"]!.activated, success);
      assert.deepEqual(next.province.pendingDominoQueue, []);
      const resumed = structuredClone(next);
      assert.equal(finalizeSummonSovereignOutcome(resumed, context, group), resumed);
    }
  }
});

test("sovereign eligibility resolves population identity and ignores friendly Hegemony control", () => {
  for (const pops of [[], ["p"], ["p", "q"]]) {
    const { board, context } = fixture({ pops });
    const check = (b: ProvinceBoard) => eligibleProvinceSovereign(b, context, "hegemony", "source_e");
    assert.equal(!!check(board), pops.length < 2);
    assert.equal(check(board)?.homePopulationId, pops.length === 1 ? "p" : undefined);
    assert.equal(check({ ...board, planets: { source: board.planets["source"]! } }), undefined);
    assert.equal(eligibleProvinceSovereign(board, context, "hegemony", "peer_e"), undefined);
  }
  const { board, context } = fixture({ pops: ["p", "q"], home: "q" });
  assert.equal(eligibleProvinceSovereign(board, context, "insurgent", "source_e")?.homePopulationId, "q");
});

test("one optional local grant conserves the treasury and rejects duplicate or over-budget purchases", () => {
  const { board, state, group, context, services, role } = fixture();
  const summoned = finalizeSummonSovereignOutcome(board, context, group);
  const grant = summoned.province.pendingSovereignGrant!;
  const line = { unitTemplateId: "local", count: 1 };
  const run = (purchases?: unknown[]) => handleProvinceSovereignGrantFrame({ ...state, board: summoned },
    { kind: "province_sovereign_grant", frameId: "grant" }, services, purchases ? { kind: "action", role,
      action: { kind: "province.summonSovereign", payload: { ...grant, purchases } } } : { kind: "enter" });
  assert.equal(run().step.kind, "await");
  assert.equal(run([]).step.kind, "complete");
  assert.equal(run([line, line]).step.kind, "fault");
  for (const count of [0, 1.5, 3]) assert.equal(run([{ ...line, count }]).step.kind, "fault");
  const next = run([{ ...line, count: 2 }]).state.board as ProvinceBoard;
  assert.deepEqual(Object.values(next.units).map(u => u.environAffinity), ["urban", "urban"]);
  assert.equal(next.province.economy.poolRemainingByTemplate["local"], 2);
  assert.deepEqual(next.province.economy.forcePointsByRole, board.province.economy.forcePointsByRole);
  assert.equal(applySovereignGrant(next, context, state.scenarioId, [line]), undefined);
});

test("expanded sovereign politics starts or stops rebellion and unlocks controller diplomacy and assassination", () => {
  for (const role of ["insurgent", "hegemony"] as const) {
    const { board, group, context } = fixture({ role, expanded: true });
    const source = { ...board.planets["source"]!, loyalty: -2 as const,
      controlState: role === "insurgent" ? "hegemony_controlled" as const : "rebellion" as const };
    const next = finalizeSummonSovereignOutcome({ ...board, planets: { ...board.planets, source } }, context, group);
    const s = next.province.sovereigns["royal"]!;
    const enemy = role === "insurgent" ? "hegemony" : "insurgent";
    assert.equal(s.spaceLeadership, 1);
    assert.equal(s.controller, role);
    assert.equal(sovereignDiplomacyDrawDelta(s, role, "source_e", true), 2);
    assert.equal(sovereignDiplomacyDrawDelta(s, enemy, "source_e", true), -2);
    assert.equal(canAssassinateProvinceSovereign(s, enemy), false);
    assert.equal(canAssassinateProvinceSovereign(s, enemy, true), true);
    assert.equal(next.province.pendingDominoQueue?.[0]?.family, 2);
    if (role === "hegemony") assert.equal(next.planets["source"]!.controlState, "rebellion_stopped");
  }
});


function domino(f: ReturnType<typeof fixture>, board: ProvinceBoard, payload?: Record<string, unknown>) {
  return handleProvinceDominoCascadeFrame({ ...f.state, board }, { kind: "province_domino_cascade", frameId: "cascade" },
    f.services, payload ? { kind: "action", role: f.role, action: { kind: "missions.chooseTarget", payload } } : { kind: "enter" });
}

test("all nine reach cells honor system, population, immunity and inactive-track guards", () => {
  for (const family of [1, 2, 3] as const) for (const source of ["bare", "source", "home"]) {
    const { board, context, first, second } = fixture();
    const entry = createDominoTrigger(board, context, "trigger", family, "insurgent", source);
    const options = provinceDominoChoices(board, context, entry);
    const ids = options.map(o => o.shift.targetPlanetId);
    for (const forbidden of ["bar", "capital", "seat", first, second, source]) assert.ok(!ids.includes(forbidden));
    assert.equal(entry.systemTargetsRemaining, family === 1 ? 1 : source === "home" ? 2 : 8);
    assert.equal(entry.colonyQuotasByPopulation["p"], source === "bare" ? undefined :
      source === "home" ? "all" : family === 1 ? 1 : 2);
    assert.equal(ids.includes("colony"), source !== "bare");
    if (source === "source") assert.ok(!ids.includes("home"));
    if (source === "home") assert.ok(ids.includes("peer"));
  }
});

test("checkpoint suspension, explicit overlap attribution, deduplication and partial decline", () => {
  const f = fixture({ pops: ["p", "q"] });
  const { board, context } = f;
  const entry = createDominoTrigger(board, context, "trigger", 1, "insurgent", "source");
  const queued = enqueueDominoTrigger({ ...board, province: { ...board.province,
    clock: { ...board.province.clock, strategicStage: "control_checkpoint" } } }, context, entry);
  const { step } = domino(f, queued);
  assert.ok(step.kind === "await" && step.decision.mode === "single");
  const prompt = step.decision.prompt.context;
  assert.equal(prompt["targetKind"], "domino_targets");
  assert.equal(prompt["canPass"], true);
  assert.equal(prompt["continuationStage"], "control_checkpoint_domino");
  assert.equal(domino(f, queued, { targetId: "peer" }).step.kind, "fault");
  const picked = domino(f, queued, { targetId: "peer", quotaSource: { populationId: "q" } });
  const next = structuredClone(picked.state.board) as ProvinceBoard;
  assert.equal(next.planets["peer"]!.loyalty, -1);
  assert.deepEqual(next.province.pendingDominoQueue![0]!.colonyQuotasByPopulation, { p: 1, q: 0 });
  assert.equal(next.province.pendingDominoQueue![0]!.systemTargetsRemaining, 1);
  assert.equal(domino(f, next, { targetId: "peer", quotaSource: "system" }).step.kind, "fault");
  const second = domino(f, next, { targetId: "bare", quotaSource: "system" }).state.board as ProvinceBoard;
  assert.equal(second.province.pendingDominoQueue![0]!.systemTargetsRemaining, 0);
  const declined = domino(f, second, { pass: true }).state.board as ProvinceBoard;
  assert.equal(declined.planets["colony"]!.loyalty, 0);
  assert.equal(domino(f, declined).step.kind, "complete");
});

test("homeworld substitution consumes two distinct remaining colony shifts only when enabled", () => {
  for (const substitution of [true, false]) {
    const f = fixture({ substitution });
    const { board, context } = f;
    const queued = enqueueDominoTrigger(board, context, createDominoTrigger(board, context, "t", 2, "insurgent", "source"));
    const payload = { homeworldSubstitution: { populationId: "p", homeworldPlanetId: "home" } };
    const result = domino(f, queued, payload);
    assert.equal(result.step.kind, substitution ? "continue" : "fault");
    if (substitution) {
      const next = result.state.board as ProvinceBoard;
      assert.equal(next.planets["home"]!.loyalty, -1);
      assert.equal(next.province.pendingDominoQueue![0]!.colonyQuotasByPopulation["p"], 0);
      const partial = domino(f, queued, { targetId: "colony", quotaSource: { populationId: "p" } });
      assert.equal(domino(f, partial.state.board as ProvinceBoard, payload).step.kind, "fault");
    }
  }
});

test("start rebellion propagation requires the variant and resumes with an independent F2", () => {
  for (const propagation of [true, false]) {
    const f = fixture({ propagation });
    const { board, context } = f;
    const queued = enqueueDominoTrigger(board, context, createDominoTrigger(board, context, "t", 2, "insurgent", "source"));
    const result = domino(f, queued, { targetId: "unrest", quotaSource: "system" });
    assert.equal(result.step.kind, propagation ? "continue" : "fault");
    if (propagation) {
      const next = domino(f, result.state.board as ProvinceBoard, { pass: true });
      const spawn = domino(f, next.state.board as ProvinceBoard);
      assert.ok(spawn.step.kind === "push" && spawn.step.child.kind === "rebellion_spawn");
      assert.equal(spawn.step.child.planetId, "unrest");
      assert.equal((spawn.state.board as ProvinceBoard).province.pendingDominoQueue![0]!.family, 2);
    }
  }
});

test("manifest order survives ID reversal and every F3 precedes the chained rebellion", () => {
  for (const renamed of [true, false]) {
    const f = fixture({ renamed });
    const { board, context, first, second } = f;
    let next = board;
    for (const id of [second, first]) next = enqueueDominoTrigger(next, context,
      createDominoTrigger(next, context, id, 3, "insurgent", id));
    assert.equal(next.province.pendingDominoQueue![0]!.sourcePlanetId, first);
    const chosen = domino(f, next, { targetId: "unrest", quotaSource: "system" });
    next = domino(f, chosen.state.board as ProvinceBoard, { pass: true }).state.board as ProvinceBoard;
    assert.deepEqual(next.province.pendingDominoQueue!.map(e => e.sourcePlanetId), [second, "unrest"]);
    assert.equal(domino(f, next).step.kind, "await");
    next = domino(f, next, { pass: true }).state.board as ProvinceBoard;
    assert.equal(domino(f, next).step.kind, "push");
  }
});


test("a failed repair spends both attempts and an automatic repair honors the selected subset", () => {
  for (const automatic of [false, true]) {
    const { board, state, services, role, context } = fixture({ automatic });
    const item = { ...board.possessions["item"]!, inoperative: true };
    const possessions = { item, extra: { ...item, id: "extra" }, spare: { ...item, id: "spare" } };
    const campaign = { ...context.campaign,
      characters: context.campaign.characters.map(c => ({ ...c, intelligence: 0 })),
      possessions: { transports: [], possessions: Object.keys(possessions).map(id =>
        ({ ...context.campaign.possessions.possessions[0]!, id })) } };
    const run = (s: GameState, ids: string[]) => handleProvinceRepairWindowFrame(s,
      { kind: "province_repair_window", frameId: "repair" }, { ...services, context: { ...context, campaign } },
      { kind: "action", role, action: { kind: "province.repairPossession", payload: {
        repairer: { kind: "operative", operativeId: "actor" }, itemKind: "possession", itemId: "item", declaredItemIds: ids } } });
    const before = { ...state, board: { ...board, possessions } };
    assert.equal(run(before, ["missing"]).step.kind, "fault");
    const after = run(before, automatic ? ["extra"] : []);
    assert.equal(after.step.kind, "continue");
    for (const [id, original] of Object.entries(possessions))
      assert.deepEqual(after.state.board!.possessions[id], { ...original, inoperative: !automatic || id === "spare" });
    assert.equal(run(after.state, []).step.kind, "fault");
  }
});

test("only qualifying regional or population counts unlock a summon and removed actors cannot succeed", () => {
  const { board, context, group } = fixture();
  const planets = Object.fromEntries(Object.entries(board.province.planets).map(([id, p]) =>
    [id, { ...p, provinceId: "away" }]));
  const away = { ...board, province: { ...board.province, planets } };
  assert.ok(eligibleProvinceSovereign(away, context, "insurgent", "source_e"));
  const none = { ...away, province: { ...away.province, planets: Object.fromEntries(Object.entries(planets)
    .map(([id, p]) => [id, { ...p, starFaringPopulations: [] }])) } };
  assert.equal(eligibleProvinceSovereign(none, context, "insurgent", "source_e"), undefined);
  const eliminated = finalizeSummonSovereignOutcome({ ...board, operatives: {} }, context, group);
  assert.equal(eliminated.planets["source"]!.loyalty, 1);
  assert.equal(eliminated.province.sovereigns["royal"]!.status, "unsummoned");
});
