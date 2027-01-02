import assert from "node:assert/strict";
import { test } from "node:test";
import type { ActionEventDef, CreatureDef, Effect, PossessionDef, UnitTemplateDef } from "../../../engine/core/campaign.js";
import { DEFAULT_STAR_SYSTEM_RULESET_CONFIG } from "../../../engine/core/config.js";
import { lookupPlanetControlCell } from "../../../engine/core/planet-control.js";
import { EnumeratingChanceSource } from "../../../engine/rules/forward-model/chance.js";
import { canRepairBase, recomputePlanetsControl } from "../../../engine/rules/forward-model/control.js";
import { accumulateGroupBonusDrawDelta, applyMissionEffects, applyProvinceUnitTargets, cleanupProvinceMission,
  resolveCardEvent, resolveEffectiveMissionMinLetters, resumeProvinceUnitTargets } from "../../../engine/rules/forward-model/mission-event.js";
import { stepOperativeCombat } from "../../../engine/rules/forward-model/operative-combat.js";
import { step } from "../../../engine/rules/forward-model/step.js";
import type { ChanceSource, RulesEnvironState, RulesState, RulesUnitState } from "../../../engine/rules/forward-model/types.js";
import { lookupOperativeCrtCell } from "../../../engine/rules/tables/operative-crt.js";
import { resolveProvincePossessionDurability } from "../../../engine/rules/queries/possessions.js";

const fixed = EnumeratingChanceSource.withFixedChoices;
const neverRoll: ChanceSource = { resolve() { throw Error("unexpected roll"); } };
const flags = DEFAULT_STAR_SYSTEM_RULESET_CONFIG.variantFlags;
const creature: CreatureDef = { id: "c", name: "C", combat: 2, endurance: 50,
  attackStat: "combat", combatMode: "hand_to_hand", breakOff: "normal" };
const op: RulesEnvironState["operatives"][number] = {
  id: "op", role: "insurgent", environId: "e", lane: "mission_stack", wounds: 0, detected: false,
  actedThisTurn: false, disabledThisPhase: false, ownedPossessionIds: ["item"], possessionCount: 1,
  transportId: null, guardedById: null,
};
const group: RulesEnvironState["missionGroups"][number] = { id: "g", role: op.role, environId: "e",
  missionCode: "E", isCamp: false, accumulatedLetters: 1, aborted: false, memberIds: ["op"] };
const env: RulesEnvironState = { id: "e", planetId: "p", unitIds: [], operatives: [op], missionGroups: [group],
  hasInsurgentCamp: false, reactionStatus: "available", environType: "urban", size: 4 };
const planet: RulesState["planets"][string] = { id: "p", environIds: ["e"], loyalty: 0, actualController: "hegemony",
  controlState: "hegemony_controlled", pdbStatus: "down", pdbLevel: 1, coupMarker: false, popularSurgeEnvironId: null };
const province: NonNullable<RulesState["province"]> = { clock: { turnSlot: 1, playerTurnOrdinal: 1, strategicStage: "player_turn",
  phase: "active_missions", segment: "missions", activeRole: op.role }, orbits: {}, sovereigns: [], driftStacks: [],
  itemRespondOptOutsByRole: { insurgent: ["combat:round_gt_1"] } };
const ctx = { source: "creature", creatureId: "c", environId: "e", defenderIds: ["op"], round: 1, groupId: "g" };
const stats = { combat: 2, intelligence: 2, endurance: 50 };
function model(patch: Partial<RulesState> = {}): RulesState {
  return { tier: "province", activeTurnRole: op.role, viewerRole: op.role, activeDecisionOwnerRole: op.role,
    turn: 1, phase: "active_missions", obsSeq: 1, province, variantFlags: flags, operativeStatsById: { op: stats },
    operativeCombatContext: ctx, creatures: [creature], units: {}, environs: { e: env }, planets: { p: planet },
    ...patch } as RulesState;
}
function fight(state: RulesState, chance: ChanceSource = fixed([]), data = {}) {
  return stepOperativeCombat(state, { type: "opcombat.posture", data }, chance, step).state;
}
function effects(state: RulesState, list: Effect[], chance: ChanceSource = neverRoll) {
  return applyMissionEffects(state, state.environs["e"]!, group, list, chance, [], step);
}
function unit(id: string, creationOrdinal: number, templateId = "m"): RulesUnitState {
  return { id, templateId, creationOrdinal, role: "hegemony", environId: "e", mobile: false, revealed: true, environCombat: 1 };
}

test("free repairs stay on the legacy parity schedule only", () => {
  for (const tier of ["province", "galactic", "star_system"] as const) {
    const state = model({ tier });
    assert.equal(canRepairBase(2, "hegemony", planet, true, false, state), tier !== "province");
    assert.equal(canRepairBase(1, "insurgent", { ...planet, controlState: "rebellion" }, false, true, state), tier !== "province");
    assert.equal(canRepairBase(1, "hegemony", planet, true, false, state), false);
  }
});

test("control follows the shared matrix for both switches, override and both PDB states", () => {
  for (const pdbStatus of ["up", "down"] as const) for (const present of [true, false]) {
    for (const alternate of [{ alternateControlConversion: true }, { rebellionControlIgnoresPdb: true }, {}]) {
      const state = model({ variantFlags: { ...flags, ...alternate },
        tableOverrides: { planetControl: { "rebellion:down:zero": "hegemony" } },
        planets: { p: { ...planet, controlState: "rebellion", pdbStatus } },
        units: { a: { ...unit("a", 1), role: "insurgent" } }, environs: { e: { ...env, unitIds: present ? ["a"] : [] } } });
      const cell = lookupPlanetControlCell("rebellion", pdbStatus, present ? "insurgent_only" : "zero", state);
      const next = recomputePlanetsControl(state, state.planets, state.environs, state.units, ["p", "p"], true)["p"]!;
      assert.equal(next.actualController, cell.note1InterphaseToInsurgent ? "insurgent" : cell.actualController);
      assert.equal(next.controlState, cell.note1InterphaseToInsurgent ? "insurgent_controlled" : "rebellion");
    }
  }
});

for (const attackDicePerRound of [1, 2] as const) for (const defendersCanFightBack of [false, true])
  for (const self of [false, true]) test(`creature dice ${attackDicePerRound}, counter ${defendersCanFightBack}, self ${self}`, () => {
    const state = model({ creatures: [{ ...creature, attackDicePerRound, defendersCanFightBack, ...(self && { selfWoundColumn: 1 }) }] });
    const paths = new EnumeratingChanceSource().enumerateBranches(chance => {
      const result = fight(state, chance);
      return [result.environs["e"]!.operatives[0]!.wounds, result.operativeCombatContext?.["creatureWounds"]];
    });
    assert.equal(paths.length, 6 ** (attackDicePerRound + Number(defendersCanFightBack) + Number(self)));
    for (const { choices, result, probability } of paths) {
      const cell = (i: number, column = 4) => lookupOperativeCrtCell(column, choices[i]! + 1);
      assert.deepEqual(result, [cell(0).defenderWounds + (attackDicePerRound === 2 ? cell(1).defenderWounds : 0),
        (defendersCanFightBack ? cell(attackDicePerRound).attackerWounds : 0) + (self ? cell(choices.length - 1, 1).attackerWounds : 0)]);
      assert.ok(Math.abs(probability * paths.length - 1) < 1e-12);
    }
  });

test("combat limits apply independently and progress resets the counter", () => {
  const state = model({ province: { ...province, consecutiveNonProgressRounds: 99 } });
  assert.equal(fight(state, fixed([0, 5])).activeDecisionKind, null);
  assert.equal(fight(state, fixed([5, 5])).province?.consecutiveNonProgressRounds, 0);
  assert.equal(fight(model({ operativeCombatContext: { ...ctx, round: 200 } })).activeDecisionKind, null);
});

function gear(nonRepairable: boolean, returnToDeck: boolean, cadence: "per_use" | "per_combat" = "per_use"): PossessionDef {
  const item = { kind: "object" as const, countsAsPassenger: false, countsForHidingPenalty: false, maxPerOperative: null };
  return { id: "item", name: "Item", classificationByProfile: { faq: item, as_printed: item }, nonRepairable,
    modes: [{ id: "use", label: "Use", trigger: "on_character_combat", effects: [],
      durability: { kind: "breakdown", failOn: [1], rollCadence: cadence, returnToDeck, effectStillApplies: true } }] };
}
test("durability matches the shared disposition, excludes broken items and retains owner uses", () => {
  for (const nonRepairable of [false, true]) for (const returnToDeck of [false, true]) {
    const item = gear(nonRepairable, returnToDeck);
    const state = model({ possessions: [item] });
    const next = fight(state, fixed([]), { declaredItemIds: ["item"] });
    const expected = resolveProvincePossessionDurability(item, item.modes[0]!.durability, true);
    assert.equal(next.environs["e"]!.operatives[0]!.ownedPossessionIds!.includes("item"), expected.zone === "owned");
    assert.equal(next.unavailablePossessionIds?.includes("item") ?? false, expected.zone === "removed");
    assert.equal(next.province?.inoperativePossessionIds?.includes("item"), expected.inoperative);
    if (!nonRepairable) {
      const repeated = fight(next, fixed([]), { declaredItemIds: ["item"] });
      assert.equal(repeated.environs["e"]!.operatives[0]!.possessionModeUsesThisPhase?.["item"]?.["use"], 1);
    }
    assert.deepEqual(state.environs["e"]!.operatives[0]!.ownedPossessionIds, ["item"]);
  }
});

test("per-combat breakdown and reveal expiration settle only at encounter end", () => {
  const state = model({ possessions: [gear(false, true, "per_combat")], creatures: [{ ...creature, maxRounds: 2 }],
    units: { a: { ...unit("a", 1), mobile: true, revealedThroughCombatScopeId: "scope" } },
    operativeCombatContext: { ...ctx, combatScopeId: "scope" } });
  const next = fight(state, fixed([]), { declaredItemIds: ["item"] });
  assert.equal(next.units["a"]!.revealedThroughCombatScopeId, "scope");
  const end = fight(next);
  assert.equal(end.units["a"]!.revealedThroughCombatScopeId, undefined);
  assert.deepEqual(end.province?.inoperativePossessionIds, ["item"]);
});

test("pre-disposal combat bonus applies for one round and expires", () => {
  const item = gear(false, true);
  const next = fight(model({ possessions: [{ ...item, modes: [{ ...item.modes[0]!,
    durability: { kind: "single_use", returnToDeck: true }, effects: [{ kind: "modify_stat", stat: "combat", delta: 8,
      appliesTo: "owner", duration: "combat_round" }] }] }] }), fixed([4, 5]), { declaredItemIds: ["item"] });
  assert.equal(next.environs["e"]!.operatives[0]!.wounds, 0);
  assert.deepEqual(next.environs["e"]!.operatives[0]!.ownedPossessionIds, []);
  assert.deepEqual(next.province?.frozenParticipantBonuses, []);
  assert.equal(fight(next, fixed([4, 5])).environs["e"]!.operatives[0]!.wounds, 1);
});

test("capture and later attacker defeat restore owner-only durability metadata", () => {
  const other = { ...op, id: "other", ownedPossessionIds: [] };
  const state = model({ environs: { e: { ...env, operatives: [{ ...op, possessionModeUsesThisPhase: { item: { use: 2 } } }, other] } },
    province: { ...province, inoperativePossessionIds: ["item"] }, operativeStatsById: { op: stats, other: stats },
    creatures: [{ ...creature, fixedColumn: 6, endurance: 2 }],
    operativeCombatContext: { ...ctx, objective: "capture", defenderIds: ["op", "other"] } });
  const next = fight(state, fixed([2, 5, 0]));
  assert.equal(next.environs["e"]!.operatives[0]!.lane, "prisoner");
  assert.deepEqual(next.combatConfiscations?.["op"]?.ownerMetadata?.["item"], { inoperative: true, usedThisPhaseCount: { use: 2 } });
  const end = fight(next, fixed([0, 0]));
  const restored = end.environs["e"]!.operatives[0]!;
  assert.equal(restored.lane, "mission_stack");
  assert.deepEqual(restored.ownedPossessionIds, ["item"]);
  assert.deepEqual(restored.possessionModeUsesThisPhase, { item: { use: 2 } });
  assert.deepEqual(end.province?.inoperativePossessionIds, ["item"]);
});

test("sovereign defense uses wounded strength and never creates an operative record", () => {
  const state = model({ province: { ...province, sovereigns: [{ sovereignId: "s", provinceId: "region", homePlanetId: "p",
    activated: true, activeRole: "insurgent", capturedOrRemoved: false, assassinated: false, wounds: 2, environId: "e" }] },
    sovereignDefs: [{ id: "s", combat: 4, endurance: 4 } as NonNullable<RulesState["sovereignDefs"]>[number]],
    operativeCombatContext: { ...ctx, defenderIds: ["s"] } });
  const next = fight(state, fixed([4, 5]));
  assert.equal(next.province?.sovereigns[0]?.wounds, 3);
  assert.deepEqual(next.environs["e"]!.operatives, [op]);
  assert.equal(fight(next, fixed([5, 5])).province?.sovereigns[0]?.capturedOrRemoved, true);
});

test("squad chart overrides, unit-dependent profile and frozen profile precedence", () => {
  const squad = { ...ctx, source: "squad", attackerIds: ["a"] };
  const state = model({ units: { a: { ...unit("a", 1), spaceCombat: 2 } }, environs: { e: { ...env, unitIds: ["a"] } },
    tableOverrides: { squad: { "1": "2/10" } }, operativeCombatContext: squad });
  assert.equal(fight(state, fixed([5, 5])).environs["e"]!.operatives[0]!.wounds, 2);
  const variant = { ...state, variantFlags: { ...flags, unitDependentSquadGeneration: true } };
  assert.equal(fight(variant, fixed([5, 5])).environs["e"]!.operatives[0]!.wounds, 3);
  assert.equal(fight({ ...variant, operativeCombatContext: { ...squad, resolvedSquadProfile: { combat: 15, endurance: 6 } } },
    fixed([5, 5])).environs["e"]!.operatives[0]!.wounds, 4);
});

test("group delta saturates after each effect including creature hooks and preserves legacy behavior", () => {
  const bonus: Effect = { kind: "modify_bonus_draws", target: "mission_group", delta: 10 };
  assert.equal(accumulateGroupBonusDrawDelta(-12, -6), -16);
  assert.equal(effects(model(), [bonus, bonus]).environs["e"]!.missionGroups[0]!.bonusDrawDelta, 16);
  assert.equal(effects(model({ tier: "star_system" }), [bonus, bonus]).environs["e"]!.missionGroups[0]!.bonusDrawDelta, 20);
  const next = fight(model({ creatures: [{ ...creature, onSurvivesRound: [{ round: 1, effects: [bonus, bonus] }] }] }));
  assert.equal(next.environs["e"]!.missionGroups[0]!.bonusDrawDelta, 16);
});

test("neutral one-letter cleanup shifts once toward the opponent and respects loyalty locks", () => {
  const state = model();
  assert.equal(resolveEffectiveMissionMinLetters(state, group, 1), 2);
  assert.equal(cleanupProvinceMission(state, group, 1).planets["p"]?.loyalty, 1);
  assert.equal(cleanupProvinceMission(state, { ...group, accumulatedLetters: 2 }, 1), state);
  const locked = model({ planets: { p: { ...planet, controlState: "rebellion" } } });
  assert.equal(cleanupProvinceMission(locked, group, 1), locked);
  const legacy = model({ tier: "star_system" });
  assert.equal(cleanupProvinceMission(legacy, group, 1), legacy);
});

test("phase bonus draws have a separate numeric ceiling and do not grow the event history", () => {
  const extra: Effect = { kind: "set_mission_phase_flag", scope: "environ", flag: "grant_extra_bonus_draw", value: 50 };
  const next = effects(model(), [extra]);
  assert.equal(next.missionPhaseExtraBonusDraws, 32);
  assert.deepEqual(next.missionEventHistory, []);
  assert.equal(effects(next, [{ ...extra, value: -60 }]).missionPhaseExtraBonusDraws, 0);
});

test("encounter completion rechecks survival after frozen endurance expires", () => {
  const state = model({ creatures: [{ ...creature, maxRounds: 1 }], operativeStatsById: { op: { ...stats, endurance: 2 } },
    province: { ...province, frozenParticipantBonuses: [{ side: "defender", participantId: "op",
      attackStatDelta: 0, groupStatDelta: 0, enduranceDelta: 2, expiresAfterRound: 200 }] } });
  const end = fight(state, fixed([5, 5]));
  assert.equal(end.environs["e"]!.operatives.length, 0);
  assert.equal(end.eliminatedOperativesByRole?.insurgent, 1);
});

test("possession loss has a uniform manifest pool, handles empty draws and clears metadata", () => {
  const loss: Effect = { kind: "lose_possession", chooser: "random", target: "mission_group", count: 1, disposal: "destroy" };
  const item = gear(false, true);
  const state = model({ possessions: [item, { ...item, id: "a" }], province: { ...province, inoperativePossessionIds: ["item"] },
    environs: { e: { ...env, operatives: [{ ...op, ownedPossessionIds: ["a", "item"], possessionCount: 2 }] } } });
  const paths = new EnumeratingChanceSource().enumerateBranches(chance => effects(state, [loss], chance));
  assert.deepEqual(paths.map(p => p.probability), [0.5, 0.5]);
  assert.deepEqual(paths[0]!.result.unavailablePossessionIds, ["item"]);
  assert.deepEqual(paths[0]!.result.province?.inoperativePossessionIds, []);
  const empty = effects(paths[0]!.result, [{ ...loss, disposal: "return_to_deck" }], fixed([]));
  assert.deepEqual(effects(empty, [loss]).unavailablePossessionIds, ["item"]);
});

test("used native creature resolves fallback tags before response, with no roll for blocked fallback", () => {
  const event: ActionEventDef = { id: "event", targetScope: "environ", tags: ["creature"], fallbackTags: ["security_drones"],
    effects: [{ kind: "trigger_creature_encounter", fallbackDroneCount: 1, fallbackRequiresOpponentControl: false }] };
  const state = model({ creatures: [{ ...creature, oncePerGame: true }, { ...creature, id: "d" }],
    sentryFallbacks: { one: "d", two: "d" }, oncePerGameCreaturesUsed: ["c"],
    encounterSystems: [{ planets: [{ id: "p", environs: [{ id: "e", creatureId: "c" }] }] }] as unknown as NonNullable<RulesState["encounterSystems"]> });
  const response = resolveCardEvent(state, env, "card", event, neverRoll, [], step, true);
  assert.deepEqual(response.itemResponseContext?.["eventTags"], ["security_drones"]);
  const next = resolveCardEvent(state, env, "card", event, neverRoll, [], step, false);
  assert.equal(next.operativeCombatContext?.["source"], "security_drones");
  assert.equal(next.operativeCombatContext?.["creatureId"], "d");
  const blocked = resolveCardEvent({ ...state, operativeCombatContext: null, planets: { p: { ...planet, actualController: "neither" } } },
    env, "card", event, neverRoll, [], step, true);
  assert.equal(blocked.operativeCombatContext, null);
});

function forces() {
  const base: UnitTemplateDef = { id: "m", name: "Unit", role: "hegemony", category: "militia", hiddenStrength: false,
    forcePointCost: 1, availableTiers: ["province"], mobile: false, environCombat: 1, spaceCombat: 0 };
  const units = [unit("a", 3), unit("z", 1), unit("b", 2), unit("line", 4, "l")];
  return model({ units: Object.fromEntries(units.map(u => [u.id, u])), environs: { e: { ...env, unitIds: units.map(u => u.id) } },
    province: { ...province, unitPoolRemaining: { m: 0, l: 0, g: 1 } },
    unitTemplates: [base, { ...base, id: "l", category: "line" },
      { ...base, id: "g", role: "insurgent", category: "insurgent_garrison", unitClass: "garrison",
        recruitmentSources: ["local_rebellion"] }] });
}
test("counted removal creates one ordered choice and validates the whole subset before mutating", () => {
  const remove: Effect = { kind: "eliminate_enemy_units", chooser: "phasing", targetScope: "environ", maxUnits: 2 };
  const state = effects(forces(), [remove, { kind: "record_popular_surge" }]);
  assert.equal(state.activeDecisionKind, "missions.chooseTarget");
  assert.equal(state.optionContext?.["requiredCount"], 2);
  assert.deepEqual(state.optionContext?.["eligibleTargetIds"], ["z", "b", "a", "line"]);
  assert.deepEqual(state.pendingEffectChoice?.remaining, [{ kind: "record_popular_surge" }]);
  const apply = (ids: string[]) => applyProvinceUnitTargets(state, state.environs["e"]!, op.role, remove, ids, []);
  assert.equal(apply(["z", "z"]), state);
  assert.equal(apply(["z"]), state);
  assert.deepEqual(apply(["z", "a"]).environs["e"]!.unitIds, ["b", "line"]);
  assert.equal(resumeProvinceUnitTargets(state, { targetId: "a" }, neverRoll, [], step), state);
  const resumed = resumeProvinceUnitTargets(state, { unitIds: ["z", "a"] }, neverRoll, [], step);
  assert.equal(resumed.planets["p"]?.popularSurgeEnvironId, "e");
  assert.equal(resumed.pendingEffectChoice, null);
  assert.equal(resumed.province?.publicEliminatedUnitCountsByTemplate?.hegemony["m"], 2);
});

test("random squad selection follows creation order and skips empty eligible pools", () => {
  const effect: Effect = { kind: "found_attack", attackers: "squad" };
  const base = forces();
  const state = { ...base, variantFlags: { ...flags, unitDependentSquadGeneration: true } };
  const paths = new EnumeratingChanceSource().enumerateBranches(chance => effects(state, [effect], chance));
  assert.deepEqual(paths.map(p => p.result.operativeCombatContext?.["attackerIds"]), [["z"], ["b"], ["a"], ["line"]]);
  const empty = effects({ ...state, operativeCombatContext: null, units: Object.fromEntries(
    Object.values(state.units).map(u => [u.id, { ...u, unitClass: "specialist_ambush" }])) }, [effect]);
  assert.equal(empty.operativeCombatContext, null);
});

test("manifest order assigns the odd attacking wound independently of runtime IDs", () => {
  const attacker = { ...op, role: "hegemony" as const, ownedPossessionIds: [] };
  const next = fight(model({ operativeStatsById: { z: stats, a: stats, op: stats },
    environs: { e: { ...env, operatives: [op, { ...attacker, id: "a" }, { ...attacker, id: "z" }] } },
    operativeCombatContext: { ...ctx, source: "operatives", attackerIds: ["a", "z"] } }), fixed([0, 2]));
  assert.equal(next.environs["e"]!.operatives.find(o => o.id === "z")?.wounds, 1);
  assert.equal(next.environs["e"]!.operatives.find(o => o.id === "a")?.wounds, 0);
});

test("subversion offers heterogeneous counts and conserves returned, spawned and withheld units", () => {
  const effect: Effect = { kind: "subvert_enemy_units", chooser: "non_phasing", matchEnvironType: true, onOverStack: "withhold",
    spawnUnitCategory: "insurgent_garrison", removeOptions: [{ unitCategory: "militia", count: 2 }, { unitCategory: "line", count: 1 }] };
  const state = effects(forces(), [effect]);
  assert.deepEqual(state.optionContext?.["subvertOptions"], [{ count: 2, unitIds: ["z", "b", "a"] }, { count: 1, unitIds: ["line"] }]);
  const area = state.environs["e"]!;
  assert.equal(applyProvinceUnitTargets(state, area, op.role, effect, ["line", "a"], []), state);
  const next = applyProvinceUnitTargets(state, area, op.role, effect, ["a", "z"], []);
  assert.deepEqual(next.province?.unitPoolRemaining, { m: 2, l: 0, g: 0 });
  assert.equal(next.environs["e"]!.unitIds.length, 3);
  const full = applyProvinceUnitTargets(state, { ...area, size: 0 }, op.role, effect, ["line"], []);
  assert.equal(full.withheldRebels?.[0]?.templateId, "g");
  assert.deepEqual(full.province?.unitPoolRemaining, { m: 0, l: 1, g: 0 });
});
