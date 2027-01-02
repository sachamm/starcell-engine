import { getEffectiveOperativeStat } from "../../../engine/core/operative-stats.js";
import { previewOperativeCombatRound, previewBreakOff } from "../../../engine/rules/queries/index.js";
import { buildSearchProfile } from "../../../engine/rules/operatives/search.js";
import { evaluateObservedCondition } from "../../../engine/core/observed-conditions.js";
import type { Effect, PossessionDef, ModeDurability, StatKey, TriggerTiming } from "../../../engine/core/campaign.js";
import { combatItemModifiers } from "../../../engine/rules/possessions/combat-modifiers.js";
import { computeCreatureEffectiveStats } from "../../../engine/rules/operatives/combat.js";
import { advanceProvinceClock, createInitialProvinceClock, roleForTurnSlot } from "../../../engine/rules/province/fsm.js";
import type { GameState } from "../../../engine/core/state.js";
import type { RuleContext } from "../../../engine/rules/contracts.js";
import { createRng } from "../../../engine/core/rng.js";
import { buildMissionProfile } from "../../../engine/rules/missions/profiles.js";
import { canActivatePossessionMode, activatePossessionMode } from "../../../engine/rules/possessions/activation.js";
import { applyEndOfTurnNaturalHealing } from "../../../engine/rules/operatives/healing.js";
import assert from "node:assert/strict";
import test, { after } from "node:test";
import { DEFAULT_STAR_SYSTEM_RULESET_CONFIG as defaults } from "../../../engine/core/config.js";
import type { Role } from "../../../engine/core/ids.js";
import { evaluateOperativeTraits } from "../../../engine/core/trait-resolve.js";
import { selectSubversionSpawnTemplate, type EffectiveUnitTemplate } from "../../../engine/core/unit-resolve.js";
import type { SovereignRuntimeState } from "../../../engine/rules/province/types.js";
import { computeHomeworldRoyaltyBonus, resolveSummonSovereign, sovereignDiplomacyDrawDelta,
  isSovereignEligibleForPreActivationAssassination, resolveOrbitalPrisonerRescue, resolvePossessionRepair
} from "../../../engine/rules/province/sovereigns-and-repair.js";
import { activationPhaseOf } from "../../../engine/rules/queries/province-phases.js";
import { binomialAtLeastK, hypergeometricAtLeastK, previewRepairCheck, canRecruitSubstitute
} from "../../../engine/rules/queries/province-queries.js";
import { evaluateBonusDrawFormula, evaluateBonusDrawFormulaRaw, applyShieldAndMode, lookupOperativeCrt,
  lookupBreakOffThresholdsBrowser, operativeDiffBaseColumn, lookupSearchCell } from "../../../engine/rules/queries/tables.js";
import { lookupUnitSquadProfile } from "../../../engine/rules/queries/tables/squad.js";
import { resolveUnitDependentSquadProfile, resolveVariants, evaluateMissionRebellionGuard, evaluateSovereignActivationAndPolitics,
  evaluateMissionEventAndAbortShield, buildOrdered2d6Table, resolveOrdered2d6MissionRoll,
  computeOrdered2d6BinomialTailOdds, evaluateSpecialistAmbushTrigger, resolveUniqueCreatureEncounter
} from "../../../engine/rules/variants/index.js";
import { createOracleEvidenceCollector } from "./oracle-evidence-recorder.js";

const collector = createOracleEvidenceCollector("province-mission-oracle.test.ts");
after(() => { collector.flush(); });

// Identify the scope of evidence when the host integration is not available.
const specificationOnly = new Set<number>([26,40,55,56,59]);
const componentOnly = new Set<number>([8,10,15,16,19,27,30,31,34,38,44,45,46,47,48,50,57,58,60,61,62,63,67,68]);

function check(n: number, label: string, verify: () => void): void {
  const id = "T2-ORC-MIS-" + String(n).padStart(3, "0");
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

const expanded = resolveVariants({ ...defaults, tier: "province", variantFlags: { ...defaults.variantFlags,
  expandedSovereignActivationAndPolitics: true, expandedMissionEventsAndAbortShield: true, diceBasedMissionResolution: true, unitDependentSquadGeneration: true } });
const local = { planetId: "p", homePlanetIds: ["p"] };
const ordinary = ["A", "B", "F", "G", "P", "S", "H"] as const;
const royalOnly = ["C", "D", "I", "R", "T"] as const;
for (const [n, royal, codes, expected] of [
  [1, false, ordinary, 1], [2, false, ["E"], 1], [3, false, [...royalOnly, "J"], 0],
  [4, true, ordinary, 1], [5, true, ["E"], 2], [6, true, royalOnly, 1], [7, true, ["J"], 0],
] as const) check(n, "home bonus " + codes.join(""), () => {
  for (const missionCode of codes) {
    const input = { ...local, missionCode, royalHomePlanetIds: royal ? ["p"] : [] };
    assert.equal(computeHomeworldRoyaltyBonus(input).missionDrawDelta, expected);
    assert.equal(computeHomeworldRoyaltyBonus({ ...input, planetId: "away" }).missionDrawDelta, 0);
  }
});
check(8, "royal leadership requires positive base", () => {
  for (const [baseLeadership, expected] of [[0,0], [1,1], [4,1]] as const) {
    assert.equal(computeHomeworldRoyaltyBonus({ ...local, baseLeadership, royalHomePlanetIds: ["p"] }).leadershipBonus, expected);
    assert.equal(computeHomeworldRoyaltyBonus({ ...local, baseLeadership }).leadershipBonus, 0);
  }
});
const sovereign: SovereignRuntimeState = { sovereignId: "s", homePlanetId: "p", homeEnvironId: "e", provinceId: "r",
  alignmentEligibility: ["insurgent"], activationThreshold: 2, activated: false, assassinated: false,
  capturedOrRemoved: false, activeRole: null, localRecruitmentBonus: 0 };
function summon(letters: number, neutral = true, role: Role = "insurgent", aborted = false) {
  const result = resolveSummonSovereign({ role, letters, aborted, environId: "e", homeResourceRating: 3,
    sovereign: { ...sovereign, alignmentEligibility: neutral ? ["insurgent", "hegemony"] : [role] },
    regionalControlledOrRebelliousCount: 2, currentHomePlanetLoyalty: 0 });
  assert.equal(result.ok, true);
  return result;
}
check(9, "alignment thresholds", () => {
  for (const neutral of [false, true]) {
    assert.deepEqual([0,1,2].map(k => summon(k, neutral).sovereign.activated),
      neutral ? [false,false,true] : [false,true,true]);
  }
});
check(10, "partial neutral progress cannot bank a grant", () => {
  assert.equal(summon(1).grantBudget, 0);
  assert.equal(summon(1).sovereign.activeRole, null);
  assert.equal(summon(2).grantBudget, 3);
});
check(11, "neutral loyalty outcomes", () => {
  assert.deepEqual([0,1,2].map(k => summon(k).afterLoyalty), [1,1,-1]);
  assert.deepEqual([0,1,2].map(k => summon(k, true, "hegemony").afterLoyalty), [-1,-1,1]);
});
check(12, "aborts and standard summons", () => {
  for (const missionKind of ["diplomacy", "coup", "sovereign_summon"] as const) {
    assert.equal(evaluateMissionRebellionGuard({ missionKind, outcome: "aborted", varEo10Active: true,
      planetLoyalty: -2, summoningRole: "insurgent" }).canTriggerRebellion, false);
  }
  for (const aborted of [true,false]) assert.equal(summon(2, true, "insurgent", aborted).triggersRebellion, false);
});
const activation = { summoningRole: "insurgent", planetControlState: "hegemony_controlled",
  planetLoyalty: -2, sovereignAlreadyActive: false, summonOutcome: "succeeded" } as const;
check(13, "expanded summons and secondary rebellion events", () => {
  for (const planetControlState of ["hegemony_controlled","rebellion_stopped","rebellion","insurgent_controlled"] as const) {
    const result = evaluateSovereignActivationAndPolitics({ ...activation, planetControlState }, expanded);
    assert.equal(result.activationEligible, true);
    assert.equal(result.triggersRebellion, planetControlState === "hegemony_controlled" || planetControlState === "rebellion_stopped");
  }
  const stopped = evaluateSovereignActivationAndPolitics({ ...activation, summoningRole: "hegemony", planetControlState: "rebellion" }, expanded);
  assert.equal(stopped.resultingControlState, "rebellion_stopped");
  assert.equal(stopped.triggersF2StopRebellionDomino, true);
});
check(14, "summoned diplomacy", () => {
  for (const summoningRole of ["insurgent","hegemony"] as const) {
    const result = evaluateSovereignActivationAndPolitics({ ...activation, summoningRole, sovereignAlreadyActive: true }, expanded);
    assert.deepEqual([result.diplomacyModifierForController, result.diplomacyModifierForOpponent], [2,-2]);
  }
});
check(15, "unsummoned local diplomacy only", () => {
  assert.equal(sovereignDiplomacyDrawDelta(sovereign, "insurgent", "e"), 2);
  assert.equal(sovereignDiplomacyDrawDelta(sovereign, "hegemony", "e"), -2);
  assert.equal(sovereignDiplomacyDrawDelta(sovereign, "insurgent", "away"), 0);
  assert.equal(sovereignDiplomacyDrawDelta(summon(1, false).sovereign, "insurgent", "e"), 0);
});
check(16, "automatic assassination detection", () => {
  assert.equal(isSovereignEligibleForPreActivationAssassination(sovereign), true);
  assert.equal(isSovereignEligibleForPreActivationAssassination(summon(2).sovereign), false);
  assert.equal(evaluateSovereignActivationAndPolitics({ ...activation, sovereignAlreadyActive: true }, expanded)
    .alwaysDetectedForAssassination, true);
});
check(17, "orbital odds retain all digits", () => {
  const odds = binomialAtLeastK(11, 5, 1);
  assert.deepEqual([odds.exactNumerator, odds.exactDenominator], ["106213226945862305", "131621703842267136"]);
});
const rescue = { role: "insurgent", planetId: "p", friendlyPrisonerInOrbit: true, passengerCapacity: 2, passengerIds: [],
  hasFriendlyPersonalTransport: true, pilotOwnsTransport: true, pilotNavigation: 2, maneuver: 3, transportOffense: 1,
  transportDamaged: false, orbitalRescueAlreadyUsedOnPlanetThisPhase: false, missionSucceeded: true } as const;
check(18, "bonus only and rescue restrictions", () => {
  const result = resolveOrbitalPrisonerRescue(rescue);
  assert.equal(result.ok, true);
  assert.equal(result.drawMode, "bonus_only");
  assert.equal(result.bonusDraws, 6);
  for (const change of [{ pilotNavigation: 1 }, { pilotOwnsTransport: false }, { transportDamaged: true },
    { orbitalRescueAlreadyUsedOnPlanetThisPhase: true }, { passengerCapacity: 1 }]) {
    assert.equal(resolveOrbitalPrisonerRescue({ ...rescue, ...change }).ok, false);
  }
});
check(19, "rescue mishaps and one free seat", () => {
  for (const role of ["insurgent","hegemony"] as const) {
    const success = resolveOrbitalPrisonerRescue({ ...rescue, role });
    assert.ok(success.ok && success.succeeded);
    assert.deepEqual([1,2,3,4,5,6].map(mishapDie => {
      const r = resolveOrbitalPrisonerRescue({ ...rescue, role, missionSucceeded: false, mishapDie });
      assert.ok(r.ok && !r.succeeded);
      return r.mishap;
    }), ["none","none","none","damaged","destroyed_captured","destroyed_killed"]);
  }
});
const faces = [1,2,3,4,5,6];
check(20, "ordered dice preserve all 36 row identities", () => {
  const rows = Array.from({ length: 36 }, (_, index) => ({
    sections: { urban: { missionLetters: ["A"], eventId: String(index) },
      special: { missionLetters: [] }, wild: { missionLetters: [] } },
  } as const));
  const table = buildOrdered2d6Table(rows.slice(0,30), rows.slice(30).map((row,i) => ({ ...row, rowKey: 61+i })));
  let next = 0;
  for (const colouredDie of faces) for (const whiteDie of faces) {
    const result = resolveOrdered2d6MissionRoll({ missionCode: "A", actionSection: "urban", colouredDie, whiteDie, table }, expanded);
    assert.equal(result.rowKey, 10 * colouredDie + whiteDie);
    assert.deepEqual(result.triggeredEventIds, [String(next++)]);
  }
});
check(21, "two rolls with six hits per table", () => {
  for (const [k,n] of [[1,11n],[2,1n]] as const) {
    const odds = computeOrdered2d6BinomialTailOdds(2,6,k);
    assert.deepEqual([odds.numerator, odds.denominator], [n,36n]);
  }
});
check(22, "expanded event classification", () => {
  for (const [eventTrigger, expected] of [["gain_ally","gain_ally_resolved"],["find_possession","find_possession_resolved"],
    ["no_abort_mission","abort_shield_activated"]] as const) {
    assert.equal(evaluateMissionEventAndAbortShield({ eventTrigger, abortShieldActive: false }, expanded).resolvedOutcome, expected);
  }
});
check(23, "shield persists until structural loss", () => {
  let shield = evaluateMissionEventAndAbortShield({ eventTrigger: "no_abort_mission", abortShieldActive: false }, expanded);
  for (const abortCause of ["random_event","random_event","last_member_lost"] as const) {
    shield = evaluateMissionEventAndAbortShield({ eventTrigger: "abort_mission", abortCause,
      abortShieldActive: shield.abortShieldActive }, expanded);
    assert.equal(shield.missionAborted, abortCause === "last_member_lost");
  }
});

const ctx = { role: "insurgent", loyalty: 0, isCamp: false, groupSize: 1, coupRating: null, maxGroupStat: () => 0 } as const;
const constant = (value: number) => ({ terms: [{ kind: "constant", value }] } as const);
check(24, "negative intermediate", () => {
  assert.equal(evaluateBonusDrawFormulaRaw(constant(-3), ctx), -3);
  assert.equal(evaluateBonusDrawFormula(constant(-3), { ...ctx, extraBonusDraws: 4 }), 1);
});
check(25, "evasion plus offense", () => {
  for (let evasion = 0; evasion <= 12; evasion++) for (let transportOffense = 0; transportOffense <= 6; transportOffense++) {
    assert.equal(evaluateBonusDrawFormula({ terms: [{ kind: "evasion_plus_transport_offense" }] },
      { ...ctx, evasion, transportOffense }), evasion + transportOffense);
  }
});
function bounded(value: number, low: number, high: number) {
  return Math.min(high, Math.max(low, value));
}
check(26, "per-effect saturation", () => {
  for (const sign of [-1,1]) {
    let total = 0;
    assert.deepEqual([8,8,8,-8].map(x => {
      total = bounded(total + sign*x, -16, 16);
      return total;
    }), [8,16,16,8].map(x => x * sign));
  }
});
function draws(base: number, delta: number, ceiling: number, blocked = false) {
  if (blocked) return 0;
  const raw = evaluateBonusDrawFormulaRaw(constant(base), { ...ctx, extraBonusDraws: delta });
  return bounded(raw, 0, Math.min(64, ceiling));
}
check(27, "scenario limit and cancellation", () => {
  assert.equal(draws(63,3,100), 64);
  assert.equal(draws(12,3,14), 14);
  assert.equal(draws(0,5-5,12), 0);
});
function traits(trigger: TriggerTiming, stat: StatKey, orbit = false) {
  const boost = { stat, includeBoostableTraits: true };
  return evaluateOperativeTraits({ ...ctx, trigger, stat, tier: "province",
    ...(orbit ? { locationScope: "orbit_prisoner" as const } : {}),
    participants: [{ id: "a", activeModifiers: [boost, boost, boost], traits: [{
      id: "t", label: "t", trigger, boostable: true, effects: [{ kind: "modify_stat", stat, delta: 2,
        appliesTo: "owner", duration: "passive" }],
    }] }] });
}
check(28, "boostable traits cap at double", () => {
  for (const [trigger, stat] of [["passive","navigation"], ["on_declare_mission","mission_bonus_draws"],
    ["on_search_attempt","hiding"], ["on_character_combat","combat"], ["on_military_combat","military_combat_shift"],
    ["on_detection_check","evasion"]] as const) assert.deepEqual(traits(trigger, stat), { delta: 4, exact: true });
});
check(29, "orbital prisoner suppresses traits", () => {
  assert.deepEqual(traits("on_declare_mission", "mission_bonus_draws", true), { delta: 0, exact: true });
});
check(30, "reshuffle before and within bonus draws", () => {
  // Enumerate the position of a single hit. Ordinary cards go straight to
  // discard, while every reserved bonus card stays out of the reshuffle.
  function mixed(deckSize: number, discardHits: number, bonus: number, required: number) {
    let wins = 0;
    const positions = discardHits ? [-1] : Array.from({ length: deckSize }, (_, i) => i);
    for (const pos of positions) {
      const hits = Number(pos === 0) + Number(pos > 0 && pos <= bonus);
      const discard = discardHits + Number(pos === 0);
      for (let next = 0; next <= discardHits; next++) {
        const redrawn = bonus >= deckSize && next < discard;
        if (hits + Number(redrawn) >= required) wins++;
      }
    }
    return [wins, positions.length * (discardHits + 1)];
  }
  assert.deepEqual(mixed(1,1,1,1), [1,2]);
  assert.deepEqual(mixed(30,0,30,2), [1,30]);
  assert.deepEqual(hypergeometricAtLeastK(2,1,1,1), { numerator: 1, denominator: 2 });
  assert.deepEqual(hypergeometricAtLeastK(30,1,30,2), { numerator: 0, denominator: 1 });
});
check(31, "reserved card applied once", () => {
  assert.deepEqual([draws(2,1,8), draws(2,1,8,true), draws(-2,1,8)], [3,0,0]);
});
check(32, "activation phase partition", () => {
  const groups = {
    movement: "turn_start_heal movement reaction military_combat active_healing interplanetary_movement stationary_interception space_combat hq_transit_init character_movement surface_movement_and_landings enemy_reaction environ_military_combat orbit_reorganization",
    mission: "mission turn_end_heal active_missions", search: "search opposing_search",
    none: "setup interphase game_over setup_purchase_deploy setup_characters_possessions setup_hq_select reinforcements_and_fp end_of_player_turn control_checkpoint_recheck control_checkpoint_cleanup control_checkpoint_victory control_checkpoint_cooldown galactic_event resource_administration strategic_assignment mid_turn_checkpoint end_of_turn_checkpoint",
  };
  for (const [expected, phases] of Object.entries(groups)) {
    for (const phase of phases.split(" ")) assert.equal(activationPhaseOf(phase), expected, phase);
  }
});
function itemFixture(trigger: TriggerTiming, durability: ModeDurability, exhausted = false, disabledThisPhase = false) {
  const modes = ["z","a"].map(id => ({ id, trigger, durability,
    effects: [{ kind: "modify_bonus_draws", target: "mission_group", delta: 2 }] }));
  const campaign = { possessions: { possessions: [{ id: "item", modes }] } };
  const game = { turn: 1, phase: "mission", rng: createRng(4), board: { allocators: { nextEventSeq: 1 },
    operatives: { o: { id: "o", role: "insurgent", lane: "mission_stack", disabledThisPhase } },
    possessions: { item: { zone: "owned", ownerOperativeId: "o", usedThisPhaseCount: exhausted ? { z: 1 } : {} } },
  } } as unknown as GameState;
  const check = { trigger, evalContext: { ruleContext: { campaign } } } as unknown as Parameters<typeof canActivatePossessionMode>[3];
  return { game, check, modes };
}
check(33, "single use and breakdown retain effects", () => {
  for (const durability of [{ kind: "single_use", returnToDeck: false }, { kind: "breakdown", failOn: [6],
    rollCadence: "per_use", effectStillApplies: true, returnToDeck: false }] as const) {
    const f = itemFixture("on_declare_mission", durability);
    const result = activatePossessionMode(f.game, "item", "z", f.check);
    assert.deepEqual(result.sideEffects, [{ kind: "bonus_draws_delta", groupId: null, delta: 2 }]);
    if (durability.kind === "single_use") assert.equal(result.state.board?.possessions["item"]?.zone, "removed");
    else assert.deepEqual([result.breakdownRoll, result.brokeDown], [6,true]);
  }
});
const repair = { isStartOfMissionPhase: true, itemId: "item", damaged: true, nonRepairable: false,
  itemAlreadyAttemptedThisPhase: false, repairerId: "o", repairerAttemptsThisPhase: 0, repairerNavigation: 2,
  repairerIntelligence: 4, repairerIsElite: false, itemKind: "possession", die: 3 } as const;
check(34, "inoperative until successful repair", () => {
  const f = itemFixture("on_declare_mission", { kind: "permanent" });
  const usable = (inoperative: boolean) => !inoperative && canActivatePossessionMode(f.game, "item", "z", f.check).ok;
  for (const die of [4,5]) {
    const result = resolvePossessionRepair({ ...repair, die });
    assert.ok(result.ok);
    assert.equal(usable(!result.repaired), die === 4);
  }
});
check(35, "repair skills and attempt ledger", () => {
  for (const itemKind of ["transport","possession"] as const) {
    const result = resolvePossessionRepair({ ...repair, itemKind });
    assert.ok(result.ok);
    assert.deepEqual([result.checkStat,result.repaired], itemKind === "transport" ? ["navigation",false] : ["intelligence",true]);
  }
  assert.equal(resolvePossessionRepair({ ...repair, itemAlreadyAttemptedThisPhase: true }).ok, false);
  assert.equal(resolvePossessionRepair({ ...repair, repairerAttemptsThisPhase: 1 }).ok, false);
});
check(36, "repair preview counts winning faces", () => {
  for (const repairerIntelligence of [0,...faces]) for (const traitBonus of [-1,0,1]) {
    const result = previewRepairCheck({ ...repair, repairerIntelligence, traitBonus });
    assert.equal(result.kind, "exact");
    const { numerator, denominator } = result.value.successProbability;
    assert.equal(6*numerator, denominator * faces.filter(d => d <= repairerIntelligence + traitBonus).length);
  }
});
const spawn: EffectiveUnitTemplate = { id: "u", name: "u", category: "insurgent_garrison", role: "insurgent",
  availableTiers: ["province"], recruitmentSources: ["local_rebellion"], environCombat: 1, spaceCombat: 0,
  unitClass: "garrison", forcePointCost: 1, mobile: false, hiddenStrength: false };
check(37, "subversion terrain and letter matrix", () => {
  for (const terrain of ["air","fire","liquid","urban","wild","subterranean"] as const) {
    for (const [category, unitClass] of [["insurgent_garrison","garrison"],["insurgent_mobile","detachment"]] as const) {
      const correct = { ...spawn, category, unitClass, environAffinity: terrain };
      const templates = [{ ...correct, id: "v", unitClass: "space" }, { ...correct, id: "w", unitClass: "elite" }, correct] as const;
      assert.equal(selectSubversionSpawnTemplate(templates, "insurgent", category, terrain, { u:1,v:1,w:1 })?.id, "u");
      assert.equal(selectSubversionSpawnTemplate(templates, "insurgent", category, terrain, { u:0,v:1,w:1 }), undefined);
    }
  }
});
check(38, "specialists and elites excluded", () => {
  for (const unitClass of ["specialist_ambush","elite"] as const) {
    assert.equal(selectSubversionSpawnTemplate([{ ...spawn, unitClass }], "insurgent", "insurgent_garrison", "urban", { u:1 }), undefined);
  }
});
check(39, "galactic missions rejected", () => {
  for (const code of ["H","Q"]) {
    const game = { board: { environs: { e: { planetId: "p", missionPhaseFlags: { extraBonusDraws: 0 } } },
      planets: {}, missionGroups: {} } } as unknown as GameState;
    const campaign = { galaxy: { systems: [{ planets: [{ environs: [{ id: "e", size: 2 }] }] }] },
      missions: [{ code, role: "insurgent", availableTiers: ["galactic"], assignPrerequisites: [], bonusDrawFormula: constant(0) }] };
    const result = buildMissionProfile(game, { missionCode: code, environId: "e" },
      { campaign, ruleset: { config: { tier: "province" } } } as unknown as RuleContext);
    assert.ok(result.reasons.includes('Mission "' + code + '" is out of tier.'));
  }
});

check(40, "single cleanup pass by creation ordinal", () => {
  const pending = [{ id: "g10", ordinal: 10 }, { id: "g9", ordinal: 9 }, { id: "g8", ordinal: 8 }];
  const visited = [];
  while (pending.length) {
    const earliest = Math.min(...pending.map(g => g.ordinal));
    visited.push(pending.splice(pending.findIndex(g => g.ordinal === earliest), 1)[0]!.id);
  }
  assert.deepEqual(visited, ["g8","g9","g10"]);
});
function militarySearch(ordinary: number[], specialists: number) {
  const templates = [...ordinary.map(environCombat => ({ environCombat, unitClass: "ground" })),
    ...Array.from({ length: specialists }, () => ({ environCombat: 1, unitClass: "specialist_ambush" }))]
    .map((t,i) => ({ ...t, id: "u" + i }));
  const units = Object.fromEntries(templates.map(t => [t.id, { id: t.id, templateId: t.id,
    status: "on_map", role: "hegemony", environId: "e" }]));
  const game = { board: { units, operatives: {}, possessions: {} } } as unknown as GameState;
  const context = { campaign: { units: templates, galaxy: { systems: [{ planets: [{ environs: [{ id: "e", size: 6 }] }] }] } },
    ruleset: { config: { ...defaults, tier: "province" } } } as unknown as RuleContext;
  return buildSearchProfile(game, { searchType: "military", searchingRole: "hegemony", environId: "e" }, context).searchValue;
}
check(41, "specialists ignored in mixed formation", () => {
  assert.equal(militarySearch([3],1), 3);
});
check(42, "standalone specialist strength", () => {
  for (const count of [1,3,4]) assert.equal(militarySearch([],count), count);
});
check(43, "wipeout contexts", () => {
  for (const context of ["military_search","character_search","random_event_squad","hq_sweep"] as const) {
    const result = evaluateSpecialistAmbushTrigger({ context, searchSucceeded: true, foundOpposingOperatives: true,
      hasSpecialistAmbushInEnviron: true });
    assert.equal(result.triggersMutualWipeout, context.endsWith("_search"));
  }
});
check(44, "terrain and unconditional hiding", () => {
  for (const environType of ["wild","fire","urban"] as const) {
    const match = evaluateObservedCondition({ kind: "environ_type_in", types: ["wild","fire"] }, { ...ctx, environType });
    assert.equal(4 + (match === true ? 2 : 0), environType === "urban" ? 4 : 6);
  }
});
check(45, "interior search extremum", () => {
  const thresholds = [1,3,5].map(strength => {
    const cell = lookupSearchCell(strength, 6, { search: { "6-7:1": 2, "6-7:2-3": 6, "6-7:4-6": 3 } });
    assert.equal(cell.kind, "roll");
    return cell.threshold;
  });
  assert.deepEqual([Math.min(...thresholds),Math.max(...thresholds)], [2,6]);
});
const classification = { kind: "object", countsAsPassenger: false, countsForHidingPenalty: false, maxPerOperative: null } as const;
function item(id: string, effect: Effect, combatAlreadyApplied = false) {
  const def: PossessionDef = { id, name: id, classificationByProfile: { faq: classification, as_printed: classification },
    modes: [{ id: "m", label: "m", trigger: "passive", durability: { kind: "permanent" }, effects: [effect] }] };
  return { def, combatAlreadyApplied };
}
const plus = { kind: "modify_stat", stat: "combat", delta: 2, appliesTo: "owner", duration: "passive" } as const;
check(46, "passive stat snapshot", () => {
  const items = [item("x",plus)];
  const original = structuredClone(items);
  assert.equal(combatItemModifiers(items, "defender", "firefight").combatBonus, 2);
  assert.deepEqual(items, original);
});
function chooseMode(trigger: TriggerTiming, exhausted: boolean, requested?: string) {
  const f = itemFixture(trigger, { kind: "permanent", usesPerPhase: 1 }, exhausted);
  return f.modes.find(m => (!requested || m.id === requested) && canActivatePossessionMode(f.game, "item", m.id, f.check).ok)?.id;
}
check(47, "first available declaration", () => {
  assert.equal(chooseMode("on_declare_mission",false), "z");
  assert.equal(chooseMode("on_declare_mission",true), "a");
});
check(48, "combat mode selection", () => {
  assert.equal(chooseMode("on_character_combat",false,"a"), "a");
  assert.equal(chooseMode("on_character_combat",false), "z");
  assert.equal(chooseMode("on_character_combat",true,"z"), undefined);
});
check(49, "shield before firefight", () => {
  const result = applyShieldAndMode(3,2,"firefight");
  assert.deepEqual([result.afterShield,result.finalWounds], [1,2]);
});
check(50, "owner eligibility and repeat rounds", () => {
  for (const disabled of [false,true]) {
    const f = itemFixture("on_character_combat", { kind: "permanent" }, false, disabled);
    assert.equal(canActivatePossessionMode(f.game,"item","z",f.check).ok, !disabled);
  }
  assert.equal(combatItemModifiers([item("a",plus,true)], "attacker","firefight").combatBonus, 0);
});

function combatFixture(endurance: number, breakOff = "normal") {
  const operatives = ["a","b"].map(id => ({ id, role: id === "a" ? "hegemony" : "insurgent",
    wounds: 0, statModifiers: [], lane: "mission_stack", disabledThisPhase: false }));
  const view = { viewerRole: "insurgent", planets: [{ environs: [{ id: "e", operatives }] }] } as unknown as Parameters<typeof previewOperativeCombatRound>[0];
  const catalog = { ruleset: { ...defaults, tier: "province" }, systems: [],
    creatures: [{ id: "c", combat: 2, attackStat: "combat", breakOff }],
    characters: [{ id: "a", combat: 12, endurance: 10 }, { id: "b", combat: 1, endurance }] } as unknown as Parameters<typeof previewOperativeCombatRound>[1];
  return { view, catalog };
}
function combatOdds(endurance: number, breakOffAttempt: "none" | "all") {
  const { view, catalog } = combatFixture(endurance);
  const draft = { environId: "e", source: "operatives", mode: "hand_to_hand", objective: "capture",
    attackerIds: ["a"], activeDefenderIds: ["b"], breakOffAttempt } as const;
  const result = previewOperativeCombatRound(view, catalog, draft);
  assert.equal(result.kind, "exact");
  return result.value;
}

// Enumerate independent attacker and defender faces. The table is exercised at each
// coordinate; expected totals below are fixed and never derived from its contents.
function capturePairs(column: number, endurance: number) {
  let marks = 0, captures = 0;
  for (const a of faces) for (const b of faces) {
    const attack = lookupOperativeCrt(column,a);
    const reply = lookupOperativeCrt(column,b);
    if (attack.rightCapture || reply.leftCapture) {
      marks++;
      if (attack.rightWounds < endurance) captures++;
    }
  }
  return { marks, captures };
}
check(51, "two-die capture marks", () => {
  assert.equal(operativeDiffBaseColumn(11)-2, 7);
  assert.equal(capturePairs(7,10).marks, 20);
  const result = combatOdds(10,"none");
  assert.ok("captureMarkProbability" in result, "Missing captureMarkProbability");
  assert.deepEqual(result.captureMarkProbability, { numerator: 5, denominator: 9 });
});
check(52, "realized capture requires survival", () => {
  assert.equal(capturePairs(7,1).captures, 0);
  assert.equal(capturePairs(7,10).captures, 20);
  assert.deepEqual([1,10].map(hp => combatOdds(hp,"none").captureProbability),
    [{ numerator: 0, denominator: 1 }, { numerator: 5, denominator: 9 }]);
});
check(53, "break-off before capture", () => {
  const threshold = lookupBreakOffThresholdsBrowser(7).active;
  const outcomes = faces.reduce((total,die) => total + (die <= threshold ? 0 : capturePairs(8,10).captures), 0);
  assert.equal(outcomes, 84); // 7/18 of 216
  assert.deepEqual(combatOdds(10,"all").captureProbability, { numerator: 7, denominator: 18 });
  assert.equal(capturePairs(7,10).captures, 20);
});
check(54, "break-off preview eligibility", () => {
  function preview(rule: "never" | "not_first_round", round?: number) {
    const { view, catalog } = combatFixture(10,rule);
    const result = previewBreakOff(view,catalog,{ attempt: "all", environId: "e", source: "creature", creatureId: "c",
      activeDefenderIds: ["b"], ...(round === undefined ? {} : { round }) });
    return result.kind === "unknown" ? result.reason : result.kind;
  }
  assert.equal(preview("never",2), "not_applicable");
  assert.equal(preview("not_first_round",1), "not_applicable");
  assert.equal(preview("not_first_round"), "incomplete_draft");
  assert.equal(preview("not_first_round",2), "exact");
});
check(55, "creature independent outcome spaces", () => {
  const counts = [];
  for (const attacks of [1,2]) for (const reply of [false,true]) for (const self of [false,true]) {
    let outcomes = [""];
    for (let i = 0; i < attacks + Number(reply) + Number(self); i++) {
      outcomes = outcomes.flatMap(prefix => faces.map(face => prefix + face));
    }
    counts.push(new Set(outcomes).size);
  }
  assert.deepEqual(counts, [6,36,36,216,36,216,216,1296]);
});
const max = Number.MAX_SAFE_INTEGER;
check(56, "exact resident rounding at the safe-integer limit", () => {
  const product = BigInt(max) * 3n;
  assert.equal(product / 5n, 5404319552844594n);
  assert.equal((product + 4n) / 5n, 5404319552844595n);
  assert.notEqual(Math.ceil(max * 3 / 5), 5404319552844595);
});
check(57, "signed growth and wound adjustments", () => {
  const creature = { id: "c", name: "c", attackStat: "combat", combatMode: "hand_to_hand", breakOff: "normal",
    combat: 3, endurance: 8, growth: { fromRound: 2, everyRounds: 1, strength: -2, endurance: 0 },
    woundsReduceStrength: true } as const;
  for (const [round, strengthDeltaPerWound, expected] of [[1,-2,1],[2,2,3],[3,-1,0]] as const) {
    const result = computeCreatureEffectiveStats({ ...creature, strengthDeltaPerWound }, round, 1, [],
      { board: {} } as GameState, {} as RuleContext);
    assert.equal(result.combat, expected);
  }
});
check(58, "group maxima include authored stat effects", () => {
  for (const key of ["combat","endurance","intelligence","leadership","diplomacy","navigation","hiding","search",
    "evasion","mission_bonus_draws","military_combat_shift","character_combat_shift","wound_reduction"] as const) {
    assert.equal(Math.max(3, 1 + traits("passive",key).delta), 5, key);
  }
});
check(59, "active operatives before sovereigns", () => {
  const roster = [{ id: "s", sovereign: true }, { id: "z", sovereign: false }, { id: "a", sovereign: false, disabled: true }];
  const active = roster.filter(x => !x.disabled).sort((a,b) => Number(a.sovereign)-Number(b.sovereign));
  assert.deepEqual(active.map(x => x.id), ["z","s"]);
});
check(60, "last resident scale in manifest order", () => {
  const scales = ["z","a"].map((id,i) => item(id, { kind: "scale_stat", target: "hostile_residents_combat",
    numerator: i+1, denominator: 3, rounding: "up" }));
  for (const ids of [["z","a"],["a","z"]]) {
    const result = combatItemModifiers(scales.filter(x => ids.includes(x.def.id)), "defender","firefight");
    assert.deepEqual([result.residentsScaleNumerator,result.residentsScaleDenominator], [2,3]);
  }
});
check(61, "exact strength cancellation", () => {
  const difference = [max,2].reduce((sum,x) => sum+BigInt(x),0n) - BigInt(max);
  assert.equal(difference, 2n);
  assert.equal(operativeDiffBaseColumn(Number(difference)), 6);
});
check(62, "wounded sovereign contributes zero", () => {
  const strength = (base: number, wounds: number) =>
    getEffectiveOperativeStat({ wounds, activeModifiers: [] }, base, "combat");
  assert.equal(operativeDiffBaseColumn(strength(1,3)), 4);
  assert.equal(operativeDiffBaseColumn(strength(1,0)), 5);
});
const weak = { unitId: "u", environCombat: 1, spaceCombat: 0, creationOrdinal: 1 };
const strong = { unitId: "v", environCombat: 5, spaceCombat: 4, creationOrdinal: 2 };
check(63, "generator ranking and surviving opponent", () => {
  for (const [e,s,combat,endurance] of [[1,0,4,4],[2,1,5,4],[3,2,6,6],[1,2,6,6],[4,3,7,6],
    [2,3,7,6],[3,4,8,8],[4,4,10,8],[4,5,10,10],[5,4,12,8]] as const) {
    assert.deepEqual(lookupUnitSquadProfile(e,s), { combat,endurance });
  }
  for (const candidates of [[weak,strong],[strong,weak],[weak]]) {
    const r = resolveUnitDependentSquadProfile({ source: "post_elimination", candidates }, expanded);
    assert.equal(r.selectedUnitId, candidates.length === 1 ? "u" : "v");
  }
});
check(64, "cargo and ambush cannot generate squads", () => {
  const candidates = [{ ...strong, unitClass: "specialist_ambush" }, { ...strong, unitId: "w", status: "loaded_cargo" }];
  assert.equal(resolveUnitDependentSquadProfile({ source: "search", candidates }, expanded).skipped, true);
  assert.deepEqual(resolveUnitDependentSquadProfile({ source: "search", candidates: [...candidates,weak] }, expanded).eligibleGeneratorIds, ["u"]);
});
const pool = { role: "insurgent", totalEliminated: 1, retiredSubstituteCount: 0,
  caps: { maxTotalOperatives: 2, maxConcurrentSubstitutes: 1 } } as const;
check(65, "transit counts toward living cap", () => {
  for (const lane of ["in_transit","on_map","reserve","eliminated"]) {
    assert.equal(canRecruitSubstitute({ ...pool, operatives: [{ role: "insurgent", lane: "on_map" },
      { role: "insurgent",lane }] }), lane === "eliminated");
  }
});
check(66, "retired substitute consumes elimination credit", () => {
  for (const retiredSubstituteCount of [0,1]) {
    assert.equal(canRecruitSubstitute({ ...pool, operatives: [], retiredSubstituteCount }), retiredSubstituteCount === 0);
  }
});
check(67, "unique encounter fallback", () => {
  const sentry = { kind: "sentry", sentryProfileId: "s" } as const;
  for (const [eligible, defeated, fallback, expected] of [[true,false,true,"c"],[true,true,true,"s"],
    [true,true,false,null],[false,false,true,null]] as const) {
    const id = eligible ? resolveUniqueCreatureEncounter({ creatureId: "c", oncePerGame: true,
      defeatedUniqueCreatureIds: defeated ? ["c"] : [], declaredFallback: fallback ? sentry : { kind: "no_encounter" } }).activeEntityId : null;
    assert.equal(id, expected);
  }
});
check(68, "camp sweep from first insurgent mission phase", () => {
  for (const gameTurn of [1,2,5]) for (const turnSlot of [1,2] as const) {
    const next = advanceProvinceClock({ ...createInitialProvinceClock(), gameTurn, turnSlot,
      activeRole: roleForTurnSlot(turnSlot), phase: "opposing_search", strategicStage: "player_turn" },
      { hqMode: "disabled", allowStationaryOrbitalInterception: false });
    assert.equal(next.phase === "active_missions" && next.activeRole === "insurgent", turnSlot === 1);
  }
});
check(69, "healing excludes assigned captive", () => {
  const prisoner = { role: "insurgent", lane: "prisoner", wounds: 2 };
  const game = { board: { allocators: { nextEventSeq: 1 }, operatives: {
    a: { ...prisoner, id: "a", actedThisTurn: true }, b: { ...prisoner, id: "b", actedThisTurn: false },
  } } } as unknown as GameState;
  const result = applyEndOfTurnNaturalHealing(game, "insurgent");
  assert.deepEqual(result.healedIds, ["b"]);
  assert.equal(result.state.board?.operatives["a"]?.wounds, 2);
  assert.equal(result.state.board?.operatives["b"]?.wounds, 0);
});

// W3. Keep the production frame inputs separate from the W0 arithmetic vectors.
import type { CampaignPack, ScenarioDef, CreatureDef } from "../../../engine/core/campaign.js";
import type { MissionGroupState, OperativeState, PossessionState } from "../../../engine/core/state.js";
import type { MilitaryCombatFrame, OperativeCombatFrame, SearchFrame, MissionCardFrame, BonusDrawBatchFrame, MissionGroupResolutionFrame } from "../../../engine/core/frames.js";
import { LocalGameHost } from "../../../engine/core/host.js";
import { projectEnvironMissionGroups } from "../../../engine/core/projection/missions.js";
import { createRngForTier, rollDieRouted } from "../../../engine/core/rng-adapter.js";
import { militaryCombatFrameHandler } from "../../../engine/rules/military/military-combat.js";
import { starSystemPhaseDriver, applyNaturalHealing } from "../../../engine/rules/phases.js";
import { createWs3aTestHarness } from "../../rules/politics/test-fixture.js";
import { projectPrompts } from "../../../engine/core/projection/prompts.js";
import { handleProvinceDominoCascadeFrame } from "../../../engine/rules/province/domino.js";
import { createIntentKernel, listEligibleViewerItems } from "../../../engine/rules/legal/index.js";
import { createSyntheticPublicCatalog, DECISION_FIXTURES } from "../../fixtures/observed/index.js";
import type { PublicCatalog, ObservedState, DecisionKind, VisiblePrompt } from "../../../engine/core/client.js";
import { rollPerCombatBreakdowns } from "../../../engine/rules/possessions/activation.js";
import type { MissionCleanupFrame, MissionEnvironFrame } from "../../../engine/core/frames.js";
import type { HandlerServices } from "../../../engine/rules/contracts.js";
import { accumulateGroupBonusDrawDelta, dispatchProvinceAbort, eligibleSubstitutes, resolveEligibleDeclaredMissionMode } from "../../../engine/rules/effects/helpers.js";
import { executeEffects } from "../../../engine/rules/effects/interpreter.js";
import { handleMissionEnvironFrame, handleBonusDrawBatchFrame, handleMissionCleanupFrame, handleMissionCardFrame, handleMissionGroupResolutionFrame } from "../../../engine/rules/missions/handlers.js";
import { getTotalDrawsAny } from "../../../engine/core/rng-adapter.js";
import { loadCampaignPackFromDir } from "../../../engine/loader/node.js";
import { compileRuleset } from "../../../engine/rules/compile.js";
import { createProvinceInitialState } from "../../../engine/rules/province/session.js";
import type { ProvinceBoard } from "../../../engine/rules/province/types.js";
import { handleProvinceRepairWindowFrame, handleProvinceSovereignGrantFrame, eligibleProvinceSovereign, finalizeSummonSovereignOutcome, canAssassinateProvinceSovereign } from "../../../engine/rules/province/sovereigns-and-repair.js";
import { buildOperativeCombatProfile, computeEffectiveCreatureCombatBigInt, handleOperativeCombatFrame, markParticipantActed, normalizeProvinceActiveDefenders, resolveCombatParticipant, resolveCreatureMaxGroupStat, resolveProvinceCreatureEncounter, scaleResidentCombatBigInt, selectPostCasualtyOperativeCombatDecision, validateAndResolveCombatItemModes } from "../../../engine/rules/operatives/combat.js";
import { applyStartOfTurnActiveHealing, isEligibleForActiveHealing } from "../../../engine/rules/operatives/healing.js";
import { computeMilitarySearchUnitStrength, handleSearchFrame, resolveEligibleDeclaredSearchMode } from "../../../engine/rules/operatives/search.js";
import { checkStateInvariants } from "../../../engine/core/invariants.js";
import { previewMissionSummary } from "../../../engine/rules/queries/index.js";
import { planOrbitalArrival } from "../../../engine/core/arrival.js";
import { handleProvinceSpaceCombatFrame } from "../../../engine/rules/province/space-combat.js";
import { handleProvinceTransitInterruptFrame as crossing, type ProvinceRakingFrame } from "../../../engine/rules/province/orbital-detection.js";
import { handleProvinceInterplanetaryMoveFrame as move, handleProvinceOffmapEntryFrame } from "../../../engine/rules/province/hyperjump.js";
import { handleProvinceLandingBlockadeFrame } from "../../../engine/rules/province/landings.js";
import { reactionFrameHandler } from "../../../engine/rules/movement/reaction.js";
import { movementFrameHandler } from "../../../engine/rules/movement/movement.js";
import { stabilizationFrameHandler } from "../../../engine/rules/politics/stabilization.js";
import { provincePhaseDriver } from "../../../engine/rules/province/phase-driver.js";

const loaded = loadCampaignPackFromDir("examples/minimal-sandbox");

assert.ok(loaded.ok);

const base = loaded.value;

function court(options: { expanded?: boolean; propagation?: boolean; substitution?: boolean; drift?: boolean;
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
      provinceId: "region", combat: 3, endurance: 5, spaceLeadership: 1, ...(options.home && { homePopulationId: options.home }),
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

const enter = { kind: "enter" } as const;

const cleanup: MissionCleanupFrame = { kind: "mission_cleanup", frameId: "cleanup", environId: "e",
  deferredCompletionGroupIds: [], outstandingFailureRollGroupIds: [], cardsRestored: false, finalReshuffleDone: false };

const choice: Effect = { kind: "choose_one", chooser: "phasing", onNoneFeasible: "skip",
  options: [{ id: "one", effects: [] }, { id: "two", effects: [] }] };

function fixture(codes = ["E"], dice = false, expanded = true, role: Role = "insurgent") {

  const section = { letters: ["J"], event: { id: "no_abort_mission", tags: ["no_abort_mission"],
    targetScope: "random_mission_group", effects: [] } };
  const row = { urban: section, special: section, wild: section };
  const missions = codes.map(code => ({ id: "mission_" + code, code, role, minLetters: 1, maxLetters: 2,
    locationScope: code === "J" ? "orbit_prisoner" : "environ", assignPrerequisites: [], availableTiers: ["province"],
    bonusDrawFormula: { terms: [{ kind: "constant", value: Number(code === "J") }] },
    onAbortEffects: [choice], onFailureEffects: [choice], outcomesByLetterCount: {} }));
  const mode = { id: "mode", trigger: "passive", durability: { kind: "permanent", usesPerPhase: 1 },
    effects: [{ kind: "modify_bonus_draws", delta: -1, target: "mission_group" }] };
  const campaign = { missions, units: [], events: Array.from({ length: 30 }, (_, i) => ({ ...row, id: "card_" + i })),
    expandedDiceRows: Array.from({ length: 6 }, () => row),
    possessions: { possessions: [{ id: "item", modes: [mode] }], transports: [{ id: "ship", maneuver: 2, passengers: 3 }] },
    substituteTemplates: [{ id: "replacement", role }], characters: [{ id: "op", endurance: 5, intelligence: 2, navigation: 2, role }],
    sovereigns: [{ homeEnvironId: "e", sovereignConfig: { alignmentEligibility: ["insurgent", "hegemony"] } }],
    galaxy: { systems: [{ planets: [{ id: "p", environs: [{ id: "e", size: 1, actionSection: "urban" }] }] }] } };
  const services = { context: { campaign, ruleset: { config: { ...defaults, tier: "province",
    variantFlags: { ...defaults.variantFlags, permanentOperativeEliminationWithCappedSubs: true,
      diceBasedMissionResolution: dice, expandedMissionEventsAndAbortShield: expanded } } } } } as unknown as HandlerServices;
  const orbit = codes[0] === "J";
  const groups = codes.map((code, i) => ({ id: "grp_" + (9 - i), missionCode: code, role, environId: "e",
    targetOperativeId: null, searchedThisPhase: false, creationOrdinal: i + 1, memberIds: ["op"], declaredPossessionIds: [], completed: false, aborted: false,
    accumulatedLetters: Number(code === "E"), banked: false, isCamp: false,
    ...(orbit && { location: { kind: "orbit", planetId: "p" }, missionDefId: "mission_J" }) }));
  const state = { turn: 1, phase: "mission", activeTurnRole: role, rng: createRngForTier("province", 12), board: {
    province: { sovereigns: {} }, itemRespondOptOutsByRole: { insurgent: [], hegemony: [] }, units: {}, allocators: { nextEventSeq: 1, nextFrameSeq: 1, nextPromptSeq: 1, nextEntitySeq: 1 },
    missionGroups: Object.fromEntries([...groups].reverse().map(g => [g.id, g])),
    planets: { p: { id: "p", pdbLevel: 0, popularSurgeEnvironId: null, coupMarker: false, loyalty: 0, environIds: ["e"], controlState: "hegemony_controlled", pdbStatus: "up" } },
    environs: { e: { id: "e", planetId: "p", missionPhaseFlags: { blockBonusDraws: false, extraBonusDraws: 0 } } },
    possessions: { item: { id: "item", confiscatedByRole: null, declaredInContext: null, zone: "owned", ownerOperativeId: "op", usedThisPhaseCount: {} } },
    transports: { ship: { id: "ship", environId: null, damaged: false, role, zone: "in_orbit", planetId: "p", ownerOperativeId: "op" } },
    operatives: { op: { id: "op", role, guardedById: null, transportId: null, wounds: 0, disabledThisPhase: false, lane: "mission_stack", activeModifiers: [], environId: orbit ? null : "e",
      ...(orbit && { planetId: "p", transportId: "ship" }) },
      captive: { id: "captive", guardedById: null, transportId: null, activeModifiers: [], wounds: 0, lane: "prisoner", role, environId: null, planetId: "p" },
      lost: { id: "lost", wounds: 0, environId: null, transportId: null, guardedById: null, activeModifiers: [], role, lane: "eliminated" } },
  } } as unknown as GameState;
  for (const group of groups.slice(1)) {
    const id = "op_" + group.creationOrdinal;
    group.memberIds = [id];
    Object.assign(state.board!.operatives, { [id]: { ...state.board!.operatives["op"], id } });
    campaign.characters.push({ ...campaign.characters[0]!, id });
  }
  const frame: MissionEnvironFrame = { kind: "mission_environ", frameId: "parent", environId: "e", phasingRole: role,
    remainingGroupIds: groups.map(g => g.id), drawCount: 0, drawLimit: 0, stopReason: "completed_limit",
    bonusEligible: true, seenEventIds: [], resolvedConflictGroups: [],
    ...(orbit && { location: { kind: "orbit", planetId: "p" }, missionDefId: "mission_J" }) };
  const ctx = { ruleContext: services.context, actorRole: role, environId: "e", groupId: "grp_9" };
  return { state, services, frame, ctx, mode, campaign, group: state.board!.missionGroups["grp_9"]! };
}

const order = (groupIds: readonly string[]) => ({ kind: "action", role: "insurgent",
  action: { kind: "missions.bonusOrder", payload: { groupIds } } } as const);

function deck(state: GameState, count = 30): GameState {
  return { ...state, actionDeck: { drawPile: Array.from({ length: count }, (_, i) => "card_" + i),
    discardPile: [], resolving: [], reservedBonusBatches: {} } };
}

function reload(state: GameState, ...frameStack: NonNullable<GameState["frameStack"]>): GameState {
  const sample = court().state;
  const source = { ...sample, ...state, phase: state.phase === "mission" ? "active_missions" as const : state.phase,
    board: { ...sample.board, ...state.board!, province: { ...sample.board.province, ...state.board!.province },
      allocators: { ...sample.board.allocators, ...state.board!.allocators } }, frameStack };
  const host = new LocalGameHost(source);
  const inv = checkStateInvariants(source);
  assert.ok(inv.ok, JSON.stringify(inv));
  const save = host.exportScv3Save({ slotId: "missions", generation: 1, publicationId: "mission_resume_01" });
  const restored = new LocalGameHost(source);
  restored.importScv3Save(save);
  assert.equal(restored.getStateHash(), host.getStateHash());
  return restored.getStateSnapshot();
}

function legalRescue(role: Role) {
  const kernel = createIntentKernel();
  const baseCatalog = createSyntheticPublicCatalog();
  const system = baseCatalog.systems[0]!, planet = system.planets[0]!, env = planet.environs[0]!;
  const environId = env.id, planetId = planet.id;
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
  const catalog = { ...baseCatalog, ruleset: { ...baseCatalog.ruleset, tier: "province", hqMode: "relocatable_extension",
    corrections: { ...baseCatalog.ruleset.corrections, driftAllowsMaintenanceActions: true, enforceSingleOrbitalRescuePerOrbit: true } },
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
  function legal(kind: DecisionKind, context: Data, payload: Data, expected = true, raw: object = view, rules = catalog) {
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
  const kind = "province.orbitalRescue", ctx = { planetId };
  const payload = { planetId, transportId: "craft", pilotId: "pilot", passengerIds: [] };
  const assign = { assignments: [{ missionCode: "J", location: { kind: "orbit", planetId }, memberIds: ["pilot"] }] };
  legal(kind, ctx, pass, true, orbital);
  legal(kind, ctx, payload, true, orbital);
  legal("missions.assign", ctx, assign, true, orbital);
  for (const patch of [{ orbitalRescueUsedThisPhase: true }, { operatives: [pilot] },
    { transports: [{ ...orbit.transports[0], ownerOperativeId: "other" }] }]) {
    const changed = { ...orbital, province: { orbits: { [planetId]: { ...orbit, ...patch } } } };
    legal(kind, ctx, payload, false, changed);
    legal("missions.assign", ctx, assign, false, changed);
  }
  legal(kind, ctx, payload, false, orbital, { ...catalog, characters: catalog.characters.map(c => ({ ...c, navigation: 1 })) });

}

const stress = loadCampaignPackFromDir("examples/galactic-stress-sandbox");

assert.ok(stress.ok);

const STD_CLASS = {
  faq: { kind: "object" as const, countsAsPassenger: false, countsForHidingPenalty: false, maxPerOperative: null },
  as_printed: { kind: "object" as const, countsAsPassenger: false, countsForHidingPenalty: false, maxPerOperative: null },
};

function makeFixture(opts: { driftAllowsMaintenanceActions?: boolean } = {}) {
  const mode = (id: string, effects: readonly Effect[], durability: ModeDurability = { kind: "permanent" },
    trigger: TriggerTiming = "on_character_combat") => ({ id, label: id, effects, durability, trigger });
  const gear = (id: string, ...modes: PossessionDef["modes"]): PossessionDef =>
    ({ id, name: id, classificationByProfile: STD_CLASS, modes });
  const screen = (delta: number): Effect => ({ kind: "modify_stat", stat: "wound_reduction", delta,
    duration: delta === 2 ? "combat_round" : "combat", appliesTo: "owner" });
  const possessions = [
    gear("pos_dual_mode", mode("mode_a_shield", [screen(1)]),
      mode("mode_b_overcharge", [{ ...plus, delta: 3, duration: "combat" }], { ...breakdown, rollCadence: "per_combat" })),
    gear("pos_flash_charge", mode("mode_flash_charge_screen", [screen(2),
      { ...plus, stat: "endurance", delta: 1, duration: "combat_round" }], { kind: "single_use", returnToDeck: true })),
    gear("pos_mental_ward", mode("mode_mental_ward", [{ kind: "override_rule_flag", flag: "immune_to_mental_creatures" }],
      { kind: "single_use", returnToDeck: false })),
    ...["a","b"].map((suffix, i) => gear("pos_scale_" + suffix, mode("scale_" + suffix, [
      { kind: "scale_stat", target: "hostile_residents_combat", numerator: 1, denominator: i + 2, rounding: "down" }]))),
    gear("pos_kestrel_hound", { ...mode("track", [{ ...plus, stat: "search", delta: 1, duration: "phase" }],
      { kind: "permanent" }, "on_search_attempt"), when: { kind: "environ_type_in", types: ["wild","fire"] } }),
    gear("pos_orbital_relay_slate", mode("mode_relay_scan", [{ kind: "reveal_enemy_military", scope: "environ", duration: "turn" }],
      { ...breakdown }, "on_search_attempt")),
  ];
  const beast: CreatureDef = { id: "cr_unique_beast", name: "Beast", attackStat: "combat", combat: 4, endurance: 4,
    combatMode: "hand_to_hand", breakOff: "normal", oncePerGame: true };
  const creatures: CreatureDef[] = [beast, { ...beast, id: "cr_security_drones", oncePerGame: false, combat: 3 },
    { ...beast, id: "cr_mental_wraith", oncePerGame: false, attackStat: "intelligence", combat: 5 },
    { ...beast, id: "cr_omen_swarm", oncePerGame: false, combat: 0, combatMode: "non_combat", onEncounter: [deltaEffect(1)] }];
  const soldier = { role: "hegemony", mobile: true, id: "unit_ord", unitClass: "ground", environCombat: 3, spaceCombat: 2 };
  const campaign = { ...base, galaxy: { systems: [{ id: "sys_alpha", planets: [{ id: "pln_01", environs: [
    { id: "env_urban", environType: "urban", actionSection: "urban", size: 2 }] }] }], creatures,
    speciesProfiles: [{ id: "sp_01", combat: 6, endurance: 4, combatMode: "hand_to_hand" }] },
    characters: [
      { id: "op_ins_01", role: "insurgent", combat: 3, endurance: 3, intelligence: 3, leadership: 1, diplomacy: 2, navigation: 4,
        traits: [{ id: "nav", trigger: "passive", effects: [{ ...plus, stat: "navigation", delta: 1 }] },
          { id: "medic", trigger: "turn_start", effects: [{ kind: "heal_operatives", scope: "same_stack", amount: "all" }] }] },
      { id: "op_ins_02", role: "insurgent", combat: 6, endurance: 3, intelligence: 2, navigation: 2 },
      { id: "op_heg_01", role: "hegemony", combat: 5, endurance: 4, intelligence: 3, leadership: 2, navigation: 2 }],
    units: [soldier, { ...soldier, id: "unit_spec", unitClass: "specialist_ambush", environCombat: 1, spaceCombat: 1 }],
    possessions: { possessions, transports: [] },
    sovereigns: [{ id: "sov_01", homePlanetId: "pln_01", homeEnvironId: "env_urban", combat: 4, endurance: 5 }],
  } as unknown as CampaignPack;
  const context: RuleContext = { campaign, ruleset: compileRuleset({ ...defaults, tier: "province", hqMode: "disabled",
    corrections: { ...defaults.corrections, driftAllowsMaintenanceActions: opts.driftAllowsMaintenanceActions ?? true } }) };
  const services: HandlerServices = { context, profiles: {}, modifiers: { all: [], forHook: () => [] } };

  const sovState: SovereignRuntimeState = {
    sovereignId: "sov_01",
    provinceId: "prov_01",
    homePlanetId: "pln_01",
    homeEnvironId: "env_urban",
    activationThreshold: 1,
    alignmentEligibility: ["insurgent"],
    localRecruitmentBonus: 1,
    activeRole: "insurgent",
    controller: "insurgent",
    status: "summoned",
    activated: true,
    capturedOrRemoved: false,
    assassinated: false,
    wounds: 0,
    performedActiveActionThisTurn: false,
    location: { kind: "environ", environId: "env_urban" },
  };

  const drift = { severity: "minor", driftSystemId: "sys_alpha", originSystemId: "sys_beta",
    enteredPlayerTurnOrdinal: 1, memberUnitIds: [], transportIds: [] } as const;
  const province = { ...court().board.province, sovereigns: { sov_01: sovState }, driftStacks: {
    drift_a: { ...drift, operativeIds: ["op_ins_01","op_ins_02"] },
    drift_b: { ...drift, operativeIds: ["op_ins_03"] },
  } };
  const makeOp = (id: string, role: "insurgent" | "hegemony", overrides?: Partial<OperativeState>): OperativeState => ({
    id,
    role,
    environId: "env_urban",
    lane: "mission_stack",
    wounds: 0,
    detected: true,
    actedThisTurn: false,
    disabledThisPhase: false,
    movedThisSegment: false,
    guardedById: null,
    transportId: null,
    activeModifiers: [],
    ...overrides,
  });

  const makePos = (id: string, ownerOperativeId: string | null): PossessionState => ({
    id,
    zone: ownerOperativeId !== null ? "owned" : "deck",
    ownerOperativeId,
    confiscatedByRole: null,
    usedThisPhaseCount: {},
    declaredInContext: null,
  });

  const board: ProvinceBoard = {
    activeTurnPhase: "opposing_search",
    turnLimit: 8,
    province,
    planets: {
      pln_01: {
        id: "pln_01",
        controlState: "hegemony_controlled",
        loyalty: 0,
        coupMarker: false,
        pdbLevel: 1,
        pdbStatus: "up",
        popularSurgeEnvironId: null,
        environIds: ["env_urban", "env_wild"],
      },
    },
    environs: {
      env_urban: {
        id: "env_urban",
        planetId: "pln_01",
        hasInsurgentCamp: false,
        campUsableTurn: null,
        reactionEligible: false,
        reactionUsed: false,
        missionPhaseFlags: {
          blockEnemySearch: false,
          blockCreatures: false,
          blockBonusDraws: false,
          extraBonusDraws: 0,
          usedFirstIgnoreEventTagsByGroup: {},
        },
      },
      env_wild: {
        id: "env_wild",
        planetId: "pln_01",
        hasInsurgentCamp: false,
        campUsableTurn: null,
        reactionEligible: false,
        reactionUsed: false,
        missionPhaseFlags: {
          blockEnemySearch: false,
          blockCreatures: false,
          blockBonusDraws: false,
          extraBonusDraws: 0,
          usedFirstIgnoreEventTagsByGroup: {},
        },
      },
    },
    units: {
      u_heg_1: {
        id: "u_heg_1",
        templateId: "unit_ord",
        role: "hegemony",
        environId: "env_urban",
        status: "on_map",
        originEnvironId: null,
        movedThisSegment: false,
        reactedThisSegment: false,
        revealed: false,
      },
      u_heg_spec_1: {
        id: "u_heg_spec_1",
        templateId: "unit_spec",
        role: "hegemony",
        environId: "env_urban",
        status: "on_map",
        originEnvironId: null,
        movedThisSegment: false,
        reactedThisSegment: false,
        revealed: false,
      },
    },
    operatives: {
      op_ins_01: makeOp("op_ins_01", "insurgent"),
      op_ins_02: makeOp("op_ins_02", "insurgent"),
      op_heg_01: makeOp("op_heg_01", "hegemony"),
    },
    possessions: {
      pos_dual_mode: makePos("pos_dual_mode", "op_ins_01"),
      pos_flash_charge: makePos("pos_flash_charge", "op_ins_01"),
      pos_mental_ward: makePos("pos_mental_ward", "op_ins_01"),
      pos_scale_a: makePos("pos_scale_a", "op_ins_01"),
      pos_scale_b: makePos("pos_scale_b", "op_ins_01"),
      pos_kestrel_hound: makePos("pos_kestrel_hound", "op_heg_01"),
      pos_orbital_relay_slate: makePos("pos_orbital_relay_slate", "op_heg_01"),
    },
    transports: {},
    missionGroups: {
      grp_1: {
        id: "grp_1",
        role: "insurgent",
        environId: "env_urban",
        missionCode: "D",
        memberIds: ["op_ins_01"],
        isCamp: false,
        targetOperativeId: null,
        declaredPossessionIds: [],
        accumulatedLetters: 0,
        bonusDrawDelta: 0,
        banked: false,
        aborted: false,
        searchedThisPhase: false,
        completed: false,
      },
    },
    intelObjective: { insurgent: false, hegemony: false },
    startingOperativeCountByRole: { insurgent: 2, hegemony: 1 },
    queuedReinforcements: [],
    oncePerGameCreaturesUsed: [],
    itemRespondOptOutsByRole: { insurgent: [], hegemony: [] },
    outcome: null,
    allocators: {
      nextPromptSeq: 1,
      nextEventSeq: 1,
      nextFrameSeq: 1,
      nextGrantSeq: 1,
      nextEntitySeq: 1,
    },
  };

  const state: GameState = {
    campaignId: "cmp_w3_test",
    scenarioId: "scn_w3",
    revision: 1,
    turn: 1,
    phase: "opposing_search",
    activeTurnRole: "insurgent",
    rng: createRngForTier("province", 12),
    pendingDecisions: [],
    secretBase: { locationId: null, revealed: false },
    actionLog: [],
    board: board as unknown as NonNullable<GameState["board"]>,
    events: [],
    revealGrants: [],
    lastKnownByRole: { insurgent: [], hegemony: [] },
  };

  return { state, context, services };
}

function combatSeed(face: number) {
  for (let seed = 1; seed < 1000; seed++) {
    const rng = createRngForTier("province", seed);
    if (rollDieRouted(rng, 6, { legacyStream: "dice", v3Domain: "combat" }).value === face) return rng;
  }
  throw Error("Missing combat face");
}

function relay(phase: GameState["phase"], window: string) {
  const { state, services, context } = makeFixture();
  const def = context.campaign.possessions.possessions.find(p => p.id === "pos_orbital_relay_slate")!;
  Object.assign(def.modes[0]!, { activationWindows: [{ turn: "opponent", phase: window }] });
  Object.assign(def.modes[0]!.durability, { failOn: [6] });
  const baseSearchFrame: SearchFrame = {
    kind: "search",
    frameId: "srch_1",
    searchingRole: "hegemony",
    targetEnvironId: "env_urban",
    targetGroupId: "grp_1",
    remainingSearchTypes: ["operative"],
    chosenOrder: [],
    detachedOperativeIds: [],

    revealedMilitaryGrantIds: [], consumedSearcherIds: [], returnStage: "choose_order",
  };
  const insUnitState: GameState = {
    ...state, phase, rng: combatSeed(6),
    board: {
      ...state.board!,
      units: {
        ...state.board!.units,
        u_ins_1: {
          id: "u_ins_1",
          templateId: "unit_ord",
          role: "insurgent",
          environId: "env_urban",
          status: "on_map",
          originEnvironId: null,
          movedThisSegment: false,
          reactedThisSegment: false,
          revealed: false,
        },
      },
    },
  };
  const declRes = handleSearchFrame(insUnitState, baseSearchFrame, services, {
    kind: "action",
    role: "hegemony",
    action: {
      kind: "search.declare",
      payload: {
        searchType: "operative",
        searcherIds: ["op_heg_01"],
        declaredItemIds: ["pos_orbital_relay_slate"],
      },
    },
  });
  if (window !== activationPhaseOf(phase)) {
    assert.equal(declRes.step.kind, "fault");
    assert.deepEqual(declRes.state.rng, insUnitState.rng);
    return;
  }
  assert.equal(declRes.step.kind, "await");
  assert.ok(declRes.state.board!.searchersConsumedThisPhase?.includes("op_heg_01"));
  assert.ok(declRes.state.board!.hqSearchGroupsUsedThisPhase?.includes("grp_1"));
  if (declRes.step.kind === "await") {
    const respRes = handleSearchFrame(declRes.state, declRes.step.frame as SearchFrame, services, {
      kind: "action",
      role: "insurgent",
      action: { kind: "search.respond", payload: { declaredItemIds: [] } },
    });
    assert.ok(respRes.state.revealGrants?.some((g) => g.targetEntityId === "u_ins_1" && g.viewerRole === "hegemony"));
    const relayPos = respRes.state.board!.possessions["pos_orbital_relay_slate"] as PossessionState & {
      readonly inoperative?: boolean;
    };
    assert.equal(relayPos.usedThisPhaseCount["mode_relay_scan"], 1);
    assert.equal(respRes.state.events!.filter(e => e.kind === "possession.breakdown_roll" && e.payload["roll"] === 6).length, 1);
    assert.equal(relayPos.zone, "owned");
    assert.equal(relayPos.inoperative, true);
  }
}

const defenderItems = { source: "operatives", side: "defender", environId: "env_urban",
  participantIds: ["op_ins_01"], combatMode: "firefight", round: 1, declaredItemIds: ["pos_dual_mode"] } as const;

const mentalFrame: OperativeCombatFrame = {
    kind: "operative_combat",
    frameId: "oc_mental",
    source: "creature",
    environId: "env_urban",
    attackerRole: null,
    defenderRole: "insurgent",
    attackerIds: [],
    defenderIds: ["op_ins_01"],
    activeDefenderIds: ["op_ins_01"],
    inactiveDefenderIds: [],
    round: 1,
    weaponMode: "hand_to_hand",
    objective: "kill",
    posture: null,
    modifiers: { creatureId: "cr_mental_wraith" },
    rolls: null,
    pendingWoundAllocations: {},
    combatCaptiveIds: [],
    returnStage: "posture",
  };

function squadFrame(defenders: string[]): OperativeCombatFrame {
  return { ...mentalFrame, source: "squad", attackerRole: "hegemony", weaponMode: "firefight",
    defenderIds: defenders, activeDefenderIds: defenders,
    modifiers: { resolvedSquadProfile: { combat: 12, endurance: 8 } }, returnStage: "resolve_round" };
}

const card: MissionCardFrame = { kind: "mission_card", frameId: "ordinary", cardId: "card_0", environId: "e",
  eventCursor: 0, letterCursor: 0, processedTargetIds: [], pendingMultiGroupCompletionIds: [] };

const pick = { kind: "action", role: "insurgent", action: { kind: "event.chooseOption", payload: { optionId: "one" } } } as const;

const deltaEffect = (delta: number) => ({ kind: "modify_bonus_draws", target: "mission_group", delta } as const);

const breakdown = { kind: "breakdown", rollCadence: "per_use", failOn: [6], effectStillApplies: true, returnToDeck: true } as const;

function reserve(f: ReturnType<typeof fixture>, state = f.state, ids = ["item"]) {
  const b = state.board!, current = b.missionGroups[f.group.id]!;
  const game = deck({ ...state, board: { ...b, missionGroups: { [current.id]: { ...current, declaredPossessionIds: ids } } } });
  const r = handleMissionEnvironFrame(game, f.frame, f.services, order([current.id]));
  assert.ok(r.step.kind === "push" && r.step.child.kind === "bonus_draw_batch");
  return { state: r.state, batch: r.step.child, count: r.step.child.reservedCardIds.length };
}

function phaseFixture() {
  const { state, services } = createWs3aTestHarness("scn_test_late");
  const b = state.board!, eid = "env_01_urban";
  const op = { ...b.operatives["op_ins_pilot"]!, environId: eid, lane: "mission_stack", actedThisTurn: false };
  const guard = { ...b.operatives["op_heg_elite"]!, environId: eid, lane: "mission_stack", actedThisTurn: true };
  const board = { ...b, province: { sovereigns: {} }, activeTurnPhase: "mission",
    operatives: { [op.id]: op, [guard.id]: guard },
    environs: { ...b.environs, [eid]: { ...b.environs[eid], hasInsurgentCamp: true } },
    units: { unit: { id: "unit", status: "on_map", role: "hegemony", environId: eid } } };
  const s = { ...state, turn: 1, phase: "active_missions", activeTurnRole: "insurgent", board } as unknown as GameState;
  const context = { ...services.context, campaign: { ...services.context.campaign,
    missions: [{ id: "d", code: "D", role: "insurgent", availableTiers: ["province"], assignPrerequisites: [] }] as unknown as PublicCatalog["missions"] } };
  return { s, services: { ...services, context }, eid, op, guard };
}

const battle = { kind: "province_space_combat", frameId: "battle", planetId: "source", battleId: "fight",
  targetKind: "open_fleet", attacker: "insurgent" } as const;

const travelling = { kind: "province_interplanetary_move", frameId: "move" } as const;

const allocation = (selectedUnitIds: string[]) => ({ kind: "space.allocateLosses", payload: { battleId: "fight", selectedUnitIds } } as const);

const loss = (...ids: string[]) => ({ kind: "action", role: "insurgent", action: allocation(ids) } as const);

const custodyFrame = { kind: "stabilization", frameId: "custody", pendingCustodyIds: ["held"],
  pendingTransportReassignments: [], pendingStackOverflowEnvironIds: [], controlFixpointPending: false, instantVictoryCheckPending: false } as const;

function custody(surface = false) {
  const { state, services, board, context } = court();
  Object.assign(context.campaign.units[0]!, { mobile: true, spaceCapable: true, unitClass: "detachment", spaceCombat: 1 });
  Object.assign(context.ruleset.config.corrections, { allowDirectDescentFromInterplanetary: true });
  const location = { planetId: surface ? null : "source", environId: surface ? "source_e" : null,
    orbitalStackKind: surface ? null : "unintercepted" };
  const ship = (id: string, creationOrdinal: number) => ({ id, role: "insurgent", templateId: "local",
    revealed: true, movedThisSegment: false, reactedThisSegment: false, status: surface ? "on_map" : "in_orbit",
    originEnvironId: null, creationOrdinal, ...location });
  const held = { ...board.operatives["actor"]!, id: "held", role: "hegemony", lane: "prisoner", ...location, guardedById: "a" };
  Object.assign(board, { units: { a: ship("a",1), b: ship("b",2) }, missionGroups: {}, possessions: {},
    operatives: { held }, activeTurnPhase: "interplanetary_movement" });
  Object.assign(board.province.clock, { phase: "interplanetary_movement" });
  Object.assign(board.province.economy, { poolRemainingByTemplate: { local: 2 } });
  Object.assign(board.planets["source"]!, { pdbLevel: 2, pdbStatus: "up", controlState: "hegemony_controlled", loyalty: 2 });
  return { state: { ...state, phase: "interplanetary_movement" as const, activeTurnRole: "insurgent" as const }, services, board, context };
}

function rake(state: GameState, services: HandlerServices, frame: ProvinceRakingFrame, ...ids: string[]) {
  const cursor = { ...frame, lossCeiling: ids.length };
  const result = crossing(state, cursor, services, loss(...ids));
  assert.equal(result.step.kind, "complete");
  assert.deepEqual(result.step.result.payload["selectedUnitIds"], ids);
  return { state: result.state, result: result.step.result };
}

check(70, "neutral E requires two letters for either role and fails on the last ordinary draw", () => {
  for (const pops of [[], ["p"], ["p","q"]]) {
    const { board, context } = court({ pops });
    assert.equal(!!eligibleProvinceSovereign(board, context, "hegemony", "source_e"), pops.length < 2);
    assert.equal(eligibleProvinceSovereign(board, context, "hegemony", "peer_e"), undefined);
    assert.equal(eligibleProvinceSovereign({ ...board, planets: { source: board.planets["source"]! } },
      context, "hegemony", "source_e"), undefined);
  }
  for (const role of ["insurgent", "hegemony"] as const) {
    const f = court({ role, pops: ["p","q"], home: "q" });
    const summoned = finalizeSummonSovereignOutcome(f.board, f.context, f.group);
    assert.equal(summoned.province.sovereigns["royal"]!.controller, role);
    assert.equal(summoned.planets["source"]!.loyalty, role === "insurgent" ? -1 : 1);
    const grant = summoned.province.pendingSovereignGrant!;
    for (const count of [2,3]) {
      const result = handleProvinceSovereignGrantFrame({ ...f.state, board: summoned },
        { kind: "province_sovereign_grant", frameId: "grant" }, f.services, { kind: "action", role,
          action: { kind: "province.summonSovereign", payload: { ...grant, purchases: [{ unitTemplateId: "local", count }] } } });
      assert.equal(result.step.kind, count === 2 ? "complete" : "fault");
    }
    const { state, frame, services, campaign, group } = fixture(["E"], false, false, role);
    Object.assign(group, { accumulatedLetters: 0 });
    Object.assign(campaign.events[0]!.urban, { letters: ["E"], event: { id: "quiet", effects: [], tags: [], targetScope: "none" } });
    const profile = buildMissionProfile(state, { ...group }, services.context);
    assert.deepEqual([profile.minLetters, profile.bonusDraws], [2, 0]);
    const drawn = handleMissionEnvironFrame(deck(state), { ...frame, drawLimit: 1, stopReason: null }, services,
      { kind: "action", role, action: { kind: "missions.drawOrStop", payload: { decision: "draw" } } });
    assert.ok(drawn.step.kind === "push" && drawn.step.child.kind === "mission_card");
    let result = handleMissionCardFrame(drawn.state, drawn.step.child, services, enter);
    for (let i = 0; i < 10 && result.step.kind === "continue"; i++) {
      assert.equal(result.step.frame.kind, "mission_card");
      result = handleMissionCardFrame(result.state, result.step.frame, services, enter);
    }
    assert.equal(result.step.kind, "complete");
    const ended = result.state.board!.missionGroups[group.id]!;
    assert.deepEqual([ended.accumulatedLetters, ended.banked], [1, false]);
    const failure = handleMissionCleanupFrame(result.state, cleanup, services, enter);
    assert.equal(failure.step.kind, "await");
    assert.equal(failure.state.board!.planets["p"]!.loyalty, role === "insurgent" ? 1 : -1);
  }
});

check(71, "explicit abort and last-member loss finalize E once across a suspended choice", () => {
  for (const role of ["insurgent", "hegemony"] as const) {
    const f = court({ role });
    for (const outcome of [{ ...f.group, aborted: true }, { ...f.group, memberIds: [] }]) {
      const once = structuredClone(finalizeSummonSovereignOutcome(f.board, f.context, outcome));
      assert.equal(once.planets["source"]!.loyalty, role === "insurgent" ? 1 : -1);
      assert.equal(finalizeSummonSovereignOutcome(once, f.context, f.group), once);
    }
  }
  const { state, group, services } = fixture();
  const b = state.board!;
  const shield = { ...group, abortShieldActive: true };
  const game = { ...state, board: { ...b, missionGroups: { [group.id]: shield },
    operatives: { ...b.operatives, op: { ...b.operatives["op"]!, lane: "eliminated" as const } } } };
  const start = handleMissionCleanupFrame(game, cleanup, services, enter);
  assert.equal(start.step.kind, "await");
  assert.equal(start.step.frame.kind, "mission_cleanup");
  assert.equal(start.state.board!.missionGroups[group.id]!.aborted, true);
  const result = handleMissionCleanupFrame(start.state, start.step.frame, services,
    { kind: "action", role: "insurgent", action: { kind: "event.chooseOption", payload: { optionId: "two" } } });
  assert.equal(result.step.kind, "continue");
  assert.equal(result.step.frame.kind, "mission_cleanup");
  const done = handleMissionCleanupFrame(result.state, result.step.frame, services, enter);
  assert.equal(done.step.kind, "complete");
  assert.equal(done.state.board!.planets["p"]!.loyalty, 1);
  assert.equal(done.state.events!.filter(e => e.kind === "mission.aborted").length, 1);
});

check(72, "expanded summons start and stop rebellion with a family-two trigger and lone sovereign defense", () => {
  for (const role of ["insurgent", "hegemony"] as const) {
    const { board, group, context, services, state } = court({ role, expanded: true });
    for (const controlState of ["rebellion", "insurgent_controlled", "hegemony_controlled", "rebellion_stopped"] as const)
      assert.ok(eligibleProvinceSovereign({ ...board, planets: { ...board.planets, source: { ...board.planets["source"]!, controlState } } },
        context, role, "source_e"));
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

    assert.equal(Reflect.get(next.province.pendingDominoQueue![0]!, "needsRebellionSpawn"), role === "insurgent");
    if (role === "insurgent") {
      const cascade = handleProvinceDominoCascadeFrame({ ...state, board: next },
        { kind: "province_domino_cascade", frameId: "cascade" }, services, enter);
      assert.ok(cascade.step.kind === "push" && cascade.step.child.kind === "rebellion_spawn");
    } else assert.equal(next.planets["source"]!.controlState, "rebellion_stopped");
    assert.equal(buildOperativeCombatProfile({ ...state, board: next }, {
      source: "squad", attackerRole: enemy, activeDefenderIds: ["royal"], environId: "source_e",
      resolvedSquadProfile: { combat: 4, endurance: 4 },
    }, context).activeDefenderCombat, 3);
  }
});

check(73, "assassination uses no failure roll and gates summoned targets on detection", () => {
  for (const active of [false, true]) for (const detected of [false, true]) for (const variant of [false, true]) {
    const { state, context, group, board } = court({ expanded: variant });
    const target = (active ? finalizeSummonSovereignOutcome(board, context, group) : board).province.sovereigns["royal"]!;
    const before = { ...state, board: { ...board, province: { ...board.province, sovereigns: { royal: { ...target, detected } } } } };
    const result = executeEffects([{ kind: "kill_operatives", scope: "designated_target", chooser: "phasing", count: 1 }],
      before, { actorRole: "hegemony", missionCode: "A", environId: "source_e", ruleContext: context, designatedTargetId: "royal" });
    assert.equal(!!(result.state.board as ProvinceBoard).province.sovereigns["royal"]!.assassinated, !active || detected || variant);
    assert.deepEqual(result.state.rng, before.rng);
  }
});

check(74, "movement, search and mission activation windows gate actual use", () => {
  for (const [phase, window] of [["character_movement", "movement"], ["opposing_search", "search"],
    ["active_missions", "mission"]] as const) {
    assert.equal(activationPhaseOf(phase), window);
    for (const allowed of ["movement", "search", "mission"]) {
      const { mode, state, ctx } = fixture();
      Object.assign(mode, { activationWindows: [{ turn: "actor", phase: allowed }] });
      const view = { phase, viewerRole: "insurgent", planets: [{ id: "p", environs: [{ id: "e",
        operatives: [{ ...state.board!.operatives["op"], ownedPossessionIds: ["item"] }] }] }] } as unknown as ObservedState;
      const rules = { ...createSyntheticPublicCatalog(), ruleset: ctx.ruleContext.ruleset.config,
        possessions: ctx.ruleContext.campaign.possessions.possessions };
      assert.equal(listEligibleViewerItems(view, rules, "insurgent", ["passive"], { environId: "e" }).length,
        Number(window === allowed));
      assert.equal(canActivatePossessionMode({ ...state, phase }, "item", mode.id, {
        trigger: "passive", activeTurnRole: "insurgent", currentPhase: window, evalContext: ctx,
      }).ok, window === allowed);
    }
  }
  relay("active_missions", "mission");
  relay("active_missions", "search");
});

check(75, "orbital J qualification, single-use gate, projection and suspended rescue", () => {
  for (const role of ["insurgent", "hegemony"] as const) {
    legalRescue(role);
    const { state, group, services, frame } = fixture(["J"], false, true, role);
    const visible = projectEnvironMissionGroups(state.board!, "p", role, { orbitPlanetId: "p" });
    assert.deepEqual(visible.map(g => [g.id, g.missionDefId]), [[group.id, "mission_J"]]);
    assert.deepEqual(projectEnvironMissionGroups(state.board!, "e", role), []);
    const pushed = handleMissionEnvironFrame(deck(state), frame, services, { ...order([group.id]), role });
    assert.ok(pushed.step.kind === "push" && pushed.step.child.kind === "bonus_draw_batch");
    assert.deepEqual(pushed.step.child.location, { kind: "orbit", planetId: "p" });
    const saved = reload(pushed.state, pushed.step.parent, pushed.step.child);
    const result = handleBonusDrawBatchFrame(saved, saved.frameStack!.at(-1) as BonusDrawBatchFrame, services, enter);
    assert.equal(result.state.board!.operatives["captive"]!.lane, "mission_stack");
    assert.equal(result.state.board!.missionGroups[group.id]!.banked, true);
  }
});

check(76, "departure guard loss, suspended direct descent and arrival escort wipeout", () => {
  const { state, services, board } = custody(true);
  Object.assign(board.operatives, { other: { ...board.operatives["held"], id: "other", guardedById: "remote",
    environId: null, planetId: "peer" } });
  Object.assign(board.units, { remote: { ...board.units["a"], id: "remote", status: "in_orbit", environId: null,
    planetId: "peer", orbitalStackKind: "unintercepted", creationOrdinal: 3 } });
  const start = move(state, travelling, services, { kind: "action", role: "insurgent", action: { kind: "space.move",
    payload: { unitIds: ["a","b"], destination: { kind: "environ", planetId: "peer", environId: "peer_e" } } } });
  assert.ok(start.step.kind === "push" && start.step.parent.kind === travelling.kind && start.step.child.kind === "province_transit_interrupt");
  assert.deepEqual(start.step.parent.frozenEscortedPrisonerIds, ["held"]);
  assert.deepEqual(start.step.child.frozenEscortedPrisonerIds, ["held"]);
  const departure = rake(start.state, services, start.step.child as ProvinceRakingFrame, "a");
  assert.equal(departure.state.board!.operatives["held"]!.guardedById, "b");
  const next = move(departure.state, start.step.parent, services, { kind: "child_complete", result: departure.result });
  assert.ok(next.step.kind === "push" && next.step.child.kind === "province_transit_interrupt");
  const saved = reload(next.state, next.step.parent, next.step.child);
  const arrival = saved.frameStack![1] as ProvinceRakingFrame;
  assert.deepEqual(arrival.frozenEscortedPrisonerIds, ["held"]);
  const final = rake(saved, services, arrival, "b").state.board!;
  assert.equal(final.operatives["held"]!.environId, "peer_e");
  assert.equal(final.operatives["held"]!.lane, "mission_stack");

  // A committed off-map order has no departure crossing. Its first interrupt is arrival.
  const entry = custody();
  Object.assign(entry.context.campaign.galaxy.systems[0]!, { offMapEntryRoutes: [
    { routeId: "entry", externalSystemId: "outside", entrySystemId: "one", entryJumpDistance: 1 }] });
  Object.assign(entry.context.campaign.units[0]!, { spaceCombat: 4 });
  Object.assign(entry.board.units["a"]!, { status: "off_map_reserve", planetId: null });
  Object.assign(entry.board.province.economy, { pendingPurchases: [{ role: "insurgent", unitIds: ["a"],
    committedEntryOrders: [{ unitIds: ["a"], entryRouteId: "entry", entrySystemId: "one", targetSystemId: "one",
      destination: { kind: "environ", planetId: "source", environId: "source_e" } }] }] });
  const inbound = handleProvinceOffmapEntryFrame(entry.state, { kind: "province_offmap_entry", frameId: "entry" },
    entry.services, enter);
  assert.ok(inbound.step.kind === "push" && inbound.step.parent.kind === "province_offmap_entry" &&
    inbound.step.child.kind === "province_transit_interrupt");
  assert.deepEqual(inbound.step.parent.frozenEscortedPrisonerIds, ["held"]);
  assert.deepEqual(inbound.step.child.frozenEscortedPrisonerIds, ["held"]);
  const descent = custody();
  const landing = handleProvinceLandingBlockadeFrame(descent.state, { kind: "province_landing_blockade", frameId: "descent" },
    descent.services, { kind: "action", role: "insurgent", action: { kind: "landing.surfaceMove", payload: {
      planetId: "source", origin: { kind: "orbit", planetId: "source" }, targetEnvironId: "source_e", landingUnitIds: ["a","b"] } } });
  assert.ok(landing.step.kind === "await" && landing.step.frame.kind === "province_landing_blockade");
  assert.deepEqual(landing.step.frame.frozenEscortedPrisonerIds, ["held"]);
  const parent = movementFrameHandler(state, { kind: "movement", frameId: "escort", role: "insurgent",
    mode: "military_escort", originEnvironId: "source_e", destinationEnvironId: "peer_e", cohortIds: ["a","b"],
    passengerIds: [], escortUnitIds: ["a","b"], transportId: null, stage: "departure_check", consumedMovementEntityIds: [] }, services, enter);
  assert.ok(parent.step.kind === "push" && parent.step.parent.kind === "movement");
  assert.deepEqual({ parent: parent.step.parent.frozenEscortedPrisonerIds, unrelatedGuard: final.operatives["other"]!.guardedById },
    { parent: ["held"], unrelatedGuard: "remote" });
});

check(77, "total-loss releases for ascent, landing, two crossings, battle, reaction and hyperjump", () => {
  const f = custody(true);
  const surface = (s: GameState, id: string) => {
    const op = s.board!.operatives["held"]!;
    assert.deepEqual([op.lane, op.guardedById, op.environId], ["mission_stack", null, id]);
  };
  for (const leg of ["departure", "arrival"] as const) {
    const r = rake(f.state, f.services, { kind: "province_transit_interrupt", frameId: "leg", role: "insurgent",
      planetId: leg === "arrival" ? "peer" : "source", targetUnitIds: ["a","b"], frozenEscortedPrisonerIds: ["held"],
      leg, origin: { environId: "source_e" }, destination: { environId: "peer_e" } }, "a", "b");
    surface(r.state, leg === "arrival" ? "peer_e" : "source_e");
  }
  const { state, services, board, context } = custody();
  const landing = { kind: "province_landing_blockade", frameId: "landing", stage: "await_rake_losses",
    frozenEscortedPrisonerIds: ["held"], pendingLanding: { landingUnitIds: ["a","b"], landedUnitIds: ["a","b"],
      planetId: "source", targetEnvironId: "source_e", accompanyingOperativeIds: [], escortTransportIds: [], rakingLossBudget: 2 } } as const;
  surface(handleProvinceLandingBlockadeFrame(state, landing, services, loss("a","b")).state, "source_e");
  const reaction = { kind: "reaction", frameId: "reaction", reactingRole: "insurgent", eligibleDestinationIds: [],
    consumedDestinationIds: [], currentDestinationId: "source_e", usedMoverIds: [], reactionAllowed: false,
    provinceSubStage: "await_rake_fire", pendingOrbitReaction: { planetId: "source", destinationEnvironId: "source_e",
      unitId: "a", nextConsumed: ["source_e"], nextUsed: ["a"], crossingId: "cross" } } as const;
  const reacted = faces.map(face => reactionFrameHandler({ ...state, rng: combatSeed(face) }, reaction, services,
    { kind: "action", role: "hegemony", action: { kind: "space.rakeFire", payload: { fire: true } } }))
    .find(r => r.state.board!.units["a"]!.status === "eliminated");
  assert.ok(reacted);
  surface(reacted.state, "source_e");
  Object.assign(context.campaign.galaxy.systems[0]!, { spaceRoutes: [{ toSystemId: "two", jumpDistance: 12, hazardModifier: 0 }] });
  const jump = move(state, travelling, services, { kind: "action", role: "insurgent", action: { kind: "space.hyperjump",
    payload: { mover: { kind: "military_stack", unitIds: ["a"] }, destination: { kind: "orbit", planetId: "other" } } } });
  assert.ok(jump.step.kind === "await" && jump.step.frame.kind === travelling.kind);
  const destroyed = move(jump.state, jump.step.frame, services, loss("a"));
  assert.equal(destroyed.state.board!.operatives["held"]!.lane, "eliminated");
  const outcomes = [];
  for (const friendly of [false, true]) {
    const foe = { ...board.units["a"]!, id: "friendly", role: "hegemony" as const, creationOrdinal: 3 };
    const world = { ...state, board: { ...board, units: { ...board.units, ...(friendly && { friendly: foe }) } } };
    const cursor = { ...battle, stage: "losses", resolution: { attackerLossBudget: 2, defenderLossBudget: 0 } };
    const result = handleProvinceSpaceCombatFrame(world, cursor, services, { kind: "simultaneous",
      actions: { insurgent: allocation(["a","b"]), hegemony: allocation([]) } });
    assert.equal(result.step.kind, "continue");
    const freed = stabilizationFrameHandler(result.state, custodyFrame, services, enter).state.board!.operatives["held"]!;
    outcomes.push([freed.lane, freed.guardedById, freed.environId, freed.currentMilitaryUnitId ?? null]);
  }
  assert.deepEqual(outcomes, [["mission_stack",null,"source_e",null], ["military_stack",null,null,"friendly"]]);
});

check(78, "mandatory and voluntary orbital and same-entry drift guard reassignment", () => {
  const observed = [];
  for (const drift of [false, true]) {
    const { state, services, board } = custody();
    Object.assign(board.province.clock, { phase: "character_movement" });
    Object.assign(board.operatives, { second: { ...board.operatives["held"], id: "second" } });
    Object.assign(board.units, { remote: { ...board.units["a"], id: "remote", creationOrdinal: 3, planetId: "peer" } });
    if (drift) {
      for (const op of Object.values(board.operatives)) Object.assign(op, { planetId: null, driftSystemId: "one" });
      for (const unit of Object.values(board.units)) Object.assign(unit, { status: "in_drift", planetId: null, driftSystemId: "one" });
      const entry = { driftSystemId: "one", originSystemId: "two", severity: "minor", enteredPlayerTurnOrdinal: 1, transportIds: [] };
      Object.assign(board.province, { driftStacks: { near: { ...entry, memberUnitIds: ["a","b"], operativeIds: ["held","second"] },
        far: { ...entry, memberUnitIds: ["remote"], operativeIds: [] } } });
    }
    const offered = provincePhaseDriver.advance(state, services);
    const prompt = offered.step.kind === "await" && offered.step.decision.mode === "single" ? offered.step.decision.prompt.kind : null;
    const reassign = (guardId: string) => provincePhaseDriver.advance(state, services, { kind: "action", role: "insurgent",
      action: { kind: "ops.prisoners", payload: { assignments: ["held","second"].map(prisonerId => ({ prisonerId, guardId })) } } });
    assert.equal(reassign("remote").step.kind, "fault");
    const result = reassign("b");
    const orphan = { ...state, board: { ...board, operatives: { ...board.operatives, held: { ...board.operatives["held"]!, guardedById: null } } } };
    const must = stabilizationFrameHandler(orphan, custodyFrame, services, enter);
    observed.push([prompt, ...["held","second"].map(id => result.state.board!.operatives[id]!.guardedById),
      must.step.kind === "await" && must.step.decision.mode === "single" ? must.step.decision.prompt.kind : null]);
  }
  assert.deepEqual(observed, Array(2).fill(["ops.prisoners","b","b","custody.assignGuard"]));
});

check(79, "Province healing: surface, orbit, drift (same-entry vs cross-drift-entry & driftAllowsMaintenanceActions), and natural healing exemptions", () => {
  const { state, context } = makeFixture({ driftAllowsMaintenanceActions: true });

  // Orbit active healing: heals co-located orbital stack operative, ignores different orbital stack
  const orbitState: GameState = {
    ...state,
    phase: "active_healing",
    board: {
      ...state.board!,
      operatives: {
        ...state.board!.operatives,
        op_ins_01: {
          ...state.board!.operatives["op_ins_01"]!,
          environId: null,
          planetId: "pln_01",
          orbitalStackKind: "unintercepted",
          wounds: 2,
        },
        op_ins_02: {
          ...state.board!.operatives["op_ins_02"]!,
          environId: null,
          planetId: "pln_01",
          orbitalStackKind: "unintercepted",
          wounds: 1,
        },
      },
    },
  };
  assert.equal(isEligibleForActiveHealing(orbitState, "op_ins_02", context), true);
  const orbitHealed = applyStartOfTurnActiveHealing(
    orbitState,
    "insurgent",
    { kind: "medic", operativeId: "op_ins_01" },
    context,
  );
  assert.equal(orbitHealed.state.board!.operatives["op_ins_01"]!.wounds, 0);
  assert.equal(orbitHealed.state.board!.operatives["op_ins_02"]!.wounds, 0);

  // Drift active healing: heals same drift entry (drift_a), rejects cross-drift-entry (drift_b) in same system
  const driftState: GameState = {
    ...state,
    phase: "active_healing",
    board: {
      ...state.board!,
      operatives: {
        ...state.board!.operatives,
        op_ins_01: {
          ...state.board!.operatives["op_ins_01"]!,
          environId: null,
          planetId: null,
          driftSystemId: "sys_alpha",
          wounds: 1,
        },
        op_ins_02: {
          ...state.board!.operatives["op_ins_02"]!,
          environId: null,
          planetId: null,
          driftSystemId: "sys_alpha",
          wounds: 2,
        },
        op_ins_03: {
          ...state.board!.operatives["op_ins_02"]!,
          id: "op_ins_03",
          environId: null,
          planetId: null,
          driftSystemId: "sys_alpha",
          wounds: 2,
        },
      },
    },
  };
  assert.equal(isEligibleForActiveHealing(driftState, "op_ins_02", context), true);
  assert.equal(isEligibleForActiveHealing(driftState, "op_ins_03", context), false);
  const driftHealed = applyStartOfTurnActiveHealing(
    driftState,
    "insurgent",
    { kind: "medic", operativeId: "op_ins_01" },
    context,
  );
  assert.equal(driftHealed.state.board!.operatives["op_ins_02"]!.wounds, 0);
  assert.equal(driftHealed.state.board!.operatives["op_ins_03"]!.wounds, 2);

  // driftAllowsMaintenanceActions: false blocks drift active healing
  const { context: strictCtx } = makeFixture({ driftAllowsMaintenanceActions: false });
  assert.equal(isEligibleForActiveHealing(driftState, "op_ins_02", strictCtx), false);

  // Natural healing: undisturbed prisoner & involuntary search defender heal (actedThisTurn: false); acted operative does not
  const natState: GameState = {
    ...state,
    board: {
      ...state.board!,
      operatives: {
        ...state.board!.operatives,
        op_ins_01: { ...state.board!.operatives["op_ins_01"]!, lane: "prisoner", wounds: 2, actedThisTurn: false },
        op_ins_02: { ...state.board!.operatives["op_ins_02"]!, lane: "mission_stack", wounds: 2, actedThisTurn: false },
        op_ins_acted: { ...state.board!.operatives["op_ins_02"]!, id: "op_ins_acted", wounds: 2, actedThisTurn: true },
      },
    },
  };
  const after = applyNaturalHealing({ ...natState, board: { ...natState.board!, activeTurnPhase: "turn_end_heal" } }, "insurgent");
  assert.deepEqual(Object.values(after.board!.operatives).filter(op => op.role === "insurgent").map(op => op.wounds), [0,0,2]);
  const natRes = applyEndOfTurnNaturalHealing(natState, "insurgent", context);
  assert.equal(natRes.state.board!.operatives["op_ins_01"]!.wounds, 0);
  assert.equal(natRes.state.board!.operatives["op_ins_02"]!.wounds, 0);
  assert.equal(natRes.state.board!.operatives["op_ins_acted"]!.wounds, 2);
});

check(80, "multi-file ordered dice catalog and all draw mode / expanded event combinations", () => {
  const { events, expandedDiceRows } = stress.value;
  assert.equal(events.length, 30);
  assert.equal(expandedDiceRows?.length, 6);
  // Force each additional row through the live dice cursor and across a checkpoint.
  const rolls = new Set<number>();
  const loaded = fixture(["G"], true);
  Object.assign(loaded.campaign, { events, expandedDiceRows });
  for (let seed = 1; seed < 1000 && rolls.size < 6; seed++) {
    const draw = handleMissionEnvironFrame({ ...loaded.state, rng: createRngForTier("province", seed) },
      { ...loaded.frame, drawLimit: 1, stopReason: null }, loaded.services,
      { kind: "action", role: "insurgent", action: { kind: "missions.drawOrStop", payload: { decision: "draw" } } });
    assert.equal(draw.step.kind, "continue");
    const cursor = Reflect.get(draw.step.frame, "diceCursor");
    if (!cursor.cardId.startsWith("row_")) continue;
    const index = Number(cursor.cardId.slice(4)) - 61;
    if (rolls.has(index)) continue;
    const restored = reload(draw.state, draw.step.frame);
    const stored = Reflect.get(restored.frameStack![0]!, "diceCursor");
    assert.deepEqual(stored.diceCard, { ...expandedDiceRows[index], id: "row_" + (61 + index) });
    rolls.add(index);
  }
  assert.equal(rolls.size, 6);
  for (const dice of [true, false]) for (const expanded of [true, false]) {
    const { state, group, services, frame } = fixture(["J"], dice, expanded);
    const game = { ...state, actionDeck: { drawPile: ["card_0"], resolving: [], discardPile: [], reservedBonusBatches: {} } };

    const profile = buildMissionProfile(game, { ...group }, services.context);
    assert.equal(profile.drawLimit, 0);
    assert.equal(profile.bonusDraws, 1);
    const result = handleMissionEnvironFrame(game, frame, services, order([group.id]));
    assert.equal(result.step.kind, "push");
    assert.equal(result.step.child.kind, "bonus_draw_batch");
    const done = handleBonusDrawBatchFrame(result.state, result.step.child, services, enter);
    assert.equal(done.state.board!.operatives["captive"]!.lane, "mission_stack");
    assert.equal(done.state.board!.missionGroups[group.id]!.banked, true);

    const ordinary = fixture(["G"], dice, expanded);
    const drawn = handleMissionEnvironFrame(deck(ordinary.state), { ...ordinary.frame, drawLimit: 1, stopReason: null }, ordinary.services,
      { kind: "action", role: "insurgent", action: { kind: "missions.drawOrStop", payload: { decision: "draw" } } });
    if (dice) {
      assert.ok(drawn.step.kind === "continue" && drawn.step.frame.kind === "mission_environ");
      const event = handleMissionEnvironFrame(drawn.state, drawn.step.frame, ordinary.services, enter);
      assert.equal(!!Reflect.get(event.state.board!.missionGroups[group.id]!, "abortShieldActive"), expanded);
    } else {
      assert.ok(drawn.step.kind === "push" && drawn.step.child.kind === "mission_card");
      const event = handleMissionCardFrame(drawn.state, drawn.step.child, ordinary.services, enter);
      assert.equal(!!Reflect.get(event.state.board!.missionGroups[group.id]!, "abortShieldActive"), expanded);
    }
  }
});

check(81, "all six Province trait triggers honor co-location and boost opt-in", () => {
  for (const [trigger, stat] of [["passive","navigation"], ["on_declare_mission","mission_bonus_draws"],
    ["on_search_attempt","hiding"], ["on_character_combat","combat"], ["on_military_combat","military_combat_shift"],
    ["on_detection_check","evasion"]] as const) {
    for (const together of [false, true]) for (const includeBoostableTraits of [false, true]) {
      const location = { kind: "environ", environId: "e" } as const;
      const result = evaluateOperativeTraits({ ...ctx, tier: "province", trigger, stat, location,
        locations: { other: together ? location : null }, participants: [{ id: "op", activeModifiers: [{ stat, includeBoostableTraits }],
          traits: [{ id: "t", label: "T", trigger, boostable: true, when: { kind: "co_located_with", operativeId: "other" },
            effects: [{ kind: "modify_stat", stat, delta: 1, duration: "passive", appliesTo: "owner" }] }] }] });
      assert.deepEqual(result, { delta: together ? 1 + Number(includeBoostableTraits) : 0, exact: true });
    }
  }
});

check(82, "ordinary event draw deltas survive choice interruption, preview and reservation", () => {
  for (const delta of [-1, 1]) {
    const f = fixture(["G"]);
    f.campaign.missions[0]!.bonusDrawFormula.terms[0]!.value = 2;
    Object.assign(f.campaign.events[0]!.urban.event, { id: "adjust", tags: [], effects: [deltaEffect(delta), choice] });
    const paused = handleMissionCardFrame(deck(f.state), card, f.services, enter);
    assert.ok(paused.step.kind === "await" && paused.step.frame.kind === "mission_card");
    const saved = reload(paused.state, f.frame, paused.step.frame);
    const resumed = handleMissionCardFrame(saved, saved.frameStack!.at(-1) as MissionCardFrame, f.services, pick);
    assert.equal(resumed.step.kind, "continue");
    const group = resumed.state.board!.missionGroups[f.group.id]!;
    assert.equal(group.bonusDrawDelta, delta);
    const view = { viewerRole: "insurgent", planets: [{ id: "p", loyalty: 0, environs: [{ id: "e", operatives: [],
      missionGroups: projectEnvironMissionGroups(resumed.state.board!, "e", "insurgent") }] }] } as unknown as ObservedState;
    const catalog = { ...createSyntheticPublicCatalog(), ruleset: f.services.context.ruleset.config,
      systems: f.campaign.galaxy.systems, missions: f.campaign.missions, characters: f.campaign.characters } as unknown as PublicCatalog;
    const preview = previewMissionSummary(view, catalog, { missionCode: "G", memberIds: ["op"], environId: "e",
      bonusDrawDelta: group.bonusDrawDelta, deckComposition: { drawPileSize: 30, discardPileSize: 0, discardPileHits: 0, drawPileHits: 1 } });
    assert.equal(preview.kind, "exact");
    assert.equal(preview.value.bonusDraws, 2 + delta);
    assert.equal(reserve(f, resumed.state, []).count, 2 + delta);
  }
});

check(83, "noncombat creature and declared bonus use one saturated group ledger", () => {
  const { state, context, services } = makeFixture();
  assert.equal(accumulateGroupBonusDrawDelta(accumulateGroupBonusDrawDelta(accumulateGroupBonusDrawDelta(8, 8), 8), -8), 8);
  assert.equal(accumulateGroupBonusDrawDelta(16, 8), 16);
  assert.equal(accumulateGroupBonusDrawDelta(-16, -8), -16);

  const nonCombatFrame: OperativeCombatFrame = {
    kind: "operative_combat",
    frameId: "oc_omen",
    source: "creature",
    environId: "env_urban",
    attackerRole: null,
    defenderRole: "insurgent",
    attackerIds: [],
    defenderIds: ["op_ins_01"],
    activeDefenderIds: ["op_ins_01"],
    inactiveDefenderIds: [],
    round: 1,
    weaponMode: null,
    objective: null,
    posture: null,
    modifiers: { creatureId: "cr_omen_swarm", groupId: "grp_1" },
    rolls: null,
    pendingWoundAllocations: {},
    combatCaptiveIds: [],
    returnStage: "engage",
  };
  const res = handleOperativeCombatFrame(state, nonCombatFrame, services, { kind: "enter" });
  assert.equal(res.step.kind, "complete");
  assert.equal(res.state.board!.missionGroups["grp_1"]!.bonusDrawDelta, 1);

  const f = fixture(["G"]);
  Object.assign(f.mode, { trigger: "on_declare_mission", effects: [deltaEffect(8)] });
  for (const [prior, expected] of [[0, 8], [3, 11], [12, 16]]) {
    Object.assign(f.group, { bonusDrawDelta: prior });
    assert.equal(reserve(f).count, expected);
  }
});

check(84, "repairable breakdown six retains its draw then prevents reactivation until repair", () => {
  const f = fixture(["G"]);
  Object.assign(f.mode, { trigger: "on_declare_mission", durability: breakdown, effects: [deltaEffect(1)] });
  const r = reserve(f, { ...f.state, rng: combatSeed(6) });
  assert.equal(r.count, 1);
  assert.equal(r.state.events!.find(e => e.kind === "possession.breakdown_roll")!.payload["roll"], 6);
  const item = r.state.board!.possessions["item"]!;
  assert.equal(item.zone, "owned");
  assert.equal(Reflect.get(item, "inoperative"), true);
  assert.equal(resolveEligibleDeclaredMissionMode(r.state, "item", f.ctx), undefined);
  const repaired = court({ automatic: true });
  const fixed = handleProvinceRepairWindowFrame(repaired.state, { kind: "province_repair_window", frameId: "repair" },
    repaired.services, { kind: "action", role: "insurgent", action: { kind: "province.repairPossession",
      payload: { repairer: { kind: "operative", operativeId: "actor" }, itemKind: "possession", itemId: "item" } } });
  assert.equal(Reflect.get(fixed.state.board!.possessions["item"]!, "inoperative"), false);
  const usable = { ...item, inoperative: Reflect.get(fixed.state.board!.possessions["item"]!, "inoperative") };
  assert.ok(resolveEligibleDeclaredMissionMode({ ...r.state, board: { ...r.state.board!, possessions: { item: usable } } }, "item", f.ctx));
});

check(85, "passive durability and usage survive import without persisting a second stat bonus", () => {
  for (const perUse of [true, false]) {
    const f = fixture(["G"]);
    Object.assign(f.mode, { durability: perUse ? { ...breakdown, usesPerPhase: 1 } : { kind: "permanent", usesPerPhase: 1 },
      effects: [{ kind: "modify_stat", stat: "mission_bonus_draws", appliesTo: "owner", duration: "phase", delta: 1 }] });
    assert.equal(resolveEligibleDeclaredMissionMode(f.state, "item", f.ctx)?.snapshotOnly, false);
    const game = { ...f.state, rng: combatSeed(1) };
    const r = reserve(f, game);
    assert.equal(r.count, 1);
    assert.equal(getTotalDrawsAny(r.state.rng) - getTotalDrawsAny(game.rng), Number(perUse));
    const saved = reload(r.state, f.frame, r.batch);
    assert.equal(saved.board!.possessions["item"]!.usedThisPhaseCount["mode"], 1);
    assert.deepEqual(saved.board!.operatives["op"]!.activeModifiers, []);
    assert.equal(resolveEligibleDeclaredMissionMode(saved, "item", f.ctx), undefined);
  }
});

check(86, "mixed, lone and paired specialist search strength", () => {
  const { state, context } = makeFixture();
  const spec = state.board!.units["u_heg_spec_1"]!;
  for (const [units, expected] of [[state.board!.units, 3], [{ one: spec }, 1],
    [{ one: spec, two: { ...spec, id: "two" } }, 2]] as const) {
    const game = { ...state, board: { ...state.board!, units } };
    assert.equal(computeMilitarySearchUnitStrength(game, "env_urban", "hegemony", context), expected);
    assert.equal(buildSearchProfile(game, { environId: "env_urban", searchType: "military", searchingRole: "hegemony" }, context).searchValue, expected);
  }
});

check(87, "explicit and default shield never borrow overcharge or roll its breakdown", () => {
  const { state, context } = makeFixture();
  for (const selection of [{}, { declaredItemModes: { pos_dual_mode: "mode_a_shield" } }]) {
    const r = validateAndResolveCombatItemModes(state, { ...defenderItems, ...selection }, context);
    assert.ok(r.ok);
    assert.deepEqual(r.resolvedModes, { pos_dual_mode: "mode_a_shield" });
    assert.deepEqual(r.snapshots[0]!.ownerStatDeltas, { wound_reduction: 1 });
    assert.deepEqual(rollPerCombatBreakdowns(state, defenderItems.declaredItemIds, context, r.resolvedModes).state.rng, state.rng);
  }
  for (const bad of [{ participantIds: ["op_heg_01"] }, { declaredItemModes: { pos_dual_mode: "unknown" } },
    { declaredItemModes: { pos_flash_charge: "mode_flash_charge_screen" } }]) {
    assert.equal(validateAndResolveCombatItemModes(state, { ...defenderItems, ...bad }, context).ok, false);
  }
});

check(88, "single-use Firefight screen expires after its triggering round", () => {
  const { state, context } = makeFixture();
  const r = validateAndResolveCombatItemModes(state, { ...defenderItems, declaredItemIds: ["pos_flash_charge"] }, context);
  assert.ok(r.ok);
  assert.equal(r.resolvedModes["pos_flash_charge"], "mode_flash_charge_screen");
  for (const round of [1, 2]) {
    const profile = buildOperativeCombatProfile(state, { ...defenderItems, round, mode: "firefight",
      activeDefenderIds: ["op_ins_01"], combatItemSnapshots: r.snapshots }, context);
    assert.equal(applyShieldAndMode(3, profile.defenderShieldReduction, profile.mode).finalWounds, round === 1 ? 2 : 6);
  }
});

check(89, "combat snapshot applies once for an active owner across rounds", () => {
  for (const delta of [2, 3]) {
    const { state, context } = makeFixture();
    const mode = context.campaign.possessions.possessions[0]!.modes[1]!;
    Object.assign(mode.effects[0]!, { delta });
    const r = validateAndResolveCombatItemModes(state, { ...defenderItems, declaredItemModes: { pos_dual_mode: mode.id } }, context);
    assert.ok(r.ok);
    for (const round of [1, 2]) for (const id of ["op_ins_01", "op_ins_02"]) {
      const params = { ...defenderItems, round, activeDefenderIds: [id] };
      const base = buildOperativeCombatProfile(state, params, context);
      const armed = buildOperativeCombatProfile(state, { ...params, defenderDeclaredItemIds: defenderItems.declaredItemIds,
        combatItemSnapshots: r.snapshots }, context);
      assert.equal(armed.activeDefenderCombat - base.activeDefenderCombat, id === "op_ins_01" ? delta : 0);
    }
  }
});

check(90, "mental immunity resolves before break-off or attack rolls only if selected", () => {
  for (const use of ["omitted", "permanent", "single_use"]) {
    const { state, services, context } = makeFixture();
    const item = context.campaign.possessions.possessions.find(p => p.id === "pos_mental_ward")!;
    if (use !== "single_use") Object.assign(item.modes[0]!, { durability: { kind: "permanent" } });
    const postureRes = handleOperativeCombatFrame(state, mentalFrame, services, {
      kind: "action",
      role: "insurgent",
      action: {
        kind: "opcombat.posture",
        payload: {
          activeDefenderIds: ["op_ins_01"],
          breakOff: "all",
          declaredItemIds: use === "omitted" ? [] : [item.id],
        },
      },
    });
    assert.equal(postureRes.step.kind, "continue");
    if (postureRes.step.kind === "continue") {
      const rngBefore = JSON.stringify(postureRes.state.rng);
      const resolveRes = handleOperativeCombatFrame(
        postureRes.state,
        postureRes.step.frame as OperativeCombatFrame,
        services,
        { kind: "enter" },
      );
      if (use === "omitted") {
        assert.ok(getTotalDrawsAny(resolveRes.state.rng) > getTotalDrawsAny(state.rng));
        continue;
      }
      assert.equal(resolveRes.step.kind, "complete");
      if (resolveRes.step.kind === "complete") {
        assert.equal(resolveRes.step.result.payload["skipped"], "immune_to_mental_creatures");
      }
      assert.equal(JSON.stringify(resolveRes.state.rng), rngBefore);

      assert.equal(resolveRes.state.board!.possessions[item.id]!.zone, use === "single_use" ? "removed" : "owned");
    }
  }
});

check(91, "squad cannot declare the co-located attacker's possession", () => {
  const { state, services } = makeFixture();
  Object.assign(state.board!.possessions["pos_dual_mode"]!, { ownerOperativeId: "op_heg_01" });
  const frame = { ...squadFrame(["op_ins_01"]), returnStage: "engage" as const };
  const engage = handleOperativeCombatFrame(state, frame, services, enter);
  assert.equal(engage.step.kind, "await");
  const visible = projectPrompts({ ...engage.state, activeDecisionWindow: engage.step.decision }, "hegemony").visiblePrompts[0]!;
  assert.equal(visible.context["attackerIds"], undefined);
  const view = { viewerRole: "hegemony", phase: "opposing_search", planets: [{ id: "pln_01", environs: [{
    id: "env_urban", operatives: Object.values(state.board!.operatives).map(op => ({ ...op,
      ownedPossessionIds: op.id === "op_heg_01" ? ["pos_dual_mode"] : [] })) }] }] } as unknown as ObservedState;
  const rules = { ...createSyntheticPublicCatalog(), ruleset: services.context.ruleset.config,
    possessions: services.context.campaign.possessions.possessions };
  const actions = createIntentKernel().legalFor(view, visible, rules);
  assert.equal(actions.mode, "composed");
  const draft = { mode: "firefight", objective: "kill" };
  assert.equal(actions.builder.describe(draft).canCommit, true);
  assert.equal(actions.builder.describe({ ...draft, declaredItemIds: ["pos_dual_mode"] }).canCommit, false);
  const res = handleOperativeCombatFrame(state, frame, services, { kind: "action", role: "hegemony",
    action: { kind: "opcombat.engage", payload: { objective: "kill", declaredItemIds: ["pos_dual_mode"] } } });
  assert.equal(res.step.kind, "fault");
  assert.deepEqual(res.state.rng, state.rng);
});

check(92, "unique encounter fallback controls the ignore-event trigger and first-use response", () => {
  const { state, context } = makeFixture();
  // 4-case resolveProvinceCreatureEncounter
  // Case 1: native unique unused
  const c1 = resolveProvinceCreatureEncounter(state, "cr_unique_beast", "env_urban", "insurgent", context, {
    kind: "security_drones",
    creatureId: "cr_security_drones",
  });
  assert.deepEqual(c1, { kind: "creature", creatureId: "cr_unique_beast" });

  const defeatedState: GameState = {
    ...state,
    board: { ...state.board!, oncePerGameCreaturesUsed: ["cr_unique_beast"] },
  };
  // Case 2: defeated unique + security_drones + opponent (hegemony) controls planet
  const c2 = resolveProvinceCreatureEncounter(defeatedState, "cr_unique_beast", "env_urban", "insurgent", context, {
    kind: "security_drones",
    creatureId: "cr_security_drones",
  });
  assert.deepEqual(c2, { kind: "security_drones", creatureId: "cr_security_drones" });

  // Case 3: defeated unique + zero fallback
  const c3 = resolveProvinceCreatureEncounter(defeatedState, "cr_unique_beast", "env_urban", "insurgent", context, null);
  assert.deepEqual(c3, { kind: "none", reason: "once_per_game_no_fallback" });

  // Case 4: defeated unique + security_drones + planet NOT controlled by opponent (hegemony acting on hegemony planet)
  const c4 = resolveProvinceCreatureEncounter(defeatedState, "cr_unique_beast", "env_urban", "hegemony", context, {
    kind: "security_drones",
    creatureId: "cr_security_drones",
  });
  assert.deepEqual(c4, { kind: "none", reason: "fallback_control_ineligible" });

  const f = fixture(["G"]);
  Object.assign(f.campaign.galaxy, { sentryFallbacks: { one: "cr_security_drones" }, creatures: context.campaign.galaxy.creatures });
  Object.assign(f.campaign.galaxy.systems[0]!.planets[0]!.environs[0]!, { creatureId: null });
  Object.assign(f.state.board!.environs["e"]!.missionPhaseFlags, { usedFirstIgnoreEventTagsByGroup: {} });
  Object.assign(f.campaign.events[0]!.urban.event, { id: "encounter", tags: ["creature"], fallbackTags: ["security_drones"],
    effects: [{ kind: "trigger_creature_encounter", fallbackDroneCount: 1, fallbackRequiresOpponentControl: true }] });
  Object.assign(f.mode, { trigger: "on_action_card_drawn", durability: breakdown,
    effects: [{ kind: "ignore_event", eventTags: ["security_drones"], uses: "first" }] });
  const prompt = handleMissionCardFrame({ ...f.state, rng: combatSeed(1) }, card, f.services, enter);
  assert.ok(prompt.step.kind === "await" && prompt.step.decision.mode === "single");
  const response = handleMissionCardFrame(prompt.state, card, f.services, { kind: "action", role: "insurgent",
    action: { kind: "item.respond", payload: { possessionId: "item", modeId: "mode" } } });
  assert.equal(response.step.kind, "continue");
  assert.equal(getTotalDrawsAny(response.state.rng) - getTotalDrawsAny(prompt.state.rng), 1);
  assert.deepEqual([prompt.step.decision.prompt.context["triggerKey"], Reflect.get(response.step.frame, "eventFired")],
    ["event:security_drones", true]);
});

check(93, "sovereigns take squad wounds alone or beside operatives and leave play on capture", () => {
  const { state, services, context } = makeFixture();
  Object.assign(context.campaign.sovereigns![0]!, { endurance: 32 });
  const board = state.board as ProvinceBoard;
  const seen = new Set<string>();
  for (const defenders of [["sov_01"], ["op_ins_01", "sov_01"]]) {
    const frame = squadFrame(defenders);
    const profile = buildOperativeCombatProfile(state, { ...frame, ...frame.modifiers }, context);
    assert.equal(profile.activeDefenderCombat, defenders.length === 1 ? 4 : 7);
    for (let seed = 1; seed <= 36; seed++) {
      const hit = handleOperativeCombatFrame({ ...state, rng: createRngForTier("province", seed) }, frame, services, enter);
      assert.notEqual(hit.step.kind, "fault");
      const after = (hit.state.board as ProvinceBoard).province.sovereigns["sov_01"]!;
      if (after.wounds! > 0) {
        seen.add("wounds");
        assert.equal(resolveCombatParticipant(hit.state, "sov_01", context)?.combat, Math.max(0, 4 - after.wounds!));
      }
      if (hit.step.kind === "await" && hit.step.decision.mode === "single" &&
          hit.step.decision.prompt.kind === "opcombat.allocateWounds") seen.add("mixed");
      const capture = handleOperativeCombatFrame({ ...state, rng: createRngForTier("province", seed) },
        { ...frame, objective: "capture" }, services, enter);
      const target = (capture.state.board as ProvinceBoard).province.sovereigns["sov_01"]!;
      if (target.capturedOrRemoved) {
        assert.equal(target.status, "removed");
        assert.equal(capture.state.board!.operatives["sov_01"], undefined);
        seen.add("capture");
      }
    }
  }
  assert.equal(board.province.sovereigns["sov_01"]!.wounds, 0);
  assert.deepEqual([...seen].sort(), ["capture", "mixed", "wounds"]);
});

check(94, "capture and break-off probabilities and eight live creature roll schedules", () => {
  assert.deepEqual(combatOdds(10, "none").captureProbability, { numerator: 5, denominator: 9 });
  assert.deepEqual(combatOdds(1, "none").captureProbability, { numerator: 0, denominator: 1 });
  assert.deepEqual(combatOdds(10, "all").captureProbability, { numerator: 7, denominator: 18 });
  for (const attackDicePerRound of [1, 2]) for (const defendersCanFightBack of [false, true]) for (const self of [false, true]) {
    const { state, services, context } = makeFixture();
    const creature = context.campaign.galaxy.creatures.find(c => c.id === "cr_unique_beast")!;
    Object.assign(creature, { attackDicePerRound, defendersCanFightBack, breakOff: "not_first_round",
      ...(self && { selfWoundColumn: 0 }) });
    const { view, catalog } = combatFixture(10);
    const live = { ...catalog, creatures: [creature] };
    const params = { source: "creature", creatureId: creature.id, environId: "e", activeDefenderIds: ["b"] } as const;
    assert.deepEqual(previewBreakOff(view, live, { ...params, attempt: "all", round: 1 }), { kind: "unknown", reason: "not_applicable" });
    assert.equal(previewBreakOff(view, live, { ...params, attempt: "all", round: 2 }).kind, "exact");
    const odds = previewOperativeCombatRound(view, live, { ...params, mode: "hand_to_hand", objective: "kill", round: 2 });
    assert.equal(odds.kind, "exact");
    const round = handleOperativeCombatFrame(state, { ...mentalFrame, round: 2, returnStage: "resolve_round",
      modifiers: { creatureId: creature.id } }, services, enter);
    assert.notEqual(round.step.kind, "fault");
    assert.equal(getTotalDrawsAny(round.state.rng) - getTotalDrawsAny(state.rng),
      attackDicePerRound + Number(defendersCanFightBack) + Number(self));
  }
});

check(95, "Sovereign combat participant, wounded combat=0, markParticipantActed, and BigInt resident/creature scaling", () => {
  const { state, context } = makeFixture();

  // Summoned sovereign combat = Math.max(0, 4 - 0) = 4
  const sovPart = resolveCombatParticipant(state, "sov_01", context);
  assert.ok(sovPart !== null && sovPart.kind === "sovereign");
  assert.equal(sovPart.combat, 4);
  assert.equal(sovPart.alive, true);

  // markParticipantActed sets performedActiveActionThisTurn on sovereign
  const actedState = markParticipantActed(state, "sov_01");
  const pBoard = actedState.board as unknown as ProvinceBoard;
  assert.equal(pBoard.province.sovereigns["sov_01"]!.performedActiveActionThisTurn, true);

  // BigInt resident scaling exact floor & ceil vectors
  assert.equal(scaleResidentCombatBigInt(3, 3_002_399_751_580_333n, 4_503_599_627_370_500n, "down"), 1n);
  assert.equal(scaleResidentCombatBigInt(3, 3_002_399_751_580_331n, 4_503_599_627_370_496n, "up"), 3n);

  // Canonical manifest-order last-wins residentsScale ([A, B] and [B, A] both yield B = 1/3 -> 2)
  const resAB = buildOperativeCombatProfile(
    state,
    {
      source: "hostile_residents",
      environId: "env_urban",
      speciesId: "sp_01",
      activeDefenderIds: ["op_ins_01"],
      defenderDeclaredItemIds: ["pos_scale_a", "pos_scale_b"],
    },
    context,
  );
  const resBA = buildOperativeCombatProfile(
    state,
    {
      source: "hostile_residents",
      environId: "env_urban",
      speciesId: "sp_01",
      activeDefenderIds: ["op_ins_01"],
      defenderDeclaredItemIds: ["pos_scale_b", "pos_scale_a"],
    },
    context,
  );
  assert.equal(resAB.attackerCombat, 2);
  assert.equal(resBA.attackerCombat, 2);

  Object.assign(context.campaign.galaxy.speciesProfiles![0]!, { combat: 3 });
  Object.assign(context.campaign.characters[0]!, { combat: 1 });
  const scale = context.campaign.possessions.possessions.find(p => p.id === "pos_scale_a")!.modes[0]!.effects[0]!;
  for (const [numerator, denominator, rounding, column] of [
    [3_002_399_751_580_333, 4_503_599_627_370_500, "down", 4],
    [3_002_399_751_580_331, 4_503_599_627_370_496, "up", 6],
  ] as const) {
    Object.assign(scale, { numerator, denominator, rounding });
    const profile = buildOperativeCombatProfile(state, {
      source: "hostile_residents", environId: "env_urban", speciesId: "sp_01",
      activeDefenderIds: ["op_ins_01"], defenderDeclaredItemIds: ["pos_scale_a"],
    }, context);
    assert.equal(profile.baseColumn, column);
  }

  // computeEffectiveCreatureCombatBigInt: 0n-floored signed growth.strength
  const negGrowthCreature: CreatureDef = {
    id: "cr_neg",
    name: "Fading Beast",
    attackStat: "combat",
    combat: 1,
    endurance: 3,
    combatMode: "hand_to_hand",
    breakOff: "normal",
    growth: { fromRound: 1, everyRounds: 1, strength: -2, endurance: 0 },
  };
  assert.equal(computeEffectiveCreatureCombatBigInt(negGrowthCreature, 1, 0, ["op_ins_01"], state, context), 0n);

  // resolveCreatureMaxGroupStat includes passive authored trait (+1 navigation -> 4 + 1 = 5)
  assert.equal(resolveCreatureMaxGroupStat(state, ["op_ins_01"], "navigation", context), 5);

  // normalizeProvinceActiveDefenders: excludes disabled, canonicalizes operative before sovereign
  const disabledState: GameState = {
    ...state,
    board: {
      ...state.board!,
      operatives: {
        ...state.board!.operatives,
        op_ins_02: { ...state.board!.operatives["op_ins_02"]!, disabledThisPhase: true },
      },
    },
  };
  assert.deepEqual(
    normalizeProvinceActiveDefenders(disabledState, ["sov_01", "op_ins_01", "op_ins_02"], ["sov_01", "op_ins_01", "op_ins_02"], context),
    ["op_ins_01", "sov_01"],
  );
  assert.deepEqual(
    normalizeProvinceActiveDefenders(disabledState, ["op_ins_01", "op_ins_02"], ["op_ins_02"], context),
    ["op_ins_01"],
  );

  // BigInt cancellation in buildOperativeCombatProfile
  const bigCancel = buildOperativeCombatProfile(
    state,
    {
      source: "operatives",
      environId: "env_urban",
      attackerComponents: [Number.MAX_SAFE_INTEGER, 2],
      defenderComponents: [Number.MAX_SAFE_INTEGER],
    },
    context,
  );
  assert.equal(bigCancel.diff, 2);
  assert.equal(bigCancel.baseColumn, 6);

  // selectPostCasualtyOperativeCombatDecision detects sole disabled defender
  const soleDisabledDecision = selectPostCasualtyOperativeCombatDecision(
    disabledState,
    {
      source: "operatives",
      attackerIds: ["op_heg_01"],
      defenderIds: ["op_ins_02"],
      attackerRole: "hegemony",
      defenderRole: "insurgent",
      round: 1,
    },
    context,
  );
  assert.deepEqual(soleDisabledDecision, {
    kind: "resolve_disabled",
    targetId: "op_ins_02",
    victorRole: "hegemony",
  });
});

check(96, "catalog order freezes mode eligibility before activation and saturation", () => {
  for (const ids of [["item", "second"], ["second", "item"]]) {
    const f = fixture(["G"]);
    Object.assign(f.campaign.characters[0]!, { combat: 2 });
    const second = structuredClone(f.campaign.possessions.possessions[0]!);
    second.id = "second";
    Object.assign(f.mode, { trigger: "on_declare_mission", effects: [deltaEffect(8),
      { kind: "wound_operative", target: "active_actor", wounds: 1, chooser: "phasing" }] });
    Object.assign(second.modes[0]!, { trigger: "on_declare_mission", effects: [deltaEffect(-8)],
      when: { kind: "actor_min_stat", stat: "combat", min: 2 } });
    f.campaign.possessions.possessions.push(second);
    Object.assign(f.state.board!.possessions, { second: { ...f.state.board!.possessions["item"], id: "second" } });
    Object.assign(f.group, { bonusDrawDelta: 16 });
    assert.equal([8,8,8,-8].reduce(accumulateGroupBonusDrawDelta, 0), 8);
    const r = reserve(f, f.state, ids);
    assert.equal(r.state.board!.operatives["op"]!.wounds, 1);
    assert.equal(r.count, 8);
    assert.equal(r.state.board!.missionGroups[f.group.id]!.bonusDrawDelta, 8);
    const def = f.campaign.possessions.possessions[0]!;
    def.modes.unshift({ ...f.mode, id: "first" });
    assert.equal(resolveEligibleDeclaredMissionMode(f.state, "item", f.ctx)?.mode.id, "first");
    Object.assign(def.modes[0]!, { when: { kind: "actor_role", role: "hegemony" } });
    assert.equal(resolveEligibleDeclaredMissionMode(f.state, "item", f.ctx)?.mode.id, "mode");
  }
});

check(97, "three-group bonus continuation survives interruption or terminates on blocking", () => {
  for (const block of [false, true]) {
    const { state, frame, services, campaign } = fixture(["G", "F", "T"]);
    assert.equal(handleMissionEnvironFrame(state, frame, services, order(["grp_9", "grp_9", "grp_7"])).step.kind, "fault");
    campaign.missions[1]!.bonusDrawFormula.terms[0]!.value = 1;
    let current = deck(state), parent = frame;
    const ids = [...frame.remainingGroupIds];
    while (ids.length) {
      const prompt = handleMissionEnvironFrame(current, parent, services, enter);
      assert.equal(prompt.step.kind, "await");
      assert.equal(prompt.step.frame.kind, "mission_environ");
      assert.equal(prompt.step.decision.mode, "single");
      assert.deepEqual(prompt.step.decision.prompt.context["groupIds"], ids);
      const push = handleMissionEnvironFrame(prompt.state, prompt.step.frame, services, order(ids));
      assert.equal(push.step.kind, "push");
      assert.equal(push.step.child.kind, "bonus_draw_batch");
      assert.equal(push.step.parent.kind, "mission_environ");
      assert.equal(push.step.child.groupId, ids.shift());
      const middle = push.step.child.groupId === "grp_8";
      const b = push.state.board!, env = b.environs["e"]!;
      const interrupted = block && middle ? { ...push.state, board: { ...b, environs: { e: { ...env,
        missionPhaseFlags: { ...env.missionPhaseFlags, blockBonusDraws: true } } } } } : push.state;
      const saved = middle ? reload(interrupted, push.step.parent, push.step.child) : push.state;
      const done = handleBonusDrawBatchFrame(saved, middle ? saved.frameStack!.at(-1) as BonusDrawBatchFrame : push.step.child, services, enter);
      assert.equal(done.step.kind, "complete");
      const restoredParent = middle ? saved.frameStack![0] as MissionEnvironFrame : push.step.parent;
      const next = handleMissionEnvironFrame(done.state, restoredParent, services, { kind: "child_complete", result: done.step.result });
      assert.equal(next.step.kind, "continue");
      assert.equal(next.step.frame.kind, "mission_environ");
      parent = next.step.frame;
      current = next.state;
      if (block && middle) {
        assert.deepEqual(Reflect.get(parent, "remainingBonusGroupIds"), []);
        assert.deepEqual(ids, ["grp_7"]);
        break;
      }
    }
    const end = handleMissionEnvironFrame(current, parent, services, enter);
    assert.equal(end.step.kind, "push");
    assert.equal(end.step.child.kind, "mission_cleanup");
    const first = handleMissionCleanupFrame(end.state, end.step.child, services, enter);
    assert.equal(first.step.kind, "await");
    assert.equal(first.step.decision.mode, "single");
    assert.equal(first.step.decision.prompt.context["groupId"], "grp_9");
    let result = first;
    for (const id of ["grp_9","grp_8","grp_7"]) {
      assert.ok(result.step.kind === "await" && result.step.decision.mode === "single" && result.step.frame.kind === "mission_cleanup");
      assert.equal(result.step.decision.prompt.context["groupId"], id);
      const resume = handleMissionCleanupFrame(result.state, result.step.frame, services, pick);
      assert.ok(resume.step.kind === "continue" && resume.step.frame.kind === "mission_cleanup");
      result = handleMissionCleanupFrame(resume.state, resume.step.frame, services, enter);
    }
    assert.equal(result.step.kind, "complete");
  }
});

check(98, "non-phasing failure and abort choices resume once and wound the chosen member", () => {
  for (const abort of [false, true]) {
    const f = fixture(["G"]);
    const sign = abort ? "toward_hegemony" : "toward_insurgent";
    const effects = [{ ...choice, chooser: "non_phasing", options: [{ id: "one", effects: [
      { kind: "shift_loyalty", direction: sign, delta: 1, allowTriggerRebellion: false }] }, { id: "two", effects: [] }] }];
    Object.assign(f.campaign.missions[0]!, abort ? { onAbortEffects: effects } : { onFailureEffects: effects });
    if (abort) Object.assign(f.state.board!.operatives["op"]!, { lane: "eliminated", environId: null });
    const paused = handleMissionCleanupFrame(f.state, cleanup, f.services, enter);
    assert.ok(paused.step.kind === "await" && paused.step.decision.mode === "single");
    assert.equal(paused.step.decision.prompt.role, "hegemony");
    const saved = reload(paused.state, paused.step.frame);
    const resumed = handleMissionCleanupFrame(saved, saved.frameStack![0] as MissionCleanupFrame, f.services,
      { ...pick, role: "hegemony" });
    assert.equal(resumed.state.board!.planets["p"]!.loyalty, abort ? 1 : -1);
  }
  const f = fixture(["G"]);
  Object.assign(f.group, { memberIds: ["op", "two"] });
  Object.assign(f.state.board!.operatives, { two: { ...f.state.board!.operatives["op"], id: "two" } });
  f.campaign.characters.push({ ...f.campaign.characters[0]!, id: "two" });
  Object.assign(f.campaign.events[0]!.urban.event, { id: "mishap", tags: [], effects: [
    { kind: "wound_operative", wounds: 1, target: "mission_group", chooser: "phasing" }] });
  const target = handleMissionCardFrame(f.state, card, f.services, enter);
  assert.ok(target.step.kind === "await" && target.step.decision.mode === "single" && target.step.frame.kind === "mission_card");
  const done = handleMissionCardFrame(target.state, target.step.frame, f.services, { kind: "action", role: "insurgent",
    action: { kind: "missions.chooseTarget", payload: { targetId: "two" } } });
  assert.equal(done.state.board!.operatives["two"]!.wounds, 1);
  const prompt = target.step.decision.prompt.context;
  assert.deepEqual([prompt["targetEffect"], prompt["requiredCount"]], ["wound", 1]);
  const catalog = { ...createSyntheticPublicCatalog(), ruleset: f.services.context.ruleset.config };
  const actions = createIntentKernel().legalFor(DECISION_FIXTURES["ops.move"].observed, target.step.decision.prompt, catalog);
  assert.equal(actions.mode, "composed");
  assert.match(actions.builder.describe({}).options[0]!.label, /^Wound .+ \(1 of 1\)$/);
});

check(99, "last member transfers to military leadership and resumes the abort choice", () => {
  const { state, services, campaign, group } = fixture(["D"]);
  const leaderChar = campaign.characters[0]!;
  Object.assign(leaderChar, { leadership: 2, groundLeadership: 2 });
  Object.assign(campaign.missions[0]!, { onAbortEffects: [{ ...choice, options: [{ id: "opt_shift_ins", effects: [
    { kind: "shift_loyalty", delta: 1, direction: "toward_insurgent", allowTriggerRebellion: false }] }, { id: "other", effects: [] }] }] });
  const envId = "e";
  const units = ["insurgent", "hegemony"].map((role, i) => ({ id: "u" + i, templateId: "tpl" + i, role,
    environId: envId, status: "on_map", creationOrdinal: i + 1, revealed: true, movedThisSegment: false, reactedThisSegment: false }));
  Object.assign(campaign, { units: units.map(u => ({ id: u.templateId, role: u.role, environCombat: 2, spaceCombat: 1, mobile: true })) });
  Object.assign(state.board!, { units: Object.fromEntries(units.map(u => [u.id, u])) });
  const frame: MilitaryCombatFrame = {
    kind: "military_combat",
    frameId: "frm_mil_abort_1",
    phasingRole: "insurgent",
    remainingEnvironIds: [],
    currentEnvironId: envId,
    declarationStage: "name_leaders",
    attackerRole: "insurgent",
    attackerLeaderId: null,
    defenderLeaderId: null,
    revealGrantIds: [],
    frozenInputs: { leaderStep: "attacker" },
    rolledLosses: null,
  };

  // Name the sole member of grp_last_member_1 as attacker leader
  const step1 = militaryCombatFrameHandler(state, frame, services, {
    kind: "action",
    role: "insurgent",
    action: { kind: "combat.nameLeader", payload: { leaderId: leaderChar.id } },
  });

  // Must suspend on event.chooseOption for the genuine abort choice
  assert.equal(step1.step.kind, "await");
  assert.equal(step1.step.decision.mode, "single");
  assert.equal(step1.step.decision.prompt.kind, "event.chooseOption");
  assert.equal(step1.step.decision.prompt.context["continuationStage"], "abort");
  assert.equal(step1.state.board!.operatives[leaderChar.id]!.lane, "military_stack");
  assert.equal(step1.state.board!.missionGroups[group.id]!.aborted, true);
  assert.ok(
    (step1.state.events ?? []).some(
      (ev) => ev.kind === "mission.aborted" && Array.isArray(ev.payload["abortedGroupIds"]) &&
        (ev.payload["abortedGroupIds"] as readonly unknown[]).includes(group.id),
    ),
    "Expected mission.aborted event to be emitted by dispatchProvinceAbort",
  );


  const restoredState = reload(step1.state, step1.step.frame);
  const restoredFrame = restoredState.frameStack![0] as MilitaryCombatFrame;

  // Submit the abort choice after restore
  const step2 = militaryCombatFrameHandler(restoredState, restoredFrame, services, {
    kind: "action",
    role: "insurgent",
    action: { kind: "event.chooseOption", payload: { optionId: "opt_shift_ins" } },
  });

  assert.equal(step2.step.kind, "continue");
  const resumedFrame = step2.step.frame as MilitaryCombatFrame;
  assert.equal(resumedFrame.declarationStage, "name_leaders");
  assert.equal(resumedFrame.frozenInputs?.["leaderStep"], "defender");
  assert.equal(resumedFrame.frozenInputs?.["pendingAbort"], undefined);
  assert.equal(step2.state.board!.planets["p"]!.loyalty, -1);

});

check(100, "Intel negation completes without success, failure or abort in four continuations", () => {
  const f = fixture(["I"], false, true, "hegemony");
  const { group, state, services } = f;
  const wound = (wounds: number) => [{ kind: "wound_operative", target: "mission_group", chooser: "phasing", wounds }];
  Object.assign(f.campaign.missions[0]!, { onFailureEffects: wound(1), onAbortEffects: wound(2),
    outcomesByLetterCount: { "1": wound(3), "2": wound(3) } });
  Object.assign(group, { accumulatedLetters: 1 });
  Object.assign(f.mode, { trigger: "on_opponent_mission_success", effects: [{ kind: "negate_mission", codes: ["I"], scope: "same_environ" }] });
  Object.assign(state.board!.operatives, { responder: { ...state.board!.operatives["op"], id: "responder", role: "insurgent" } });
  Object.assign(state.board!.possessions["item"]!, { ownerOperativeId: "responder" });
  Object.assign(f.campaign.events[0]!.urban, { letters: ["I"] });
  const bank: MissionGroupResolutionFrame = { ...group, kind: "mission_group_resolution", frameId: "bank", groupId: group.id, bankedState: "pending" };
  const bonus: BonusDrawBatchFrame = { kind: "bonus_draw_batch", frameId: "bonus", groupId: group.id, environId: "e",
    reservedCardIds: [], resolvedLetters: 0, failureEffectStatus: "pending" };
  const game = deck(state);
  const offer = [
    handleMissionCardFrame(game, { ...card, eventCursor: 1, frozenMatchingGroupIds: [group.id] }, services, enter),
    handleMissionGroupResolutionFrame(game, bank, services, { kind: "action", role: "hegemony",
      action: { kind: "missions.bankOrContinue", payload: { decision: "bank" } } }),
    handleBonusDrawBatchFrame(game, bonus, services, enter),
    handleMissionCleanupFrame(game, cleanup, services, enter),
  ];
  for (const r of offer) {
    assert.ok(r.step.kind === "await" && r.step.decision.mode === "single");
    assert.equal(r.step.decision.prompt.kind, "item.respond");
    const saved = reload(r.state, r.step.frame);
    const frame = saved.frameStack![0]!;
    const reply = { kind: "action", role: "insurgent", action: { kind: "item.respond", payload: { possessionId: "item" } } } as const;
    const done = frame.kind === "mission_card" ? handleMissionCardFrame(saved, frame, services, reply) :
      frame.kind === "mission_group_resolution" ? handleMissionGroupResolutionFrame(saved, frame, services, reply) :
      frame.kind === "bonus_draw_batch" ? handleBonusDrawBatchFrame(saved, frame, services, reply) :
      handleMissionCleanupFrame(saved, frame as MissionCleanupFrame, services, reply);
    const g = done.state.board!.missionGroups[group.id]!;
    assert.equal(done.state.board!.operatives["op"]!.wounds, 0);
    assert.deepEqual([g.banked, g.completed, g.aborted], [true, true, false], frame.kind);
    assert.equal(done.state.events?.some(e => e.kind === "mission.aborted"), false);
  }
});

check(101, "repeated random aborts are absorbed across a checkpoint, genuine aborts bypass the shield", () => {
  for (const dice of [false, true]) {
    const f = fixture(["G"], dice, true);
    const grant = (state: GameState) => {
      if (!dice) return handleMissionCardFrame(state, card, f.services, enter);
      const rolled = handleMissionEnvironFrame(state, { ...f.frame, drawLimit: 1, stopReason: null }, f.services,
        { kind: "action", role: "insurgent", action: { kind: "missions.drawOrStop", payload: { decision: "draw" } } });
      assert.ok(rolled.step.kind === "continue" && rolled.step.frame.kind === "mission_environ");
      return handleMissionEnvironFrame(rolled.state, rolled.step.frame, f.services, enter);
    };
    const first = grant(f.state);
    const twice = grant(first.state);
    const current = (s: GameState) => s.board!.missionGroups[f.group.id]!;
    const absorbed = dispatchProvinceAbort(twice.state, current(twice.state), f.ctx, true);
    assert.equal(absorbed.events[0]?.kind, "mission.abort_shield_absorbed");
    const saved = reload(absorbed.state, f.frame);
    const second = dispatchProvinceAbort(saved, current(saved), f.ctx, true);
    assert.equal(second.events[0]?.kind, "mission.abort_shield_absorbed");
    assert.equal(current(second.state).aborted, false);
    for (const r of [dispatchProvinceAbort(second.state, current(second.state), f.ctx, false),
      dispatchProvinceAbort(f.state, f.group, f.ctx, true)]) assert.equal(current(r.state).aborted, true);
  }
});

check(102, "conditional hound and non-stat relay activation", () => {
  relay("opposing_search", "search");
  for (const terrain of ["urban", "wild", "fire"]) {
    const { state, context } = makeFixture();
    const env = context.campaign.galaxy.systems[0]!.planets[0]!.environs.find(e => e.id === "env_urban")!;
    Object.assign(env, { environType: terrain });
    const id = "pos_kestrel_hound";
    const result = resolveEligibleDeclaredSearchMode(state, id,
      { actorRole: "hegemony", environId: env.id, searcherKind: "operative" }, context);
    assert.equal(result.ok, terrain !== "urban");
    const profile = buildSearchProfile(state, { environId: env.id, searchType: "operative",
      searchingRole: "hegemony", searcherIds: ["op_heg_01"], declaredSearcherItemIds: [id] }, context);
    assert.equal(profile.searchValue, terrain === "urban" ? 3 : 4);
  }
});

check(103, "one and two letter subversion across six terrains, protected units and exhausted pools", () => {
  for (const terrain of ["urban", "wild", "air", "fire", "liquid", "subterranean"] as const) {
    for (const letters of [1, 2]) for (const capacity of [0, 1]) {
      const { state, context, board } = court();
      const category = letters === 1 ? "insurgent_garrison" : "insurgent_mobile";
      const template = context.campaign.units[0]!;
      const spawn = { ...template, category, unitClass: letters === 1 ? "garrison" : "detachment",
        environAffinity: terrain, recruitmentSources: ["local_rebellion"] };
      const foe = { ...template, id: "enemy", role: "hegemony", category: "line", unitClass: "ground" };
      Object.assign(context.campaign, { units: [{ ...spawn, id: "space", unitClass: "space" },
        { ...spawn, id: "elite", unitClass: "elite" }, spawn, foe] });
      Object.assign(context.campaign.galaxy.systems[0]!.planets[0]!.environs[0]!, { environType: terrain });
      Object.assign(board.province.economy, { poolRemainingByTemplate: { local: capacity, enemy: 0, space: 1, elite: 1 } });
      Object.assign(board.units, { enemy: { id: "enemy", role: "hegemony", status: "on_map",
        environId: "source_e", templateId: "enemy", creationOrdinal: 1 } });
      const run = () => executeEffects([{ kind: "subvert_enemy_units", chooser: "non_phasing",
        removeOptions: [{ unitCategory: "line", count: 1 }], spawnUnitCategory: category, matchEnvironType: true,
        onOverStack: "withhold" }], state, { ruleContext: context, actorRole: "insurgent", missionCode: "T", environId: "source_e" });
      const result = run();
      assert.deepEqual(Object.values(result.state.board!.units).map(u => [u.templateId, u.environAffinity]),
        capacity ? [["local", terrain]] : []);
      for (const cls of ["specialist_ambush", "elite"]) {
        foe.unitClass = cls;
        assert.deepEqual(run().state.board!.units, board.units);
      }
    }
  }
});

check(104, "creation order survives deferred cleanup and loyalty clamps", () => {
  for (const start of [8, 9]) {
    const f = fixture(["A", "F"]);
    const groups = Object.values(f.state.board!.missionGroups).sort((a,b) => a.creationOrdinal! - b.creationOrdinal!);
    const one = "grp_" + start, two = "grp_" + (start + 1);
    Object.assign(f.state.board!, { missionGroups: { [two]: { ...groups[1], id: two, accumulatedLetters: 1 },
      [one]: { ...groups[0], id: one } } });
    Object.assign(f.campaign.missions[1]!, { outcomesByLetterCount: { "1": [
      { kind: "wound_operative", target: "any_mission_operative_in_environ", chooser: "phasing", wounds: 1 }] } });
    const a = handleMissionCleanupFrame(f.state, cleanup, f.services, enter);
    assert.ok(a.step.kind === "await" && a.step.decision.mode === "single" && a.step.frame.kind === "mission_cleanup");
    assert.equal(a.step.decision.prompt.context["groupId"], one);
    const b = handleMissionCleanupFrame(a.state, a.step.frame, f.services, pick);
    assert.ok(b.step.kind === "continue" && b.step.frame.kind === "mission_cleanup");
    const c = handleMissionCleanupFrame(b.state, b.step.frame, f.services, enter);
    assert.ok(c.step.kind === "await" && c.step.decision.mode === "single" && c.step.frame.kind === "mission_cleanup");
    assert.equal(c.step.decision.prompt.kind, "missions.chooseTarget");
    const d = handleMissionCleanupFrame(c.state, c.step.frame, f.services, { kind: "action", role: "insurgent",
      action: { kind: "missions.chooseTarget", payload: { targetId: "op" } } });
    assert.ok(d.step.kind === "continue" && d.step.frame.kind === "mission_cleanup");
    assert.equal(handleMissionCleanupFrame(d.state, d.step.frame, f.services, enter).step.kind, "complete");
    assert.equal(d.state.board!.operatives["op"]!.wounds, 1);
  }
  for (const role of ["insurgent", "hegemony"] as const) {
    const f = fixture(["D","E"], false, false, role);
    const sign = role === "insurgent" ? -1 : 1;
    Object.assign(f.state.board!.planets["p"]!, { loyalty: 2 * sign });
    Object.assign(f.group, { accumulatedLetters: 1 });
    Object.assign(f.campaign.missions[0]!, { outcomesByLetterCount: { "1": [{ kind: "shift_loyalty", delta: 1,
      direction: "toward_" + role, allowTriggerRebellion: false }] } });
    const result = handleMissionCleanupFrame(f.state, cleanup, f.services, enter);
    assert.equal(result.state.board!.planets["p"]!.loyalty, sign);
  }
});

check(105, "unit-dependent squad ranking, event generation, survivors and ambush exclusions", () => {
  for (const source of ["search", "post_elimination"] as const) {
    for (const candidates of [[weak,strong],[strong,weak]]) {
      const r = resolveUnitDependentSquadProfile({ source, candidates }, expanded);
      assert.deepEqual([r.selectedUnitId, r.combat, r.endurance], ["v",12,8]);
    }
    assert.equal(resolveUnitDependentSquadProfile({ source, candidates: [] }, expanded).skipped, true);
  }
  for (const context of ["military_search","character_search","random_event_squad","hq_sweep"] as const) {
    assert.equal(evaluateSpecialistAmbushTrigger({ context, searchSucceeded: true, foundOpposingOperatives: true,
      hasSpecialistAmbushInEnviron: true }).triggersMutualWipeout, context === "military_search" || context === "character_search");
  }
  const f = fixture(["G"]);
  Object.assign(f.services.context.ruleset.config.variantFlags, { unitDependentSquadGeneration: true });
  Object.assign(f.campaign, { units: [{ id: "line", environCombat: 5, spaceCombat: 4, unitClass: "ground" }] });
  const run = () => handleMissionCardFrame(f.state, { ...card, processedTargetIds: [f.group.id] }, f.services,
    { kind: "action", role: "hegemony", action: { kind: "event.chooseForce", payload: { force: "squad" } } });
  const none = run();
  assert.equal(none.step.kind, "continue");
  assert.deepEqual(none.state.rng, f.state.rng);
  Object.assign(f.state.board!.units, { v: { id: "v", templateId: "line", role: "hegemony", status: "on_map", environId: "e" } });
  const event = run();
  assert.ok(event.step.kind === "push" && event.step.child.kind === "operative_combat");
  const profile = Reflect.get(event.step.child, "resolvedSquadProfile");
  assert.deepEqual([profile.combat, profile.endurance, profile.hasLeaderBonus], [12, 8, false]);
  Object.assign(f.campaign.events[0]!.urban.event, { id: "forced", tags: [], effects: [{ kind: "found_attack", attackers: "squad" }] });
  const forced = handleMissionCardFrame(f.state, card, f.services, enter);
  assert.ok(forced.step.kind === "push" && forced.step.child.kind === "operative_combat");
  assert.deepEqual(Reflect.get(forced.step.child, "resolvedSquadProfile"), profile);

  const search = makeFixture();
  Object.assign(search.context, { ruleset: { ...search.context.ruleset, config: { ...search.context.ruleset.config,
    variantFlags: { ...defaults.variantFlags, unitDependentSquadGeneration: true } } } });
  Object.assign(search.context.campaign.units[0]!, { environCombat: 5, spaceCombat: 4 });
  Object.assign(search.context.ruleset.config, { tableOverrides: { search: Object.fromEntries(
    ["<=1","2-3","4-5","6-7",">=8"].flatMap(row => ["2-3","4-6"].map(col => [row + ":" + col, "Found"]))) } });
  const runSearch = (type: "military" | "operative", specialist: boolean) => {
    const b = search.state.board!;
    const units = specialist ? b.units : { u_heg_1: b.units["u_heg_1"]! };
    const game = { ...search.state, board: { ...b, units } };
    const declare = handleSearchFrame(game, { kind: "search", frameId: "search", searchingRole: "hegemony",
      targetGroupId: "grp_1", targetEnvironId: "env_urban", remainingSearchTypes: [type], chosenOrder: [],
      detachedOperativeIds: [], revealedMilitaryGrantIds: [], consumedSearcherIds: [], returnStage: "choose_order" }, search.services,
      { kind: "action", role: "hegemony", action: { kind: "search.declare", payload: { searchType: type,
        searcherIds: type === "military" ? [] : ["op_heg_01"], declaredItemIds: [] } } });
    assert.ok(declare.step.kind === "await" && declare.step.frame.kind === "search");
    const result = handleSearchFrame(declare.state, declare.step.frame, search.services,
      { kind: "action", role: "insurgent", action: { kind: "search.respond", payload: { declaredItemIds: [] } } });
    assert.equal(result.state.events!.find(e => e.kind === "search.resolved")?.payload["found"], true);
    return result;
  };
  const ordinary = runSearch("military", false);
  assert.ok(ordinary.step.kind === "push" && ordinary.step.child.kind === "operative_combat");
  const child = ordinary.step.child;
  const squad = buildOperativeCombatProfile(ordinary.state, { ...child, ...child.modifiers }, search.context);
  const ambush = (["military","operative"] as const).map(type => {
    const result = runSearch(type, true).state.board!;
    return [result.operatives["op_ins_01"]!.lane, result.units["u_heg_spec_1"]?.status ?? "eliminated"];
  });
  assert.deepEqual({ combat: squad.attackerCombat, ambush }, { combat: 12, ambush: Array(2).fill(["eliminated","eliminated"]) });
});

check(106, "substitute recruitment, mission, pilot, leadership, retirement and replacement", () => {
  const f = fixture(["G"]);
  const mission = { ...f.ctx, missionCode: "G" as const };
  Object.assign(f.campaign.substituteTemplates[0]!, { navigation: 3, leadership: 2, spaceLeadership: 2, endurance: 4 });
  Object.assign(f.campaign, { substituteCapsByRole: stress.value.substituteCapsByRole });
  const recruit = (s: GameState) => executeEffects([{ kind: "recruit_operative", count: 1 }], s, mission).state;
  const first = recruit(f.state);
  const op = Object.values(first.board!.operatives).find(o => o.isSubstitute)!;
  assert.equal(op.characterDefId, "replacement");
  assert.equal(eligibleSubstitutes(first, mission).length, 0);
  const saved = reload(first);
  const assigned = { ...saved, board: { ...saved.board!, missionGroups: { [f.group.id]: { ...f.group, memberIds: [op.id] } } } };
  const profile = buildMissionProfile(assigned, { ...f.group, groupId: f.group.id, memberIds: [op.id] }, f.services.context);
  const flight = reserve(f, assigned, []);
  assert.equal(handleBonusDrawBatchFrame(flight.state, flight.batch, f.services, enter).step.kind, "complete");
  assert.ok(profile.eligible, JSON.stringify(profile.reasons));
  const b = saved.board!;
  const transit = { ...b, operatives: { ...b.operatives, [op.id]: { ...op, lane: "in_transit" as const, environId: null, transportId: "ship" } } };
  const campaign = f.services.context.campaign;
  assert.equal(planOrbitalArrival(transit, "insurgent", { ...campaign, ...campaign.possessions })?.pilotId, op.id);
  const fleet = custody();
  Object.assign(fleet.services.context.campaign, { substituteTemplates: campaign.substituteTemplates });
  Object.assign(fleet.state.board!.operatives, { [op.id]: { ...op, lane: "military_stack", currentMilitaryUnitId: "a", planetId: "source", environId: null } });
  const leadership = { ...battle, stage: "attackerLeader" };
  const leader = handleProvinceSpaceCombatFrame(fleet.state, leadership, fleet.services,
    { kind: "action", role: "insurgent", action: { kind: "space.nameLeader", payload: { battleId: "fight", leaderId: op.id } } });
  assert.equal(leader.step.kind, "continue");
  assert.equal(leader.state.board!.operatives[op.id]!.actedThisTurn, true);
  // A new checkpoint host needs the pre-compaction event history as well as the restored board.
  const marked = { ...saved, events: first.events, revealGrants: [{ targetEntityId: op.id }], lastKnownByRole: { insurgent: [{ entityId: op.id }],
    hegemony: [{ entityId: op.id }] } } as unknown as GameState;
  const killed = executeEffects([{ kind: "kill_operatives", scope: "designated_target", count: 1, chooser: "phasing" }],
    marked, { ...mission, designatedTargetId: op.id }).state;
  assert.equal(killed.board!.operatives[op.id], undefined);
  assert.equal(killed.board!.retiredSubstituteCountByRole?.insurgent, 1);
  assert.deepEqual(killed.lastKnownByRole, { insurgent: [], hegemony: [] });
  assert.deepEqual(killed.revealGrants, []);
  const next = reload(recruit(killed));
  assert.ok(Object.values(next.board!.operatives).some(o => o.isSubstitute && o.id !== op.id && o.characterDefId === "replacement"));
  assert.equal(next.board!.retiredSubstituteCountByRole?.insurgent, 1);
});

check(107, "repair follows owner to surface, orbit and drift, persists attempts, and skips closed windows", () => {
  for (const location of [{ environId: "source_e" }, { environId: null, planetId: "source" },
    { environId: null, driftSystemId: "one" }]) for (const automatic of [true, false]) {
    const { board, state, services, role } = court({ automatic });
    const actor = { ...board.operatives["actor"]!, ...location };
    const before = { ...state, board: { ...board, operatives: { actor } } };
    const run = (s: GameState, payload?: Record<string, unknown>) => handleProvinceRepairWindowFrame(s,
      { kind: "province_repair_window", frameId: "repair" }, services, payload ?
        { kind: "action", role, action: { kind: "province.repairPossession", payload } } : { kind: "enter" });
    assert.equal(run(before).step.kind, "await");
    assert.equal(run(before, { pass: true }).state, before);
    const after = run(before, { repairer: { kind: "operative", operativeId: "actor" }, itemKind: "possession", itemId: "item" });
    assert.equal(after.step.kind, "continue");
    assert.deepEqual(Reflect.get(after.state.board!.province!, "repairLedger"), {
      repairedByThisTurn: ["actor"], repairedItemsThisTurn: ["item"] });
    assert.deepEqual(after.state.board!.possessions["item"], { ...board.possessions["item"], inoperative: false });
    assert.equal(getTotalDrawsAny(after.state.rng) - getTotalDrawsAny(state.rng), automatic ? 0 : 1);
    assert.equal(run({ ...after.state, board: { ...after.state.board!, possessions: board.possessions } }).step.kind, "complete");
    if ("driftSystemId" in location) assert.equal(handleProvinceRepairWindowFrame(before,
      { kind: "province_repair_window", frameId: "repair" }, court({ drift: false }).services, { kind: "enter" }).step.kind, "complete");
  }
});

check(108, "camp sweep precedes assignment on the first and later Insurgent turns only", () => {
  const { s, services } = phaseFixture();
  for (const turn of [1, 3]) for (const activeTurnRole of ["insurgent", "hegemony"] as const) {
    const result = starSystemPhaseDriver.advance({ ...s, turn, activeTurnRole }, services);
    assert.equal(result.step.kind, "await");
    assert.equal(result.step.decision.mode, "single");
    assert.equal(result.step.decision.prompt.kind === "camp.sweep", activeTurnRole === "insurgent");
    if (activeTurnRole === "hegemony") assert.equal("possessionDeckNonEmpty" in result.step.decision.prompt.context, false);
  }
});
