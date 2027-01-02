import {
  allocateSpaceLosses, buildRakingFireProfile, buildSpaceCombatProfile, commitOrbitalInterception, resolveFleetDetachAttack,
  resolveRakingFireRoll, resolveSpaceCombatRound, selectOrbitalBattle, type SpaceCombatInput,
} from "../../../engine/rules/province/space-combat.js";
import { validateDeterminedAssault } from "../../../engine/rules/province/landings.js";
import { computeHomeworldRoyaltyBonus } from "../../../engine/rules/province/sovereigns-and-repair.js";
import { lookupPdbSpaceProfile, resolvePdbSpaceDamage } from "../../../engine/rules/queries/tables/pdb-space.js";
import { buildMilitaryCombatProfile, computeUnshiftedMilitaryColumnIndex, lookupMilitaryCrtCell }
  from "../../../engine/rules/queries/tables/military-crt.js";
import { previewSpaceCombat, previewOrbitalInterception, previewDeterminedAssault }
  from "../../../engine/rules/queries/province-queries.js";
import { unitCanOccupySurface } from "../../../engine/core/unit-resolve.js";
import { lookupUnitSquadProfile } from "../../../engine/rules/queries/tables/squad.js";
import { previewMilitaryCombat } from "../../../engine/rules/queries/index.js";
import { createSyntheticPublicCatalog, DECISION_FIXTURES } from "../../fixtures/observed/index.js";
import { resolveVariants } from "../../../engine/rules/variants/resolver.js";
import { computeDefensiveEncounterShipOffense, resolveUnifiedOrbitalBattle }
  from "../../../engine/rules/variants/space-and-orbital.js";
import assert from "node:assert/strict";
import test, { after } from "node:test";
import { createOracleEvidenceCollector } from "./oracle-evidence-recorder.js";
import type { SpaceUnitState } from "../../../engine/rules/province/types.js";
import { DEFAULT_STAR_SYSTEM_RULESET_CONFIG as defaults } from "../../../engine/core/config.js";
import { compileRuleset } from "../../../engine/rules/compile.js";

const collector = createOracleEvidenceCollector("province-space-sequence.test.ts");
after(() => { collector.flush(); });

function oracle(index: number, title: string, check: () => void) {
  const id = "T2-ORC-SPC-" + String(index).padStart(3, "0");
  test(id + " " + title, () => {
    try {
      check();
      collector.recordPass(id, title);
    } catch (error) {
      collector.recordFail(id, String(error));
      throw error;
    }
  });
}

function ship(unitId: string, spaceCombat = 3, changes: Partial<SpaceUnitState> = {}): SpaceUnitState {
  return {
    unitId, spaceCombat, templateId: "ship", role: "insurgent", systemId: "s", planetId: "p",
    environCombat: 1, navigationRating: 3, transportCapacity: 1, loadedGroundUnitIds: [],
    canInterceptInOrbit: true, canRakeFire: false, isIntercepting: false, status: "in_orbit",
    interceptionConsumedThisTurn: false, interceptionGroupId: null, driftState: "none",
    movedThisPhase: false, attackedPdbThisTurn: false, damaged: false, ...changes,
  };
}

const maximum = Number.MAX_SAFE_INTEGER;
const specialist = ship("x", 1, { unitClass: "specialist_ambush" });
const cargo = ship("c", 1, { status: "loaded_cargo" });
const ground = {
  attackerRole: "insurgent", attackerStrength: 3, defenderStrength: 3,
  attackerLeaderRating: 0, defenderLeaderRating: 0, insurgentMatchesEnvironType: false,
  environActionSection: "special", hegemonyHasLeader: true, isRebellionCombat: false, insurgentHasLeader: true,
} as const;

function battle(a: number[], d: number[], options: Partial<SpaceCombatInput> = {}) {
  return buildSpaceCombatProfile({
    attackerUnits: a.map((n, i) => ship("a" + i, n)),
    defenderUnits: d.map((n, i) => ship("d" + i, n, { role: "hegemony" })),
    attackerSpaceLeadership: 0, defenderSpaceLeadership: 0, ...options,
  });
}

oracle(1, "defender-favorable ratio thresholds", () => {
  const boundaries = [[1, 4], [1, 3], [1, 2], [1, 1], [2, 1], [3, 1], [4, 1], [5, 1]] as const;
  for (let a = 1; a <= 60; a++) for (let d = 1; d <= 60; d++) {
    const expected = 1 + boundaries.filter(([n, m]) => a * m >= d * n).length;
    assert.equal(computeUnshiftedMilitaryColumnIndex(a, d), expected, a + "/" + d);
  }
});

oracle(2, "leadership and modifiers clamp only after summing", () => {
  for (const [a, d, extra, expected] of [[9, 0, 1, 10], [0, 9, -1, 0], [8, 0, -7, 6]] as const) {
    assert.equal(battle([3], [3], {
      attackerSpaceLeadership: a, defenderSpaceLeadership: d, extraColumnShift: extra,
    }).finalColumnIndex, expected);
  }
});

oracle(3, "one point deficit beyond safe sums", () => {
  assert.equal(battle([maximum, 1], [maximum, 2]).baseColumnIndex, 4);
});
oracle(4, "equal sums beyond safe integers", () => {
  assert.equal(battle([maximum, 1], [maximum, 1]).baseColumnIndex, 5);
});

function royalty(baseLeadership: number, planetId = "p") {
  return computeHomeworldRoyaltyBonus({
    baseLeadership, planetId, royalHomePlanetIds: ["p"], homePlanetIds: ["p", "q"],
  }).leadershipBonus;
}

oracle(5, "exact royal leadership differential", () => {
  const base = 9007199254740992n;
  const result = buildMilitaryCombatProfile({
    ...ground, attackerLeaderRating: base + BigInt(royalty(Number(base))), defenderLeaderRating: base,
  });
  assert.equal(result.totalShift, 1);
  assert.equal(result.finalColumnIndex, 6);
});

for (const [level, column, losses] of [[1, 6, [1, 2, 2, 3, 3, 4]], [2, 8, [2, 3, 4, 4, 5, 6]]] as const) {
  oracle(5 + level, "one-way raking fire L" + level, () => {
    assert.equal(lookupPdbSpaceProfile(level, "up", true).rakingColumn, column);
    const profile = buildRakingFireProfile(level, 19);
    assert.equal(profile.columnIndex, column);
    losses.forEach((loss, i) => {
      const roll = resolveRakingFireRoll(profile, i + 1);
      assert.deepEqual([roll.firerLossBudget, roll.targetLossBudget], [0, loss]);
    });
  });
  oracle(8 + level, "controlled PDB aid L" + level, () => {
    assert.equal(lookupPdbSpaceProfile(level, "up", true).aidShift, level === 1 ? -1 : -3);
    assert.equal(lookupPdbSpaceProfile(level, "up", false).aidShift, 0);
  });
}

oracle(8, "inactive raking", () => {
  assert.equal(lookupPdbSpaceProfile(0, "up", true).rakingColumn, null);
  for (const level of [0, 1, 2] as const) assert.equal(lookupPdbSpaceProfile(level, "down", true).rakingColumn, null);
});
oracle(11, "defense with three points of orbital aid", () => {
  for (const level of [0, 1, 2] as const) {
    const base = lookupPdbSpaceProfile(level, "up", true).defense;
    assert.equal(base, [1, 4, 8][level]);
    assert.equal(battle([8], [base, 3]).defenderStrength, [4, 7, 11][level]);
  }
});
oracle(12, "down or uncontrolled defense shifts once", () => {
  for (const status of ["up", "down"] as const) for (const controlled of [true, false]) {
    assert.equal(lookupPdbSpaceProfile(2, status, controlled).defenseShift, status === "up" && controlled ? 0 : 2);
  }
});

[2, 2, 2, 2, 2, 1, 1, 1, 0].forEach((nextLevel, hits) => {
  oracle(13 + hits, "up PDB damage " + hits, () => {
    assert.deepEqual(resolvePdbSpaceDamage(2, "up", hits), {
      nextLevel, nextStatus: "up", suppressed: hits >= 2,
    });
  });
});
for (const [drop, hits] of [[0, [0, 1, 2]], [1, [3, 4, 5]], [2, [6, 7, 8]]] as const) {
  oracle(22 + drop, "down PDB loss " + drop, () => {
    for (const level of [0, 1, 2] as const) for (const damage of hits) {
      assert.deepEqual(resolvePdbSpaceDamage(level, "down", damage), {
        nextLevel: Math.max(0, level - drop), nextStatus: "down", suppressed: false,
      });
    }
  });
}

function casualties(total: number, assault: boolean, factor: number) {
  const strength = Math.floor(total / 2);
  const profile = battle([strength], [total - strength], {
    determinedAssault: assault, largeBattleCasualtyScaling: true,
  });
  assert.equal(profile.lossMultiplier, factor);
  assert.equal(profile.totalShift, assault ? -2 : 0);
  const result = resolveSpaceCombatRound(profile, 6, 1);
  const [a, d] = assault ? [5, 2] : total % 2 ? [5, 2] : [4, 3];
  assert.deepEqual([result.attackerLossBudget, result.defenderLossBudget], [a * factor, d * factor]);
}

oracle(25, "assault costs two columns and doubles both losses", () => casualties(12, true, 2));
oracle(26, "every ordinary attacker must qualify", () => {
  assert.throws(() => battle([4, 2], [3], { determinedAssault: true }), RangeError);
  assert.equal(battle([4, 3], [3], { determinedAssault: true }).totalShift, -2);
});
oracle(27, "specialists and cargo excluded, PDB forbidden", () => {
  const attackingUnits = [ship("a", 3, { environCombat: 3 }), specialist, cargo];
  for (const targetIsPdb of [true, false]) {
    assert.equal(validateDeterminedAssault({
      attackingUnits, declarerRole: "insurgent", attackerRole: "insurgent", targetIsPdb,
    }).ok, !targetIsPdb);
  }
  assert.equal(battle([], [3], { attackerUnits: attackingUnits, determinedAssault: true }).attackerStrength, 3);
});
oracle(28, "assault preserves exact odds before shift", () => {
  const p = battle([maximum - 2, 3], [maximum - 2, 4], { determinedAssault: true });
  assert.deepEqual([p.baseColumnIndex, p.finalColumnIndex], [4, 2]);
});
oracle(29, "below twenty", () => casualties(19, false, 1));
oracle(30, "twenty through thirty-nine", () => { for (const n of [20, 39]) casualties(n, false, 2); });
oracle(31, "forty and above", () => { for (const n of [40, 50]) casualties(n, false, 3); });
oracle(32, "combined assault and scale", () => { casualties(20, true, 4); casualties(40, true, 6); });

function losses(availableUnits: SpaceUnitState[], selectedUnitIds: string[], lossBudget: number) {
  return allocateSpaceLosses({ availableUnits, selectedUnitIds, lossBudget });
}

oracle(33, "every subset against exhaustive maximum", () => {
  const units = [5, 4, 3, 3].map((n, i) => ship(String(i), n));
  const subsets = Array.from({ length: 16 }, (_, mask) => {
    const chosen = units.filter((_, i) => mask & (1 << i));
    return { ids: chosen.map(u => u.unitId), cost: chosen.reduce((n, u) => n + u.spaceCombat, 0) };
  });
  for (let budget = 0; budget <= 16; budget++) {
    const best = Math.max(...subsets.map(s => s.cost).filter(n => n <= budget));
    for (const { ids, cost } of subsets) assert.equal(losses(units, ids, budget).ok, cost === best);
  }
});
oracle(34, "no fractional losses", () => {
  const result = losses([ship("a"), ship("b")], [], 2);
  assert.ok(result.ok);
  assert.deepEqual(result.eliminatedUnitIds, []);
});
oracle(35, "mixed specialist cannot fight or absorb losses", () => {
  const units = [ship("a"), specialist];
  assert.equal(battle([], [3], { attackerUnits: units }).attackerStrength, 3);
  assert.equal(losses(units, ["x"], 1).ok, false);
});
oracle(36, "lone specialist defense and mixed wipeout", () => {
  assert.equal(battle([1], [], { defenderUnits: [specialist] }).baseColumnKey, "1-1");
  const result = losses([ship("a"), specialist], ["a"], 3);
  assert.ok(result.ok);
  assert.deepEqual(result.eliminatedUnitIds, ["a", "x"]);
});
oracle(37, "cargo follows carrier", () => {
  const carrier = ship("a", 3, { loadedGroundUnitIds: ["c"] });
  assert.equal(battle([], [3], { attackerUnits: [carrier, cargo] }).attackerStrength, 3);
  const result = losses([carrier], ["a"], 3);
  assert.ok(result.ok);
  assert.deepEqual(result.destroyedCargoUnitIds, ["c"]);
});
oracle(38, "upper saturation", () => {
  assert.equal(battle([5], [1], { extraColumnShift: 2 }).finalColumnIndex, 10);
});
oracle(39, "flat and nested overrides", () => {
  for (const militaryCrt of [{ "1-1:3": "9/7" }, { "1-1": { 3: { attackerLoss: 9, defenderLoss: 7 } } }]) {
    assert.deepEqual(lookupMilitaryCrtCell(5, 3, { militaryCrt }, "province_strict"),
      { attackerLoss: 9, defenderLoss: 7 });
  }
});
oracle(40, "fixed raking columns select their own overrides", () => {
  const militaryCrt = { "1-1:2": "1/19", "2-1:2": "3/7", "4-1:2": "2/9" };
  for (const level of [1, 2] as const) {
    const result = resolveRakingFireRoll(buildRakingFireProfile(level, 2 * level), 2, { militaryCrt });
    assert.deepEqual([result.firerLossBudget, result.targetLossBudget], [0, level === 1 ? 7 : 9]);
  }
});

// The preview exposes extrema. Check the joint distribution at the roll interface.
oracle(41, "equal odds ranges and joint outcome mass", () => {
  const preview = previewSpaceCombat({
    attackerSpaceStrength: 3, defenderSpaceStrength: 3, attackerSpaceLeadership: 0, defenderSpaceLeadership: 0,
  });
  assert.equal(preview.kind, "exact");
  assert.deepEqual(preview.value.attackerLossRange, [0, 4]);
  assert.deepEqual(preview.value.defenderLossRange, [0, 3]);
  const profile = battle([3], [3]);
  const frequencies = new Map<string, number>();
  for (let a = 1; a <= 6; a++) for (let d = 1; d <= 6; d++) {
    const result = resolveSpaceCombatRound(profile, a, d);
    const pair = [result.attackerLossBudget, result.defenderLossBudget];
    assert.deepEqual(pair, [[4, 3, 2, 2, 1, 0][d - 1], [0, 1, 1, 2, 2, 3][a - 1]]);
    const key = pair.join("/");
    frequencies.set(key, (frequencies.get(key) ?? 0) + 1);
  }
  assert.equal(frequencies.size, 20);
  assert.equal([...frequencies.values()].reduce((sum, n) => sum + n, 0) / 36, 1);
});
oracle(42, "assault preview ranges", () => {
  for (const [strength, scale] of [[9, 2], [10, 4], [20, 6]] as const) {
    const result = previewDeterminedAssault({
      declarerRole: "insurgent", attackerRole: "insurgent", attackingUnitStrengths: [strength],
      defenderStrength: strength, targetIsPdb: false, largeBattleCasualtyScaling: true,
    });
    assert.equal(result.kind, "exact");
    assert.equal(result.value.finalColumnKey, "1-3");
    assert.deepEqual(result.value.doubledAttackerLossRange, [3 * scale, 5 * scale]);
    assert.deepEqual(result.value.doubledDefenderLossRange, [0, 2 * scale]);
  }
});
oracle(43, "royal leadership requires positive base and royal planet", () => {
  assert.deepEqual([royalty(0), royalty(1), royalty(2, "q")], [0, 1, 0]);
});
oracle(44, "elite cancels special terrain", () => {
  for (const hegemonyHasElite of [false, true]) {
    assert.equal(buildMilitaryCombatProfile({ ...ground, hegemonyHasLeader: false, hegemonyHasElite }).totalShift,
      hegemonyHasElite ? 0 : 1);
  }
});
const variants = resolveVariants({ ...defaults, tier: "province", variantFlags: {
  ...defaults.variantFlags, shipOffenseInDefensiveEncounters: true, unifiedOrbitalBattlesAndPdbParticipation: true,
} });
oracle(45, "piloted intact ship adds offense", () => {
  for (const [pilotNavigation, transportDamaged, expected] of [[1, false, 1], [0, false, 4], [1, true, 4]] as const) {
    const defense = computeDefensiveEncounterShipOffense({
      pilotNavigation, transportDamaged, encounterKind: "defensive_orbital",
      transportOffenseRating: 3, transportShieldsRating: 2,
    }, variants);
    assert.equal(defense.effectiveShields, expected === 1 ? 5 : 2);
    assert.equal(resolveFleetDetachAttack({
      pilotNavigation, transportDamaged, detachmentStrength: 6, transportShields: 2, transportOffense: 3,
      shipOffenseInDefensiveEncounters: true, withdrawRequested: false, die: 2,
    }).shieldDifferential, expected);
  }
});

const forces = {
  phasingRole: "insurgent", allPhasingOrbitalUnitsIntercepted: false,
  phasingHasOffensiveOrbitalUnit: true, nonPhasingHasOffensiveOrbitalUnit: true,
  phasingOrbitalSpaceCombat: 6, nonPhasingOrbitalSpaceCombat: 3,
  defenderPdbLevel: 2, defenderPdbStatus: "up", defenderControlsPdb: true,
} as const;
const unified = {
  phasingRole: "insurgent", unified: true, fleetBattleFought: false,
  pdb: { level: 2, status: "up", controller: "hegemony" },
  units: [ship("a", 3, { isIntercepting: true }), ship("b", 3, { role: "hegemony", isIntercepting: true })],
} as const;
oracle(46, "mandatory unified interception", () => {
  const branch = resolveUnifiedOrbitalBattle({ ...forces, interceptionStackFormed: true }, variants);
  assert.deepEqual([branch.branch, branch.passAllowed, branch.allOrbitalUnitsParticipate,
    branch.allowsStep4PdbAttackAfterward], ["A_interception", false, true, false]);
  const input = { ...unified, interceptionPending: true };
  assert.equal(selectOrbitalBattle(input)?.attacker, "hegemony");
  const result = selectOrbitalBattle({ ...input, units: [...input.units, ship("free")] });
  assert.ok(result);
  assert.deepEqual([result.targetKind, result.attacker, result.mandatory, result.barsPdbAttack, result.aidShift],
    ["interception", "insurgent", true, true, -3]);
  assert.deepEqual(result.attackerUnits.map(u => u.unitId), ["a", "free"]);
});
oracle(47, "optional open fleet or PDB attack", () => {
  const open = { ...forces, interceptionStackFormed: false };
  const declared = resolveUnifiedOrbitalBattle({ ...open, openFleetBattleDeclaredBy: "insurgent" }, variants);
  assert.deepEqual([declared.branch, declared.pdbColumnShift], ["B_open_fleet", -3]);
  assert.equal(resolveUnifiedOrbitalBattle({ ...open, phasingDeclaresPdbAttack: true }, variants).branch, "B_pdb_only");
  const input = { ...unified, interceptionPending: false, units: unified.units.map(u => ({ ...u, isIntercepting: false })) };
  assert.equal(selectOrbitalBattle(input), null);
  const fleet = selectOrbitalBattle({ ...input, declaration: "insurgent" });
  assert.ok(fleet);
  assert.deepEqual([fleet.targetKind, fleet.mandatory, fleet.aidShift], ["open_fleet", false, -3]);
  assert.equal(selectOrbitalBattle({ ...input, declaration: "pdb" })?.targetKind, "pdb");
  assert.equal(selectOrbitalBattle({ ...input, declaration: "pdb", fleetBattleFought: true }), null);
});
oracle(48, "suppression modes preserve level loss", () => {
  assert.deepEqual(resolvePdbSpaceDamage(2, "up", 5, "temporary_suppress"),
    { nextLevel: 1, suppressed: true, nextStatus: "up" });
  assert.deepEqual(resolvePdbSpaceDamage(2, "up", 5, "immediate_down"),
    { nextLevel: 1, suppressed: false, nextStatus: "down" });
});
oracle(49, "model: uncontrolled attack policy at declaration boundary", () => {
  for (const allowed of [true, false]) {
    const { config } = compileRuleset({ ...defaults, tier: "province",
      corrections: { ...defaults.corrections, uncontrolledPdbAttackAllowed: allowed } });
    // Selection accepts a declaration, not a ruleset. Model the caller's policy gate here.
    const result = selectOrbitalBattle({ ...unified, interceptionPending: false,
      pdb: { ...unified.pdb, controller: "neither" },
      ...(config.corrections.uncontrolledPdbAttackAllowed && { declaration: "pdb" as const }),
    });
    assert.equal(result?.targetKind ?? null, allowed ? "pdb" : null);
  }
});
oracle(50, "separate combat rolls", () => {
  for (const [a, d, x, y] of [[6, 1, 4, 3], [1, 6, 0, 0]] as const) {
    const result = resolveSpaceCombatRound(battle([3], [3]), a, d);
    assert.deepEqual([result.attackerLossBudget, result.defenderLossBudget], [x, y]);
  }
});
oracle(51, "zero ground strength excludes ordinary orbital units", () => {
  assert.equal(lookupUnitSquadProfile(0, 3), null);
  assert.equal(unitCanOccupySurface({ environCombat: 0 }), false);
  assert.equal(unitCanOccupySurface({ environCombat: 1 }), true);
  assert.throws(() => buildMilitaryCombatProfile({ ...ground, attackerStrength: 0 }), RangeError);
  const observed = DECISION_FIXTURES["ops.move"].observed;
  const planet = observed.planets![0]!, area = planet.environs[0]!;
  const units = (["insurgent", "hegemony"] as const).map((role, i) => ({
    role, id: "template" + i, name: "Unit " + i, mobile: true, hiddenStrength: false,
    category: "space" as const, unitClass: "space" as const, forcePointCost: 1,
    availableTiers: ["province"] as const, spaceCombat: 3, environCombat: i * 3,
  }));
  const military = units.map(u => ({
    kind: "revealed_unit" as const, unitId: u.role, templateId: u.id, role: u.role,
    mobile: u.mobile, environCombat: u.environCombat,
  }));
  const view = { ...observed, planets: [{ ...planet, environs: [{ ...area, military }] }] };
  const catalog = { ...createSyntheticPublicCatalog(), units, ruleset: { ...defaults, tier: "province" as const } };
  for (const attackerRole of ["insurgent", "hegemony"] as const) {
    const preview = previewMilitaryCombat(view, catalog, { attackerRole, environId: area.id });
    assert.deepEqual(preview, { kind: "unknown", reason: "not_applicable" });
  }
});
oracle(52, "excess hits never underflow", () => {
  for (const level of [0, 1, 2] as const) for (const state of ["up", "down"] as const) {
    assert.equal(resolvePdbSpaceDamage(level, state, 2n ** 70n).nextLevel, 0);
  }
});
oracle(53, "interception preview requires an eligible ordinary force", () => {
  for (const units of [[specialist, cargo], [ship("a"), specialist, cargo]]) {
    const commitment = {
      kind: "entry_exit" as const, allowStationaryOrbitalInterception: false, planetId: "p",
      newInterceptionGroupId: "group", allUnits: Object.fromEntries(units.map(u => [u.unitId, u])),
    };
    const stackUnitIds = units.map(u => u.unitId);
    assert.equal(commitOrbitalInterception({ ...commitment, stackUnitIds }).ok, false);
    assert.equal(commitOrbitalInterception({
      ...commitment, stackUnitIds: stackUnitIds.filter(id => id !== "c"),
    }).ok, units.length === 3);
    // The preview takes preclassified ids and strength, not the whole stack.
    const eligible = units.filter(u => u.status !== "loaded_cargo" && u.unitClass !== "specialist_ambush");
    const result = previewOrbitalInterception({
      kind: "entry_exit", allowStationaryOrbitalInterception: false, alreadyActiveInterceptionStack: false,
      eligibleInterceptorUnitIds: eligible.map(u => u.unitId), targetStackStrength: 3,
      totalInterceptorStrength: eligible.reduce((sum, u) => sum + u.spaceCombat, 0),
    });
    assert.equal(result.kind, "exact");
    assert.equal(result.value.legal, units.length === 3);
    assert.equal(result.value.totalInterceptorStrength, units.length === 3 ? 3 : 0);
  }
});
