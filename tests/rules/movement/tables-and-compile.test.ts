import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_STAR_SYSTEM_RULESET_CONFIG, type RulesetConfig } from "../../../engine/core/config.js";
import { compileRuleset, RulesCompilationError } from "../../../engine/rules/compile.js";
import {
  buildDetectionProfile,
  buildMilitaryCombatProfile,
  computeTransportEvasion,
  computeUnshiftedMilitaryColumnIndex,
  DEFAULT_DETECTION_TABLE,
  DEFAULT_MILITARY_CRT,
  DEFAULT_OPERATIVE_CRT,
  DEFAULT_SEARCH_TABLE,
  lookupBreakOffThresholds,
  lookupDetectionCell,
  lookupMilitaryCrtCell,
  lookupOperativeCrtCell,
  lookupPlanetControlCell,
  lookupSearchCell,
  lookupSquadProfile,
  resolveDefenseFireRoll,
  resolveDetectionRoll,
  resolveSearchCheck,
} from "../../../engine/rules/tables/index.js";

test("compileRuleset produces deterministic fingerprint and rejects unsupported Phase 1 flags", () => {
  const r1 = compileRuleset(DEFAULT_STAR_SYSTEM_RULESET_CONFIG);
  const r2 = compileRuleset({ ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG });
  assert.equal(r1.fingerprint, r2.fingerprint);
  assert.equal(r1.fingerprint.length, 64);
  assert.equal(r1.capabilities.spaceMovement, false);

  const provinceCompiled = compileRuleset({
    ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
    tier: "province",
    hqMode: "relocatable_extension",
  });
  assert.equal(provinceCompiled.capabilities.spaceMovement, true);
  assert.equal(provinceCompiled.capabilities.secretBaseRelocation, true);
  assert.equal(provinceCompiled.hqMode, "relocatable_extension");

  const galacticCompiled = compileRuleset({
    ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
    tier: "galactic",
  });
  assert.equal(galacticCompiled.capabilities.galacticAtrocity, true);
  assert.equal(galacticCompiled.hqMode, "fixed_baseline");

  const unsupportedCases: { readonly name: string; readonly cfg: RulesetConfig }[] = [
    {
      name: "dice_table",
      cfg: {
        ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
        variantFlags: {
          ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG.variantFlags,
          actionResolutionMode: "dice_table",
        },
      },
    },
    {
      name: "hidden_from_opponent",
      cfg: {
        ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
        visibility: {
          ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG.visibility,
          undetectedOperativeVisibility: "hidden_from_opponent",
        },
      },
    },
    {
      name: "missionAssignmentsVisible:false",
      cfg: {
        ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
        visibility: {
          ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG.visibility,
          missionAssignmentsVisible: false,
        },
      },
    },
    {
      name: "phase2_capability",
      cfg: {
        ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
        capabilities: { spaceMovement: true },
      },
    },
  ];

  for (const tc of unsupportedCases) {
    assert.throws(
      () => compileRuleset(tc.cfg),
      (err: unknown) => err instanceof RulesCompilationError,
      `Expected compileRuleset to reject ${tc.name}`,
    );
  }
});

test("Detection Table: 48 cells, ERR-02 D*, Evasion formula, ERR-16/RUL-01 scanner modes, Level 0 downgrade & tableOverrides", () => {
  assert.equal(DEFAULT_DETECTION_TABLE.length, 6);
  assert.equal(DEFAULT_DETECTION_TABLE[0]!.length, 8);

  // ERR-02: cell (Evasion 1, Die 1) carries D* specialAttack flag
  const err02 = lookupDetectionCell(1, 1);
  assert.equal(err02.outcome, "D");
  assert.equal(err02.specialAttack, true);

  // Evasion formula: min(M, N+1) + min(N, M+1) and uncapped 6 + N
  assert.equal(computeTransportEvasion(4, 2, false), 5); // min(4,3)+min(2,5) = 3+2 = 5
  assert.equal(computeTransportEvasion(6, 2, true), 8); // 6 + 2 = 8
  assert.throws(() => computeTransportEvasion(6, 0, true), RangeError);

  // ERR-16 / RUL-01: sensor_scanner vs Level 0 Up base
  const faqDownProfile = buildDetectionProfile({
    maneuver: 2,
    pilotNavigation: 1,
    baseLevel: 0,
    alreadyDetected: false,
    effectivePdbDelta: -1,
    config: DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
  });
  assert.equal(faqDownProfile.skipped, true);
  assert.equal(faqDownProfile.consumesRng, false);

  const shiftRight2Config: RulesetConfig = {
    ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
    corrections: {
      ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG.corrections,
      scannerVsLevel0Mode: "shift_right_2",
    },
  };
  const shiftRight2Profile = buildDetectionProfile({
    maneuver: 2,
    pilotNavigation: 1,
    baseLevel: 0,
    alreadyDetected: false,
    effectivePdbDelta: -1,
    config: shiftRight2Config,
  });
  assert.equal(shiftRight2Profile.skipped, false);
  assert.equal(shiftRight2Profile.finalColumnIndex, shiftRight2Profile.baseColumnIndex + 2);

  // Level 0 downgrades Dd/E -> D
  const lvl0Profile = buildDetectionProfile({
    maneuver: 0,
    pilotNavigation: 1,
    baseLevel: 0,
    alreadyDetected: true,
    config: DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
  });
  const rolledE = resolveDetectionRoll(lvl0Profile, 6);
  assert.equal(rolledE.rawCell?.outcome, "E");
  assert.equal(rolledE.outcome, "D");

  // tableOverrides honored cleanly
  const overridden = lookupDetectionCell(0, 6, { detection: { "0:6": "U" } });
  assert.equal(overridden.outcome, "U");
});

test("Military CRT: 66 cells, defender-favor rounding, clamps, shifts, Defense Base Two-Way Fire & tableOverrides", () => {
  assert.equal(DEFAULT_MILITARY_CRT.length, 6);
  assert.equal(DEFAULT_MILITARY_CRT[0]!.length, 11);

  // Defender-favor rounding: 5 vs 2 => floor(5/2) = 2-1 (col 6); 2 vs 5 => ceil(5/2) = 1-3 (col 3)
  assert.equal(computeUnshiftedMilitaryColumnIndex(5, 2), 6);
  assert.equal(computeUnshiftedMilitaryColumnIndex(2, 5), 3);
  // Clamps to [1-5 .. 5-1] => [1 .. 9]
  assert.equal(computeUnshiftedMilitaryColumnIndex(20, 1), 9);
  assert.equal(computeUnshiftedMilitaryColumnIndex(1, 20), 1);

  // Shifts reach 6-1* (col 10)
  const prof = buildMilitaryCombatProfile({
    attackerRole: "insurgent",
    attackerStrength: 10,
    defenderStrength: 2,
    attackerLeaderRating: 2,
    defenderLeaderRating: 0,
    insurgentMatchesEnvironType: true,
    environActionSection: "special",
    hegemonyHasLeader: false,
    isRebellionCombat: false,
    insurgentHasLeader: true,
  });
  assert.equal(prof.finalColumnKey, "6-1*");

  // Defense Base Two-Way Fire: Level 1 = 1-1, Level 2 = 3-1
  const lvl2Die1 = resolveDefenseFireRoll(2, 1); // 3-1 die 1 => 3/2 (return=3 => flip_down_and_reduce)
  assert.equal(lvl2Die1.columnKey, "3-1");
  assert.equal(lvl2Die1.movingUnitLosses, 2);
  assert.equal(lvl2Die1.returnBaseDamage, 3);
  assert.equal(lvl2Die1.baseDamageEffect, "flip_down_and_reduce");
  assert.equal(lvl2Die1.resultingBaseLevel, 1);
  assert.equal(lvl2Die1.resultingBaseStatus, "down");

  const lvl1Die3 = resolveDefenseFireRoll(1, 3); // 1-1 die 3 => 2/1 (return=2 => flip_down)
  assert.equal(lvl1Die3.baseDamageEffect, "flip_down");
  assert.equal(lvl1Die3.resultingBaseLevel, 1);
  assert.equal(lvl1Die3.resultingBaseStatus, "down");

  // tableOverrides
  const ov = lookupMilitaryCrtCell(5, 1, { militaryCrt: { "1-1:1": "0/9" } });
  assert.deepEqual(ov, { attackerLoss: 0, defenderLoss: 9 });
});

test("Search Table (40 cells, 0 RNG on -/Found/0), Operative CRT (60 cells + 20 break-off + ERR-03), Squad Chart & Planet Control Matrix (32 states)", () => {
  // Search Table
  assert.equal(DEFAULT_SEARCH_TABLE.length, 5);
  assert.equal(DEFAULT_SEARCH_TABLE[0]!.length, 8);
  const s0 = lookupSearchCell(0, 1);
  assert.equal(s0.kind, "impossible");
  assert.equal(s0.consumesRng, false);
  const sFound = lookupSearchCell(23, 1);
  assert.equal(sFound.kind, "auto_found");
  assert.equal(sFound.consumesRng, false);
  assert.equal(resolveSearchCheck(sFound).found, true);
  assert.deepEqual(lookupSearchCell(1, 1, { search: { "<=1:1": "found" } }), sFound);
  assert.deepEqual(lookupSearchCell(1, 1, { search: { "<=1": { "1": "found" } } }), sFound);
  const sOverride = lookupSearchCell(1, 8, { search: { ">=8:1": "Found" } });
  assert.equal(sOverride.kind, "auto_found");

  // Operative CRT + ERR-03 (+7..+10 column = index 8)
  assert.equal(DEFAULT_OPERATIVE_CRT.length, 6);
  assert.equal(DEFAULT_OPERATIVE_CRT[0]!.length, 10);
  const err03Expected = [
    { attackerWounds: 1, attackerCapture: false, defenderWounds: 1, defenderCapture: true }, // 1/1*
    { attackerWounds: 1, attackerCapture: true, defenderWounds: 2, defenderCapture: false }, // 1*/2
    { attackerWounds: 0, attackerCapture: false, defenderWounds: 2, defenderCapture: true }, // 0/2*
    { attackerWounds: 0, attackerCapture: false, defenderWounds: 3, defenderCapture: false }, // 0/3
    { attackerWounds: 0, attackerCapture: false, defenderWounds: 3, defenderCapture: true }, // 0/3*
    { attackerWounds: 0, attackerCapture: false, defenderWounds: 3, defenderCapture: false }, // 0/3
  ];
  for (let die = 1; die <= 6; die += 1) {
    assert.deepEqual(lookupOperativeCrtCell(8, die), err03Expected[die - 1]);
  }
  assert.deepEqual(lookupBreakOffThresholds(0), { active: 4, inactive: 6 });
  assert.deepEqual(lookupBreakOffThresholds(9, { operativeBreakOff: { ">=+11": { active: 2, inactive: 4 } } }), {
    active: 2,
    inactive: 4,
  });

  // Squad Chart (+2 Endurance with leader + override)
  assert.deepEqual(lookupSquadProfile(1, false), {
    tierKey: "1",
    combat: 4,
    endurance: 4,
    hasLeaderBonus: false,
  });
  assert.deepEqual(lookupSquadProfile(12, true), {
    tierKey: "12+",
    combat: 14,
    endurance: 10,
    hasLeaderBonus: true,
  });
  assert.equal(lookupSquadProfile(2, false, { squad: { "2": "7/5" } }).combat, 7);

  // Planet Control Matrix (Notes 1-3 + rebellionControlIgnoresPdb)
  const note1 = lookupPlanetControlCell("rebellion", "up", "insurgent_only");
  assert.equal(note1.actualController, "neither");
  assert.equal(note1.note1InterphaseToInsurgent, true);

  const note2 = lookupPlanetControlCell("rebellion", "down", "zero");
  assert.equal(note2.note2InsurgentOddRepair, true);
  assert.equal(note2.note1InterphaseToInsurgent, false);

  const ignorePdbCfg: RulesetConfig = {
    ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
    variantFlags: {
      ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG.variantFlags,
      rebellionControlIgnoresPdb: true,
    },
  };
  assert.equal(
    lookupPlanetControlCell("rebellion", "down", "insurgent_only", ignorePdbCfg)
      .note1InterphaseToInsurgent,
    true,
  );
  assert.equal(
    lookupPlanetControlCell("rebellion", "down", "zero", ignorePdbCfg)
      .note1InterphaseToInsurgent,
    false,
  );

  const note3 = lookupPlanetControlCell("rebellion_stopped", "down", "hegemony_only");
  assert.equal(note3.actualController, "hegemony");
  assert.equal(note3.note3InstantHegemonyControl, true);
});
