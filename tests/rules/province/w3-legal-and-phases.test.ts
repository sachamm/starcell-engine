import assert from "node:assert/strict";
import test from "node:test";
import type { DecisionKind, ObservedState, PublicCatalog, VisiblePrompt } from "../../../engine/core/client.js";
import type { GameState } from "../../../engine/core/state.js";
import { createIntentKernel } from "../../../engine/rules/legal/index.js";
import { evaluateObservedCondition, evaluateObservedMissionPrerequisites } from "../../../engine/rules/legal/mission-prerequisites.js";
import { applyNaturalHealing, starSystemPhaseDriver } from "../../../engine/rules/phases.js";
import { createSyntheticPublicCatalog, DECISION_FIXTURES } from "../../fixtures/observed/index.js";
import { createWs3aTestHarness } from "../politics/test-fixture.js";

const kernel = createIntentKernel();
const base = createSyntheticPublicCatalog();
const system = base.systems[0]!, planet = system.planets[0]!, env = planet.environs[0]!;
const environId = env.id, planetId = planet.id, role = "insurgent";
const seat = DECISION_FIXTURES["ops.move"].observed;
const pilot = { id: "pilot", role, lane: "mission_stack", wounds: 0, transportId: "craft",
  ownedPossessionIds: ["kit", "tool"], disabledThisPhase: false, environId };
const enemy = { ...pilot, id: "guard", role: "hegemony", transportId: null, ownedPossessionIds: ["sensor"] };
const prisoner = { ...pilot, id: "held", lane: "prisoner", transportId: null, ownedPossessionIds: [] };
const surface = { ...seat.planets![0]!.environs[0], id: environId, operatives: [pilot, enemy], missionGroups: [],
  military: [{ kind: "revealed_unit", unitId: "force", role: "hegemony", templateId: "ground" }] };
const orbit = { operatives: [{ ...pilot, environId: null }, prisoner], military: [],
  transports: [{ transportId: "craft", role, ownerOperativeId: "pilot", damaged: false }] };
const hq = { role, mode: "relocatable_extension", locationEnvironId: environId, locationPlanetId: planetId,
  cooldownRemainingPlayerTurns: 0, privateBalance: 2 };
const province = { hq, economy: { unitPoolRemaining: { ground: 5 } },
  sovereigns: { leader: { status: "summoned", controller: role, location: { environId } } } };
const view = { ...seat, phase: "active_missions", viewerRole: role,
  planets: [{ ...seat.planets![0], id: planetId, environs: [surface] }], province };
const mode = { id: "use", trigger: "passive", durability: { kind: "permanent", usesPerPhase: 1 }, effects: [] };
const mission = { id: "mission", code: "D", role, availableTiers: ["province"], minLetters: 1, maxLetters: 2,
  assignPrerequisites: [], bonusDrawFormula: { terms: [] } };
const catalog = { ...base, ruleset: { ...base.ruleset, tier: "province", hqMode: "relocatable_extension",
  corrections: { ...base.ruleset.corrections, driftAllowsMaintenanceActions: true, enforceSingleOrbitalRescuePerOrbit: true } },
  systems: [{ ...system, hqForbidden: false, planets: [{ ...planet, environs: [
    { ...env, size: 5, resourceRating: 4, isHqEligible: true }, { ...env, id: "next", isHqEligible: true }] }] }],
  populationHomeworlds: {}, transports: [{ id: "craft", passengers: 3 }],
  characters: [{ id: "pilot", navigation: 2 }, { id: "guard", navigation: 1 }],
  sovereigns: [{ id: "leader", homePlanetId: planetId, homeEnvironId: environId,
    sovereignConfig: { alignmentEligibility: [role], activationThreshold: 0 } }],
  missions: [mission, { ...mission, code: "J", locationScope: "orbit_prisoner" }],
  possessions: ["tool", "kit", "sensor"].map(id => ({ id, lifecycleMode: "repairable",
    modes: [mode, { ...mode, id: "blocked", when: { kind: "actor_role", role: "hegemony" } }] })),
  units: [{ id: "ground", role, category: "line", mobile: false, environCombat: 1, spaceCombat: 0,
    forcePointCost: 2, availableTiers: ["province"], environAffinity: env.environType }] } as unknown as PublicCatalog;
type Data = Record<string, unknown>;
function check(kind: DecisionKind, context: Data, payload: Data, expected = true, raw: object = view, rules = catalog) {
  const snapshot = raw as ObservedState;
  const prompt: VisiblePrompt = { kind, role: snapshot.viewerRole, promptId: "test", context };
  const actions = kernel.legalFor(snapshot, prompt, rules);
  assert.equal(actions.mode, "composed");
  const desc = actions.builder.describe(payload);
  assert.equal(desc.canCommit, expected, kind + " " + JSON.stringify(payload) + " " + desc.commitDisabledReason);
  const result = actions.builder.build(payload);
  assert.equal(result !== null, expected);
  assert.equal(kernel.validateIntent(snapshot, prompt, { kind, payload }, rules).valid, expected);
  if (result) assert.equal(kernel.validateIntent(snapshot, prompt, result, rules).valid, true);
  return result?.payload;
}
const orbital = { ...view, planets: [{ ...view.planets[0], environs: [] }], province: { ...province, orbits: { [planetId]: orbit } } };
const pass = { pass: true };

test("repair checks owner, damage, lifecycle and drift maintenance", () => {
  const kind = "province.repairPossession";
  const payload = { repairer: { kind: "operative", operativeId: "pilot" }, itemKind: "possession", itemId: "kit" };
  const ctx = { eligibleOperativeIds: ["pilot"], possessionIds: ["kit"] };
  check(kind, ctx, pass);
  check(kind, ctx, payload);
  check(kind, ctx, payload, true, orbital);
  check(kind, ctx, { ...payload, itemId: "tool" }, false);
  check(kind, ctx, payload, false, view, { ...catalog, possessions: catalog.possessions.map(p => ({ ...p, nonRepairable: true })) });
  const drift = { ...orbital, province: { driftStacks: { stack: orbit } } };
  check(kind, ctx, payload, true, drift);
  check(kind, ctx, payload, false, drift, { ...catalog, ruleset: { ...catalog.ruleset,
    corrections: { ...catalog.ruleset.corrections, driftAllowsMaintenanceActions: false } } });
});

test("sovereign grant uses the home budget and unique templates", () => {
  const ctx = { planetId, environId, sovereignId: "leader" }, kind = "province.summonSovereign";
  const grant = (...counts: number[]) => ({ role, environId, sovereignId: "leader",
    purchases: counts.map(count => ({ unitTemplateId: "ground", count })) });
  check(kind, ctx, grant(2));
  check(kind, ctx, grant(3), false);
  check(kind, ctx, grant(1, 1), false);
  assert.deepEqual(check(kind, ctx, pass), grant());
});

test("orbital rescue and assignment require a qualified owner-pilot, prisoner and unused orbit", () => {
  const kind = "province.orbitalRescue", ctx = { planetId };
  const payload = { planetId, transportId: "craft", pilotId: "pilot", passengerIds: [] };
  const assign = { assignments: [{ missionCode: "J", location: { kind: "orbit", planetId }, memberIds: ["pilot"] }] };
  check(kind, ctx, pass, true, orbital);
  check(kind, ctx, payload, true, orbital);
  check("missions.assign", ctx, assign, true, orbital);
  for (const patch of [{ orbitalRescueUsedThisPhase: true }, { operatives: [pilot] },
    { transports: [{ ...orbit.transports[0], ownerOperativeId: "other" }] }]) {
    const changed = { ...orbital, province: { orbits: { [planetId]: { ...orbit, ...patch } } } };
    check(kind, ctx, payload, false, changed);
    check("missions.assign", ctx, assign, false, changed);
  }
  check(kind, ctx, payload, false, orbital, { ...catalog, characters: catalog.characters.map(c => ({ ...c, navigation: 1 })) });
});

test("HQ relocation checks private funds, cooldown, destination and break-off booleans", () => {
  const kind = "hq.initiateRelocation", ctx = { eligibleEnvironIds: ["next"] };
  const p = { relocate: true, destinationPlanetId: planetId, destinationEnvironId: "next", pilotId: "pilot",
    transportId: "craft", attemptBreakOffOnDeparture: true, attemptBreakOffOnArrival: false };
  assert.deepEqual(check(kind, ctx, pass), { relocate: false });
  check(kind, ctx, p);
  check(kind, ctx, { ...p, attemptBreakOffOnArrival: 1 }, false);
  check(kind, ctx, { ...p, destinationEnvironId: environId }, false);
  for (const change of [{ privateBalance: 1 }, { cooldownRemainingPlayerTurns: 1 }])
    check(kind, ctx, p, false, { ...view, province: { hq: { ...hq, ...change } } });
});

test("HQ sweep ignores hidden location and permits declarations only by character searchers", () => {
  const kind = "hq.sweep", ctx = { eligibleEnvironIds: [environId] };
  for (const locationEnvironId of [environId, "next", null]) {
    const v = { ...view, viewerRole: "hegemony", phase: "opposing_search", province: { hq: { ...hq, locationEnvironId } } };
    check(kind, ctx, pass, true, v);
    check(kind, ctx, { environId, mode: "military" }, true, v);
    check(kind, ctx, { environId, mode: "military", declaredItemIds: ["sensor"] }, false, v);
    check(kind, ctx, { environId, mode: "character", operativeIds: ["guard"], declaredItemIds: ["sensor"] }, true, v);
    check(kind, ctx, { environId, mode: "character", operativeIds: ["guard"], declaredItemIds: ["kit"] }, false, v);
  }
});

test("bonus order requires the complete permutation only on Province", () => {
  const ctx = { groupIds: ["two", "one"] };
  check("missions.bonusOrder", ctx, { groupIds: ["one", "two"] });
  for (const groupIds of [["one"], ["one", "one"], [], ["unknown", "one"]])
    check("missions.bonusOrder", ctx, { groupIds }, false);
  check("missions.bonusOrder", ctx, { groupIds: ["one"] }, true, view, base);
});

test("target prompts distinguish quota, mandatory sovereign, subversion and casualties", () => {
  const kind = "missions.chooseTarget", eligibleTargetIds = ["a", "b", "c"];
  const domino = { targetKind: "domino_targets", eligibleTargetIds, canPass: true, systemTargetsRemaining: 1 };
  check(kind, domino, pass);
  check(kind, domino, { targetId: "a", quotaSource: "system" });
  check(kind, domino, { targetId: "a" }, false);
  const mandatory = { targetKind: "sovereign_assassination", eligibleTargetIds, canPass: false };
  check(kind, mandatory, pass, false);
  check(kind, mandatory, { targetId: "b" });
  const sub = { targetKind: "unit", eligibleTargetIds, subvertOptions: [{ unitIds: ["a", "b"], count: 2 }] };
  check(kind, sub, { unitIds: ["b", "a"] });
  check(kind, sub, { unitIds: ["a", "c"] }, false);
  check(kind, { targetKind: "wound_operative", eligibleTargetIds, requiredCount: 1 }, { targetId: "a" });
  const kill = { targetKind: "kill_operatives", eligibleTargetIds, requiredCount: 2 };
  check(kind, kill, { operativeIds: ["a", "b"] });
  check(kind, kill, { operativeIds: ["a", "a"] }, false);
});

test("combat checks squad declarations, active defenders and conditional modes", () => {
  const ctx = { environId, attackerIds: ["pilot"], defenderIds: ["guard"] };
  const payload = { mode: "firefight", objective: "kill", declaredItemIds: ["kit"] };
  check("opcombat.engage", ctx, payload);
  check("opcombat.engage", { ...ctx, source: "squad" }, payload, false);
  check("opcombat.engage", { ...ctx, defenderIds: [] }, payload, false);
  check("opcombat.engage", ctx, payload, false, { ...view, planets: [{ ...view.planets[0],
    environs: [{ ...surface, operatives: [pilot, { ...enemy, disabledThisPhase: true }] }] }] });
  check("opcombat.engage", ctx, { ...payload, declaredItemModes: { kit: "blocked" } }, false);
  check("opcombat.engage", ctx, { ...payload, declaredItemModes: { kit: "use" } });
});

test("mission declarations are partitioned, ordered by manifest and checked for conflicts", () => {
  const a = { environId, memberIds: ["pilot"], missionCode: "D", sovereignIds: ["leader"] };
  const draft = { assignments: [a], declaredItemIds: ["kit", "tool"] };
  assert.deepEqual(check("missions.assign", { environId }, draft),
    { assignments: [{ ...a, declaredPossessionIds: ["tool", "kit"] }] });
  check("missions.assign", {}, { ...draft, assignments: [{ ...a, declaredPossessionIds: ["kit"] }] }, false);
  check("missions.assign", {}, { ...draft, declaredItemIds: ["sensor"] }, false);
  check("missions.assign", {}, { assignments: [{ ...a, sovereignIds: ["leader", "leader"] }] }, false);
  const other = { ...pilot, id: "other", ownedPossessionIds: ["tool"], transportId: null };
  const split = { ...view, planets: [{ ...view.planets[0], environs: [{ ...surface,
    operatives: [{ ...pilot, ownedPossessionIds: ["kit"] }, other] }] }] };
  const b = { environId, memberIds: ["other"], missionCode: "P" };
  const rules = { ...catalog, missions: [...catalog.missions, { ...catalog.missions[0]!, code: "P" as const,
    assignPrerequisites: [{ kind: "possession_deck_nonempty" as const }] }] };
  const batch = { assignments: [a, b], declaredItemIds: ["tool", "kit"] };
  assert.deepEqual(check("missions.assign", { eligibleMissionCodes: ["D", "P"] }, batch, true, split, rules),
    { assignments: [{ ...a, declaredPossessionIds: ["kit"] }, { ...b, declaredPossessionIds: ["tool"] }] });
  check("missions.assign", { eligibleMissionCodes: ["D"] }, batch, false, split, rules);
  check("missions.assign", { possessionDeckNonEmpty: false }, batch, false, split, rules);
});

test("prerequisites preserve hidden conditions through negation and honor expanded summoning", () => {
  const v = { ...view, planets: [{ ...view.planets[0], controlState: "rebellion" }],
    province: { sovereigns: { leader: { status: "unsummoned" } } } } as unknown as ObservedState;
  const p = v.planets![0]!, e = p.environs[0]!;
  const candidate = { environId, memberIds: ["pilot"], missionCode: "E", role, isCamp: false } as const;
  assert.equal(evaluateObservedCondition({ kind: "not", condition: { kind: "pool_nonempty", role: "hegemony" } },
    v, catalog, p, e, candidate), "unknown");
  assert.equal(evaluateObservedCondition({ kind: "sovereign_eligible" }, v, catalog, p, e, candidate), false);
  assert.equal(evaluateObservedCondition({ kind: "sovereign_eligible" }, v, { ...catalog, ruleset: {
    ...catalog.ruleset, variantFlags: { ...catalog.ruleset.variantFlags, expandedSovereignActivationAndPolitics: true } } },
    p, e, candidate), true);
  for (const code of ["H", "Q"] as const) assert.equal(evaluateObservedMissionPrerequisites(v,
    { ...catalog, missions: [{ ...catalog.missions[0]!, code }] }, { ...candidate, missionCode: code }).eligible, false);
});

test("response opt-outs bind the prompt trigger and search modes bind the declaring owner", () => {
  const ctx = { environId, triggerKey: "event:sample" };
  check("item.respond", ctx, { pass: true, optOut: true, optOutTriggerKey: ctx.triggerKey });
  check("item.respond", ctx, { pass: true, optOut: true, optOutTriggerKey: "other" }, false);
  const v = { ...view, phase: "opposing_search" };
  check("search.respond", { environId, declaredSearcherItemIds: ["kit"],
    declaredSearcherSelections: [{ possessionId: "kit", modeId: "use" }] }, { declaredItemIds: ["kit"] }, false, v);
  for (const kind of ["search.declare", "search.respond"] as const) {
    const payload = { ...(kind === "search.declare" && { searchType: "operative", searcherIds: ["pilot"] }),
      declaredItemIds: ["kit"] };
    check(kind, { environId }, { ...payload, declaredItemModes: { kit: "use" } }, true, v);
    check(kind, { environId }, { ...payload, declaredItemModes: { kit: "blocked" } }, false, v);
    const exhausted = { ...pilot, possessionModeUsesThisPhase: { kit: { use: 1 } } };
    check(kind, { environId }, payload, false, { ...v, planets: [{ ...v.planets[0],
      environs: [{ ...surface, operatives: [exhausted] }] }] });
  }
});

function phaseFixture() {
  const { state, services } = createWs3aTestHarness("scn_test_late");
  const b = state.board!, eid = "env_01_urban";
  const op = { ...b.operatives["op_ins_pilot"]!, environId: eid, lane: "mission_stack", actedThisTurn: false };
  const guard = { ...b.operatives["op_heg_elite"]!, environId: eid, lane: "mission_stack", actedThisTurn: true };
  const board = { ...b, province: { sovereigns: {} }, activeTurnPhase: "mission",
    operatives: { [op.id]: op, [guard.id]: guard },
    environs: { ...b.environs, [eid]: { ...b.environs[eid], hasInsurgentCamp: true } },
    units: { unit: { id: "unit", status: "on_map", role: "hegemony", environId: eid } } };
  const s = { ...state, turn: 1, phase: "active_missions", activeTurnRole: role, board } as unknown as GameState;
  const context = { ...services.context, campaign: { ...services.context.campaign,
    missions: [mission] as unknown as PublicCatalog["missions"] } };
  return { s, services: { ...services, context }, eid, op, guard };
}

test("camp sweep precedes assignment on the first and later Insurgent turns only", () => {
  const { s, services } = phaseFixture();
  for (const turn of [1, 3]) for (const activeTurnRole of ["insurgent", "hegemony"] as const) {
    const result = starSystemPhaseDriver.advance({ ...s, turn, activeTurnRole }, services);
    assert.equal(result.step.kind, "await");
    assert.equal(result.step.decision.mode, "single");
    assert.equal(result.step.decision.prompt.kind === "camp.sweep", activeTurnRole === "insurgent");
    if (activeTurnRole === "hegemony") assert.equal("possessionDeckNonEmpty" in result.step.decision.prompt.context, false);
  }
});

test("assignment marks participants and natural healing clears both sides after checking activity", () => {
  const { s, services, eid, op, guard } = phaseFixture();
  const result = starSystemPhaseDriver.advance(s, services, { kind: "action", role,
    action: { kind: "missions.assign", payload: { assignments: [{ environId: eid, missionCode: "D", memberIds: [op.id] }] } } });
  const b = result.state.board!;
  assert.equal(b.operatives[op.id]!.actedThisTurn, true);
  const wounded = { ...b.operatives[op.id]!, wounds: 1 };
  const healed = applyNaturalHealing({ ...result.state, board: { ...b, activeTurnPhase: "turn_end_heal",
    operatives: { ...b.operatives, [op.id]: wounded } } }, role).board!;
  assert.equal(healed.operatives[op.id]!.wounds, 1);
  assert.equal(healed.operatives[op.id]!.actedThisTurn, false);
  assert.equal(healed.operatives[guard.id]!.actedThisTurn, false);
  const { province: omitted, ...legacy } = b;
  assert.equal(applyNaturalHealing({ ...result.state, board: legacy }, role).board!.operatives[op.id]!.actedThisTurn, true);
});
