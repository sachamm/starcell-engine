import assert from "node:assert/strict";
import test, { after } from "node:test";
import {
  computeMilitaryHyperjumpProfile,
  lookupHyperjumpCell,
  resolveHyperjumpRoll,
  type HyperjumpCell,
  type HyperjumpUnit,
} from "../../../engine/rules/queries/tables/hyperjump.js";
import { createOracleEvidenceCollector } from "./oracle-evidence-recorder.js";

const SUITE_ID = "province-navigation-oracle.test.ts";
const collector = createOracleEvidenceCollector(SUITE_ID);

after(() => {
  collector.flush();
});

function runCase(caseId: string, fn: () => void): void {
  try {
    fn();
    collector.recordPass(caseId);
  } catch (error) {
    collector.recordFail(caseId, error instanceof Error ? error.message : String(error));
    throw error;
  }
}

/**
 * Independent Hyperjump 10-band specification oracle (zero shared production math).
 * Bands on adjusted die a = (D - N) + d6:
 *   <= 1 : "1"  (minor_drift)
 *   2..4 : "-"  (arrived)
 *   5    : "1"  (minor_drift)
 *   6    : "-"  (arrived)
 *   7    : "2"  (deep_drift)
 *   8    : "1"  (minor_drift)
 *   9    : "2"  (deep_drift)
 *   10   : "1D" (minor_drift + 1D loss)
 *   11   : "2D" (deep_drift + 2D loss)
 *   >=12 : "2E" (deep_drift + 2E loss)
 */
function independentHyperjumpBand(adjustedDie: bigint): HyperjumpCell {
  if (adjustedDie <= 1n) return "1";
  if (adjustedDie <= 4n) return "-";
  if (adjustedDie === 5n) return "1";
  if (adjustedDie === 6n) return "-";
  if (adjustedDie === 7n) return "2";
  if (adjustedDie === 8n) return "1";
  if (adjustedDie === 9n) return "2";
  if (adjustedDie === 10n) return "1D";
  if (adjustedDie === 11n) return "2D";
  return "2E";
}

function pad3(n: number): string {
  return String(n).padStart(3, "0");
}

test("T2-ORC-NAV-001..060: 10 navigation deficits x 6 die faces match independent 10-band Hyperjump oracle", () => {
  let index = 1;
  for (let deficit = 0; deficit <= 9; deficit += 1) {
    for (let die = 1; die <= 6; die += 1) {
      const caseId = `T2-ORC-NAV-${pad3(index++)}`;
      runCase(caseId, () => {
        const nav = 2;
        const difficulty = nav + deficit;
        const adjusted = BigInt(deficit) + BigInt(die);
        const expectedCell = independentHyperjumpBand(adjusted);

        const resolved = resolveHyperjumpRoll(difficulty, nav, die);
        assert.equal(resolved.consumesRng, true);
        assert.equal(resolved.cell, expectedCell);
        assert.equal(lookupHyperjumpCell(adjusted), expectedCell);
      });
    }
  }
});

test("T2-ORC-NAV-061..072: boundary, stacking, specialist, concealed nav-2, and BigInt overflow-boundary cases", () => {
  // T2-ORC-NAV-061: N > D automatic safe arrival (0 RNG)
  runCase("T2-ORC-NAV-061", () => {
    const res = resolveHyperjumpRoll(3, 4);
    assert.deepEqual(res, { cell: "-", consumesRng: false });
    const resWithDie = resolveHyperjumpRoll(3, 5, 1);
    assert.deepEqual(resWithDie, { cell: "-", consumesRng: false });
  });

  // T2-ORC-NAV-062: N === D boundary (deficit 0, die 1 -> "1" minor drift)
  runCase("T2-ORC-NAV-062", () => {
    const res = resolveHyperjumpRoll(4, 4, 1);
    assert.deepEqual(res, { cell: "1", consumesRng: true });
  });

  // T2-ORC-NAV-063: D = 4, 5, 6 and lower/upper saturation
  runCase("T2-ORC-NAV-063", () => {
    assert.equal(resolveHyperjumpRoll(4, 3, 4).cell, "1"); // adj 5
    assert.equal(resolveHyperjumpRoll(5, 3, 4).cell, "-"); // adj 6
    assert.equal(resolveHyperjumpRoll(6, 3, 4).cell, "2"); // adj 7
    assert.equal(lookupHyperjumpCell(-5n), "1");
    assert.equal(lookupHyperjumpCell(0n), "1");
    assert.equal(lookupHyperjumpCell(1n), "1");
    assert.equal(lookupHyperjumpCell(12n), "2E");
    assert.equal(lookupHyperjumpCell(999n), "2E");
  });

  // T2-ORC-NAV-064: Unled stacking limit L = 3
  runCase("T2-ORC-NAV-064", () => {
    const units: HyperjumpUnit[] = [
      { spaceCombat: 4 },
      { spaceCombat: 3 },
      { spaceCombat: 5 },
      { spaceCombat: 4 },
    ];
    const profile = computeMilitaryHyperjumpProfile(units, false, false);
    assert.equal(profile.baseNav, 3);
    assert.equal(profile.stackPenalty, 1);
    assert.equal(profile.effectiveNavigation, 2n);
    assert.equal(profile.allSpecialists, false);
  });

  // T2-ORC-NAV-065: Space-leader stacking limit L = 4
  runCase("T2-ORC-NAV-065", () => {
    const fourUnits: HyperjumpUnit[] = [
      { spaceCombat: 3 },
      { spaceCombat: 4 },
      { spaceCombat: 4 },
      { spaceCombat: 5 },
    ];
    const p4 = computeMilitaryHyperjumpProfile(fourUnits, true, false);
    assert.equal(p4.stackPenalty, 0);
    assert.equal(p4.effectiveNavigation, 3n);

    const sixUnits: HyperjumpUnit[] = [...fourUnits, { spaceCombat: 4 }, { spaceCombat: 4 }];
    const p6 = computeMilitaryHyperjumpProfile(sixUnits, true, false);
    assert.equal(p6.stackPenalty, 2);
    assert.equal(p6.effectiveNavigation, 1n);
  });

  // T2-ORC-NAV-066: Unclamped negative effectiveNavigation
  runCase("T2-ORC-NAV-066", () => {
    const units: HyperjumpUnit[] = Array.from({ length: 6 }, () => ({ spaceCombat: 1 }));
    const profile = computeMilitaryHyperjumpProfile(units, false, false);
    assert.equal(profile.baseNav, 1);
    assert.equal(profile.stackPenalty, 3);
    assert.equal(profile.effectiveNavigation, -2n);
  });

  // T2-ORC-NAV-067: All-specialist stack k = 1
  runCase("T2-ORC-NAV-067", () => {
    const units: HyperjumpUnit[] = [
      { spaceCombat: 1, navigationRating: 5, unitClass: "specialist_ambush" },
    ];
    const profile = computeMilitaryHyperjumpProfile(units, false, false);
    assert.equal(profile.allSpecialists, true);
    assert.equal(profile.baseNav, 5);
    assert.equal(profile.stackPenalty, 0);
    assert.equal(profile.effectiveNavigation, 5n);
    assert.equal(profile.lossD, 1);
    assert.equal(profile.lossE, 1);
  });

  // T2-ORC-NAV-068: All-specialist stack k = 2 at D = 11, die = 6 -> 2E, lossE = 1
  runCase("T2-ORC-NAV-068", () => {
    const units: HyperjumpUnit[] = [
      { spaceCombat: 1, navigationRating: 5, unitClass: "specialist_ambush" },
      { spaceCombat: 1, navigationRating: 5, unitClass: "specialist_ambush" },
    ];
    const profile = computeMilitaryHyperjumpProfile(units, false, false);
    assert.equal(profile.allSpecialists, true);
    assert.equal(profile.effectiveNavigation, 5n);
    assert.equal(profile.stackPenalty, 0);
    assert.equal(profile.lossD, 1);
    assert.equal(profile.lossE, 1);
    const roll = resolveHyperjumpRoll(11, profile.effectiveNavigation, 6);
    assert.deepEqual(roll, { cell: "2E", consumesRng: true });
  });

  // T2-ORC-NAV-069: All-specialist stack k = 3 (lossE = 2) and k = 4 (stackPenalty = 0)
  runCase("T2-ORC-NAV-069", () => {
    const k3: HyperjumpUnit[] = Array.from({ length: 3 }, () => ({
      spaceCombat: 1,
      navigationRating: 5,
      unitClass: "specialist_ambush",
    }));
    const p3 = computeMilitaryHyperjumpProfile(k3, false, false);
    assert.equal(p3.stackPenalty, 0);
    assert.equal(p3.lossE, 2);

    const k4: HyperjumpUnit[] = [...k3, { spaceCombat: 1, navigationRating: 5, unitClass: "specialist_ambush" }];
    const p4 = computeMilitaryHyperjumpProfile(k4, false, false);
    assert.equal(p4.stackPenalty, 0);
    assert.equal(p4.effectiveNavigation, 5n);
    assert.equal(p4.lossE, 2);
  });

  // T2-ORC-NAV-070: Concealed Nav-2 overrides baseNav = 2 for both ordinary and all-specialist stacks
  runCase("T2-ORC-NAV-070", () => {
    const ordinary: HyperjumpUnit[] = [
      { spaceCombat: 5 },
      { spaceCombat: 5 },
      { spaceCombat: 5 },
      { spaceCombat: 5 },
    ];
    const pOrd = computeMilitaryHyperjumpProfile(ordinary, false, true);
    assert.equal(pOrd.baseNav, 2);
    assert.equal(pOrd.stackPenalty, 1);
    assert.equal(pOrd.effectiveNavigation, 1n);

    const specialists: HyperjumpUnit[] = [
      { spaceCombat: 1, navigationRating: 5, unitClass: "specialist_ambush" },
      { spaceCombat: 1, navigationRating: 5, unitClass: "specialist_ambush" },
    ];
    const pSpec = computeMilitaryHyperjumpProfile(specialists, false, true);
    assert.equal(pSpec.baseNav, 2);
    assert.equal(pSpec.stackPenalty, 0);
    assert.equal(pSpec.effectiveNavigation, 2n);
  });

  // T2-ORC-NAV-071: Mixed stack filtering and error guards
  runCase("T2-ORC-NAV-071", () => {
    const mixed: HyperjumpUnit[] = [
      { spaceCombat: 4 },
      { spaceCombat: 3 },
      { spaceCombat: 1, navigationRating: 5, unitClass: "specialist_ambush" },
      { spaceCombat: 0, status: "loaded_cargo" },
      { spaceCombat: 2, mobile: false },
      { spaceCombat: 2, spaceCapable: false },
    ];
    const profile = computeMilitaryHyperjumpProfile(mixed, false, false);
    assert.equal(profile.allSpecialists, false);
    assert.equal(profile.eligibleLossUnits.length, 2);
    assert.equal(profile.baseNav, 3);
    assert.equal(profile.stackPenalty, 0);

    assert.throws(() => computeMilitaryHyperjumpProfile([], false, false), RangeError);
    assert.throws(
      () => computeMilitaryHyperjumpProfile([{ spaceCombat: 1, unitClass: "specialist_ambush" }], false, false),
      RangeError,
    );
  });

  // T2-ORC-NAV-072: BigInt overflow-boundary precision
  runCase("T2-ORC-NAV-072", () => {
    const maxSafe = BigInt(Number.MAX_SAFE_INTEGER);
    const difficulty = maxSafe + 2n;
    const nav = maxSafe;
    // Exact deficit = 2n, die = 3 -> adjusted = 5n -> "1" (minor_drift).
    const res = resolveHyperjumpRoll(difficulty, nav, 3);
    assert.deepEqual(res, { cell: "1", consumesRng: true });
    assert.equal(lookupHyperjumpCell(difficulty - nav + 3n), "1");
  });
});

test("T2-ORC-NAV-073..080: invalid die, casualty scaling, BigInt scale, off-map difficulty, and distribution sum", () => {
  // T2-ORC-NAV-073: Invalid die rejection
  runCase("T2-ORC-NAV-073", () => {
    assert.throws(() => resolveHyperjumpRoll(3, 3, 0), RangeError);
    assert.throws(() => resolveHyperjumpRoll(3, 3, 7), RangeError);
    assert.throws(() => resolveHyperjumpRoll(3, 3, 2.5), RangeError);
    assert.throws(() => resolveHyperjumpRoll(3, 3), RangeError);
  });

  // T2-ORC-NAV-074: Ordinary stack lossD and lossE = ceil(n / 2) across n = 1..7
  runCase("T2-ORC-NAV-074", () => {
    const expectedLossE = [1, 1, 2, 2, 3, 3, 4];
    for (let n = 1; n <= 7; n += 1) {
      const units: HyperjumpUnit[] = Array.from({ length: n }, () => ({ spaceCombat: 3 }));
      const profile = computeMilitaryHyperjumpProfile(units, false, false);
      assert.equal(profile.lossD, 1);
      assert.equal(profile.lossE, expectedLossE[n - 1]);
    }
  });

  // T2-ORC-NAV-075: Large BigInt negative deficit precision (2^60 scale)
  runCase("T2-ORC-NAV-075", () => {
    const base = 1n << 60n;
    const res = resolveHyperjumpRoll(base, base - 5n, 6);
    assert.deepEqual(res, { cell: "2D", consumesRng: true });
  });

  // T2-ORC-NAV-076: Large BigInt automatic arrival (2^60 scale)
  runCase("T2-ORC-NAV-076", () => {
    const base = 1n << 60n;
    const res = resolveHyperjumpRoll(base, base + 1n);
    assert.deepEqual(res, { cell: "-", consumesRng: false });
  });

  // T2-ORC-NAV-077: Heterogeneous specialist navigationRating uses minimum
  runCase("T2-ORC-NAV-077", () => {
    const units: HyperjumpUnit[] = [
      { spaceCombat: 1, navigationRating: 5, unitClass: "specialist_ambush" },
      { spaceCombat: 1, navigationRating: 3, unitClass: "specialist_ambush" },
      { spaceCombat: 1, navigationRating: 6, unitClass: "specialist_ambush" },
    ];
    const profile = computeMilitaryHyperjumpProfile(units, false, false);
    assert.equal(profile.baseNav, 3);
    assert.equal(profile.effectiveNavigation, 3n);
  });

  // T2-ORC-NAV-078: Mixed ordinary + specialist uses minimum ordinary spaceCombat
  runCase("T2-ORC-NAV-078", () => {
    const units: HyperjumpUnit[] = [
      { spaceCombat: 5 },
      { spaceCombat: 2 },
      { spaceCombat: 1, navigationRating: 6, unitClass: "specialist_ambush" },
    ];
    const profile = computeMilitaryHyperjumpProfile(units, false, false);
    assert.equal(profile.baseNav, 2);
    assert.equal(profile.effectiveNavigation, 2n);
  });

  // T2-ORC-NAV-079: Off-map entry positive difficulty composition
  runCase("T2-ORC-NAV-079", () => {
    // Same-system off-map entry: entryJumpDistance = 2, internal = 0, hazard = 0 -> D = 2 >= 1
    const sameSystemD = 2n;
    assert.deepEqual(resolveHyperjumpRoll(sameSystemD, 3n), { cell: "-", consumesRng: false });
    assert.deepEqual(resolveHyperjumpRoll(sameSystemD, 2n, 1), { cell: "1", consumesRng: true });
    // Onward entry: entryJumpDistance = 2, internal = 3, entryHazard = 1 -> D = 6
    const onwardD = 2n + 3n + 1n;
    assert.deepEqual(resolveHyperjumpRoll(onwardD, 2n, 6), { cell: "1D", consumesRng: true });
  });

  // T2-ORC-NAV-080: 6-face outcome distribution sums to 6/6 (1.0) across deficits 0..9
  runCase("T2-ORC-NAV-080", () => {
    for (let deficit = 0; deficit <= 9; deficit += 1) {
      const counts = new Map<HyperjumpCell, number>();
      for (let die = 1; die <= 6; die += 1) {
        const { cell } = resolveHyperjumpRoll(deficit + 2, 2, die);
        counts.set(cell, (counts.get(cell) ?? 0) + 1);
      }
      const totalFaces = [...counts.values()].reduce((acc, n) => acc + n, 0);
      assert.equal(totalFaces, 6);
    }
  });
});
