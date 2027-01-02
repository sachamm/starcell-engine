import { createStarSystemGameState } from "../../engine/rules/setup.js";
import { evaluateInstantVictoryPredicate } from "../../engine/rules/victory.js";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { CampaignPack, Effect, ScenarioDef } from "../../engine/core/campaign.js";
import { DEFAULT_STAR_SYSTEM_RULESET_CONFIG as defaults } from "../../engine/core/config.js";
import { loadCampaignPackFromDir } from "../../engine/loader/node.js";
import { validateScenarioForCampaignLaunch, validateCampaignPack } from "../../engine/loader/validate.js";
import {
  provinceCatalogDiagnostics,
  validateCampaignReferentialIntegrity,
} from "../../engine/loader/validate-integrity.js";
import { compileRuleset, computeCanonicalFingerprint } from "../../engine/rules/compile.js";
import { lookupMilitaryCrtCell } from "../../engine/rules/queries/tables/military-crt.js";

const dir = "examples/galactic-stress-sandbox";
function read(path: string) {
  const res = loadCampaignPackFromDir(path);
  assert.ok(res.ok, res.ok ? "" : res.errors.join("\n"));
  return res.value;
}
const base = read(dir);
type Mutable<T> = { -readonly [K in keyof T]: Mutable<T[K]> };
type Change = (pack: Mutable<CampaignPack>, s: Mutable<ScenarioDef>) => void;
function diagnostics(change: Change) {
  const p = structuredClone(base) as Mutable<CampaignPack>;
  const s = p.scenarios.find((x) => x.ruleset.tier === "province")!;
  const compiled = compileRuleset(s.ruleset);
  change(p, s);
  return validateScenarioForCampaignLaunch(p, s.id, { ...compiled, config: s.ruleset });
}
function pass(change: Change) {
  assert.deepEqual(diagnostics(change), []);
}
function fail(change: Change, pattern: RegExp) {
  assert.match(diagnostics(change).join("\n"), pattern);
}
const modify = (delta: number): Mutable<Effect> => ({
  kind: "modify_stat",
  stat: "hiding",
  delta,
  duration: "passive",
  appliesTo: "owner",
});
const choice = (count: number): Mutable<Effect> => ({
  kind: "choose_one",
  chooser: "phasing",
  onNoneFeasible: "skip",
  options: Array.from({ length: count }, (_, i) => ({
    id: "opt_" + i,
    label: "Option " + i,
    effects: [modify(1)],
  })),
});

test("Province multi-file domains survive canonical hashing and reject conflicting singleton fragments", (t) => {
  assert.equal(base.expandedDiceRows?.length, 6);
  assert.equal(base.substituteTemplates?.length, 8);
  assert.equal(base.substituteCapsByRole?.insurgent.maxConcurrentSubstitutes, 5);
  for (const key of ["expandedDiceRows", "substituteTemplates", "substituteCapsByRole"] as const) {
    const partial = { ...base };
    delete partial[key];
    assert.notEqual(computeCanonicalFingerprint(base), computeCanonicalFingerprint(partial));
  }
  const root = mkdtempSync(join(tmpdir(), "province-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(dir, root, { recursive: true });
  const fragment = (obj: unknown) => writeFileSync(join(root, "data/characters/extra.json"), JSON.stringify(obj));
  fragment({ substituteCapsByRole: base.substituteCapsByRole });
  assert.deepEqual(read(root), base);
  fragment({ substituteCapsByRole: {} });
  assert.match(JSON.stringify(loadCampaignPackFromDir(root)), /conflicting duplicate/);
  for (const id of ["sub_reserved", base.characters[0]!.id]) {
    fragment({ substituteTemplates: [{ ...base.substituteTemplates![0], id }] });
    assert.match(JSON.stringify(loadCampaignPackFromDir(root)), /Reserved substitute|duplicate id/);
  }
});

test("legacy conflictGroup, loss 21 and default fingerprints stay compatible", () => {
  const p = read("examples/minimal-sandbox") as Mutable<CampaignPack>;
  assert.equal(p.manifest.schemaVersion, "0.1.0");
  p.events[0]!.urban.event.conflictGroup = "x".repeat(65);
  const tables = { militaryCrt: { "1-1:1": { attackerLoss: 0, defenderLoss: 21 } } };
  p.scenarios[0]!.ruleset.tableOverrides = tables;
  const result = validateCampaignPack({
    ...p,
    characters: { characters: p.characters },
    events: { actionCards: p.events },
    scenarios: { scenarios: p.scenarios },
    missions: { missions: p.missions },
    units: { units: p.units },
  });
  assert.ok(result.ok, result.ok ? "" : result.errors.join("\n"));
  assert.equal(lookupMilitaryCrtCell(5, 1, tables).defenderLoss, 21);
  for (const [tier, expected] of [
    ["star_system", "02619a185b10e2959dc2e063b28d563a228a6da5f6101b2b82ee9cf743452ee0"],
    ["galactic", "e206fc61f88d1bf223da969cf0c938a566704df730355edcbb2627410333623a"],
  ] as const) {
    const config = { ...defaults, tier };
    assert.equal(compileRuleset(config).fingerprint, expected);
    assert.equal(
      compileRuleset({
        ...config,
        allowStationaryOrbitalInterception: false,
        purchaseDeploymentMode: "tier_source_specific",
        corrections: {
          ...config.corrections,
          clarificationProfile: "standard",
          cargoCapacityPolicy: "one_non_mobile_per_mobile",
        },
      }).fingerprint,
      expected,
    );
    compileRuleset({
      ...config,
      tableOverrides: { ...tables, operativeBreakOff: { "0": { active: 6, inactive: 1 } } },
    });
  }
});

test("config-only gates and strict lookup profiles", () => {
  const config = { ...defaults, tier: "province" as const };
  for (const tier of ["star_system", "province", "galactic"] as const)
    assert.ok(
      compileRuleset({
        ...config,
        tier,
        variantFlags: { ...config.variantFlags, alternateControlConversion: true },
      }).variants.activeIds.includes("VAR-OB-02"),
    );
  for (const visibility of [
    { missionAssignmentsVisible: false },
    { undetectedOperativeVisibility: "hidden_from_opponent" as const },
  ]) {
    assert.throws(() => compileRuleset({ ...config, visibility: { ...config.visibility, ...visibility } }));
    fail((_, s) => Object.assign(s.ruleset.visibility, visibility), /VISIBILITY/);
  }
  for (const capabilities of [{ provincialEvents: true }, { galacticAtrocity: true }])
    assert.throws(() => compileRuleset({ ...config, capabilities }), /province/);
  assert.ok(
    compileRuleset({ ...config, variantFlags: { ...config.variantFlags, diceBasedMissionResolution: true } })
      .variants.activeIds.includes("VAR-EO-04"),
  );
  assert.throws(
    () =>
      compileRuleset({ ...config, variantFlags: { ...config.variantFlags, distributedMilitiaRecruitment: true } }),
    /TIER_INAPPLICABLE|INVALID_VARIANT_CONFIGURATION/,
  );
  for (const bad of ["-1/7", "/7", "3/", "21/0", { attackerLoss: 0, defenderLoss: 21 }]) {
    for (const militaryCrt of [{ "1-1:1": bad }, { "1-1": { "1": bad } }])
      assert.throws(() => compileRuleset({ ...config, tableOverrides: { militaryCrt } }), /militaryCrt/);
  }
  compileRuleset({ ...config, tableOverrides: { militaryCrt: { "1-1:1": "0/20" }, squad: { "1": "1/62" } } });
  for (const tableOverrides of [
    { operativeCrt: { "0:1": "11/0" } },
    { squad: { "1": "1/63" } },
    { operativeBreakOff: { "0": { active: 6, inactive: 1 } } },
    { operativeBreakOff: { "active:0": 6 } },
  ])
    assert.throws(() => compileRuleset({ ...config, tableOverrides }));
});

test("catalog, ID, byte, turn, roster and victory boundaries", () => {
  assert.deepEqual(provinceCatalogDiagnostics({ creatures: 16384 }, 65536, 256), []);
  assert.equal(provinceCatalogDiagnostics({ creatures: 16385 }, 65537, 257).length, 3);
  pass((p, s) => {
    s.turnLimit = s.victoryConditionAst!.endOfGameScoring!.turnDeadline = 30;
    p.events[0]!.urban.event.id = "x".repeat(48);
    p.events[0]!.urban.event.conflictGroup = "é".repeat(32);
  });
  fail((_, s) => (s.turnLimit = 31), /turnLimit/);
  for (const id of ["x".repeat(49), "vh_g_1", "drift_4", "unit_42"])
    fail((p) => (p.events[0]!.urban.event.id = id), /EntityId/);
  fail((p) => (p.events[0]!.urban.event.conflictGroup = "é".repeat(33)), /maxPersisted/);
  const roster =
    (n: number): Change =>
    (p) => {
      while (p.characters.length < 56)
        p.characters.push({ ...p.characters[0]!, id: "added_" + p.characters.length });
      p.substituteCapsByRole!.hegemony.maxConcurrentSubstitutes = n;
    };
  pass(roster(3));
  fail(roster(4), /concurrent substitutes/);
  fail((_, s) => delete s.instantVictory.insurgent, /instantVictory/);
  fail(
    (_, s) => (s.victoryConditionAst!.endOfGameScoring!.schedules[0]!.metric = "hq_revealed_status"),
    /hq_revealed_status/,
  );
  fail(
    (_, s) => (s.victoryConditionAst!.endOfGameScoring!.schedules[0]!.weight = Number.MAX_SAFE_INTEGER),
    /VP sum/,
  );
  fail((_, s) => (s.specialPurchaseCapsByRole!.hegemony.atrocity = null), /atrocity/);
});

test("wounds, growth, forced progress, hooks, once-only creatures and sovereigns", () => {
  const creature =
    (patch: object): Change =>
    (p) =>
      Object.assign(p.galaxy.creatures[0]!, patch);
  const wounds =
    (auto: number): Change =>
    (p, s) => {
      creature({ autoWoundsPerRound: auto, attackDicePerRound: 2 })(p, s);
      s.ruleset.tableOverrides = { operativeCrt: { "0:1": "0/10" } };
    };
  pass(wounds(60));
  fail(wounds(61), /maxReachableRoundDefWounds/);
  fail(creature({ autoWoundsPerRound: 95, attackDicePerRound: 2 }), /autoWoundsPerRound/);
  const stalled =
    (nonCombat: boolean): Change =>
    (p, s) => {
      creature({
        breakOff: "never",
        fixedColumn: 4,
        defendersCanFightBack: false,
        ...(nonCombat ? { combatMode: "non_combat" } : {}),
      })(p, s);
      s.ruleset.tableOverrides = {
        operativeCrt: { "0": Object.fromEntries([1, 2, 3, 4, 5, 6].map((n) => [n, "0/0"])) },
      };
    };
  pass(stalled(true));
  fail(stalled(false), /non-progress/);
  const growth = { fromRound: 1, everyRounds: 1, endurance: 1, strength: 0 };
  pass(creature({ growth, maxRounds: 62, onSurvivesRound: [{ round: 64, effects: [] }] }));
  fail(creature({ growth, maxRounds: 63 }), /maxEffective/);
  fail(creature({ growth }), /finite/);
  fail(creature({ maxRounds: 65 }), /maxRounds/);
  fail(creature({ onSurvivesRound: [{ round: 65, effects: [] }] }), /hook round/);
  const once =
    (n: number): Change =>
    (p) => {
      const sys = p.galaxy.systems[0]!,
        planet = sys.planets[0]!;
      for (let i = 0; i < n; i++) {
        const id = "unique_" + i;
        p.galaxy.creatures.push({ ...p.galaxy.creatures[0]!, oncePerGame: true, id });
        planet.environs.push({ ...planet.environs[0]!, id: "extra_" + i, creatureId: id });
      }
    };
  pass(once(64));
  fail(once(65), /activeOncePerGame/);
  fail((p) => delete p.sovereigns![0]!.combat, /combat/);
  fail((p) => (p.sovereigns![0]!.endurance = 65), /endurance/);
  fail((p) => delete p.sovereigns![0]!.homeEnvironId, /sovereign home/);
});

test("observer-safe conditions, search and nested effects", () => {
  const hidden = { kind: "possession_deck_nonempty" as const };
  const trait = {
    id: "trait",
    label: "Trait",
    boostable: false,
    trigger: "passive" as const,
    effects: [modify(1)],
  };
  for (const list of ["characters", "substituteTemplates"] as const) {
    const traits =
      (count: number): Change =>
      (p) =>
        (p[list]![0]!.traits = Array.from({ length: count }, (_, i) => ({ ...trait, id: "trait_" + i })));
    pass(traits(8));
    fail(traits(9), /traits/);
    fail(
      (p) => (p[list]![0]!.traits = [{ ...trait, when: { kind: "not", condition: hidden } }]),
      /possession_deck/,
    );
    fail(
      (p) => (p[list]![0]!.traits = [{ ...trait, effects: [{ kind: "conditional", when: hidden, then: [] }] }]),
      /possession_deck/,
    );
  }
  fail((p) => (p.possessions.possessions[0]!.modes[0]!.when = hidden), /observed condition/);
  fail((p) => (p.missions.find((m) => m.role === "hegemony")!.assignPrerequisites = [hidden]), /possession_deck/);
  fail(
    (p) =>
      (p.missions[0]!.assignPrerequisites = [{ kind: "not", condition: { kind: "actor_has_tag", tag: "tag" } }]),
    /actor_has_tag/,
  );
  fail(
    (p) =>
      (p.possessions.possessions.flatMap((p) => p.modes).find((m) => m.trigger === "on_search_attempt")!.effects =
        [choice(2)]),
    /suspending search/,
  );
  const options =
    (n: number): Change =>
    (p) =>
      (p.missions[0]!.onAbortEffects = [choice(n)]);
  pass(options(16));
  fail(options(17), /choose_one options/);
  fail((p) => (p.missions[0]!.onAbortEffects = Array.from({ length: 65 }, () => modify(1))), /flattened/);
  fail((p) => {
    let e = modify(1);
    for (let i = 0; i < 4; i++) e = { kind: "conditional", when: hidden, then: [e] };
    p.missions[0]!.onAbortEffects = [e];
  }, /depth/);
});

test("exact stat, scaling, leadership, search and bonus arithmetic", () => {
  for (const sign of [1, -1]) {
    const stats =
      (last: number): Change =>
      (p) => {
        p.possessions.possessions = [];
        for (const c of p.characters) delete c.traits;
        p.events[0]!.urban.event.effects = [
          ...Array.from({ length: 8 }, () => modify(127 * sign)),
          modify(last * sign),
        ];
      };
    pass(stats(8));
    fail(stats(9), /modify_stat sum/);
    fail(stats(127), /modify_stat sum/);
  }
  for (const numerator of [3_002_399_751_580_333, 3_002_399_751_580_331])
    fail((p) => {
      p.galaxy.speciesProfiles.forEach((x) => (x.combat = 3));
      p.events[0]!.urban.event.effects = [
        {
          kind: "scale_stat",
          target: "hostile_residents_combat",
          numerator,
          denominator: 4_503_599_627_370_500,
          rounding: "down",
        },
      ];
    }, /scale_stat/);
  fail((p) => (p.characters[0]!.leadership = Number.MAX_SAFE_INTEGER - 2047), /leadership/);
  fail((p) => (p.characters[0]!.intelligence = Number.MAX_SAFE_INTEGER), /search aggregate/);
  fail((p) => (p.galaxy.systems[0]!.spaceRoutes![0]!.jumpDistance = Number.MAX_SAFE_INTEGER + 1), /jumpDistance/);
  fail((p) => (p.missions[0]!.bonusDrawFormula.terms = [{ kind: "constant", value: -17 }]), /constant/);
  fail(
    (p) => (p.missions[0]!.bonusDrawFormula.terms = [{ kind: "max_group_stat", stat: "combat", coefficient: 9 }]),
    /coefficient/,
  );
  fail(
    (p) =>
      (p.events[0]!.urban.event.effects = [{ kind: "modify_bonus_draws", delta: 9, target: "mission_group" }]),
    /modify_bonus_draws/,
  );
});

test("effective templates, inherited specialist values and turn-one carrier feasibility", () => {
  const specialist =
    (patch: object): Change =>
    (p) =>
      Object.assign(p.units.find((t) => t.unitClass === "specialist_ambush")!.provinceOverrides!, patch);
  pass(specialist({ environCombat: 1, spaceCombat: 1 }));
  fail(specialist({ environCombat: 2 }), /STRICT_SPECIALIST_STRENGTH/);
  fail(specialist({ spaceCombat: 2 }), /STRICT_SPECIALIST_STRENGTH/);
  fail((p) => {
    const t = p.units.find((t) => t.unitClass === "specialist_ambush")!;
    delete t.navigationRating;
    delete t.provinceOverrides!.navigationRating;
  }, /STRICT_SPECIALIST_MISSING_NAV/);
  fail((_, s) => (s.ruleset.purchaseDeploymentMode = "surface_only"), /STRICT_ORBITAL_ONLY/);
  fail((p) => (p.units[0]!.provinceOverrides!.hiddenStrength = true), /hiddenStrength/);
  const off =
    (fp: number): Change =>
    (_, s) => {
      s.provinceSetup!.insurgentZeroControlledStartPolicy = "off_map_entry_turn1";
      s.startingForces.insurgent.units.splice(1);
      s.startingForcePoints!.insurgent = fp;
    };
  pass(off(6));
  fail(off(5), /STRICT_NO_OFF_MAP_STARTER_CARRIER/);
});

test("mission bounds include orbital 64/65, signed intermediate sums and supporting missions", () => {
  const orbit =
    (last: number): Change =>
    (p) => {
      const m = p.missions.find((m) => m.code === "J")!;
      m.bonusDrawFormula.terms = [16, 16, 16, 16, last].map((value) => ({ kind: "constant", value }));
      p.possessions.possessions = [];
      for (const c of p.characters) delete c.traits;
      for (const row of [...p.events, ...p.expandedDiceRows!])
        for (const sec of [row.urban, row.wild, row.special]) sec.event.effects = [];
    };
  pass(orbit(0));
  fail(orbit(1), /effectiveTotalDraws/);
  fail((p) => {
    p.characters[0]!.combat = 200;
    p.missions.find((x) => x.role === "insurgent")!.bonusDrawFormula.terms = [-8, 8].map((coefficient) => ({
      kind: "max_group_stat",
      stat: "combat",
      coefficient,
    }));
  }, /formula intermediate/);
  fail(
    (p) =>
      (p.missions[0]!.bonusDrawFormula.terms = Array.from({ length: 9 }, () => ({ kind: "constant", value: 0 }))),
    /formula terms/,
  );
  fail(
    (p) =>
      (p.events[0]!.urban.event.effects = [
        { kind: "set_mission_phase_flag", scope: "environ", flag: "grant_extra_bonus_draw", value: 9 },
      ]),
    /grant_extra_bonus_draw/,
  );
  fail(
    (p) =>
      (p.events[0]!.urban.event.effects = [
        { kind: "modify_stat", stat: "mission_bonus_draws", delta: -9, duration: "phase", appliesTo: "owner" },
      ]),
    /mission_bonus_draws/,
  );
  fail(
    (p) =>
      (p.missions.find((m) => m.code === "D" && m.role === "insurgent")!.assignPrerequisites = [
        { kind: "co_assigned_mission_can_reach_loyalty", codes: ["R"], level: 1 },
      ]),
    /supporting mission/,
  );
  fail(
    (p) =>
      (p.missions[0]!.assignPrerequisites = [
        { kind: "co_assigned_mission_can_reach_loyalty", codes: ["A", "D", "C"], level: 1 },
      ]),
    /two supporting/,
  );
  fail(
    (p) =>
      (p.missions[0]!.assignPrerequisites = [
        {
          kind: "any_of",
          conditions: [
            { kind: "pool_nonempty", role: p.missions[0]!.role === "insurgent" ? "hegemony" : "insurgent" },
          ],
        },
      ]),
    /pool_nonempty/,
  );
});

test("catalog limits apply to active geography and combined deck sections", () => {
  fail((p) => (p.expandedDiceRows![0]!.special.event.tags = Array(17).fill("tag")), /tags/);
  fail((p) => (p.events[0]!.wild.event.fallbackTags = Array(17).fill("tag")), /fallbackTags/);
  fail((p) => (p.events[0]!.wild.event.effects = Array(17).fill(modify(1))), /effects/);
  fail(
    (p) => (p.possessions.possessions[0]!.modes = Array(5).fill(p.possessions.possessions[0]!.modes[0])),
    /modes/,
  );
  const tagCount =
    (n: number): Change =>
    (p) => {
      for (const [i, row] of [...p.events, ...p.expandedDiceRows!].entries()) {
        for (const sec of [row.urban, row.wild, row.special]) {
          sec.event.tags = Array.from({ length: 16 }, (_, k) => "tag_" + ((i * 16 + k) % n));
          delete sec.event.fallbackTags;
        }
      }
    };
  pass(tagCount(256));
  fail(tagCount(257), /distinctCatalogEventTags/);
  fail(
    (p) =>
      (p.galaxy.systems[0]!.planets[0]!.starFaringPopulations = Array.from({ length: 9 }, (_, i) => "pop_" + i)),
    /populationsPerPlanet/,
  );
  pass((p) => (p.galaxy.systems.at(-1)!.planets[0]!.environs[0]!.searchModifier = 128));
  fail((p) => (p.galaxy.systems[0]!.planets[0]!.environs[0]!.searchModifier = 128), /searchModifier/);
  fail((p) => (p.units[0]!.provinceOverrides!.spaceCapable = true), /requires mobile/);
  fail((p) => (p.units[0]!.provinceOverrides!.canInterceptInOrbit = true), /requires spaceCapable/);
  fail((p) => (p.units[0]!.provinceOverrides!.environCombat = 0), /STRICT_UNUSABLE_ORDINARY_DOMAIN/);
  fail(
    (p) => delete p.factions.factions.find((f) => f.role === "hegemony")!.unitPoolLimits[p.units[0]!.id],
    /unitPoolLimits/,
  );
});

test("exact safe-integer combat, search and VP ceilings", () => {
  const max = Number.MAX_SAFE_INTEGER;
  const squad =
    (combat: number): Change =>
    (_, s) =>
      (s.ruleset.tableOverrides = { squad: { "1": { combat } } });
  pass(squad(max - 2));
  fail(squad(max - 1), /squad combat/);
  const search =
    (offset: number): Change =>
    (p) => {
      for (const c of p.characters) delete c.traits;
      p.possessions.possessions = [];
      const rating = 10;
      p.units[0]!.provinceOverrides!.environCombat = rating;
      p.characters[0]!.leadership = max - 250 * rating - 1 + offset;
      p.missions.forEach((m) => (m.bonusDrawFormula.terms = []));
    };
  pass(search(0));
  fail(search(1), /military search/);
  const vp =
    (extra: number): Change =>
    (_, s) => {
      const end = s.victoryConditionAst!.endOfGameScoring!;
      end.schedules = [max, extra].map((weight) => ({
        metric: "intel_mission_vp_capped",
        subject: { kind: "role", role: "insurgent" },
        scoringRole: "insurgent",
        weight,
        cap: 1,
      }));
    };
  pass(vp(0));
  fail(vp(1), /VP sum/);
});

test("the sandbox all-planets instant victory fires on the fourteenth planet", () => {
  const scenario = base.scenarios.find(s => s.ruleset.tier === "province")!;
  const predicate = scenario.victoryConditionAst!.instantPredicates.find(p => p.id === "instant_insurgent_all_planets")!;
  assert.equal(predicate.evaluationWindow, "immediate");
  assert.equal(predicate.winner, "insurgent");
  const ctx = { campaign: base, ruleset: compileRuleset(scenario.ruleset) };
  // Use the existing board factory only for the geography. Evaluate with Province rules.
  const state = createStarSystemGameState({ campaign: base, scenarioId: scenario.id, seed: 0, rulesetConfig: defaults });
  const planets = Object.values(state.board!.planets);
  assert.equal(planets.length, 14);
  for (const planet of planets) {
    assert.equal(evaluateInstantVictoryPredicate(state, ctx, predicate.condition), false);
    Object.assign(planet, { controlState: "insurgent_controlled", pdbStatus: "up" });
  }
  assert.equal(evaluateInstantVictoryPredicate(state, ctx, predicate.condition), true);
});

test("off-map lift counts fixed and scheduled ships separately from turn-one purchases", () => {
  const offMap: Change = (_, s) => {
    s.provinceSetup!.insurgentZeroControlledStartPolicy = "off_map_entry_turn1";
    s.startingForces.insurgent.units.splice(1, 1);
    s.startingForcePoints!.insurgent = 0;
  };
  fail(offMap, /STRICT_NO_OFF_MAP_STARTER_CARRIER/);
  pass((p, s) => {
    offMap(p, s);
    s.reinforcements.push({ id: "early", role: "insurgent", count: 1, unitTemplateId: "unit_ins_raider",
      trigger: { kind: "on_turns", turns: [1] } });
  });
  pass((p, s) => {
    offMap(p, s);
    s.provinceSetup!.recurringFpSchedule = {
      mode: "scenario_schedule", hegemony: { turn1: 0, perTurnAfterTurn1: 0 },
      insurgent: { turn1: 3, allowedEntrySystemIds: [s.activeSystemIds[0]!] },
    };
  });
});

test("mission uniqueness disambiguates locationScope while rejecting identical (code, role, locationScope)", () => {
  const jMission = structuredClone(base.missions.find((m) => m.code === "J" && m.role === "insurgent")!) as Mutable<
    CampaignPack["missions"][number]
  >;
  const distinctPack = structuredClone(base) as Mutable<CampaignPack>;
  distinctPack.missions.push({
    ...structuredClone(jMission),
    id: "mis_test_orbital_atrocity_insurgent",
    locationScope: "orbit_atrocity",
    availableTiers: ["galactic"],
  });
  assert.deepEqual(validateCampaignReferentialIntegrity(distinctPack), []);

  const duplicatePack = structuredClone(base) as Mutable<CampaignPack>;
  duplicatePack.missions.push({
    ...structuredClone(jMission),
    id: "mis_test_duplicate_orbital_prisoner_insurgent",
    availableTiers: ["galactic"],
  });
  assert.match(validateCampaignReferentialIntegrity(duplicatePack).join("\n"), /duplicate mission/);
});

test("multi-terrain mobile space-capable starters with explicit environType deploy to orbit when not surface_only", () => {
  const saturateWithMobileStarter =
    (mode: "surface_only" | "tier_source_specific"): Change =>
    (p, s) => {
      s.ruleset.purchaseDeploymentMode = mode;
      const mobile = p.units.find(
        (u) => u.id === "unit_ins_mobile_urban",
      )!;
      mobile.provinceOverrides = {
        ...mobile.provinceOverrides,
        purchasableEnvironTypes: ["urban", "subterranean"],
      };
      const startingUnit = s.startingForces.insurgent.units.find((row) => row.unitTemplateId === mobile.id);
      if (startingUnit) {
        startingUnit.environType = "urban";
        startingUnit.count = 20;
      } else {
        s.startingForces.insurgent.units.push({ unitTemplateId: mobile.id, count: 20, environType: "urban" });
      }
      const faction = p.factions.factions.find((f) => f.role === "insurgent")!;
      faction.unitPoolLimits[mobile.id] = 40;
    };
  pass(saturateWithMobileStarter("tier_source_specific"));
  fail(saturateWithMobileStarter("surface_only"), /Infeasible fixed-force setup/);
});
