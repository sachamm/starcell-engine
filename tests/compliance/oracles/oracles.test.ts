import assert from "node:assert/strict";
import test from "node:test";
import {
  computeEvasionValue,
  computeHidingValue,
  computeOperativeEffectiveCombat,
  computeUnshiftedMilitaryColumnIndex,
  createOracleMockResolverAdapter,
  enumerateAll272OracleCells,
  evaluateBreakOffOracle,
  evaluateDefenseBaseFireOracle,
  evaluateDetectionOracle,
  evaluateMilitaryCombatOracle,
  evaluateOperativeCombatRoundOracle,
  evaluatePlanetControlOracle,
  evaluateSearchOracle,
  evaluateSquadOracle,
  runTableOverridesMutationSuite,
  verifyTableResolverAgainstOracles,
} from "./index.js";

test("oracle enumeration covers all 272 cells across all 6 Star System tables", () => {
  const cells = enumerateAll272OracleCells();
  assert.equal(cells.length, 272);

  const byTable = new Map<string, number>();
  for (const cell of cells) {
    byTable.set(cell.table, (byTable.get(cell.table) ?? 0) + 1);
  }
  assert.equal(byTable.get("detection"), 48);
  assert.equal(byTable.get("military_crt"), 66);
  assert.equal(byTable.get("search"), 40);
  assert.equal(byTable.get("operative_crt"), 60);
  assert.equal(byTable.get("operative_break_off"), 20);
  assert.equal(byTable.get("squad"), 6);
  assert.equal(byTable.get("planet_control"), 32);
});

test("272-cell oracle verification and tableOverrides mutation harness kill 100% of mutants", () => {
  const adapter = createOracleMockResolverAdapter();
  const comparison = verifyTableResolverAgainstOracles(adapter);
  assert.equal(comparison.totalCells, 272);
  assert.equal(comparison.matchedCells, 272);
  assert.deepEqual(comparison.mismatches, []);

  const mutationReport = runTableOverridesMutationSuite(adapter);
  assert.equal(mutationReport.totalMutants, 272);
  assert.equal(mutationReport.killedMutants, 272);
  assert.deepEqual(mutationReport.survivedMutants, []);
});

test("Detection oracle enforces evasion cap, prototype exception, shifts, Level 0 downgrade, ERR-02, and ERR-16", () => {
  assert.equal(computeEvasionValue(2, 5), 5); // min(2,6) + min(5,3) = 2 + 3 = 5
  assert.equal(computeEvasionValue(6, 1, true), 7); // uncapped prototype
  assert.throws(() => computeEvasionValue(4, 0), RangeError); // ERR-13

  // ERR-02: Evasion 1, Die 1 => D*
  const err02 = evaluateDetectionOracle({ evasion: 1, die: 1, pdbLevel: 1 });
  assert.equal(err02.skipped, false);
  assert.equal(err02.finalCode, "D");
  assert.equal(err02.star, true);

  // Level 0 downgrades Dd/E to D
  const lvl0 = evaluateDetectionOracle({ evasion: 0, die: 6, pdbLevel: 0 });
  assert.equal(lvl0.rawCell?.code, "E");
  assert.equal(lvl0.finalCode, "D");

  // Level 2 shifts -2 cols, alreadyDetected shifts -1 col
  const shifted = evaluateDetectionOracle({
    evasion: 4,
    die: 2,
    pdbLevel: 2,
    alreadyDetected: true,
  });
  assert.equal(shifted.columnKey, "1");
  assert.equal(shifted.finalCode, "D");

  // ERR-16 / RUL-01: scanner vs Level 0 Up
  const faqDown = evaluateDetectionOracle({
    evasion: 0,
    die: 6,
    pdbLevel: 0,
    hasScanner: true,
    scannerVsLevel0Mode: "faq_down",
  });
  assert.equal(faqDown.skipped, true);

  const shiftRight = evaluateDetectionOracle({
    evasion: 0,
    die: 1,
    pdbLevel: 0,
    hasScanner: true,
    scannerVsLevel0Mode: "shift_right_2",
  });
  assert.equal(shiftRight.skipped, false);
  assert.equal(shiftRight.columnKey, "2");
  assert.equal(shiftRight.finalCode, "U");
});

test("Military CRT oracle enforces Defender-favor rounding, clamps, shifts, and defense base two-way fire", () => {
  // 5 vs 2 => 2-1 (rounds down in defender favor); 2 vs 5 => 1-3 (rounds up against attacker)
  assert.equal(computeUnshiftedMilitaryColumnIndex(5, 2), 6); // 2-1
  assert.equal(computeUnshiftedMilitaryColumnIndex(2, 5), 3); // 1-3
  // Extreme ratios clamp to 1-5 and 5-1 before shifts
  assert.equal(computeUnshiftedMilitaryColumnIndex(9, 1), 9); // 5-1
  assert.equal(computeUnshiftedMilitaryColumnIndex(1, 9), 1); // 1-5

  // Shifts can reach 6-1
  const shifted = evaluateMilitaryCombatOracle({
    attackerRole: "insurgent",
    attackerStrength: 10,
    defenderStrength: 2,
    insurgentMatchesEnvironType: true,
    attackerDie: 6,
    defenderDie: 1,
  });
  assert.equal(shifted.columnKey, "6-1");
  assert.equal(shifted.defenderLoss, 8);
  assert.equal(shifted.attackerLoss, 1);

  // Defense base fire: Level 2 fires on 3-1; return loss 2 => Down, 3+ => Down & -1 level
  const lvl2Down = evaluateDefenseBaseFireOracle(2, 5, 2);
  assert.equal(lvl2Down.columnKey, "3-1");
  assert.equal(lvl2Down.movingUnitLoss, 4);
  assert.equal(lvl2Down.rawBaseDamage, 2);
  assert.equal(lvl2Down.nextPdbStatus, "down");
  assert.equal(lvl2Down.nextPdbLevel, 2);

  const lvl2Drop = evaluateDefenseBaseFireOracle(2, 1, 1);
  assert.equal(lvl2Drop.rawBaseDamage, 3);
  assert.equal(lvl2Drop.nextPdbStatus, "down");
  assert.equal(lvl2Drop.nextPdbLevel, 1);
});

test("Search, Operative CRT, Squad, and Planet Control oracles match verified rules", () => {
  // Search: 0 search value consumes 0 RNG (RUL-04); Found and '-' consume 0 RNG
  assert.equal(evaluateSearchOracle(0, 1).consumesRng, false);
  assert.equal(evaluateSearchOracle(1, 8).consumesRng, false);
  assert.equal(evaluateSearchOracle(23, 1).consumesRng, false);
  assert.equal(evaluateSearchOracle(23, 1).found, true);

  // Hiding value: ERR-12 + ERR-15
  assert.equal(
    computeHidingValue({
      maxDeclaredIntelligence: 3,
      environSize: 4,
      hidingOperativeCount: 2,
      hasScannerVsMilitary: true,
      hasScrambler: true,
    }),
    11,
  );

  // Operative CRT: effective combat floor + ordered shield BEFORE firefight 2x + ERR-03 +7..+10 marks
  assert.equal(computeOperativeEffectiveCombat(2, 5, 1), 1);

  const shieldFirefight = evaluateOperativeCombatRoundOracle({
    differential: 8,
    mode: "firefight",
    objective: "kill",
    defenderHasShield: true,
    attackerDie: 5, // +7..+10 die 5 => 0/3* -> shield -1 = 2 -> firefight x2 = 4
    defenderDie: 1, // +7..+10 die 1 => 1/1* -> 1*2 = 2
  });
  assert.equal(shieldFirefight.columnKey, "+7..+10");
  assert.equal(shieldFirefight.defenderWounds, 4);
  assert.equal(shieldFirefight.attackerWounds, 2);
  assert.equal(shieldFirefight.capturesTriggered, 0);

  // Capture mode shifts -2 cols and triggers capture stars without doubling count
  const captureRound = evaluateOperativeCombatRoundOracle({
    differential: 11, // >=+11 shifted -2 => +4..+6
    mode: "firefight",
    objective: "capture",
    attackerDie: 3, // +4..+6 die 3 => 1/1* (defStar=true)
    defenderDie: 2, // +4..+6 die 2 => 1*/1 (attStar=true)
  });
  assert.equal(captureRound.columnKey, "+4..+6");
  assert.equal(captureRound.capturesTriggered, 2);

  // Break-off capture shift -2 cols
  const bo = evaluateBreakOffOracle(0, "capture");
  assert.equal(bo.columnKey, "-3..-2");
  assert.deepEqual(bo.thresholds, { active: 3, inactive: 5 });

  // Squad Chart + leader bonus
  assert.deepEqual(evaluateSquadOracle(6, true), { tier: "5-7", combat: 10, endurance: 8 });

  // Planet Control Notes 1, 2, 3
  assert.deepEqual(evaluatePlanetControlOracle("rebellion", "up", "insurgent_only"), {
    actualController: "neither",
    note: "note_1",
  });
  assert.deepEqual(evaluatePlanetControlOracle("rebellion", "down", "none"), {
    actualController: "neither",
    note: "note_2",
  });
  assert.deepEqual(evaluatePlanetControlOracle("rebellion_stopped", "down", "hegemony_only"), {
    actualController: "hegemony",
    note: "note_3",
  });
});
