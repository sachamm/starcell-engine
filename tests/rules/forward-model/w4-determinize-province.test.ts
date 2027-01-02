import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_STAR_SYSTEM_RULESET_CONFIG } from "../../../engine/core/config.js";
import type { ObservedStateV2, ObservedHqTransitViewV2 } from "../../../engine/core/observation.js";
import { createHqFact } from "../../../engine/rules/queries/hq-facts.js";
import { determinize, projectSimStateForSide } from "../../../engine/rules/forward-model/determinize.js";
import type { AgentRng, BeliefParticle, PublicRules } from "../../../engine/rules/forward-model/types.js";

const rng: AgentRng = { nextInt: () => 0, nextU32: () => 0, nextFloat: () => 0, fork: () => rng };
const ruleset = { ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG, tier: "province", hqMode: "relocatable_extension" } as const;
const ship = { id: "ship", role: "hegemony", mobile: true, spaceCombat: 2, environCombat: 1, forcePointCost: 1,
  hiddenStrength: true, availableTiers: ["province"] };
const rules = { ruleset, rulesHash: "rules", catalog: {
  ruleset, units: [ship, { ...ship, id: "open", provinceOverrides: { hiddenStrength: false } },
    { ...ship, id: "empty" }, { ...ship, id: "other", availableTiers: ["galactic"] },
    { ...ship, id: "cargo", mobile: false, spaceCombat: 0, hiddenStrength: false }],
  factions: [{ role: "hegemony", unitPoolLimits: { ship: 6, open: 3, empty: 1, cargo: 2 },
    provinceUnitPoolLimits: { empty: 0 } }, { role: "insurgent", resourceCap: 4, unitPoolLimits: {} }],
  provinceSetup: { recurringFpSchedule: { mode: "controlled_planet_fp_sum" } },
  systems: [{ id: "system", planets: ["a", "b", "c"].map(id => ({ id, forcePointValue: 8,
    environs: [{ id: "e" + id, size: 8, environType: "urban" }] })) }],
  characters: [], substituteTemplates: [{ id: "substitute", role: "insurgent", intelligence: 3,
    navigation: 5, combat: 2, endurance: 4, diplomacy: 1 }], transports: [], possessions: [{ id: "item" }],
} } as unknown as PublicRules;

const owner = { role: "insurgent", mode: "relocatable_extension", destroyed: false, locationPlanetId: "a",
  locationEnvironId: "ea", hqRevealed: false, inTransitDestinationPlanetId: null, inTransitDetail: null,
  cooldownRemainingPlayerTurns: 0, privateBalance: 3, immutableFacts: [], excludedPlanetIds: [], nextFactSeq: 9 } as const;
const base: ObservedStateV2 = {
  viewerRole: "insurgent", activeTurnRole: "insurgent", turn: 3, turnSlot: 1, playerTurnOrdinal: 5,
  phase: "active_missions", turnLimit: 8, tier: "province", campaignId: "campaign", scenarioId: "scenario",
  obsSeq: 23, intelObjective: { insurgent: false, hegemony: false }, hq: owner, hasActiveDecision: false,
  waitingOn: [], terminalOutcome: null, deckSummary: null, orbits: {}, driftStacks: [], sovereigns: [],
  economy: { forcePointsByRole: { insurgent: 3, hegemony: 1 }, poolRemainingByTemplate: { open: 3 },
    purchasedCaps: { insurgent: { elite: 1 } } },
  planets: ["a", "b", "c"].map(id => ({ id, actualController: "insurgent", controlState: "insurgent_controlled",
    loyalty: 1, coupMarker: false, pdbLevel: 1, pdbStatus: "up", popularSurgeEnvironId: null,
    environs: [{ id: "e" + id, planetId: id, military: [], operatives: [], missionGroups: [],
      hasInsurgentCamp: false, reactionStatus: "available" }] })),
  retiredSubstituteCountByRole: { insurgent: 1, hegemony: 0 },
  eliminatedOperativesByRole: { insurgent: 1, hegemony: 0 }, withheldUnits: [], searchContinuation: null,
  operativeCombatContinuation: null, missionSelectionContinuation: { stage: "resolving", selectedEnvironId: "ea" },
  itemRespondOptOutsByRole: { insurgent: ["item"] }, inoperativePossessionIds: [],
  disclosedPossessionsByRole: { insurgent: [], hegemony: [] },
  pendingOffMapRoster: { insurgent: { operativeIds: ["reserve"], transportIds: [] } },
  pendingOffMapEntryByRole: { insurgent: { operativeIds: [], transportIds: ["transport"] } },
  publicEliminatedUnitCountsByTemplate: { insurgent: {}, hegemony: {} },
  publicScheduledReinforcementsDeliveredByTemplate: { insurgent: {}, hegemony: {} },
};
function roundTrip(obs: ObservedStateV2, particle: BeliefParticle = {}) {
  const sim = determinize(obs, rules, particle, rng);
  assert.deepEqual(projectSimStateForSide(sim, obs.viewerRole, rules), obs);
  return sim;
}
const fact = createHqFact(2, { kind: "negative_hq_search", planetId: "a", environId: "ea",
  turn: 3, playerTurnOrdinal: 5, publicSearchStrength: 2 });
const publicHq = { role: "hegemony", mode: "relocatable_extension", destroyed: false, hqExists: true,
  excludedPlanetIds: ["b"], immutableFacts: [fact, createHqFact(5, { kind: "planet_excluded",
    turn: 3, playerTurnOrdinal: 5, planetId: "a" })], nextFactSeq: 19 } as const;
const opposing: ObservedStateV2 = { ...base, viewerRole: "hegemony", hq: publicHq,
  economy: { forcePointsByRole: { hegemony: 3 }, poolRemainingByTemplate: {} },
  itemRespondOptOutsByRole: { hegemony: [] } };
for (const key of ["pendingOffMapRoster", "pendingOffMapEntryByRole", "missionSelectionContinuation"]) Reflect.deleteProperty(opposing, key);

test("stationary HQ preserves owner economy, clock, off-map roster and public sequence", () => {
  const sim = roundTrip(base, { hqLocationPlanetId: "b", hqRevealed: true });
  assert.equal(sim.hq.locationPlanetId, "a");
  assert.equal(sim.province?.nextFactSeq, 9);
  assert.equal(sim.province?.clock.playerTurnOrdinal, 5);
  const enemy = projectSimStateForSide(sim, "hegemony", rules);
  assert.equal(enemy.economy?.forcePointsByRole.insurgent, undefined);
  assert.equal(enemy.pendingOffMapRoster, undefined);
  assert.equal(enemy.missionSelectionContinuation, undefined);
  assert.ok(!("hqRevealed" in enemy.hq));
});

test("in-flight owner courier survives re-entry with complete transit profile", () => {
  const detail: ObservedHqTransitViewV2 = { originPlanetId: "a", originEnvironId: "ea",
    destinationPlanetId: "b", destinationEnvironId: "eb", pilotId: "pilot", transportId: "courier",
    initiationPlayerTurnOrdinal: 5, attemptBreakOffOnArrival: true, departureDetected: true,
    courierAlreadyDetected: true, courierNav: 2, courierEvasion: 3, courierDamagedOnDeparture: true,
    interruptedPendingCheckpoint: true, previouslyRevealed: false };
  const sim = roundTrip({ ...base, hq: { ...owner, inTransitDetail: detail, inTransitDestinationPlanetId: "b" } });
  assert.equal(sim.hq.inTransitCourierPilotId, "pilot");
  assert.equal(sim.hq.inTransitCourierTransportId, "courier");
  assert.equal(sim.hq.inTransitDestinationEnvironId, "eb");
  assert.equal(sim.hq.interruptedPendingCheckpoint, true);
  assert.ok(!JSON.stringify(projectSimStateForSide(sim, "hegemony", rules)).includes("courier"));
});

test("a failed sweep neither erases an owner reveal nor publishes a live indicator", () => {
  const sim = roundTrip({ ...base, hq: { ...owner, hqRevealed: true, immutableFacts: [fact] } });
  assert.equal(sim.hq.hqRevealed, true);
  assert.deepEqual(projectSimStateForSide(sim, "hegemony", rules).hq, { ...publicHq,
    immutableFacts: [fact], excludedPlanetIds: [], nextFactSeq: 9 });
});

test("public exclusions override inconsistent pins while courier hypotheses stay private", () => {
  const sim = roundTrip(opposing, { hqLocationEnvironId: "ea", hqLocationPlanetId: "a" });
  assert.equal(sim.hq.locationEnvironId, "ec");
  assert.equal(sim.hq.nextFactSeq, 19);
  const flight = roundTrip({ ...opposing, hq: { ...publicHq, excludedPlanetIds: [] } }, {
    hqLocationEnvironId: "ec", hqInTransitDestinationEnvironId: "eb", hqInTransitCourierPilotId: "pilot",
    hqInTransitCourierTransportId: "courier", hqDepartureDetected: true, hqAttemptBreakOffOnArrival: true });
  assert.equal(flight.hq.inTransitCourierTransportId, "courier");
  assert.equal(flight.hq.inTransitDestinationPlanetId, "b");
  assert.equal(flight.hq.departureDetected, true);
});

test("frozen accrual, cap, expiry and compacted relocation balances are order independent", () => {
  const obs = { ...opposing, currentTurnAccrualByRole: { insurgent: 3 } };
  assert.equal(roundTrip(obs, { currentTurnRelocationCount: 1 }).hq.insurgentPrivateBalance, 1);
  assert.equal(roundTrip(opposing, { unobservedRelocationDebits: 2 }).hq.insurgentPrivateBalance, 2);
  for (const entries of [[[1, 2], [0, 4]], [[0, 4], [1, 2]]]) {
    const sim = roundTrip(obs, { currentTurnRelocationCount: 1, unobservedRelocationDebits: 2,
      currentTurnTreasuryByHypothesis: { gameTurn: 3, relocationBoundaryCrossed: true,
        balanceByRelocationCount: Object.fromEntries(entries) } });
    assert.equal(sim.economy.forcePointsByRole.insurgent, 2);
    assert.equal(sim.hq.insurgentPrivateBalance, 2);
  }
  assert.equal(roundTrip({ ...opposing, phase: "control_checkpoint_cooldown" }).hq.insurgentPrivateBalance, 0);
});

const env = base.planets[0]!.environs[0]!;
const op = { id: "vh_sub_substitute_2", characterDefId: "substitute", isSubstitute: true,
  role: "insurgent", lane: "mission_stack", environId: "ea", wounds: 0, actedThisTurn: false, detected: true,
  disabledThisPhase: false, guardedById: null, transportId: null, ownedPossessionIds: ["item"], possessionCount: 1,
  possessionModeUsesThisPhase: { item: { mode: 1 } }, statModifiers: [] } as const;
const group = { id: "g", role: "insurgent", missionCode: "P", memberIds: [op.id], isCamp: false,
  targetOperativeId: "target", declaredPossessionIds: ["item"], aborted: false, accumulatedLetters: 0,
  creationRank: 0, environId: "ea" } as const;
const hidden = { kind: "concealed_stack", handle: "stack", firstObservedSeq: 3, count: 1, role: "hegemony",
  environId: "ea", hasAttachedMilitaryUnits: true } as const;
const unit = { kind: "revealed_unit", role: "hegemony", unitId: "u", templateId: "ship", creationRank: 0,
  environCombat: 1, mobile: true, spaceCombat: 2, status: "on_map", revealedThroughCombatScopeId: "combat",
  revealedThroughSearchScopeId: "search", revealedThroughHyperjumpTransitId: "jump" } as const;
const box = { planetId: "a", military: [], transports: [], operatives: [], missionGroups: [] };
function surface(patch: Partial<typeof env>) {
  return [{ ...base.planets[0]!, environs: [{ ...env, ...patch }] }, ...base.planets.slice(1)];
}

test("joint inventory covers surface, orbit cargo, drift, withheld and temporary reveal scopes", () => {
  const cargo = { kind: "revealed_unit", unitId: "load", templateId: "cargo", role: "hegemony",
    mobile: false, environCombat: 1, status: "loaded_cargo", creationRank: 0 } as const;
  const view: ObservedStateV2 = { ...base, planets: surface({ military: [unit, hidden] }),
    orbits: { a: { ...box, military: [cargo, { ...hidden, handle: "orbit", environId: "a",
      cargoGroups: [{ carrierHandle: "carrier", cargoUnitIds: ["load"] }] }] } },
    driftStacks: [{ id: "d", systemId: "system", role: "hegemony", driftState: "minor_drift",
      military: [{ ...hidden, handle: "drift" }], operatives: [] }],
    withheldUnits: [{ unitId: "w", role: "hegemony", templateId: "ship", originEnvironId: null, creationRank: 0 }] };
  const sim = roundTrip(view, { concealedUnits: { "ea::hegemony": ["open"], orbit: ["empty"], drift: ["other"] } });
  assert.equal(sim.province?.unitPoolRemaining?.["ship"], 1);
  assert.equal(sim.withheldRebels?.[0]?.creationOrdinal, 0);
  assert.equal(sim.units["u"]?.revealed, false);
  assert.equal(sim.units[sim.units["load"]!.carrierUnitId!]!.templateId, "ship");
  assert.throws(() => determinize({ ...view, planets: surface({ military: [{ ...hidden, count: 7 }] }) },
    rules, {}, rng), /INFEASIBLE_OBSERVATION/);
});

test("surface, orbit, drift and passengers use identical owner and opponent allowlists", () => {
  const sim = roundTrip({ ...base, planets: surface({ operatives: [op], missionGroups: [group] }),
    orbits: { a: { ...box, operatives: [op], missionGroups: [group] } },
    driftStacks: [{ id: "d", systemId: "system", driftState: "minor_drift", role: "insurgent",
      military: [], operatives: [op] }],
    hasActiveDecision: true, activeDecisionKind: "missions.chooseTarget", activeDecisionOrdinal: 3,
    transit: { planetId: "a", destinationEnvironId: "ea", cohortCount: 0, moverRole: "insurgent",
      detection: { leg: "arrival", pilotId: op.id, transportId: "t", damaged: false }, units: [], passengers: [op] } });
  assert.equal(sim.pilotNavigationById[op.id], 5);
  assert.equal(sim.operativeStatsById?.[op.id]?.combat, 2);
  for (const holder of [sim.environs["ea"]!, sim.province!.orbits["a"]!, sim.province!.driftStacks[0]!]) {
    Object.assign(holder.operatives[0]!, { creationOrdinal: 51, inoperativePossessionIds: ["item"], secret: true });
  }
  Object.assign(sim.transit!.passengers[0]!, { creationOrdinal: 51, secret: true });
  const own = projectSimStateForSide(sim, "insurgent", rules);
  assert.doesNotMatch(JSON.stringify(own), /creationOrdinal|secret/);
  const enemy = projectSimStateForSide({ ...sim, activeDecisionOwnerRole: "hegemony" }, "hegemony", rules);
  assert.doesNotMatch(JSON.stringify(enemy), /creationOrdinal|secret|possessionModeUsesThisPhase|statModifiers|targetOperativeId|declaredPossessionIds/);
  for (const projected of [enemy.planets[0]!.environs[0]!.operatives[0], enemy.orbits!["a"]!.operatives[0],
    enemy.driftStacks![0]!.operatives[0], enemy.transit!.passengers![0]]) {
    assert.equal(projected!.ownedPossessionIds, null);
    assert.equal(projected!.possessionCount, null);
    assert.ok(!("inoperativePossessionIds" in projected!));
    assert.ok(!("creationRank" in projected!));
  }
});

test("combat confiscation preserves durability for the captive and excludes the item from draws", () => {
  const captive = { ...op, lane: "prisoner", ownedPossessionIds: [], possessionCount: 0 } as const;
  const sim = roundTrip({ ...base, planets: surface({ operatives: [captive] }),
    inoperativePossessionIds: ["item"], disclosedPossessionsByRole: { hegemony: [], insurgent: [{
      possessionId: "item", disposition: "confiscated", lastKnownOwnerOrCaptorId: op.id, inoperative: true }] },
    operativeCombatContinuation: { combatScopeId: "combat", source: "operatives", attackerRole: "hegemony",
      defenderRole: "insurgent", activeDefenderIds: [], inactiveDefenderIds: [], round: 1, weaponMode: null,
      objective: null, combatCaptiveIds: [op.id], confiscatedByCaptive: { [op.id]: ["item"] },
      confiscatedOwnerMetadata: { [op.id]: { ownedPossessionIds: ["item"], possessionCount: 1 } },
      environId: "ea", returnStage: "resolve_disabled" } });
  assert.deepEqual(sim.unavailablePossessionIds, ["item"]);
  assert.deepEqual(sim.combatConfiscations?.[op.id]?.ownerMetadata?.["item"],
    { inoperative: true, usedThisPhaseCount: { mode: 1 } });
  assert.equal(projectSimStateForSide(sim, "hegemony", rules).operativeCombatContinuation?.confiscatedOwnerMetadata, undefined);
});

test("non-phasing target decisions redact private mission fields at every continuation stage", () => {
  for (const continuationStage of ["event", "ordinary_outcome", "bank_outcome", "bonus_outcome", "cleanup_outcome",
    "failure", "abort", "mission_card", "mission_group_resolution", "bonus_draw_batch", "mission_cleanup"]) {
    const optionContext = { continuationStage, targetKind: "unit", eligibleTargetIds: ["unit"] };
    const sim = roundTrip({ ...opposing, activeDecisionKind: "missions.chooseTarget", activeDecisionOrdinal: 2,
      hasActiveDecision: true, optionContext });
    const projected = projectSimStateForSide({ ...sim, optionContext: { ...optionContext, groupId: "private",
      missionCode: "P", eventId: "private", family: 2 } }, "hegemony", rules);
    assert.deepEqual(projected.optionContext, optionContext);
  }
});

test("current-turn public replay clamps after each debit and adjustment in observation sequence", () => {
  const events = [
    { kind: "resource.public_adjustment", seq: 12, turn: 3, phase: "active_missions",
      body: { role: "insurgent", currency: "force_points", delta: -4 } },
    { kind: "resource.public_adjustment", seq: 13, turn: 3, phase: "active_missions",
      body: { role: "insurgent", currency: "force_points", delta: 2 } },
  ];
  const particle = { currentTurnRelocationCount: 1 };
  const sim = determinize(opposing, rules, rng, particle, events);
  assert.equal(sim.economy.forcePointsByRole.insurgent, 2);
  assert.deepEqual(determinize(opposing, rules, particle, rng, events.slice().reverse()), sim);
  assert.equal(determinize(opposing, rules, rng, particle, events.slice(1)).hq.insurgentPrivateBalance, 4);
  assert.equal(determinize(opposing, rules, rng, particle, [{ seq: 3, turn: 3, phase: "reinforcements_and_fp",
    kind: "province.purchaseUnits", body: { role: "insurgent", source: "off_map_fp", fpSpent: 1 } }])
    .hq.insurgentPrivateBalance, 1);
});

test("reaction transit uses mover inventory and keeps the suspended reaction after detection", () => {
  const sim = roundTrip({ ...base, activeDecisionKind: "base.detect", activeDecisionOrdinal: 5,
    hasActiveDecision: true, reactionContext: { reactingRole: "hegemony", usedMoverIds: ["mover"] },
    transit: { moverRole: "hegemony", parentContinuationKind: "reaction", planetId: "a",
      destinationEnvironId: "ea", origin: { kind: "orbit", planetId: "a" },
      destination: { kind: "environ", environId: "ea" }, cohortCount: 1, hasEscorts: true } },
    { concealedUnits: { "transit:__transit__:hegemony": ["open"] } });
  assert.equal(sim.transit!.units[0]!.role, "hegemony");
  assert.equal(sim.transit!.units[0]!.templateId, "ship");
  assert.equal(sim.province?.unitPoolRemaining?.["ship"], 5);
});

test("counted, grouped, sovereign and domino target shapes are mutually exclusive", () => {
  const sim = roundTrip({ ...opposing, activeDecisionKind: "missions.chooseTarget", activeDecisionOrdinal: 7,
    hasActiveDecision: true, optionContext: { targetKind: "operative", eligibleTargetIds: ["op"],
      requiredCount: 1, targetEffect: "wound", continuationStage: "event" } });
  for (const targetKind of ["unit", "sovereign_assassination", "domino_targets"]) {
    const continuationStage = targetKind === "domino_targets" ? "control_checkpoint_domino" : "failure";
    const result = projectSimStateForSide({ ...sim, optionContext: { targetKind, continuationStage, requiredCount: 1,
      removeCount: 1, targetEffect: "eliminate", subvertOptions: [{ count: 1, unitIds: ["u"] }],
      eligibleTargetIds: ["u"], groupId: "private", memberIds: ["private"], family: 1 } }, "hegemony", rules).optionContext!;
    assert.deepEqual(result, { targetKind, continuationStage, eligibleTargetIds: ["u"],
      ...(targetKind === "unit" ? { subvertOptions: [{ count: 1, unitIds: ["u"] }] } :
        targetKind === "domino_targets" ? { family: 1, canPass: true } : { canPass: false }) });
  }
});

test("reprojection computes dense ranks after removal and keeps substitute retirements out of reserve losses", () => {
  const characters = [{ id: "ordinary", role: "insurgent", navigation: 1 }];
  const catalog = { ...rules.catalog, characters } as unknown as PublicRules["catalog"];
  const sim = determinize({ ...base, planets: surface({ missionGroups: [group], military: [unit] }),
    withheldUnits: [{ unitId: "w", templateId: "ship", role: "hegemony", creationRank: 0, originEnvironId: "ea" }] },
    { ...rules, catalog }, rng);
  assert.equal(sim.reserveOperatives?.[0]?.id, "ordinary");
  Object.assign(sim.environs["ea"]!.missionGroups[0]!, { creationOrdinal: 50, creationRank: 6 });
  Object.assign(sim.units["u"]!, { creationOrdinal: 10, creationRank: 4 });
  Object.assign(sim.withheldRebels![0]!, { creationOrdinal: 30 });
  const projected = projectSimStateForSide(sim, "insurgent", rules);
  assert.deepEqual(projected.planets[0]!.environs[0]!.missionGroups, [group]);
  assert.deepEqual(projected.planets[0]!.environs[0]!.military, [unit]);
  assert.equal(projected.withheldUnits![0]!.creationRank, 0);
  assert.doesNotMatch(JSON.stringify(projected), /creationOrdinal/);
});
