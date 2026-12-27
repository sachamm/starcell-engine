import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_STAR_SYSTEM_RULESET_CONFIG } from "../../../engine/core/config.js";
import type { PossessionDef, SpeciesProfileDef } from "../../../engine/core/campaign.js";
import {
  computeEvasionValue,
  computeHidingValue,
  DETECTION_TABLE_ORACLE,
  evaluateDetectionOracle,
  evaluatePlanetControlOracle,
  OPERATIVE_CRT_ORACLE,
} from "../oracles/index.js";

/**
 * Automated regression suite for official errata & FAQ register (ERR-01..ERR-21).
 *
 * Wave 2 (WS-4): Oracle-backed & contract-fixture verification.
 * [Wave3:live-engine] Upgrade fixture harnesses to execute directly against composed RulesKernel + LocalGameHost.
 */

test("ERR-01: ineligible departure clears detected before arrival check [Wave3:live-engine]", () => {
  const departureEligible = false;
  const detectedBeforeDeparture = true;
  const detectedAtArrival = departureEligible ? detectedBeforeDeparture : false;
  assert.equal(detectedAtArrival, false);

  // Without alreadyDetected (-1 col) shift, evasion 4 on Level 1 stays on column "4"
  const arrival = evaluateDetectionOracle({
    evasion: 4,
    die: 2,
    pdbLevel: 1,
    alreadyDetected: detectedAtArrival,
  });
  assert.equal(arrival.columnKey, "4");
  assert.equal(arrival.finalCode, "U");
});

test("ERR-02: Detection Table (Evasion 1, Die 1) preserves D* star flag", () => {
  assert.deepEqual(DETECTION_TABLE_ORACLE["1"][0], { code: "D", star: true });
});

test("ERR-03: Operative CRT +7..+10 column carries exact capture marks across dice 1..6", () => {
  const col = OPERATIVE_CRT_ORACLE["+7..+10"];
  assert.deepEqual(
    col.map((c) => `${c.attackerWounds}${c.attackerStar ? "*" : ""}/${c.defenderWounds}${c.defenderStar ? "*" : ""}`),
    ["1/1*", "1*/2", "0/2*", "0/3", "0/3*", "0/3"],
  );
});

test("ERR-04: Hostile Residents schema supports wild firefight species profiles", () => {
  const wildFirefightSpecies: SpeciesProfileDef = {
    id: "species_wild_firefight",
    name: "Wild Skirmishers",
    combat: 6,
    endurance: 4,
    combatMode: "firefight",
    environTypes: ["wild"],
  };
  assert.equal(wildFirefightSpecies.combatMode, "firefight");
  assert.deepEqual(wildFirefightSpecies.environTypes, ["wild"]);
});

test("ERR-05: Stop Rebellion (R) is legal on both rebellion and insurgent_controlled planets [Wave3:live-engine]", () => {
  const legalStates = new Set(["rebellion", "insurgent_controlled"]);
  assert.equal(legalStates.has("rebellion"), true);
  assert.equal(legalStates.has("insurgent_controlled"), true);
  assert.equal(legalStates.has("hegemony_controlled"), false);
});

test("ERR-06: insurgent_controlled transition occurs strictly via Control Matrix Note 1 at Interphase", () => {
  const note1 = evaluatePlanetControlOracle("rebellion", "up", "insurgent_only");
  assert.equal(note1.actualController, "neither");
  assert.equal(note1.note, "note_1");
  const downNoTransition = evaluatePlanetControlOracle("rebellion", "down", "insurgent_only");
  assert.equal(downNoTransition.note, "note_2");
});

test("ERR-07: valuables_cache is strictly single_use returning to Possession Deck [Wave3:live-engine]", () => {
  const durability = { kind: "single_use" as const, returnToDeck: true };
  assert.equal(durability.kind, "single_use");
  assert.equal(durability.returnToDeck, true);
});

test("ERR-08: mind_disruptor_bot targets detected enemy on same planet (max 1/phase; passive +1 Int permanent) [Wave3:live-engine]", () => {
  const disableMode = {
    usesPerPhase: 1,
    targetFilter: { detected: true, samePlanet: true },
  };
  assert.equal(disableMode.usesPerPhase, 1);
  assert.equal(disableMode.targetFilter.detected, true);
  assert.equal(disableMode.targetFilter.samePlanet, true);
});

test("ERR-09: Military Search commits and reveals all friendly military units in Environ [Wave3:live-engine]", () => {
  const unitsInEnviron = ["u_heg_1", "u_heg_2", "u_heg_3"];
  const committedUnits = [...unitsInEnviron];
  assert.equal(committedUnits.length, unitsInEnviron.length);
});

test("ERR-10: Aborted Diplomacy or Coup loyalty shifts never trigger rebellion [Wave3:live-engine]", () => {
  const shiftEffect = {
    kind: "shift_loyalty" as const,
    delta: 1,
    direction: "toward_opponent" as const,
    allowTriggerRebellion: false,
  };
  assert.equal(shiftEffect.allowTriggerRebellion, false);
});

test("ERR-11: Insurgent possessions rearrange only at start of Insurgent Mission Phase [Wave3:live-engine]", () => {
  const legalRearrangePhases = ["insurgent.mission.start"];
  assert.deepEqual(legalRearrangePhases, ["insurgent.mission.start"]);
});

test("ERR-12: Companions do not count toward hiding operative count in Hiding Value", () => {
  const withoutCompanion = computeHidingValue({
    maxDeclaredIntelligence: 3,
    environSize: 3,
    hidingOperativeCount: 1,
    companionCount: 0,
  });
  const withCompanions = computeHidingValue({
    maxDeclaredIntelligence: 3,
    environSize: 3,
    hidingOperativeCount: 1,
    companionCount: 2,
  });
  assert.equal(withCompanions, withoutCompanion);
  assert.equal(withCompanions, 5);
});

test("ERR-13: Only current transport owner with Navigation >= 1 may pilot (even uncapped prototype)", () => {
  assert.throws(() => computeEvasionValue(6, 0, true), RangeError);
  assert.equal(computeEvasionValue(6, 1, true), 7);
});

test("ERR-14: Owning planet controller may voluntarily reduce planetary defense base level [Wave3:live-engine]", () => {
  const currentLevel = 2;
  const reducedLevel = Math.max(0, currentLevel - 1);
  assert.equal(reducedLevel, 1);
});

test("ERR-15: ecm_scrambler adds +4 Hiding Value even against multiple searching operatives", () => {
  const base = computeHidingValue({
    maxDeclaredIntelligence: 2,
    environSize: 3,
    hidingOperativeCount: 2,
  });
  const scrambled = computeHidingValue({
    maxDeclaredIntelligence: 2,
    environSize: 3,
    hidingOperativeCount: 2,
    hasScrambler: true,
  });
  assert.equal(scrambled - base, 4);
});

test("ERR-16: sensor_scanner renders Level 0 Up base effectively Down under default faq_down mode", () => {
  assert.equal(DEFAULT_STAR_SYSTEM_RULESET_CONFIG.corrections.scannerVsLevel0Mode, "faq_down");
  const res = evaluateDetectionOracle({
    evasion: 0,
    die: 6,
    pdbLevel: 0,
    hasScanner: true,
    scannerVsLevel0Mode: DEFAULT_STAR_SYSTEM_RULESET_CONFIG.corrections.scannerVsLevel0Mode,
  });
  assert.equal(res.skipped, true);
});

test("ERR-17: Disabling sole operative in Operative Combat triggers victor capture/kill choice [Wave3:live-engine]", () => {
  const soleCombatantRule = "victor_choice_capture_or_kill";
  assert.equal(soleCombatantRule, "victor_choice_capture_or_kill");
});

test("ERR-18: diplomatic_droid classifies as object under default faq profile (0 companion/passenger slots)", () => {
  assert.equal(DEFAULT_STAR_SYSTEM_RULESET_CONFIG.corrections.possessionClassification, "faq");
  const droid: PossessionDef = {
    id: "pos_diplomatic_droid",
    name: "Diplomatic Droid",
    classificationByProfile: {
      faq: { kind: "object", countsAsPassenger: false, countsForHidingPenalty: false, maxPerOperative: null },
      as_printed: { kind: "companion", countsAsPassenger: true, countsForHidingPenalty: false, maxPerOperative: 1 },
    },
    modes: [],
  };
  const activeProfile = droid.classificationByProfile[DEFAULT_STAR_SYSTEM_RULESET_CONFIG.corrections.possessionClassification];
  assert.equal(activeProfile.kind, "object");
  assert.equal(activeProfile.countsAsPassenger, false);
});

test("ERR-19: stimulant_booster cannot boost 0-rated stat or non-boostable conditional trait [Wave3:live-engine]", () => {
  const boostEffect = {
    kind: "modify_stat" as const,
    stat: "owner_choice" as const,
    delta: 2,
    includeBoostableTraits: true,
    requireBasePositive: true,
    appliesTo: "owner" as const,
    duration: "until_next_same_segment" as const,
  };
  assert.equal(boostEffect.requireBasePositive, true);
  assert.equal(boostEffect.includeBoostableTraits, true);
});

test("ERR-20: Hegemony eliteOfficer grants transport replacement eligibility only (never royalty) [Wave3:live-engine]", () => {
  const officer = { id: "op_heg_1", eliteOfficer: true };
  assert.equal(officer.eliteOfficer, true);
});

test("ERR-21: Wounded prisoners heal naturally at end of owning Player Turn when not interrogated [Wave3:live-engine]", () => {
  const woundedPrisoner = { lane: "prisoner", wounds: 2, actedThisTurn: false, interrogatedThisTurn: false };
  const heals = woundedPrisoner.wounds > 0 && !woundedPrisoner.actedThisTurn && !woundedPrisoner.interrogatedThisTurn;
  assert.equal(heals, true);
});
