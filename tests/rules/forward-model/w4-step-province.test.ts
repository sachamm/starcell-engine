import assert from "node:assert/strict";
import { test } from "node:test";
import type { InstantVictoryPredicate, VictoryConditionAstDef, PossessionDef } from "../../../engine/core/campaign.js";
import { DEFAULT_STAR_SYSTEM_RULESET_CONFIG } from "../../../engine/core/config.js";
import { evaluateForwardModelInstantVictory, evaluateForwardModelVictory, step } from "../../../engine/rules/forward-model/step.js";
import type { ChanceSource, RulesState, RulesUnitState, RulesEnvironState, RulesProvinceState } from "../../../engine/rules/forward-model/types.js";
import { lookupSearchCell, resolveSearchCheck } from "../../../engine/rules/tables/search.js";
import { EnumeratingChanceSource } from "../../../engine/rules/forward-model/chance.js";

const noRoll: ChanceSource = { resolve() { throw Error("unexpected chance node"); } };
const actor: RulesEnvironState["operatives"][number] = { id: "a", role: "insurgent", lane: "mission_stack",
  environId: "e", disabledThisPhase: false, detected: false, actedThisTurn: false, wounds: 0,
  ownedPossessionIds: [], guardedById: null, transportId: null, possessionCount: 0 };
const env: RulesEnvironState = { id: "e", planetId: "p", operatives: [actor], missionGroups: [], unitIds: [],
  hasInsurgentCamp: false, size: 2, environType: "urban", reactionStatus: "available" };
const province: RulesProvinceState = { clock: { turnSlot: 1, playerTurnOrdinal: 1, phase: "active_missions",
  segment: "missions", activeRole: "insurgent", strategicStage: "player_turn" }, orbits: {}, driftStacks: [], sovereigns: [] };
const group: RulesEnvironState["missionGroups"][number] = { role: "insurgent", id: "g", environId: "e",
  missionCode: "E", accumulatedLetters: 1, memberIds: ["a"], isCamp: false, aborted: false };
const unit: RulesUnitState = { id: "u", role: "insurgent", templateId: "t", environId: "e", environCombat: 1,
  status: "on_map", mobile: true, spaceCombat: 2, revealed: true };
const orbit = { planetId: "p", military: [], operatives: [actor], transports: [], missionGroups: [] };
function model(patch: Partial<RulesState> = {}): RulesState {
  return { campaignId: "c", scenarioId: "s", tier: "province", province, turn: 1, turnLimit: 5, obsSeq: 1,
    phase: "active_missions", activeTurnRole: "insurgent", activeDecisionOwnerRole: "insurgent", viewerRole: "insurgent",
    hasActiveDecision: true, activeDecisionKind: "missions.chooseEnviron", terminalOutcome: null, deck: null, galactic: null,
    variantFlags: DEFAULT_STAR_SYSTEM_RULESET_CONFIG.variantFlags, waitingOn: [], pilotNavigationById: {}, transportStatsById: {},
    economy: { forcePointsByRole: { insurgent: 5, hegemony: 3 }, resourcesByRole: { insurgent: 0, hegemony: 0 } },
    planetOrder: ["p"], planets: { p: { id: "p", environIds: ["e"], loyalty: 0, actualController: "hegemony",
      controlState: "hegemony_controlled", pdbStatus: "down", pdbLevel: 1, coupMarker: false, popularSurgeEnvironId: null } },
    environs: { e: env }, units: {}, intelObjective: { insurgent: false, hegemony: false },
    missionDefsByKey: { "insurgent:E": { minLetters: 1, maxLetters: 2, multiLetterBehavior: "immediate_single",
      outcomesByLetterCount: { "1": [{ kind: "set_pdb_status", status: "up" }] } } },
    hq: { mode: "relocatable_extension", exists: true, hqRevealed: false, destroyed: false, locationPlanetId: "p",
      locationEnvironId: "e", immutableFacts: [], cooldownRemainingPlayerTurns: 0, inTransitDestinationEnvironId: null,
      inTransitDestinationPlanetId: null, departureDetected: false, excludedPlanetIds: [], insurgentPrivateBalance: 5,
      unobservedRelocationDebits: 0 },
    victorySchedule: { vpThreshold: -100 }, ...patch } as RulesState;
}

function instant(condition: InstantVictoryPredicate): VictoryConditionAstDef {
  return { instantPredicates: [{ id: "win", condition, winner: "hegemony", evaluationWindow: "immediate" }],
    terminalPrecedence: ["win"] };
}

test("neutral E with one letter resolves once, before selecting the next eligible area", () => {
  const initial = model({ environs: { e: env, z: { ...env, id: "z", operatives: [{ ...actor, id: "b", environId: "z" }] } },
    province: { ...province, missionSelectionContinuation: { stage: "choose_environ", remainingEnvironIds: ["e","z"] } } });
  const chosen = step(initial,{ type: "missions.chooseEnviron", data: { environId: "e" } },noRoll).state;
  assert.equal(chosen.activeDecisionKind,"missions.assign");
  const assigned = step(chosen,{ type: "missions.assign", data: { assignments: [{ missionCode: "E", memberIds: ["a"] }] } },noRoll).state;
  assert.equal(assigned.province?.missionSelectionContinuation?.stage,"resolving");
  const result = step({ ...assigned, environs: { ...assigned.environs, e: { ...env, missionGroups: [group] } } },
    { type: "missions.drawOrStop", data: { decision: "stop" } },noRoll).state;
  assert.equal(result.planets["p"]?.loyalty,1);
  assert.equal(result.planets["p"]?.pdbStatus,"down");
  assert.equal(initial.planets["p"]?.loyalty,0);
  assert.deepEqual(result.province?.missionSelectionContinuation?.completedEnvironIds,["e"]);
  assert.equal(result.province?.missionSelectionContinuation?.selectedEnvironId,null);
  assert.deepEqual(result.province?.missionSelectionContinuation?.eligibleEnvironIds,["z"]);
  assert.equal(result.activeDecisionKind,"missions.chooseEnviron");
});

for (const drift of [false,true]) for (const mandatory of [false,true]) {
  test((drift ? "drift" : "orbit") + (mandatory ? " mandatory" : " voluntary") + " guard stays within stack", () => {
    const ops = [{ ...actor, environId: null }, { ...actor, id: "b", role: "hegemony" as const,
      environId: null, lane: "prisoner" as const, guardedById: "old" }];
    const data = { prisonerId: "b", guardId: "a" };
    const original = model({ phase: "character_movement", environs: {}, prisonerContext: { prisonerId: "b",
      prisonerIds: ["b"], eligibleGuardIds: ["a"] }, province: { ...province,
        orbits: drift ? {} : { p: { ...orbit, operatives: ops } },
        driftStacks: drift ? [{ id: "d", systemId: "s", role: "insurgent", military: [], driftState: "minor_drift", operatives: ops }] : [] } });
    const action = mandatory ? { type: "custody.assignGuard" as const, data } :
      { type: "ops.prisoners" as const, data: { assignments: [data] } };
    const next = step(original,action,noRoll).state.province!;
    assert.equal((drift ? next.driftStacks[0] : next.orbits["p"])?.operatives[1]?.guardedById,"a");
    assert.equal(ops[1]?.guardedById,"old");
    assert.equal(step(original,{ type: "ops.prisoners", data: { assignments: [{ ...data, guardId: "missing" }] } },noRoll).state,original);
  });
}

test("AST precedence and exact cancellation ignore legacy victory fields", () => {
  const victoryConditionAst: VictoryConditionAstDef = { terminalPrecedence: ["score"], instantPredicates: [],
    endOfGameScoring: { id: "score", turnDeadline: 1, evaluationWindow: "end_of_game_turn", tieBreaker: "hegemony",
      deadlineScoreThreshold: { role: "insurgent", minScore: 2 },
      schedules: [Number.MAX_SAFE_INTEGER, 1, 1, -Number.MAX_SAFE_INTEGER].map(weight => ({
        subject: { kind: "all_planets" }, metric: "planets_at_loyalty", scoringRole: "insurgent", loyalty: 0, weight })) } };
  const state = model({ victoryConditionAst, instantVictory: { insurgent: { kind: "any_planet_controlled", role: "hegemony" } } });
  assert.equal(evaluateForwardModelInstantVictory(state,"active_turn"),null);
  const outcome = evaluateForwardModelVictory(state);
  assert.equal(outcome.winner,"insurgent");
  assert.equal(outcome.winningPredicateId,"score");
  assert.deepEqual(outcome.finalVp,{ insurgent: 2, hegemony: 0 });
  assert.equal(evaluateForwardModelVictory({ ...state, victoryConditionAst: { ...victoryConditionAst,
    endOfGameScoring: { ...victoryConditionAst.endOfGameScoring!, schedules: [] } } }).winner,"hegemony");
});

test("nested HQ disclosure waits for the checkpoint", () => {
  const state = model({ hq: { ...model().hq, hqRevealed: true },
    victoryConditionAst: instant({ kind: "all_of", predicates: [{ kind: "hq_revealed" }] }) });
  assert.equal(evaluateForwardModelInstantVictory(state,"active_turn"),null);
  assert.equal(evaluateForwardModelInstantVictory(state,"interphase")?.winner,"hegemony");
});

test("neutralization includes retired substitutes, counts a prisoner once and recognizes transit survivors", () => {
  const prisoner = { ...actor, environId: null, lane: "prisoner" as const };
  const state = model({ environs: {}, province: { ...province, retiredSubstituteCountByRole: { insurgent: 1, hegemony: 0 },
    orbits: { p: { ...orbit, operatives: [prisoner] } }, driftStacks: [{ id: "d", systemId: "s", role: "insurgent",
      military: [], driftState: "deep_drift", operatives: [{ ...prisoner, id: "b" }] }] },
    transit: { planetId: "p", destinationEnvironId: "e", units: [], passengers: [prisoner,{ ...actor, id: "c", lane: "in_transit" }] } });
  for (const count of [3,4,"all"] as const) {
    const victoryConditionAst = instant({ kind: "min_operatives_neutralized", targetRole: "insurgent", count });
    assert.equal(!!evaluateForwardModelInstantVictory({ ...state,victoryConditionAst },"active_turn"),count === 3);
    assert.equal(!!evaluateForwardModelInstantVictory({ ...state,victoryConditionAst,transit: null },"active_turn"),count !== 4);
  }
});

for (const status of ["on_map","in_orbit","in_drift","in_transit","loaded_cargo","off_map_reserve","withheld","pool","eliminated"]) {
  test("active military status " + status, () => {
    const victoryConditionAst = instant({ kind: "active_military_unit_count", role: "insurgent", op: "eq", count: 1,
      includeSpecialists: false });
    const u = { ...unit,status };
    const state = model({ victoryConditionAst, units: { u }, ...(status === "withheld" && { withheldRebels: [u] }),
      ...(status === "in_transit" && { transit: { planetId: "p", destinationEnvironId: "e", units: [u], passengers: [] } }) });
    assert.equal(!!evaluateForwardModelInstantVictory(state,"active_turn"),status !== "pool" && status !== "eliminated");
    assert.equal(evaluateForwardModelInstantVictory(model({ victoryConditionAst,
      units: { u: { ...u, unitClass: "specialist_ambush" } } }),"active_turn"),null);
  });
}

test("HQ sweep agrees with the search table for every die and never exposes absent HQ", () => {
  const state = model({ activeDecisionOwnerRole: "hegemony", environs: { e: { ...env, hidingCapacity: 2, unitIds: ["u"] } },
    units: { u: { ...unit, role: "hegemony", environCombat: 5 } } });
  const action = { type: "hq.sweep" as const, data: { environId: "e", mode: "military" } };
  const cell = lookupSearchCell(5,4);
  for (let i = 1; i <= 6; i++) {
    const chance = () => EnumeratingChanceSource.withFixedChoices([i-1]);
    const result = step(state,action,chance()).state;
    assert.equal(result.hq.hqRevealed,resolveSearchCheck(cell,i).found);
    const absent = step({ ...state,hq: { ...state.hq, locationEnvironId: null } },action,chance()).state;
    assert.equal(absent.hq.immutableFacts[0]?.kind,"negative_hq_search");
  }
});

test("surface cargo round trip preserves carrier and cargo identity", () => {
  const state = model({ units: { u: unit, g: { ...unit, id: "g", mobile: false, spaceCombat: 0 } },
    environs: { e: { ...env, unitIds: ["u","g"] } } });
  const data = { carrierUnitId: "u", groundUnitId: "g" };
  const loaded = step(state,{ type: "space.loadTransport", data },noRoll).state;
  assert.equal(loaded.units["g"]?.status,"loaded_cargo");
  assert.deepEqual(loaded.environs["e"]?.unitIds,["u"]);
  const unloaded = step(loaded,{ type: "space.unloadTransport",data },noRoll).state;
  assert.equal(unloaded.units["g"]?.status,"on_map");
  assert.deepEqual(unloaded.environs["e"]?.unitIds,["u","g"]);
});

test("median Province step stays below 30 microseconds", t => {
  const state = model({ units: { u: unit }, environs: { e: { ...env, unitIds: ["u"] } } });
  const action = { type: "province.upgradePdb" as const, data: { planetId: "p", action: "place_up" } };
  const samples: number[] = [];
  let level = 0;
  for (let batch = 0; batch < 41; batch++) {
    const start = performance.now();
    for (let i = 0; i < 250; i++) level += step(state,action,noRoll).state.economy.forcePointsByRole.insurgent;
    if (batch) samples.push((performance.now() - start) * 1000 / 250);
  }
  assert.equal(level,41 * 250 * 4);
  const median = samples.sort((a,b) => a-b)[20]!;
  t.diagnostic("median " + median.toFixed(2) + " microseconds");
  assert.ok(median < 30);
});

test("counted mission outcomes suspend atomically and execute the remaining effects exactly once", () => {
  const ids = ["z","x","a"];
  const initial = model({ environs: { e: { ...env, missionGroups: [{ ...group, accumulatedLetters: 2 }], unitIds: ids } },
    missionDraw: { environId: "e", drawCount: 1, drawLimit: 1 },
    units: Object.fromEntries(ids.map((id,i) => [id,{ ...unit,id,role: "hegemony",creationOrdinal: i+1 }])),
    missionDefsByKey: { "insurgent:E": { minLetters: 1,maxLetters: 2,multiLetterBehavior: "immediate_single",
      outcomesByLetterCount: { "2": [{ kind: "eliminate_enemy_units", targetScope: "environ", maxUnits: 2, chooser: "phasing" },
        { kind: "modify_pdb_level", owner: "opponent", delta: -1 }] } } } });
  const paused = step(initial,{ type: "missions.drawOrStop", data: { decision: "stop" } },noRoll).state;
  assert.equal(paused.activeDecisionKind,"missions.chooseTarget");
  assert.deepEqual(paused.optionContext?.["eligibleTargetIds"],ids);
  assert.equal(paused.planets["p"]?.pdbLevel,1);
  const choose = (unitIds: string[]) => step(paused,{ type: "missions.chooseTarget",data: { unitIds } },noRoll).state;
  assert.equal(choose(["z","z"]),paused);
  const resolved = choose(["x","a"]);
  assert.deepEqual(resolved.environs["e"]?.unitIds,["z"]);
  assert.equal(resolved.planets["p"]?.pdbLevel,0);
  assert.equal(resolved.environs["e"]?.missionGroups.length,0);
  assert.equal(resolved.pendingEffectChoice,null);
});

test("guard stabilization preserves completed areas and prioritizes existing groups", () => {
  const captive = { ...actor, id: "c", guardedById: "gone", role: "hegemony" as const, lane: "prisoner" as const };
  const state = model({ province: { ...province, missionSelectionContinuation: { stage: "resolving",
    selectedEnvironId: "e", remainingEnvironIds: ["f","g"], completedEnvironIds: ["old"] } },
    missionDraw: { environId: "e", drawCount: 1, drawLimit: 1 },
    environs: { e: { ...env, operatives: [actor,captive], missionGroups: [group] },
      f: { ...env,id: "f",operatives: [{ ...actor,id: "f",environId: "f" }] },
      g: { ...env,id: "g",operatives: [],missionGroups: [{ ...group,id: "g2",environId: "g" }] } } });
  const stopped = step(state,{ type: "missions.drawOrStop",data: { decision: "stop" } },noRoll).state;
  assert.equal(stopped.activeDecisionKind,"custody.assignGuard");
  assert.equal(stopped.province?.missionSelectionContinuation?.selectedEnvironId,"e");
  const next = step(stopped,{ type: "custody.assignGuard",data: { prisonerId: "c",guardId: "a" } },noRoll).state;
  assert.equal(next.activeDecisionKind,"missions.chooseEnviron");
  assert.equal(next.province?.missionSelectionContinuation?.stage,"resolve_existing");
  assert.deepEqual(next.province?.missionSelectionContinuation?.eligibleEnvironIds,["g"]);
  assert.deepEqual(next.province?.missionSelectionContinuation?.completedEnvironIds,["old","e"]);
  assert.equal(next.planets["p"]?.loyalty,1);
});

test("withheld units wait for cargo capacity and enter in roster order", () => {
  const state = model({ phase: "active_healing", units: { u: { ...unit,loadedGroundUnitIds: ["cargo"] } },
    environs: { e: { ...env,size: 3,unitIds: ["u"] } }, withheldRebels: ["z","a"].map(id => ({ ...unit,id,status: "withheld" })) });
  const result = step(state,{ type: "pass" },noRoll).state;
  assert.equal(result.phase,"interplanetary_movement");
  assert.deepEqual(result.environs["e"]?.unitIds,["u","z"]);
  assert.deepEqual(result.withheldRebels?.map(u => u.id),["a"]);
});

test("a failed repairable activation stays owned and cannot fire again", () => {
  const possession = { id: "kit", modes: [{ id: "use", trigger: "on_activated_use", effects: [],
    durability: { kind: "breakdown", failOn: [1], rollCadence: "per_use",returnToDeck: true } }] } as unknown as PossessionDef;
  const state = model({ phase: "active_healing", possessions: [possession], environs: { e: { ...env,
    operatives: [{ ...actor,ownedPossessionIds: ["kit"],possessionCount: 1,wounds: 1 }] } } });
  const action = { type: "turn.heal" as const, data: { possessionId: "kit",modeId: "use" } };
  const healed = step(state,action,EnumeratingChanceSource.withFixedChoices([0])).state;
  assert.deepEqual(healed.province?.inoperativePossessionIds,["kit"]);
  assert.deepEqual(healed.environs["e"]?.operatives[0]?.ownedPossessionIds,["kit"]);
  assert.equal(healed.environs["e"]?.operatives[0]?.wounds,0);
  const retry = step({ ...state,province: healed.province! },action,noRoll).state;
  assert.equal(retry.environs["e"]?.operatives[0]?.wounds,1);
});

test("a hub purchase charges the treasury, reserves the pool, and deploys the staged unit", () => {
  const initial = model({ phase: "reinforcements_and_fp", activeDecisionKind: "province.upgradePdb",
    province: { ...province,unitPoolRemaining: { t: 2 } }, unitTemplates: [{ id: "t",role: "insurgent",
      name: "Unit", category: "insurgent_mobile", availableTiers: ["province"],forcePointCost: 2,
      mobile: true, hiddenStrength: false, spaceCombat: 2, environCombat: 1, recruitmentSources: ["setup"] }] });
  const bought = step(initial,{ type: "province.purchaseUnits",data: { role: "insurgent",source: "setup_fp",
    purchases: [{ unitTemplateId: "t",count: 1 }] } },noRoll).state;
  assert.equal(bought.economy.forcePointsByRole.insurgent,3);
  assert.equal(bought.hq.insurgentPrivateBalance,3);
  assert.equal(bought.province?.unitPoolRemaining?.["t"],1);
  assert.equal(bought.activeDecisionKind,"province.deployReinforcements");
  const ids = Object.keys(bought.units);
  const deployed = step(bought,{ type: "province.deployReinforcements",data: { deploymentKind: "staged_purchase",
    placements: [{ unitIds: ids,destination: { kind: "orbit",planetId: "p" } }] } },noRoll).state;
  assert.equal(deployed.units[ids[0]!]!.status,"in_orbit");
  assert.equal(deployed.province?.orbits["p"]?.military.length,1);
  const down = step(deployed,{ type: "landing.surfaceMove",data: { planetId: "p", origin: { kind: "orbit",planetId: "p" },
    targetEnvironId: "e",landingUnitIds: ids } },noRoll).state;
  assert.deepEqual(down.environs["e"]?.unitIds,ids);
  assert.equal(down.province?.orbits["p"]?.military.length,0);
  assert.deepEqual(initial.units,{});
});

test("space battle uses independent dice and keeps both casualty selections private until settled", () => {
  const ship = { ...unit,status: "in_orbit",planetId: "p",environId: "",spaceCombat: 1 };
  const initial = model({ phase: "space_combat",units: { u: ship,v: { ...ship,id: "v",role: "hegemony" } },
    province: { ...province, orbits: { p: orbit } } });
  const battle = step(initial,{ type: "space.declareBattle",data: { planetId: "p",targetKind: "open_fleet" } },noRoll).state;
  const leader = { type: "space.nameLeader",data: { leaderId: null } };
  const defense = step(battle,leader,noRoll).state;
  const branches = new EnumeratingChanceSource().enumerateBranches(chance => step(defense,leader,chance));
  assert.equal(branches.length,36);
  for (const branch of branches) {
    let state = branch.result.state;
    for (const id of ["u","v"]) {
      assert.equal(state.activeDecisionKind,"space.allocateLosses");
      const chosen = state.lossContext?.["maxFeasibleRemoval"] ? [id] : [];
      state = step(state,{ type: "space.allocateLosses",data: { selectedUnitIds: chosen } },noRoll).state;
      if (id === "u") assert.equal(state.units["u"]?.status,"in_orbit");
    }
    assert.equal(state.pendingCombatLosses,null);
    assert.equal(state.activeDecisionKind,null);
  }
});

test("second slot opens its own reinforcement window and keeps the active role through healing", () => {
  const initial = model({ phase: "end_of_player_turn",activeDecisionKind: null,hasActiveDecision: false });
  const second = step(initial,{ type: "advance_phase" },noRoll).state;
  assert.equal(second.phase,"reinforcements_and_fp");
  assert.equal(second.province?.clock.turnSlot,2);
  assert.equal(second.province?.clock.playerTurnOrdinal,2);
  const healed = step(second,{ type: "advance_phase" },noRoll).state;
  assert.equal(healed.phase,"active_healing");
  assert.equal(healed.activeTurnRole,"hegemony");
  assert.equal(healed.province?.clock.segment,"hegemony_turn");
});

test("concession preserves the AST score and current clock", () => {
  const state = model({ victoryConditionAst: { terminalPrecedence: ["end"],instantPredicates: [],endOfGameScoring: {
    id: "end",turnDeadline: 5,evaluationWindow: "end_of_game_turn",tieBreaker: "insurgent",
    schedules: [{ metric: "planets_at_loyalty",subject: { kind: "all_planets" },scoringRole: "insurgent",weight: 7,loyalty: 0 }] } } });
  const outcome = step(state,{ type: "concede" },noRoll).outcome!;
  assert.equal(outcome.reason,"concession");
  assert.equal(outcome.winner,"hegemony");
  assert.equal(outcome.finalVp.insurgent,7);
  assert.equal(outcome.endedAtPhase,"active_missions");
});

test("checkpoint rechecks the courier before resolving the disclosure predicate", () => {
  const initial = model({ phase: "end_of_player_turn",activeTurnRole: "hegemony",
    province: { ...province,clock: { ...province.clock,turnSlot: 2,activeRole: "hegemony",phase: "end_of_player_turn" } },
    victoryConditionAst: instant({ kind: "hq_revealed" }),
    hq: { ...model().hq, hqRevealed: true, interruptedPendingCheckpoint: true,
      inTransitDestinationEnvironId: "e",inTransitDestinationPlanetId: "p" } });
  let next = initial;
  for (const phase of ["control_checkpoint_recheck","control_checkpoint_cleanup","control_checkpoint_victory"]) {
    next = step(next,{ type: "advance_phase" },noRoll).state;
    assert.equal(next.phase,phase);
    assert.equal(next.hq.cooldownRemainingPlayerTurns,2);
  }
  const outcome = step(next,{ type: "advance_phase" },noRoll).outcome!;
  assert.equal(outcome.winner,"hegemony");
  assert.equal(outcome.endedAtPhase,"control_checkpoint_victory");
  assert.equal(outcome.endedAtTurnSlot,2);
});
