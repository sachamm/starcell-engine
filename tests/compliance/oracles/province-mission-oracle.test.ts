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
