import {
  allocateSpaceLosses, buildRakingFireProfile, buildSpaceCombatProfile, commitOrbitalInterception,
  handleProvinceOrbitalInterceptFrame, handleProvinceSpaceCombatFrame, resolveFleetDetachAttack,
  resolveRakingFireRoll, resolveSpaceCombatRound, selectOrbitalBattle, type SpaceCombatInput,
  type SpaceCombatResolution,
} from "../../../engine/rules/province/space-combat.js";
import { handleProvinceLandingBlockadeFrame, validateDeterminedAssault }
  from "../../../engine/rules/province/landings.js";
import {
  handleProvinceTransitInterruptFrame, type ProvinceFlightFrame, type ProvinceRakingFrame,
} from "../../../engine/rules/province/orbital-detection.js";
import { computeHomeworldRoyaltyBonus } from "../../../engine/rules/province/sovereigns-and-repair.js";
import { composeProvinceKernel } from "../../../engine/rules/province/kernel.js";
import { createProvinceInitialState } from "../../../engine/rules/province/session.js";
import { lookupPdbSpaceProfile, resolvePdbSpaceDamage } from "../../../engine/rules/queries/tables/pdb-space.js";
import { buildMilitaryCombatProfile, computeUnshiftedMilitaryColumnIndex, lookupMilitaryCrtCell }
  from "../../../engine/rules/queries/tables/military-crt.js";
import { MILITARY_CRT_COLUMNS } from "../../../engine/rules/tables/military-crt.js";
import { previewSpaceCombat, previewOrbitalInterception, previewDeterminedAssault, previewRakingFire }
  from "../../../engine/rules/queries/province-queries.js";
import { unitCanOccupySurface } from "../../../engine/core/unit-resolve.js";
import { lookupUnitSquadProfile } from "../../../engine/rules/queries/tables/squad.js";
import { createRulesQuerySet, previewMilitaryCombat } from "../../../engine/rules/queries/index.js";
import { createSyntheticPublicCatalog, DECISION_FIXTURES } from "../../fixtures/observed/index.js";
import { resolveVariants } from "../../../engine/rules/variants/resolver.js";
import { computeDefensiveEncounterShipOffense, resolveUnifiedOrbitalBattle }
  from "../../../engine/rules/variants/space-and-orbital.js";
import { EphemeralHandleTable, resolveAliasedActionFields } from "../../../engine/core/ephemeral-handles.js";
import { LocalGameHost } from "../../../engine/core/host.js";
import { createRngForTier } from "../../../engine/core/rng-adapter.js";
import { createRngV2 } from "../../../engine/core/rng-v2.js";
import type { CampaignPack, ScenarioDef, SovereignDef, UnitTemplateDef } from "../../../engine/core/campaign.js";
import type { ObservedState, PublicCatalog } from "../../../engine/core/client.js";
import type { Role } from "../../../engine/core/ids.js";
import type { MilitaryCombatFrame, ProvinceLandingBlockadeFrame } from "../../../engine/core/frames.js";
import type { GameState, OperativeState, StarSystemBoardState, TransportState, UnitState } from "../../../engine/core/state.js";
import type { FrameStepInput, HandlerServices } from "../../../engine/rules/contracts.js";
import { loadCampaignPackFromDir } from "../../../engine/loader/node.js";
import { validateScenarioForCampaignLaunch } from "../../../engine/loader/validate-integrity.js";
import {
  resolveCauseReassignmentHost, resolveLoadTransportCause4Reassignment, resolvePostBlockadeAttachmentDisposition,
  validateAttachmentPartition, type PartitionAttachment, type PartitionUnit,
} from "../../../engine/rules/legal/boarding.js";
import { militaryCombatFrameHandler, militaryProfileProvider } from "../../../engine/rules/military/index.js";
import { createMockIntentKernel } from "../../fixtures/mock-kernels/index.js";
import { createWs3aTestHarness } from "../../rules/politics/test-fixture.js";
import assert from "node:assert/strict";
import test, { after } from "node:test";
import { createOracleEvidenceCollector } from "./oracle-evidence-recorder.js";
import type { ProvinceBoard, SpaceUnitState } from "../../../engine/rules/province/types.js";
import { DEFAULT_STAR_SYSTEM_RULESET_CONFIG as defaults, type RuleTableMap, type RulesetConfig }
  from "../../../engine/core/config.js";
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

// ---------------------------------------------------------------------------
// Wave 2 Live Oracles (T2-ORC-SPC-054..086)
// ---------------------------------------------------------------------------

type LiveShip = [id: string, strength: number, locked?: boolean, specialist?: boolean];
const LIVE_PLANET = "planet";
const ROLE_A: Role = "insurgent";
const ROLE_D: Role = "hegemony";
const liveRoleOf = (id: string): Role => (id.startsWith("a") ? ROLE_A : ROLE_D);

interface LiveSpaceOptions {
  unified?: boolean;
  scale?: boolean;
  stationary?: boolean;
  persist?: boolean;
  level?: 0 | 1 | 2;
  down?: boolean;
  uncontrolled?: boolean;
  uncontrolledPdbAttackAllowed?: boolean;
  pdbSuppressionMode?: "temporary_suppress" | "immediate_down";
  losses?: string;
  tableOverrides?: Partial<RuleTableMap>;
  leaders?: Record<string, number>;
  royal?: string;
  royalPlanetId?: string;
  sovereigns?: Record<string, { host: string; spaceLeadership: number }>;
  seed?: number;
}

function makeLiveSpaceFixture(ships: LiveShip[], options: LiveSpaceOptions = {}) {
  const locked = (role: Role) => ships.filter(([id, , lock]) => liveRoleOf(id) === role && lock).map(([id]) => id);
  const committedByRole = { insurgent: locked(ROLE_A), hegemony: locked(ROLE_D) };
  const stack = ships.some((s) => s[2]) ? { committedByRole, attackerRole: ROLE_D } : null;
  const units = ships.map(([id, spaceCombat, intercepted, isSpec], creationOrdinal) => ({
    id,
    templateId: id,
    creationOrdinal: creationOrdinal + 1,
    role: liveRoleOf(id),
    status: "in_orbit" as const,
    planetId: LIVE_PLANET,
    environId: null,
    originEnvironId: null,
    movedThisSegment: false,
    reactedThisSegment: false,
    revealed: false,
    orbitalStackKind: intercepted ? ("interception" as const) : ("unintercepted" as const),
    spaceCombat,
    mobile: true,
    spaceCapable: true,
    canInterceptInOrbit: true,
    environCombat: 1,
    unitClass: isSpec ? ("specialist_ambush" as const) : ("space" as const),
  }));
  const characters = Object.entries(options.leaders ?? {}).map(([host, spaceLeadership]) => ({
    id: host + "_leader",
    role: liveRoleOf(host),
    spaceLeadership,
    currentMilitaryUnitId: host,
    lane: "military_stack" as const,
    planetId: LIVE_PLANET,
    orbitalStackKind: ships.find((s) => s[0] === host)?.[2] ? ("interception" as const) : ("unintercepted" as const),
    environId: null,
    wounds: 0,
    detected: false,
    disabledThisPhase: false,
    movedThisSegment: false,
    guardedById: null,
    transportId: null,
    activeModifiers: [],
    actedThisTurn: false,
    royalHomePlanetIds: options.royal === host ? [options.royalPlanetId ?? LIVE_PLANET] : [],
  }));
  const sovereignDefs = Object.entries(options.sovereigns ?? {}).map(([id, spec]) => ({
    id,
    name: id,
    provinceId: "prov_01",
    homePlanetId: LIVE_PLANET,
    homeEnvironId: "surface",
    groundLeadership: 1,
    spaceLeadership: spec.spaceLeadership,
    combat: 2,
    endurance: 3,
    sovereignConfig: { activationThreshold: 1, alignmentEligibility: [liveRoleOf(spec.host)] },
  }));
  const sovereignStates = Object.fromEntries(
    Object.entries(options.sovereigns ?? {}).map(([id, spec]) => [
      id,
      {
        status: "summoned",
        controller: liveRoleOf(spec.host),
        location: { kind: "orbit", planetId: LIVE_PLANET },
        currentMilitaryUnitId: spec.host,
        orbitalStackKind: ships.find((s) => s[0] === spec.host)?.[2] ? "interception" : "unintercepted",
        movedThisTurn: false,
        performedActiveActionThisTurn: false,
        wounds: 0,
        detected: false,
      },
    ]),
  );
  const militaryCrt = options.tableOverrides?.["militaryCrt"]
    ?? Object.fromEntries(
      MILITARY_CRT_COLUMNS.flatMap((key) => [1, 2, 3, 4, 5, 6].map((die) => [key + ":" + die, options.losses ?? "0/0"])),
    );
  const services = {
    context: {
      campaign: {
        units,
        characters,
        sovereigns: sovereignDefs,
        galaxy: { systems: [{ id: "system", planets: [{ id: LIVE_PLANET }] }] },
      },
      ruleset: {
        config: {
          tier: "province",
          allowStationaryOrbitalInterception: options.stationary ?? false,
          corrections: {
            ...(options.pdbSuppressionMode !== undefined ? { pdbSuppressionMode: options.pdbSuppressionMode } : {}),
            ...(options.uncontrolledPdbAttackAllowed !== undefined
              ? { uncontrolledPdbAttackAllowed: options.uncontrolledPdbAttackAllowed }
              : {}),
          },
          tableOverrides: { ...options.tableOverrides, militaryCrt },
          variantFlags: {
            largeBattleCasualtyScaling: options.scale ?? false,
            persistInspectedMobileVisibility: options.persist ?? false,
            unifiedOrbitalBattlesAndPdbParticipation: options.unified ?? false,
          },
        },
      },
    },
  } as unknown as HandlerServices;
  const state = {
    rng: createRngForTier("province", options.seed ?? 93),
    revealGrants: [],
    board: {
      allocators: { nextPromptSeq: 1, nextGrantSeq: 1, nextEntitySeq: 1 },
      planets: {
        [LIVE_PLANET]: {
          id: LIVE_PLANET,
          environIds: ["surface"],
          pdbLevel: options.level ?? 0,
          pdbStatus: options.down ? "down" : "up",
          controlState: options.uncontrolled ? "rebellion" : "hegemony_controlled",
        },
      },
      units: Object.fromEntries(units.map((u) => [u.id, u])),
      operatives: Object.fromEntries(characters.map((c) => [c.id, c])),
      transports: {},
      missionGroups: {},
      possessions: {},
      province: {
        clock: { activeRole: ROLE_A, phase: "space_combat" },
        orbits: { [LIVE_PLANET]: { interceptionStack: stack } },
        sovereigns: sovereignStates,
      },
    },
  } as unknown as GameState;
  return { state, services };
}

type LiveRun = ReturnType<typeof makeLiveSpaceFixture>;
type LiveOut = ReturnType<typeof handleProvinceSpaceCombatFrame>;

function runLiveSpace(
  { services, state }: LiveRun,
  input: FrameStepInput = { kind: "enter" },
  frame: {
    kind: "province_space_combat" | "province_orbital_intercept";
    frameId: string;
    enteringStackId?: string;
    enteringUnitIds?: string[];
    planetId?: string;
  } = { kind: "province_space_combat", frameId: "frame_1" },
): LiveOut {
  for (let i = 0; i < 40; i++) {
    const result = frame.kind === "province_space_combat"
      ? handleProvinceSpaceCombatFrame(state, { ...frame, kind: frame.kind }, services, input)
      : handleProvinceOrbitalInterceptFrame(state, { ...frame, kind: frame.kind }, services, input);
    if (result.step.kind !== "continue") return result;
    assert.ok(result.step.frame.kind === "province_space_combat" || result.step.frame.kind === "province_orbital_intercept");
    state = result.state;
    frame = JSON.parse(JSON.stringify(result.step.frame));
    input = { kind: "enter" };
  }
  throw new Error("Live space frame failed to advance");
}

function liveSingle(out: LiveOut) {
  assert.ok(out.step.kind === "await" && out.step.decision.mode === "single", `Expected single await, got ${out.step.kind}`);
  return out.step.decision.prompt;
}

function liveAnswer(f: LiveRun, out: LiveOut, payload: Record<string, unknown> = {}) {
  const { role, kind, context } = liveSingle(out);
  assert.ok(
    out.step.kind === "await"
      && (out.step.frame.kind === "province_space_combat" || out.step.frame.kind === "province_orbital_intercept"),
  );
  return runLiveSpace(
    { ...f, state: out.state },
    { kind: "action", role, action: { kind, payload: { ...context, ...payload } } },
    out.step.frame,
  );
}

function liveResolution(out: LiveOut) {
  assert.ok(out.step.kind === "await" && out.step.decision.mode === "simultaneous");
  assert.equal(out.step.decision.prompts.length, 2);
  return (out.step.frame as unknown as { resolution: SpaceCombatResolution }).resolution;
}

function liveAllocate(f: LiveRun, out: LiveOut, insurgent: string[] = [], hegemony: string[] = []) {
  assert.ok(
    out.step.kind === "await"
      && out.step.decision.mode === "simultaneous"
      && out.step.frame.kind === "province_space_combat",
  );
  const source = out.step.decision.prompts[0]!.context["lossSource"];
  const action = (selectedUnitIds: string[]) => ({
    kind: "space.allocateLosses" as const,
    payload: { source, selectedUnitIds },
  });
  return runLiveSpace(
    { ...f, state: out.state },
    { kind: "simultaneous", actions: { insurgent: action(insurgent), hegemony: action(hegemony) } },
    out.step.frame,
  );
}

function liveReorg(f: LiveRun, state: GameState, landing = false) {
  const board = state.board!;
  const slice = board.province!;
  return runLiveSpace({
    ...f,
    state: {
      ...state,
      board: {
        ...board,
        units: {
          ...board.units,
          ...(landing
            ? { ground: { ...board.units["a"]!, id: "ground", status: "on_map" as const, environId: "surface" } }
            : {}),
        },
        province: { ...slice, clock: { ...slice.clock, phase: "orbit_reorganization" } },
      },
    },
  });
}

function fillCrtCells(columns: readonly string[], value: string): Record<string, string> {
  return Object.fromEntries(columns.flatMap((c) => [1, 2, 3, 4, 5, 6].map((d) => [`${c}:${d}`, value])));
}

function makeLiveGroundHarness(options?: {
  seed?: number;
  variantFlags?: Partial<RulesetConfig["variantFlags"]>;
  tableOverrides?: RulesetConfig["tableOverrides"];
  extraUnits?: readonly UnitTemplateDef[];
}) {
  const base = createWs3aTestHarness("scn_test_early", options?.seed ?? 42);
  const specialEnvDef = {
    id: "env_01_special",
    name: "Special Sector",
    environType: "subterranean" as const,
    actionSection: "special" as const,
    size: 4,
    resourceRating: 2,
    coupRating: 1,
    creatureId: null,
    speciesTags: [],
  };
  const eliteTpl: UnitTemplateDef = {
    id: "tpl_heg_elite",
    name: "Elite Vanguard",
    role: "hegemony",
    category: "elite",
    unitClass: "elite",
    environCombat: 5,
    spaceCombat: 4,
    mobile: true,
    hiddenStrength: true,
    forcePointCost: 9,
    availableTiers: ["star_system", "province"],
  };
  const heavyInsTpl: UnitTemplateDef = {
    id: "tpl_ins_heavy",
    name: "Heavy Detachment",
    role: "insurgent",
    category: "insurgent_mobile",
    unitClass: "detachment",
    environCombat: 4,
    spaceCombat: 3,
    mobile: true,
    hiddenStrength: true,
    environAffinity: "urban",
    forcePointCost: 7,
    availableTiers: ["star_system", "province"],
  };
  const heavyHegTpl: UnitTemplateDef = {
    id: "tpl_heg_heavy",
    name: "Line Division",
    role: "hegemony",
    category: "line",
    unitClass: "ground",
    environCombat: 3,
    spaceCombat: 2,
    mobile: true,
    hiddenStrength: true,
    forcePointCost: 5,
    availableTiers: ["star_system", "province"],
  };
  const orbitalOnlyTpl: UnitTemplateDef = {
    id: "tpl_ins_orbital_only",
    name: "Orbital Cruiser",
    role: "insurgent",
    category: "space",
    unitClass: "space",
    environCombat: 0,
    spaceCombat: 3,
    mobile: true,
    spaceCapable: true,
    hiddenStrength: true,
    forcePointCost: 5,
    availableTiers: ["province"],
  };
  const sovIns: SovereignDef = {
    id: "sov_ins_1",
    name: "Archon Vey",
    provinceId: "prov_01",
    homePlanetId: "planet_01",
    homeEnvironId: "env_01_urban",
    groundLeadership: 2,
    spaceLeadership: 1,
    combat: 3,
    endurance: 4,
    sovereignConfig: { activationThreshold: 1, alignmentEligibility: ["insurgent"] },
  };
  const campaign: CampaignPack = {
    ...base.campaign,
    galaxy: {
      ...base.campaign.galaxy,
      systems: base.campaign.galaxy.systems.map((sys) => ({
        ...sys,
        planets: sys.planets.map((p) => (p.id === "planet_01" ? { ...p, environs: [...p.environs, specialEnvDef] } : p)),
      })),
    },
    units: [...base.campaign.units, eliteTpl, heavyInsTpl, heavyHegTpl, orbitalOnlyTpl, ...(options?.extraUnits ?? [])],
    characters: [
      ...base.campaign.characters,
      {
        id: "op_ins_royal",
        name: "Royal Commander",
        role: "insurgent",
        combat: 2,
        endurance: 4,
        intelligence: 2,
        leadership: 2,
        groundLeadership: 2,
        diplomacy: 2,
        navigation: 1,
        homePlanetIds: ["planet_01"],
        royalHomePlanetIds: ["planet_01"],
      },
      {
        id: "op_heg_leader",
        name: "Hegemony Commander",
        role: "hegemony",
        combat: 2,
        endurance: 4,
        intelligence: 2,
        leadership: 1,
        groundLeadership: 1,
        diplomacy: 1,
        navigation: 1,
      },
    ],
    sovereigns: [sovIns],
  };
  const config: RulesetConfig = {
    ...base.services.context.ruleset.config,
    tier: "province",
    variantFlags: { ...base.services.context.ruleset.config.variantFlags, ...(options?.variantFlags ?? {}) },
    ...(options?.tableOverrides !== undefined ? { tableOverrides: options.tableOverrides } : {}),
  };
  const services = {
    ...base.services,
    context: {
      ...base.services.context,
      campaign,
      ruleset: { ...base.services.context.ruleset, config },
    },
  };
  const board = base.state.board!;
  const state: GameState = {
    ...base.state,
    board: {
      ...board,
      planets: {
        ...board.planets,
        planet_01: { ...board.planets["planet_01"]!, environIds: [...board.planets["planet_01"]!.environIds, "env_01_special"] },
      },
      environs: {
        ...board.environs,
        env_01_special: {
          ...board.environs["env_01_urban"]!,
          id: "env_01_special",
          planetId: "planet_01",
          hasInsurgentCamp: false,
          campUsableTurn: null,
        },
      },
      province: {
        clock: {
          gameTurn: 1,
          strategicStage: "player_turn",
          playerTurnOrdinal: 1,
          turnSlot: 1,
          activeRole: "insurgent",
          phase: "environ_military_combat",
          segment: "environ_military_combat",
          interruptStack: [],
        },
        sovereigns: {},
      },
    },
  };
  return { state, services, campaign, config };
}

function makeSurfaceUnit(
  id: string,
  templateId: string,
  role: Role,
  environId: string,
  creationOrdinal = 1,
): UnitState {
  return {
    id,
    templateId,
    role,
    status: "on_map",
    environId,
    revealed: false,
    movedThisSegment: false,
    reactedThisSegment: false,
    originEnvironId: environId,
    creationOrdinal,
  };
}

function makeGroundFrame(
  environId: string,
  phasingRole: Role = "insurgent",
  stage: MilitaryCombatFrame["declarationStage"] = "phasing_declare",
  overrides?: Partial<MilitaryCombatFrame>,
): MilitaryCombatFrame {
  return {
    kind: "military_combat",
    frameId: "mc_live_1",
    phasingRole,
    remainingEnvironIds: stage === "select_environ" ? [environId] : [],
    currentEnvironId: stage === "select_environ" ? null : environId,
    declarationStage: stage,
    attackerRole: null,
    attackerLeaderId: null,
    defenderLeaderId: null,
    revealGrantIds: [],
    frozenInputs: null,
    rolledLosses: null,
    ...overrides,
  };
}

function makeSandboxProvincePack(
  unitTemplates: readonly UnitTemplateDef[],
  startingUnits: { insurgent: { unitTemplateId: string; count: number }[]; hegemony: { unitTemplateId: string; count: number }[] },
  options?: { allowStationary?: boolean },
) {
  const loaded = loadCampaignPackFromDir("examples/minimal-sandbox");
  assert.ok(loaded.ok);
  const basePack = loaded.value;
  const sys = basePack.galaxy.systems[0]!;
  const pln = sys.planets[0]!;
  const planets = ["home", "capital"].map((id) => ({
    ...pln,
    id,
    forcePointValue: 2,
    isProvincialCapital: id === "capital",
    environs: [{ ...pln.environs[0]!, id: id + "_e", isHqEligible: true }],
  }));
  const source = basePack.scenarios[0]!;
  const scenario: ScenarioDef = {
    ...source,
    id: "province_live_test",
    activeSystemIds: [sys.id],
    ruleset: {
      ...source.ruleset,
      tier: "province",
      hqMode: "relocatable_extension",
      allowStationaryOrbitalInterception: options?.allowStationary ?? false,
    },
    startingForcePoints: { insurgent: 0, hegemony: 0 },
    provinceSetup: {
      recurringFpSchedule: { mode: "controlled_planet_fp_sum" },
      insurgentZeroControlledStartPolicy: "reject",
    },
    planetOverrides: {
      home: { controlState: "insurgent_controlled", pdbLevel: 1, pdbStatus: "up" },
      capital: { controlState: "hegemony_controlled", pdbLevel: 1, pdbStatus: "up" },
    },
    startingForces: {
      insurgent: { units: startingUnits.insurgent, operativeIds: [], transportIds: [], possessionIds: [] },
      hegemony: { units: startingUnits.hegemony, operativeIds: [], transportIds: [] },
    },
    reinforcements: [],
    turnLimit: 2,
    victoryConditionAst: {
      terminalPrecedence: ["deadline"],
      instantPredicates: [],
      endOfGameScoring: {
        id: "deadline",
        evaluationWindow: "end_of_game_turn",
        turnDeadline: 2,
        tieBreaker: "hegemony",
        deadlineScoreThreshold: { role: "insurgent", minScore: 2 },
        schedules: [
          {
            scoringRole: "insurgent",
            metric: "planets_in_control_state",
            weight: 1,
            controlStates: ["insurgent_controlled"],
            subject: { kind: "all_planets" },
          },
        ],
      },
    },
  };
  const poolLimitsByRole = (role: Role) =>
    Object.fromEntries(unitTemplates.filter((u) => u.role === role).map((u) => [u.id, 4]));
  const campaign: CampaignPack = {
    ...basePack,
    scenarios: [scenario],
    units: [...unitTemplates],
    factions: {
      ...basePack.factions,
      factions: basePack.factions.factions.map((f) => ({
        ...f,
        provinceUnitPoolLimits: poolLimitsByRole(f.role),
      })),
    },
    missions: basePack.missions.map((m) => ({ ...m, availableTiers: ["province"] })),
    galaxy: { ...basePack.galaxy, populationHomeworlds: {}, systems: [{ ...sys, planets }] },
  };
  return { campaign, scenario };
}

oracle(54, "live Step 1 interception stack isolation bars reserve reinforcement and combatPosture", () => {
  const f = makeLiveSpaceFixture([["a", 2, true], ["ar", 3], ["d", 1, true], ["dr", 3]], { level: 2, losses: "0/0" });
  const start = runLiveSpace(f);
  const decl = liveSingle(start);
  assert.equal(decl.kind, "space.declareBattle");
  assert.equal(decl.role, ROLE_D);
  assert.equal(decl.context["targetKind"], "interception");
  assert.equal(decl.context["mandatory"], true);
  assert.equal(liveAnswer(f, start, { pass: true }).step.kind, "fault");
  // Declaring Step 1 skips space.combatPosture (even with L2 UP PDB) and rolls only intercepted stacks
  const losses = liveAnswer(f, start);
  const res = liveResolution(losses);
  assert.equal(res.profile.attackerStrength, 1);
  assert.equal(res.profile.defenderStrength, 2);
  assert.equal(res.profile.totalShift, 0);
  // Reserves remain unintercepted and unrevealed
  assert.equal(losses.state.board!.units["ar"]!.orbitalStackKind, "unintercepted");
  assert.equal(losses.state.board!.units["dr"]!.orbitalStackKind, "unintercepted");
});

oracle(55, "live Step 1 space leader restricted strictly to interception stack", () => {
  const f = makeLiveSpaceFixture(
    [["a", 2, true], ["ar", 2], ["d", 2, true], ["dr", 2]],
    { leaders: { a: 2, ar: 4, d: 1, dr: 5 } },
  );
  const start = runLiveSpace(f);
  const atkLead = liveAnswer(f, start);
  const atkPrompt = liveSingle(atkLead);
  assert.equal(atkPrompt.kind, "space.nameLeader");
  assert.equal(atkPrompt.role, ROLE_D);
  assert.deepEqual(atkPrompt.context["eligibleOperativeIds"], ["d_leader"]);
  assert.equal(liveAnswer(f, atkLead, { leaderId: "dr_leader" }).step.kind, "fault");
  const defLead = liveAnswer(f, atkLead, { leaderId: "d_leader" });
  const defPrompt = liveSingle(defLead);
  assert.equal(defPrompt.kind, "space.nameLeader");
  assert.equal(defPrompt.role, ROLE_A);
  assert.deepEqual(defPrompt.context["eligibleOperativeIds"], ["a_leader"]);
  assert.equal(liveAnswer(f, defLead, { leaderId: "ar_leader" }).step.kind, "fault");
  const losses = liveAnswer(f, defLead, { leaderId: "a_leader" });
  assert.equal(liveResolution(losses).profile.totalShift, -1);
});

oracle(56, "live specialist_ambush joins mixed interception at 0 strength and cannot soak losses", () => {
  const f = makeLiveSpaceFixture([["a", 2], ["d", 2], ["ds", 1, false, true]], { stationary: true, losses: "1/0" });
  const frame = { kind: "province_orbital_intercept" as const, frameId: "f_spec_int" };
  const offer = runLiveSpace(f, undefined, frame);
  assert.deepEqual(liveSingle(offer).context["eligibleUnitIds"], ["d", "ds"]);
  assert.equal(liveAnswer(f, offer, { interceptorUnitIds: ["d"] }).step.kind, "fault");
  const intercepted = liveAnswer(f, offer, { interceptorUnitIds: ["d", "ds"] });
  assert.equal(intercepted.step.kind, "complete");
  assert.equal(intercepted.state.board!.units["ds"]!.orbitalStackKind, "interception");

  // Run Step 1 combat: attacker strength is 2 (ds adds 0), ds cannot soak 1-point loss
  const combat1 = liveAnswer({ ...f, state: intercepted.state }, runLiveSpace({ ...f, state: intercepted.state }));
  const res1 = liveResolution(combat1);
  assert.equal(res1.profile.attackerStrength, 2);
  assert.equal(liveAllocate({ ...f, state: intercepted.state }, combat1, [], ["ds"]).step.kind, "fault");

  // When ordinary host d is eliminated (losses 2/0), ds is auto-eliminated in the same allocation
  const f2 = makeLiveSpaceFixture([["a", 2, true], ["d", 2, true], ["ds", 1, true, true]], { losses: "2/0" });
  const combat2 = liveAnswer(f2, runLiveSpace(f2));
  const afterAlloc2 = liveAllocate(f2, combat2, [], ["d"]);
  assert.equal(afterAlloc2.state.board!.units["d"]!.status, "eliminated");
  assert.equal(afterAlloc2.state.board!.units["ds"]!.status, "eliminated");
});

oracle(57, "live loaded_cargo auto-joins carrier interception and dies on carrier elimination", () => {
  const f = makeLiveSpaceFixture([["a", 2], ["d", 2]], { stationary: true, losses: "2/0" });
  const b0 = f.state.board!;
  f.state = {
    ...f.state,
    board: {
      ...b0,
      units: {
        ...b0.units,
        cargo_d: { ...b0.units["d"]!, id: "cargo_d", status: "loaded_cargo", carrierUnitId: "d" },
      },
    },
  };
  const intercepted = liveAnswer(
    f,
    runLiveSpace(f, undefined, { kind: "province_orbital_intercept", frameId: "f_cargo_int" }),
    { interceptorUnitIds: ["d"] },
  );
  assert.equal(intercepted.step.kind, "complete");
  assert.equal(intercepted.state.board!.units["cargo_d"]!.orbitalStackKind, "interception");
  const combat = liveAnswer({ ...f, state: intercepted.state }, runLiveSpace({ ...f, state: intercepted.state }));
  const afterAlloc = liveAllocate({ ...f, state: intercepted.state }, combat, [], ["d"]);
  assert.equal(afterAlloc.state.board!.units["d"]!.status, "eliminated");
  assert.equal(afterAlloc.state.board!.units["cargo_d"]!.status, "eliminated");
});

oracle(58, "live split-fleet currentMilitaryUnitId and Cause (4) prior-else-lowest-creationOrdinal reattachment", () => {
  // Space combat carrier loss transfers attached operative/sovereign/transport to lowest-creationOrdinal surviving participant
  const f = makeLiveSpaceFixture(
    [["a_carrier", 1, true], ["a_low", 4, true], ["a_high", 4, true], ["d", 2, true]],
    { leaders: { a_carrier: 1 }, sovereigns: { sov_a: { host: "a_carrier", spaceLeadership: 1 } }, losses: "0/1" },
  );
  const b0 = f.state.board!;
  f.state = {
    ...f.state,
    board: {
      ...b0,
      units: {
        ...b0.units,
        a_carrier: { ...b0.units["a_carrier"]!, creationOrdinal: 1 },
        a_low: { ...b0.units["a_low"]!, creationOrdinal: 2 },
        a_high: { ...b0.units["a_high"]!, creationOrdinal: 5 },
      },
      transports: {
        tr_a: {
          id: "tr_a",
          role: ROLE_A,
          zone: "in_orbit",
          planetId: LIVE_PLANET,
          environId: null,
          orbitalStackKind: "interception",
          ownerOperativeId: "a_carrier_leader",
          currentMilitaryUnitId: "a_carrier",
          damaged: false,
          movedThisSegment: false,
        },
      },
    },
  };
  const step1 = liveAnswer(f, runLiveSpace(f));
  const afterLead = liveAnswer(f, step1, { leaderId: null });
  const done = liveAllocate(f, afterLead, ["a_carrier"], []);
  assert.equal(done.step.kind, "complete");
  assert.equal(done.state.board!.operatives["a_carrier_leader"]!.currentMilitaryUnitId, "a_low");
  assert.equal(done.state.board!.transports["tr_a"]!.currentMilitaryUnitId, "a_low");
  const sovAfter = done.state.board!.province!.sovereigns!["sov_a"] as { currentMilitaryUnitId?: string | null };
  assert.equal(sovAfter.currentMilitaryUnitId, "a_low");

  // Cause (4) split-fleet / loadTransport: keeps prior host if present, else picks lowest creationOrdinal
  const h1: PartitionUnit = { id: "g1", role: ROLE_A, status: "on_map", mobile: false, spaceCombat: 0, environCombat: 1, creationOrdinal: 1 };
  const h2: PartitionUnit = { id: "g2", role: ROLE_A, status: "on_map", mobile: false, spaceCombat: 0, environCombat: 1, creationOrdinal: 2 };
  const h3: PartitionUnit = { id: "g3", role: ROLE_A, status: "on_map", mobile: false, spaceCombat: 0, environCombat: 1, creationOrdinal: 3 };
  const linked: PartitionAttachment = { id: "op_1", kind: "operative", role: ROLE_A, lane: "military_stack", currentMilitaryUnitId: "g3" };
  const kept = resolveCauseReassignmentHost(4, [h2, h3], "g3", ["g1"]);
  assert.ok(kept.ok && kept.hostId === "g3");
  const fallback = resolveLoadTransportCause4Reassignment([h1, h2, h3], "g3", [linked]);
  assert.equal(fallback[0]?.hostUnitId, "g1");
  assert.equal(fallback[0]?.demoted, false);
});

oracle(59, "live 3-host (A=3,B=1,C=2) reattachment conflict fixture enforces precedence", () => {
  const ordA: PartitionUnit = { id: "u_a", role: ROLE_A, status: "in_orbit", orbitalStackKind: "unintercepted", mobile: true, spaceCapable: true, spaceCombat: 3, environCombat: 3, unitClass: "detachment", creationOrdinal: 3 };
  const ordB: PartitionUnit = { id: "u_b", role: ROLE_A, status: "in_orbit", orbitalStackKind: "unintercepted", mobile: true, spaceCapable: true, spaceCombat: 3, environCombat: 3, unitClass: "detachment", creationOrdinal: 1 };
  const ordC: PartitionUnit = { id: "u_c", role: ROLE_A, status: "in_orbit", orbitalStackKind: "unintercepted", mobile: true, spaceCapable: true, spaceCombat: 3, environCombat: 3, unitClass: "detachment", creationOrdinal: 2 };
  const startOfTurn = ["u_a", "u_c"];
  const c1 = resolveCauseReassignmentHost(1, [ordB], "u_a", startOfTurn);
  assert.equal(c1.ok, false);
  if (!c1.ok) assert.equal(c1.code, "ERR04_NOT_STACKED_AT_TURN_START");
  const c3 = resolveCauseReassignmentHost(3, [ordB, ordC], "u_a", startOfTurn);
  assert.ok(c3.ok && c3.hostId === "u_c");
  const c4 = resolveCauseReassignmentHost(4, [ordB, ordC], "u_a", startOfTurn);
  assert.ok(c4.ok && c4.hostId === "u_b");

  const att: PartitionAttachment = { id: "op_1", kind: "operative", role: ROLE_A, currentMilitaryUnitId: "u_a", startOfTurnMilitaryUnitIds: startOfTurn };
  const post = resolvePostBlockadeAttachmentDisposition({ landedUnits: [ordB, ordC], blockedUnits: [ordA], accompanyingAttachments: [att] });
  assert.equal(post.outcome, "landed");
  assert.equal(post.assignments[0]?.hostUnitId, "u_c");

  // Live handleProvinceLandingBlockadeFrame partial blockade: u_b & u_c land, u_a blocked -> op attaches to u_c!
  const { state, services } = makeLiveGroundHarness();
  const board = state.board!;
  const makeOrb = (id: string, creationOrdinal: number, role: Role = ROLE_A, templateId = "tpl_ins_heavy"): UnitState => ({
    id, templateId, role, status: "in_orbit", planetId: "planet_01", orbitalStackKind: "unintercepted",
    environId: null, originEnvironId: null, movedThisSegment: false, reactedThisSegment: false, revealed: true, creationOrdinal,
  });
  const opBase = Object.values(board.operatives)[0]!;
  const landState: GameState = {
    ...state,
    board: {
      ...board,
      activeTurnPhase: "surface_movement_and_landings",
      planets: {
        ...board.planets,
        planet_01: { ...board.planets["planet_01"]!, controlState: "hegemony_controlled", pdbLevel: 0, pdbStatus: "down" },
      },
      units: {
        u_a: makeOrb("u_a", 3),
        u_b: makeOrb("u_b", 1),
        u_c: makeOrb("u_c", 2),
        u_blk: makeOrb("u_blk", 4, ROLE_D, "tpl_heg_heavy"),
      },
      operatives: {
        op_ins_royal: {
          ...opBase, id: "op_ins_royal", role: ROLE_A, environId: null, planetId: "planet_01",
          orbitalStackKind: "unintercepted", lane: "military_stack", currentMilitaryUnitId: "u_a",
          wounds: 0, detected: false, actedThisTurn: false, disabledThisPhase: false, transportId: null, guardedById: null, activeModifiers: [],
        },
      },
      startOfTurnMilitaryUnitIdsByActor: { op_ins_royal: ["u_a", "u_c"] },
    },
  };
  const landServices = {
    ...services,
    context: {
      ...services.context,
      ruleset: {
        ...services.context.ruleset,
        config: { ...services.context.ruleset.config, corrections: { ...services.context.ruleset.config.corrections, orbitalLandingBlocking: true } },
      },
    },
  };
  const lf: ProvinceLandingBlockadeFrame = { kind: "province_landing_blockade", frameId: "f_3host" };
  const s0 = handleProvinceLandingBlockadeFrame(landState, lf, landServices, { kind: "enter" });
  assert.equal(s0.step.kind, "await");
  const s1 = handleProvinceLandingBlockadeFrame(s0.state, (s0.step as { frame: ProvinceLandingBlockadeFrame }).frame, landServices, {
    kind: "action", role: ROLE_A,
    action: {
      kind: "landing.surfaceMove",
      payload: {
        planetId: "planet_01", origin: { kind: "orbit", planetId: "planet_01" }, targetEnvironId: "env_01_urban",
        landingUnitIds: ["u_a", "u_b", "u_c"], accompanyingOperativeIds: ["op_ins_royal"], escortTransportIds: [],
      },
    },
  });
  assert.equal(s1.step.kind, "await");
  // Priority order puts u_b and u_c first so 1 blocker blocks u_a; op_ins_royal must reattach to u_c (not u_b)!
  const s2 = handleProvinceLandingBlockadeFrame(s1.state, (s1.step as { frame: ProvinceLandingBlockadeFrame }).frame, landServices, {
    kind: "action", role: ROLE_A,
    action: { kind: "landing.blockadeSelect", payload: { planetId: "planet_01", landingPriorityOrder: ["u_b", "u_c", "u_a"] } },
  });
  assert.equal(s2.state.board!.units["u_b"]!.status, "on_map");
  assert.equal(s2.state.board!.units["u_c"]!.status, "on_map");
  assert.equal(s2.state.board!.units["u_a"]!.status, "in_orbit");
  assert.equal(s2.state.board!.operatives["op_ins_royal"]!.currentMilitaryUnitId, "u_c");
});

oracle(60, "live manifest-order bootstrap creationOrdinal preserves R4 ID-renaming invariance", () => {
  const mkTpl = (id: string): UnitTemplateDef => ({
    id, name: id, role: ROLE_A, category: "line", mobile: true, spaceCapable: true,
    spaceCombat: 3, environCombat: 2, forcePointCost: 2, hiddenStrength: false, availableTiers: ["province"],
  });
  const pack1 = makeSandboxProvincePack(
    [mkTpl("tpl_alpha"), mkTpl("tpl_beta")],
    { insurgent: [{ unitTemplateId: "tpl_alpha", count: 1 }, { unitTemplateId: "tpl_beta", count: 1 }], hegemony: [] },
  );
  const pack2 = makeSandboxProvincePack(
    [mkTpl("tpl_zzz_first"), mkTpl("tpl_aaa_second")],
    { insurgent: [{ unitTemplateId: "tpl_zzz_first", count: 1 }, { unitTemplateId: "tpl_aaa_second", count: 1 }], hegemony: [] },
  );
  const st1 = createProvinceInitialState({ campaign: pack1.campaign, scenarioId: pack1.scenario.id, seed: 17 });
  const st2 = createProvinceInitialState({ campaign: pack2.campaign, scenarioId: pack2.scenario.id, seed: 17 });
  const u1 = Object.values(st1.board.units).sort((a, b) => (a.creationOrdinal ?? 0) - (b.creationOrdinal ?? 0));
  const u2 = Object.values(st2.board.units).sort((a, b) => (a.creationOrdinal ?? 0) - (b.creationOrdinal ?? 0));
  assert.deepEqual(u1.map((u) => [u.templateId, u.creationOrdinal]), [["tpl_alpha", 1], ["tpl_beta", 2]]);
  assert.deepEqual(u2.map((u) => [u.templateId, u.creationOrdinal]), [["tpl_zzz_first", 1], ["tpl_aaa_second", 2]]);
});

oracle(61, "live Step 2 conditional release does not bar Step 3/4", () => {
  const f = makeLiveSpaceFixture([["a", 2, true], ["d", 1, true], ["dr", 2]], { losses: "1/0", level: 2 });
  const step1 = liveAnswer(f, runLiveSpace(f));
  const afterStep1 = liveAllocate(f, step1, [], ["d"]);
  // d is wiped -> Step 2 conditionally releases a -> Step 3 open_fleet is offered immediately
  assert.equal(afterStep1.state.board!.units["a"]!.orbitalStackKind, "unintercepted");
  const openPrompt = liveSingle(afterStep1);
  assert.equal(openPrompt.kind, "space.declareBattle");
  assert.equal(openPrompt.context["targetKind"], "open_fleet");
  // Passing Step 3 for both sides then offers Step 4 PDB attack
  const oppPrompt = liveAnswer(f, afterStep1, { pass: true });
  const pdbPrompt = liveAnswer(f, oppPrompt, { pass: true });
  assert.equal(liveSingle(pdbPrompt).context["targetKind"], "pdb");
});

oracle(62, "live Step 3/4 strict mutual exclusivity via openFleetBattleFoughtPlanetIds", () => {
  const f = makeLiveSpaceFixture([["a", 2], ["dr", 2]], { level: 2, losses: "0/0" });
  const open = runLiveSpace(f);
  assert.equal(liveSingle(open).context["targetKind"], "open_fleet");
  // Branch 1: Fight Step 3 open_fleet -> openFleetBattleFoughtPlanetIds records planetId -> Step 4 PDB is barred
  const posture = liveAnswer(f, open);
  assert.deepEqual(posture.state.board!.province!.openFleetBattleFoughtPlanetIds, [LIVE_PLANET]);
  const losses = liveAnswer(f, posture, { pass: true });
  const done = liveAllocate(f, losses);
  assert.equal(done.step.kind, "complete");
  assert.deepEqual(done.state.board!.province!.openFleetBattleFoughtPlanetIds, []);
  // Branch 2: Both pass Step 3 -> openFleetBattleFoughtPlanetIds stays empty -> Step 4 PDB IS offered
  const opp = liveAnswer(f, open, { pass: true });
  assert.deepEqual(opp.state.board!.province!.openFleetBattleFoughtPlanetIds ?? [], []);
  const pdb = liveAnswer(f, opp, { pass: true });
  assert.equal(liveSingle(pdb).context["targetKind"], "pdb");
});

oracle(63, "live Step 4 mandatory all-units PDB attack and attackedPdbUnitIdsThisTurn tracking", () => {
  const f = makeLiveSpaceFixture([["a1", 3], ["a2", 4]], { level: 1, losses: "0/0" });
  const offer = runLiveSpace(f);
  const prompt = liveSingle(offer);
  assert.equal(prompt.kind, "space.declareBattle");
  assert.equal(prompt.context["targetKind"], "pdb");
  assert.deepEqual(prompt.context["eligibleUnitIds"], ["a1", "a2"]);
  const losses = liveAnswer(f, offer);
  assert.equal(liveResolution(losses).profile.attackerStrength, 7);
  assert.deepEqual((losses.state.board!.province as unknown as Record<string, unknown>)["attackedPdbUnitIdsThisTurn"], ["a1", "a2"]);
  const done = liveAllocate(f, losses);
  assert.equal(done.step.kind, "complete");
  // Units recorded in attackedPdbUnitIdsThisTurn cannot declare another PDB battle this turn
  const repeat = runLiveSpace({ ...f, state: done.state });
  assert.equal(repeat.step.kind, "complete");
});

oracle(64, "live raking fire L1 (2-1) and L2 (4-1) one-way losses on orbital entry/exit", () => {
  for (const [level, col, expectedLoss] of [[1, "2-1", 2], [2, "4-1", 4]] as const) {
    const h = makeLiveGroundHarness({
      tableOverrides: {
        militaryCrt: { ...fillCrtCells(["2-1"], "5/2"), ...fillCrtCells(["4-1"], "5/4") },
      },
    });
    const board = h.state.board!;
    const mk = (id: string, templateId: string): UnitState => ({
      id, templateId, role: ROLE_A, status: "in_orbit", planetId: "planet_01", orbitalStackKind: "unintercepted",
      environId: null, originEnvironId: null, movedThisSegment: false, reactedThisSegment: false, revealed: false, creationOrdinal: 1,
    });
    const st: GameState = {
      ...h.state,
      rng: createRngV2(42),
      board: {
        ...board,
        planets: {
          ...board.planets,
          planet_01: { ...board.planets["planet_01"]!, controlState: "hegemony_controlled", pdbLevel: level, pdbStatus: "up" },
        },
        units: {
          u_small: mk("u_small", "tpl_heg_heavy"), // spaceCombat 2
          u_big: mk("u_big", "tpl_heg_elite"), // spaceCombat 4
        },
      },
    };
    const frame: ProvinceRakingFrame = {
      kind: "province_transit_interrupt", frameId: `rake_l${level}`, role: ROLE_A, planetId: "planet_01",
      targetUnitIds: ["u_small", "u_big"],
    };
    const s0 = handleProvinceTransitInterruptFrame(st, frame, h.services, { kind: "enter" });
    assert.equal(s0.step.kind, "await");
    assert.equal((s0.step.decision as { mode: "single"; prompt: { kind: string } }).prompt.kind, "space.rakeFire");
    const s1 = handleProvinceTransitInterruptFrame(s0.state, s0.step.frame as ProvinceRakingFrame, h.services, {
      kind: "action", role: ROLE_D, action: { kind: "space.rakeFire", payload: {} },
    });
    assert.equal(s1.step.kind, "await");
    const allocPrompt = (s1.step.decision as { mode: "single"; prompt: { kind: string; context: Record<string, unknown> } }).prompt;
    assert.equal(allocPrompt.kind, "space.allocateLosses");
    assert.equal(allocPrompt.context["lossCeiling"], expectedLoss, `Expected col ${col} loss ${expectedLoss}`);
    const victim = level === 1 ? "u_small" : "u_big";
    const survivor = level === 1 ? "u_big" : "u_small";
    const s2 = handleProvinceTransitInterruptFrame(s1.state, s1.step.frame as ProvinceRakingFrame, h.services, {
      kind: "action", role: ROLE_A, action: { kind: "space.allocateLosses", payload: { selectedUnitIds: [victim] } },
    });
    assert.equal(s2.step.kind, "complete");
    assert.equal(s2.state.board!.units[victim]!.status, "eliminated");
    assert.equal(s2.state.board!.units[survivor]!.revealed, false);
    // One-way: PDB takes zero damage
    assert.equal(s2.state.board!.planets["planet_01"]!.pdbLevel, level);
    assert.equal(s2.state.board!.planets["planet_01"]!.pdbStatus, "up");
  }
});

oracle(65, "live Determined Assault in orbit and surface applies -2 shift and 2x losses both sides", () => {
  // 1) Orbit: 4 vs 4 => base 1-1 (5), DA -2 => 1-3 (3), 2x losses both sides
  const f = makeLiveSpaceFixture([["a", 4], ["d", 4]], { losses: "1/2" });
  const daOffer = liveAnswer(f, runLiveSpace(f));
  const daPrompt = liveSingle(daOffer);
  assert.equal(daPrompt.kind, "landing.determinedAssault");
  assert.equal(daPrompt.context["domain"], "space");
  const spaceLoss = liveAnswer(f, daOffer, { declare: true });
  const r = liveResolution(spaceLoss);
  assert.deepEqual([r.profile.baseColumnIndex, r.profile.finalColumnIndex, r.profile.totalShift], [5, 3, -2]);
  assert.deepEqual([r.attackerLossBudget, r.defenderLossBudget], [2, 4]);

  // 2) Surface: 4 vs 4 on special environ (hegemony has leader cancelling special shift => base 1-1 (5), DA -2 => 1-3 (3), 2x losses)
  const g = makeLiveGroundHarness({
    tableOverrides: { militaryCrt: fillCrtCells(MILITARY_CRT_COLUMNS, "1/2") },
  });
  const opBase = Object.values(g.state.board!.operatives)[0]!;
  const st: GameState = {
    ...g.state,
    board: {
      ...g.state.board!,
      units: {
        u_ins: makeSurfaceUnit("u_ins", "tpl_ins_heavy", ROLE_A, "env_01_special", 1), // 4
        u_heg: makeSurfaceUnit("u_heg", "tpl_ins_heavy", ROLE_D, "env_01_special", 2), // 4
      },
      operatives: {
        ...g.state.board!.operatives,
        op_heg_leader: {
          ...opBase, id: "op_heg_leader", role: ROLE_D, environId: "env_01_special", lane: "military_stack",
          wounds: 0, detected: false, actedThisTurn: false, disabledThisPhase: false, transportId: null, guardedById: null, activeModifiers: [],
        },
      },
    },
  };
  let frame = makeGroundFrame("env_01_special", ROLE_A, "name_leaders", {
    attackerRole: ROLE_A, attackerLeaderId: null, defenderLeaderId: null,
  });
  // Step through name_leaders (no eligible insurgent leader, hegemony passes) -> item_respond -> determined_assault
  let curState = st;
  let stepRes = militaryCombatFrameHandler(curState, frame, g.services, { kind: "enter" });
  for (let guard = 0; guard < 10; guard++) {
    if (stepRes.step.kind === "continue") {
      curState = stepRes.state;
      frame = stepRes.step.frame as MilitaryCombatFrame;
      stepRes = militaryCombatFrameHandler(curState, frame, g.services, { kind: "enter" });
      continue;
    }
    if (stepRes.step.kind === "await" && stepRes.step.decision.mode === "single") {
      const pKind = stepRes.step.decision.prompt.kind;
      if (pKind === "landing.determinedAssault") break;
      const pRole = stepRes.step.decision.prompt.role;
      stepRes = militaryCombatFrameHandler(stepRes.state, frame, g.services, {
        kind: "action", role: pRole,
        action: pKind === "combat.nameLeader" ? { kind: "combat.nameLeader", payload: { leaderId: null } } : { kind: pKind, payload: { pass: true } },
      });
      continue;
    }
    break;
  }
  assert.equal(stepRes.step.kind, "await");
  const s1 = militaryCombatFrameHandler(stepRes.state, frame, g.services, {
    kind: "action", role: ROLE_A, action: { kind: "landing.determinedAssault", payload: { declare: true } },
  });
  assert.equal(s1.step.kind, "continue");
  frame = (s1.step as { kind: "continue"; frame: MilitaryCombatFrame }).frame;
  const s2 = militaryCombatFrameHandler(s1.state, frame, g.services, { kind: "enter" });
  assert.equal(s2.step.kind, "push");
  const evt = s2.state.events!.find((e) => e.kind === "military_combat.rolled");
  assert.ok(evt);
  assert.equal(evt.payload["determinedAssault"], true);
  assert.equal(evt.payload["lossMultiplier"], 2);
  assert.equal(evt.payload["attackerLoss"], 2);
  assert.equal(evt.payload["defenderLoss"], 4);
});

oracle(66, "live wiped-fleet in space/raking eliminates attached operatives and sovereigns", () => {
  // 1) Space combat wipeout eliminates attached operative, transport, and summoned sovereign
  const f = makeLiveSpaceFixture(
    [["a", 1, true], ["d", 2, true]],
    { leaders: { a: 1 }, sovereigns: { sov_a: { host: "a", spaceLeadership: 1 } }, losses: "0/1" },
  );
  const b0 = f.state.board!;
  f.state = {
    ...f.state,
    board: {
      ...b0,
      transports: {
        tr_a: {
          id: "tr_a", role: ROLE_A, zone: "in_orbit", planetId: LIVE_PLANET, environId: null,
          orbitalStackKind: "interception", ownerOperativeId: "a_leader", currentMilitaryUnitId: "a",
          damaged: false, movedThisSegment: false,
        },
      },
    },
  };
  const afterLead = liveAnswer(f, liveAnswer(f, runLiveSpace(f)), { leaderId: null });
  const spaceDone = liveAllocate(f, afterLead, ["a"], []);
  assert.equal(spaceDone.step.kind, "complete");
  assert.equal(spaceDone.state.board!.operatives["a_leader"]!.lane, "eliminated");
  assert.equal(spaceDone.state.board!.transports["tr_a"]!.zone, "removed");
  assert.equal((spaceDone.state.board!.province!.sovereigns!["sov_a"] as { status: string }).status, "removed");

  // 2) Raking fire total wipeout eliminates attached operatives and summoned sovereigns
  const h = makeLiveGroundHarness({ tableOverrides: { militaryCrt: fillCrtCells(["4-1"], "0/5") } });
  const hb = h.state.board!;
  const opBase = Object.values(hb.operatives)[0]!;
  const rakeState: GameState = {
    ...h.state,
    rng: createRngV2(42),
    board: {
      ...hb,
      planets: {
        ...hb.planets,
        planet_01: { ...hb.planets["planet_01"]!, controlState: "hegemony_controlled", pdbLevel: 2, pdbStatus: "up" },
      },
      units: {
        u_fleet: {
          id: "u_fleet", templateId: "tpl_ins_heavy", role: ROLE_A, status: "in_orbit", planetId: "planet_01",
          orbitalStackKind: "unintercepted", environId: null, originEnvironId: null, movedThisSegment: false,
          reactedThisSegment: false, revealed: false, creationOrdinal: 1,
        },
      },
      operatives: {
        ...hb.operatives,
        op_ins_royal: {
          ...opBase, id: "op_ins_royal", role: ROLE_A, environId: null, planetId: "planet_01",
          orbitalStackKind: "unintercepted", lane: "military_stack", currentMilitaryUnitId: "u_fleet",
          wounds: 0, detected: false, actedThisTurn: false, disabledThisPhase: false, transportId: null, guardedById: null, activeModifiers: [],
        },
      },
      province: {
        ...hb.province!,
        sovereigns: {
          sov_ins_1: {
            status: "summoned", controller: ROLE_A, location: { kind: "orbit", planetId: "planet_01" },
            currentMilitaryUnitId: "u_fleet", orbitalStackKind: "unintercepted",
            movedThisTurn: false, performedActiveActionThisTurn: false, wounds: 0, detected: false,
          } as unknown as { readonly currentMilitaryUnitId?: string | null },
        },
      },
    },
  };
  const rFrame: ProvinceRakingFrame = {
    kind: "province_transit_interrupt", frameId: "rake_wipe", role: ROLE_A, planetId: "planet_01", targetUnitIds: ["u_fleet"],
  };
  const r0 = handleProvinceTransitInterruptFrame(rakeState, rFrame, h.services, { kind: "enter" });
  assert.equal(r0.step.kind, "await");
  const r1 = handleProvinceTransitInterruptFrame(r0.state, r0.step.frame as ProvinceRakingFrame, h.services, {
    kind: "action", role: ROLE_D, action: { kind: "space.rakeFire", payload: {} },
  });
  assert.equal(r1.step.kind, "await");
  const r2 = handleProvinceTransitInterruptFrame(r1.state, r1.step.frame as ProvinceRakingFrame, h.services, {
    kind: "action", role: ROLE_A, action: { kind: "space.allocateLosses", payload: { selectedUnitIds: ["u_fleet"] } },
  });
  assert.equal(r2.step.kind, "complete");
  assert.equal(r2.state.board!.units["u_fleet"]!.status, "eliminated");
  assert.equal(r2.state.board!.operatives["op_ins_royal"]!.lane, "eliminated");
  assert.equal((r2.state.board!.province!.sovereigns!["sov_ins_1"] as { status: string }).status, "removed");
});

oracle(67, "live VAR-EO-02 2x/3x and 4x/6x with Determined Assault across space and surface combat", () => {
  // Space combat: totals 19 (1x/2x), 20 (2x/4x), 40 (3x/6x)
  for (const [total, baseScale] of [[19, 1], [20, 2], [40, 3]] as const) {
    for (const declare of [false, true]) {
      const f = makeLiveSpaceFixture([["a", 9], ["d", total - 9]], { scale: true, losses: "1/2" });
      const da = liveAnswer(f, runLiveSpace(f));
      const r = liveResolution(liveAnswer(f, da, { declare }));
      const mult = baseScale * (declare ? 2 : 1);
      assert.deepEqual([r.attackerLossBudget, r.defenderLossBudget], [mult, 2 * mult]);
    }
  }
  // Surface combat: total 26 (2x/4x) and total 44 (3x/6x)
  for (const [insCount, hegCount, baseScale] of [[4, 2, 2], [6, 4, 3]] as const) {
    const g = makeLiveGroundHarness({
      variantFlags: { largeBattleCasualtyScaling: true },
      tableOverrides: { militaryCrt: fillCrtCells(MILITARY_CRT_COLUMNS, "1/2") },
    });
    const units: Record<string, UnitState> = {};
    for (let i = 1; i <= insCount; i++) units[`u_ins_${i}`] = makeSurfaceUnit(`u_ins_${i}`, "tpl_ins_heavy", ROLE_A, "env_01_urban", i);
    for (let i = 1; i <= hegCount; i++) units[`u_heg_${i}`] = makeSurfaceUnit(`u_heg_${i}`, "tpl_heg_elite", ROLE_D, "env_01_urban", insCount + i);
    const st: GameState = { ...g.state, board: { ...g.state.board!, units } };
    for (const declare of [false, true]) {
      const frame = makeGroundFrame("env_01_urban", ROLE_A, "resolve", {
        attackerRole: ROLE_A,
        frozenInputs: { leaderStep: "done", determinedAssault: declare },
      });
      const res = militaryCombatFrameHandler(st, frame, g.services, { kind: "enter" });
      assert.equal(res.step.kind, "push");
      const evt = res.state.events!.find((e) => e.kind === "military_combat.rolled");
      assert.ok(evt);
      const mult = baseScale * (declare ? 2 : 1);
      assert.equal(evt.payload["lossMultiplier"], mult);
      assert.equal(evt.payload["attackerLoss"], mult);
      assert.equal(evt.payload["defenderLoss"], 2 * mult);
    }
  }
});

oracle(68, "live Seg 6 two-die military-combat rolls apply independent attacker and defender losses", () => {
  const tableOverrides: RuleTableMap = {
    militaryCrt: Object.fromEntries(
      MILITARY_CRT_COLUMNS.flatMap((col) => [1, 2, 3, 4, 5, 6].map((d) => [`${col}:${d}`, `${6 - d}/${d - 1}`])),
    ),
  };
  let sawUnequal = false;
  for (let seed = 1; seed <= 30 && !sawUnequal; seed++) {
    const g = makeLiveGroundHarness({ seed, tableOverrides });
    const st: GameState = {
      ...g.state,
      board: {
        ...g.state.board!,
        units: {
          u_ins: makeSurfaceUnit("u_ins", "tpl_ins_heavy", ROLE_A, "env_01_urban", 1),
          u_heg: makeSurfaceUnit("u_heg", "tpl_heg_elite", ROLE_D, "env_01_urban", 2),
        },
      },
    };
    const frame = makeGroundFrame("env_01_urban", ROLE_A, "resolve", { attackerRole: ROLE_A });
    const res = militaryCombatFrameHandler(st, frame, g.services, { kind: "enter" });
    assert.equal(res.step.kind, "push");
    const evt = res.state.events!.find((e) => e.kind === "military_combat.rolled");
    assert.ok(evt);
    const ad = evt.payload["attackerDie"] as number;
    const dd = evt.payload["defenderDie"] as number;
    assert.equal(evt.payload["attackerLoss"], 6 - dd);
    assert.equal(evt.payload["defenderLoss"], ad - 1);
    if (ad !== dd) sawUnequal = true;
  }
  assert.equal(sawUnequal, true);
});

oracle(69, "live hegemonyHasElite cancels special-environ penalty including concealed bounds", () => {
  const g = makeLiveGroundHarness();
  const withElite: GameState = {
    ...g.state,
    board: {
      ...g.state.board!,
      units: {
        u_ins: makeSurfaceUnit("u_ins", "tpl_ins_heavy", ROLE_A, "env_01_special", 1),
        u_heg_elite: makeSurfaceUnit("u_heg_elite", "tpl_heg_elite", ROLE_D, "env_01_special", 2),
      },
    },
  };
  const noElite: GameState = {
    ...g.state,
    board: {
      ...g.state.board!,
      units: {
        u_ins: makeSurfaceUnit("u_ins", "tpl_ins_heavy", ROLE_A, "env_01_special", 1),
        u_heg_1: makeSurfaceUnit("u_heg_1", "tpl_heg_heavy", ROLE_D, "env_01_special", 2),
        u_heg_2: makeSurfaceUnit("u_heg_2", "tpl_heg_heavy", ROLE_D, "env_01_special", 3),
      },
    },
  };
  assert.equal((militaryProfileProvider(withElite, { environId: "env_01_special", attackerRole: ROLE_A }, g.services.context)["profile"] as { finalColumnKey: string }).finalColumnKey, "1-2");
  assert.equal((militaryProfileProvider(noElite, { environId: "env_01_special", attackerRole: ROLE_A }, g.services.context)["profile"] as { finalColumnKey: string }).finalColumnKey, "1-1");

  const queries = createRulesQuerySet();
  const catalog: PublicCatalog = {
    manifest: g.campaign.manifest, scenarioId: "scn_test_early", scenarioName: "Test", turnLimit: 10,
    ruleset: g.config, systems: g.campaign.galaxy.systems, speciesProfiles: [], creatures: [],
    factions: g.campaign.factions.factions, characters: g.campaign.characters, units: g.campaign.units,
    missions: g.campaign.missions, possessions: g.campaign.possessions.possessions,
    transports: g.campaign.possessions.transports, victorySchedule: g.campaign.scenarios[0]!.victorySchedule,
    sovereigns: g.campaign.sovereigns ?? [],
  };
  const makeView = (military: NonNullable<ObservedState["planets"]>[number]["environs"][number]["military"]): ObservedState => ({
    viewerRole: ROLE_A, campaignId: g.campaign.manifest.id, scenarioId: "scn_test_early",
    revision: 1, turn: 1, phase: "environ_military_combat", pendingDecisions: [],
    knownSecretBaseLocationId: null, secretBaseRevealed: false, actionCount: 0,
    planets: [{
      id: "planet_01", controlState: "hegemony_controlled", actualController: ROLE_D, loyalty: 0,
      coupMarker: false, pdbLevel: 1, pdbStatus: "up", popularSurgeEnvironId: null,
      environs: [{ id: "env_01_special", planetId: "planet_01", military, operatives: [], missionGroups: [], hasInsurgentCamp: false, reactionStatus: "available" }],
    }],
  });
  const exactPrev = queries.previewMilitaryCombat(
    makeView([
      { kind: "revealed_unit", unitId: "u_ins", templateId: "tpl_ins_heavy", role: ROLE_A, environCombat: 4, mobile: true },
      { kind: "revealed_unit", unitId: "u_heg_elite", templateId: "tpl_heg_elite", role: ROLE_D, environCombat: 5, mobile: true },
    ]),
    catalog,
    { environId: "env_01_special", attackerRole: ROLE_A },
  );
  assert.equal(exactPrev.kind, "exact");
  if (exactPrev.kind === "exact") assert.equal(exactPrev.value.breakdown.finalColumnOrTarget, "1-2");

  const concealedPrev = queries.previewMilitaryCombat(
    makeView([
      { kind: "revealed_unit", unitId: "u_ins", templateId: "tpl_ins_heavy", role: ROLE_A, environCombat: 4, mobile: true },
      { kind: "concealed_stack", environId: "env_01_special", role: ROLE_D, count: 1 },
    ]),
    catalog,
    { environId: "env_01_special", attackerRole: ROLE_A },
  );
  assert.equal(concealedPrev.kind, "bounded");
  if (concealedPrev.kind === "bounded") {
    // Lower bound includes elite (5 str, shift cancelled => col 1-2); upper bound includes non-elite (shift +1)
    assert.ok(concealedPrev.lower.defenderLossRange[1] < concealedPrev.upper.defenderLossRange[1]);
  }
});

oracle(70, "live tableOverrides.militaryCrt preview-vs-host parity across space, raking, and DA", () => {
  const tableOverrides: Partial<RuleTableMap> = {
    militaryCrt: {
      ...fillCrtCells(["1-1"], "2/7"),
      ...fillCrtCells(["1-3"], "5/3"),
      ...fillCrtCells(["2-1"], "0/11"),
      ...fillCrtCells(["4-1"], "0/13"),
    },
  };
  // Space standard (1-1)
  const spPrev = previewSpaceCombat({ attackerSpaceStrength: 4, defenderSpaceStrength: 4, attackerSpaceLeadership: 0, defenderSpaceLeadership: 0, tableOverrides });
  assert.equal(spPrev.kind, "exact");
  const f1 = makeLiveSpaceFixture([["a", 4], ["d", 4]], { tableOverrides });
  const r1 = liveResolution(liveAnswer(f1, liveAnswer(f1, runLiveSpace(f1)), { declare: false }));
  assert.deepEqual([r1.attackerLossBudget, r1.defenderLossBudget], [spPrev.value.attackerLossRange[0], spPrev.value.defenderLossRange[0]]);
  assert.deepEqual([r1.attackerLossBudget, r1.defenderLossBudget], [2, 7]);

  // Space DA (1-1 -> 1-3, 2x)
  const daPrev = previewDeterminedAssault({ declarerRole: ROLE_A, attackerRole: ROLE_A, attackingUnitStrengths: [4], defenderStrength: 4, targetIsPdb: false, tableOverrides });
  assert.equal(daPrev.kind, "exact");
  assert.ok(daPrev.value.doubledAttackerLossRange !== null && daPrev.value.doubledDefenderLossRange !== null);
  const r2 = liveResolution(liveAnswer(f1, liveAnswer(f1, runLiveSpace(f1)), { declare: true }));
  assert.deepEqual([r2.attackerLossBudget, r2.defenderLossBudget], [daPrev.value.doubledAttackerLossRange[0], daPrev.value.doubledDefenderLossRange[0]]);
  assert.deepEqual([r2.attackerLossBudget, r2.defenderLossBudget], [10, 6]);

  // Raking L1 (2-1) & L2 (4-1)
  for (const [level, expected] of [[1, 11], [2, 13]] as const) {
    const rkPrev = previewRakingFire({ pdbLevel: level, targetStrength: 15, tableOverrides });
    assert.equal(rkPrev.kind, "exact");
    assert.deepEqual(rkPrev.value.targetLossRange, [expected, expected]);
    const h = makeLiveGroundHarness({ tableOverrides });
    const st: GameState = {
      ...h.state,
      rng: createRngV2(11),
      board: {
        ...h.state.board!,
        planets: { ...h.state.board!.planets, planet_01: { ...h.state.board!.planets["planet_01"]!, controlState: "hegemony_controlled", pdbLevel: level, pdbStatus: "up" } },
        units: {
          u_f: { id: "u_f", templateId: "tpl_heg_elite", role: ROLE_A, status: "in_orbit", planetId: "planet_01", orbitalStackKind: "unintercepted", environId: null, originEnvironId: null, movedThisSegment: false, reactedThisSegment: false, revealed: false, creationOrdinal: 1 },
        },
      },
    };
    const rf: ProvinceRakingFrame = { kind: "province_transit_interrupt", frameId: `rk_${level}`, role: ROLE_A, planetId: "planet_01", targetUnitIds: ["u_f"] };
    const s0 = handleProvinceTransitInterruptFrame(st, rf, h.services, { kind: "enter" });
    assert.equal(s0.step.kind, "await");
    const s1 = handleProvinceTransitInterruptFrame(s0.state, s0.step.frame as ProvinceRakingFrame, h.services, {
      kind: "action", role: ROLE_D, action: { kind: "space.rakeFire", payload: {} },
    });
    assert.equal(s1.step.kind, "await");
    assert.equal((s1.step.decision as { mode: "single"; prompt: { context: Record<string, unknown> } }).prompt.context["lossCeiling"], expected);
  }
});

oracle(71, "live VAR-EO-07 shields+offense undamaged vs damaged in defensive orbital encounter", () => {
  const pilotId = "op_ins_pilot";
  const passenger = "op_ins_nav0";
  const transportId = "tr_ins_sloop";
  const planetId = "planet_01";
  const flight: ProvinceFlightFrame = {
    kind: "province_transit_interrupt", frameId: "eo07_crossing", planetId, role: ROLE_A,
    pilotId, transportId, leg: "departure", survivorIds: [pilotId, passenger],
    declaredItemIds: [], accumulatedDamage: 0, frozenEscortedPrisonerIds: [],
  };
  for (const damaged of [false, true]) {
    const h = createWs3aTestHarness();
    const board = h.state.board!;
    const operatives = { ...board.operatives };
    for (const id of flight.survivorIds) operatives[id] = { ...operatives[id]!, detected: true, lane: "in_transit", transportId, environId: null };
    const fleet: UnitState = {
      id: "fleet", role: ROLE_D, templateId: "u_heg_line", planetId, status: "in_orbit",
      orbitalStackKind: "unintercepted", environId: null, originEnvironId: null, movedThisSegment: false, reactedThisSegment: false, revealed: false,
    };
    const st: GameState = {
      ...h.state,
      rng: createRngV2(42),
      board: {
        ...board,
        province: { clock: { gameTurn: 1, strategicStage: "player_turn", playerTurnOrdinal: 1, turnSlot: 1, activeRole: ROLE_A, phase: "character_movement", segment: "movement", interruptStack: [] } },
        operatives,
        units: { fleet, second: { ...fleet, id: "second" } },
        planets: { ...board.planets, [planetId]: { ...board.planets[planetId]!, controlState: "hegemony_controlled", pdbLevel: 2, pdbStatus: "up" } },
        transports: { ...board.transports, [transportId]: { ...board.transports[transportId]!, zone: "in_transit", damaged } },
      },
    };
    const services: HandlerServices = {
      ...h.services,
      context: {
        campaign: {
          ...h.campaign,
          units: h.campaign.units.map((u) => ({ ...u, spaceCombat: 2 })),
          possessions: { ...h.campaign.possessions, transports: h.campaign.possessions.transports.map((t) => ({ ...t, shields: 2, offense: 2 })) },
        },
        ruleset: {
          ...h.ruleset,
          config: {
            ...h.ruleset.config,
            tier: "province",
            variantFlags: { ...h.ruleset.config.variantFlags, shipOffenseInDefensiveEncounters: true },
            tableOverrides: {
              detection: fillCrtCells(["0", "1", "2", "3", "4", "5-6", "7-8", "9+"], "D*"),
              operativeCrt: { ...fillCrtCells(["0"], "3/1"), ...fillCrtCells(["-3..-2"], "4/0") },
            },
          },
        },
      },
    };
    const first = handleProvinceTransitInterruptFrame(st, flight, services, { kind: "enter" });
    assert.equal(first.step.kind, "await");
    assert.equal((first.step.decision as { mode: "single"; prompt: { kind: string } }).prompt.kind, "space.fleetDetachAttack");
    const done = handleProvinceTransitInterruptFrame(first.state, first.step.frame as ProvinceFlightFrame, services, {
      kind: "action", role: ROLE_A, action: { kind: "space.fleetDetachAttack", payload: { withdrawRequested: false } },
    });
    assert.equal(done.step.kind, "complete");
    assert.equal(done.step.result.payload["column"], damaged ? 4 : 2);
    assert.equal(done.step.result.payload["outcome"], damaged ? "E" : "D");
  }
});

oracle(72, "live VAR-EO-08 Branch A mandatory unified orbital battle incl. specialist-only fallback", () => {
  for (const [ships, expectedAttacker] of [
    [[["a", 1, true], ["d", 2, true]], ROLE_D],
    [[["a", 1, true], ["ar", 1], ["d", 2, true]], ROLE_A],
    [[["a", 1, true, true], ["ar", 1, false, true], ["d", 2, true]], ROLE_D],
    [[["a", 1, true], ["d", 1, true, true]], ROLE_A],
  ] as [LiveShip[], Role][]) {
    const f = makeLiveSpaceFixture(ships, { unified: true });
    const offer = runLiveSpace(f);
    assert.equal(liveSingle(offer).role, expectedAttacker);
    assert.equal(liveSingle(offer).context["mandatory"], true);
    assert.equal(liveAnswer(f, offer, { pass: true }).step.kind, "fault");
    const loss = liveAnswer(f, offer);
    assert.equal(loss.state.revealGrants!.length, ships.length);
    const done = liveAllocate(f, loss);
    assert.equal(done.step.kind, "complete");
    assert.ok(Object.values(done.state.board!.units).every((u) => u.orbitalStackKind === "unintercepted"));
  }
  const bothSpec = makeLiveSpaceFixture([["a", 1, true, true], ["d", 1, true, true]], { unified: true });
  const skipped = runLiveSpace(bothSpec);
  assert.equal(skipped.step.kind, "complete");
  assert.ok(Object.values(skipped.state.board!.units).every((u) => u.orbitalStackKind === "unintercepted"));
});

oracle(73, "live VAR-EO-08 Branch B optional unified fleet battle or Step 4 PDB fallback", () => {
  const f = makeLiveSpaceFixture([["a", 4], ["d", 2], ["dr", 1]], { unified: true, leaders: { d: 1, dr: 2 }, level: 1 });
  const first = runLiveSpace(f);
  assert.equal(liveSingle(first).role, ROLE_A);
  const second = liveAnswer(f, first, { pass: true });
  assert.equal(liveSingle(second).role, ROLE_D);
  // Subcase 1: Opposing declares unified open fleet battle -> closes orbit box
  const fleet = liveAnswer(f, liveAnswer(f, second), { leaderId: null });
  assert.equal(liveResolution(fleet).profile.attackerStrength, 3);
  assert.equal(liveAllocate(f, fleet).step.kind, "complete");
  // Subcase 2: Both pass fleet battle -> Step 4 PDB attack with fleet_aid_for_pdb posture + aiding leader
  const pdb = liveAnswer(f, second, { pass: true });
  assert.equal(liveSingle(pdb).context["targetKind"], "pdb");
  const posture = liveAnswer(f, pdb);
  assert.equal(liveSingle(posture).context["mode"], "fleet_aid_for_pdb");
  const leader = liveAnswer(f, posture, { aidingUnitIds: ["d"] });
  assert.deepEqual(liveSingle(leader).context["eligibleOperativeIds"], ["d_leader"]);
  const loss = liveAnswer(f, leader, { leaderId: "d_leader" });
  assert.equal(liveResolution(loss).profile.defenderStrength, 6);
  assert.equal(liveResolution(loss).profile.totalShift, -1);
  assert.equal(liveAllocate(f, loss).step.kind, "complete");
});

oracle(74, "live stationary orbital interception targetStackId alias round-trip and execution", () => {
  const f = makeLiveSpaceFixture([["a", 1], ["d", 2], ["ds", 1, false, true]], { stationary: true, leaders: { d: 2 } });
  const frame = { kind: "province_orbital_intercept" as const, frameId: "f_stat_alias" };
  const offer = runLiveSpace(f, undefined, frame);
  const prompt = liveSingle(offer);
  assert.equal(prompt.kind, "space.interceptStationary");
  const raw = prompt.context["targetStackId"] as string;
  const table = new EphemeralHandleTable(ROLE_D);
  const alias = table.toAlias("scope", raw);
  assert.equal(alias, "vh_t_1");
  const resolveField = (targetStackId: string) =>
    resolveAliasedActionFields(table, { targetStackId }, [{ path: "targetStackId", expectedKinds: ["scope"] }]);
  assert.equal(resolveField(raw).ok, false);
  const resolved = resolveField(alias);
  assert.ok(resolved.ok);
  const done = liveAnswer(f, offer, { ...resolved.canonicalAction, interceptorUnitIds: ["d", "ds"] });
  assert.equal(done.step.kind, "complete");
  assert.equal(done.state.board!.units["d"]!.orbitalStackKind, "interception");
  assert.equal(done.state.board!.units["ds"]!.orbitalStackKind, "interception");
  assert.equal(done.state.board!.operatives["d_leader"]!.orbitalStackKind, "interception");
  // Disabled flag completes immediately
  assert.equal(runLiveSpace(makeLiveSpaceFixture([["a", 1], ["d", 2]]), undefined, frame).step.kind, "complete");
});

oracle(75, "live pdbSuppressionMode temporary_suppress resolves Seg 7 vs immediate_down", () => {
  // 1) temporary_suppress: 5 hits on UP L2 drops level to 1, sets status down temporarily, Seg 7 restores up if no landing else down
  const fTemp = makeLiveSpaceFixture([["a", 5]], { level: 2, losses: "0/5", pdbSuppressionMode: "temporary_suppress" });
  const doneTemp = liveAllocate(fTemp, liveAnswer(fTemp, runLiveSpace(fTemp)));
  assert.equal(doneTemp.state.board!.planets[LIVE_PLANET]!.pdbLevel, 1);
  assert.equal(doneTemp.state.board!.planets[LIVE_PLANET]!.pdbStatus, "down");
  const reorgNoLand = liveAnswer(fTemp, liveReorg(fTemp, doneTemp.state, false));
  assert.equal(reorgNoLand.step.kind, "complete");
  assert.equal(reorgNoLand.state.board!.planets[LIVE_PLANET]!.pdbStatus, "up");
  const reorgLand = liveAnswer(fTemp, liveReorg(fTemp, doneTemp.state, true));
  assert.equal(reorgLand.step.kind, "complete");
  assert.equal(reorgLand.state.board!.planets[LIVE_PLANET]!.pdbStatus, "down");

  // 2) immediate_down: 5 hits on UP L2 drops level to 1, sets permanent down, Seg 7 skips reorganize and keeps down
  const fImm = makeLiveSpaceFixture([["a", 5]], { level: 2, losses: "0/5", pdbSuppressionMode: "immediate_down" });
  const doneImm = liveAllocate(fImm, liveAnswer(fImm, runLiveSpace(fImm)));
  assert.equal(doneImm.state.board!.planets[LIVE_PLANET]!.pdbLevel, 1);
  assert.equal(doneImm.state.board!.planets[LIVE_PLANET]!.pdbStatus, "down");
  const reorgImm = liveReorg(fImm, doneImm.state, false);
  assert.equal(reorgImm.step.kind, "complete");
  assert.equal(reorgImm.state.board!.planets[LIVE_PLANET]!.pdbStatus, "down");
});

oracle(76, "live uncontrolledPdbAttackAllowed true vs false gates Step 4 PDB attack", () => {
  // Planet in rebellion (actual controller === "neither") with UP L1 PDB
  const fAllowed = makeLiveSpaceFixture([["a", 5]], { level: 1, uncontrolled: true, uncontrolledPdbAttackAllowed: true });
  const offerAllowed = runLiveSpace(fAllowed);
  assert.equal(liveSingle(offerAllowed).kind, "space.declareBattle");
  assert.equal(liveSingle(offerAllowed).context["targetKind"], "pdb");

  const fBlocked = makeLiveSpaceFixture([["a", 5]], { level: 1, uncontrolled: true, uncontrolledPdbAttackAllowed: false });
  const offerBlocked = runLiveSpace(fBlocked);
  assert.equal(offerBlocked.step.kind, "complete");
});

oracle(77, "live non-strict BigInt space-combat strength ratio matches col 4 vs float64 col 5", () => {
  const f = makeLiveSpaceFixture([["a", maximum], ["ab", 1], ["d", maximum], ["db", 2]]);
  const res = liveResolution(liveAnswer(f, runLiveSpace(f)));
  assert.equal(res.profile.baseColumnIndex, 4);
  assert.equal(res.profile.baseColumnKey, "1-2");
  const prev = previewSpaceCombat({
    attackerUnitStrengths: [maximum, 1], defenderUnitStrengths: [maximum, 2],
    attackerSpaceLeadership: 0, defenderSpaceLeadership: 0,
  });
  assert.equal(prev.kind, "exact");
  assert.equal(prev.value.baseColumnKey, res.profile.baseColumnKey);
});

oracle(78, "live non-strict BigInt Determined Assault overflow components execute cleanly", () => {
  const f = makeLiveSpaceFixture([["a", maximum - 2], ["ab", 3], ["d", maximum - 2], ["db", 4]], { losses: "1/2" });
  const da = liveAnswer(f, runLiveSpace(f));
  assert.equal(liveSingle(da).kind, "landing.determinedAssault");
  const res = liveResolution(liveAnswer(f, da, { declare: true }));
  assert.deepEqual([res.profile.baseColumnIndex, res.profile.finalColumnIndex, res.profile.lossMultiplier], [4, 2, 2]);
  assert.deepEqual([res.attackerLossBudget, res.defenderLossBudget], [2, 4]);
  const prev = previewDeterminedAssault({
    declarerRole: ROLE_A, attackerRole: ROLE_A,
    attackingUnitStrengths: [maximum - 2, 3], defenderUnitStrengths: [maximum - 2, 4], targetIsPdb: false,
  });
  assert.equal(prev.kind, "exact");
  assert.equal(prev.value.finalColumnKey, res.profile.finalColumnKey);
});

oracle(79, "live non-strict BigInt space and ground leadership differential matches host and preview", () => {
  // Space live host vs preview
  const g = makeLiveSpaceFixture([["a", 2], ["d", 2]], { leaders: { a: maximum + 1, d: maximum + 1 }, royal: "a" });
  const atk = liveAnswer(g, runLiveSpace(g));
  const def = liveAnswer(g, atk, { leaderId: "a_leader" });
  const res = liveResolution(liveAnswer(g, def, { leaderId: "d_leader" }));
  assert.equal(res.profile.finalColumnIndex, 6);
  const spPrev = previewSpaceCombat({
    attackerSpaceStrength: 2, defenderSpaceStrength: 2,
    attackerSpaceLeadership: BigInt(maximum + 1) + 1n, defenderSpaceLeadership: BigInt(maximum + 1),
  });
  assert.equal(spPrev.kind, "exact");
  assert.equal(spPrev.value.finalColumnKey, res.profile.finalColumnKey);

  // Ground live profile provider vs preview
  const gr = makeLiveGroundHarness();
  const baseLead = maximum + 1;
  const grCampaign: CampaignPack = {
    ...gr.campaign,
    characters: gr.campaign.characters.map((c) =>
      c.id === "op_ins_royal" || c.id === "op_heg_leader" ? { ...c, leadership: baseLead, groundLeadership: baseLead } : c,
    ),
  };
  const grServices = { ...gr.services, context: { ...gr.services.context, campaign: grCampaign } };
  const opBase = Object.values(gr.state.board!.operatives)[0]!;
  const grState: GameState = {
    ...gr.state,
    board: {
      ...gr.state.board!,
      units: {
        u_ins: makeSurfaceUnit("u_ins", "tpl_ins_heavy", ROLE_A, "env_01_special", 1),
        u_heg: makeSurfaceUnit("u_heg", "tpl_ins_heavy", ROLE_D, "env_01_special", 2),
      },
      operatives: {
        ...gr.state.board!.operatives,
        op_ins_royal: { ...opBase, id: "op_ins_royal", role: ROLE_A, environId: "env_01_special", lane: "military_stack", wounds: 0, detected: false, actedThisTurn: false, disabledThisPhase: false, transportId: null, guardedById: null, activeModifiers: [] },
        op_heg_leader: { ...opBase, id: "op_heg_leader", role: ROLE_D, environId: "env_01_special", lane: "military_stack", wounds: 0, detected: false, actedThisTurn: false, disabledThisPhase: false, transportId: null, guardedById: null, activeModifiers: [] },
      },
    },
  };
  const prof = militaryProfileProvider(
    grState,
    { environId: "env_01_special", attackerRole: ROLE_A, attackerLeaderId: "op_ins_royal", defenderLeaderId: "op_heg_leader" },
    grServices.context,
  );
  assert.equal((prof["profile"] as { finalColumnKey: string }).finalColumnKey, "2-1");
});

oracle(80, "live strict-launch rejects zero-strength spaceCapable/canInterceptInOrbit ordinary templates", () => {
  const cases: { tpl: UnitTemplateDef; expectedSubstring: string }[] = [
    {
      tpl: { id: "tpl_zero_space", name: "Zero Space", role: ROLE_A, category: "space", unitClass: "space", mobile: true, spaceCapable: true, spaceCombat: 0, environCombat: 2, forcePointCost: 1, hiddenStrength: false, availableTiers: ["province"] },
      expectedSubstring: "spaceCombat must be positive",
    },
    {
      tpl: { id: "tpl_zero_int", name: "Zero Int", role: ROLE_A, category: "space", unitClass: "space", mobile: true, spaceCapable: true, canInterceptInOrbit: true, spaceCombat: 0, environCombat: 2, forcePointCost: 1, hiddenStrength: false, availableTiers: ["province"] },
      expectedSubstring: "spaceCombat must be positive",
    },
    {
      tpl: { id: "tpl_int_no_space", name: "Int No Space", role: ROLE_A, category: "space", unitClass: "space", mobile: true, spaceCapable: false, canInterceptInOrbit: true, spaceCombat: 2, environCombat: 2, forcePointCost: 1, hiddenStrength: false, availableTiers: ["province"] },
      expectedSubstring: "canInterceptInOrbit requires spaceCapable",
    },
  ];
  for (const { tpl, expectedSubstring } of cases) {
    const { campaign, scenario } = makeSandboxProvincePack([tpl], { insurgent: [], hegemony: [] });
    const errors = validateScenarioForCampaignLaunch(campaign, scenario.id, compileRuleset(scenario.ruleset));
    assert.ok(errors.some((e) => e.includes(expectedSubstring)), `Expected "${expectedSubstring}" in ${JSON.stringify(errors)}`);
  }
});

oracle(81, "live strict-launch accepts orbital-only environCombat=0 templates and blocks surface combat", () => {
  const orbTpl: UnitTemplateDef = {
    id: "tpl_orb_only", name: "Orbital Only", role: ROLE_A, category: "space", unitClass: "space",
    mobile: true, spaceCapable: true, canInterceptInOrbit: true, spaceCombat: 3, environCombat: 0,
    forcePointCost: 2, hiddenStrength: false, availableTiers: ["province"],
  };
  const { campaign, scenario } = makeSandboxProvincePack([orbTpl], { insurgent: [], hegemony: [] });
  const errors = validateScenarioForCampaignLaunch(campaign, scenario.id, compileRuleset(scenario.ruleset));
  assert.ok(!errors.some((e) => e.includes("tpl_orb_only")), `Unexpected error for orbital-only template: ${JSON.stringify(errors)}`);

  // Surface combat blocks 0-environCombat units
  const g = makeLiveGroundHarness();
  const st: GameState = {
    ...g.state,
    board: {
      ...g.state.board!,
      units: {
        u_orb: makeSurfaceUnit("u_orb", "tpl_ins_orbital_only", ROLE_A, "env_01_urban", 1),
        u_heg: makeSurfaceUnit("u_heg", "tpl_heg_heavy", ROLE_D, "env_01_urban", 2),
      },
    },
  };
  assert.equal(militaryCombatFrameHandler(st, makeGroundFrame("env_01_urban", ROLE_A, "select_environ"), g.services, { kind: "enter" }).step.kind, "complete");

  // Orbital descent also rejects orbital-only unit
  const orbUnit: PartitionUnit = { id: "u_orb", role: ROLE_A, status: "in_orbit", orbitalStackKind: "unintercepted", mobile: true, spaceCapable: true, spaceCombat: 3, environCombat: 0, unitClass: "space", creationOrdinal: 1 };
  const desc = validateAttachmentPartition({ originKind: "orbit", movementDomain: "space", destinationKind: "environ", isReaction: false, originUnits: [orbUnit], departingUnitIds: ["u_orb"], allOriginAttachments: [] });
  assert.equal(desc.ok, false);
  if (!desc.ok) assert.equal(desc.code, "UNIT_CANNOT_DESCEND_TO_SURFACE");
});

oracle(82, "live space.combatPosture optional pass and posture application in open fleet battle", () => {
  const f = makeLiveSpaceFixture([["a", 4], ["d", 4]], { level: 2, losses: "0/0" });
  const postureOffer = liveAnswer(f, runLiveSpace(f));
  const prompt = liveSingle(postureOffer);
  assert.equal(prompt.kind, "space.combatPosture");
  assert.equal(prompt.role, ROLE_D);
  assert.equal(prompt.context["mode"], "pdb_aid_for_fleet");
  // Optional pass -> no PDB aid shift
  const passedDa = liveAnswer(f, postureOffer, { pass: true });
  const passedRes = liveResolution(liveAnswer(f, passedDa, { declare: false }));
  assert.deepEqual([passedRes.profile.totalShift, passedRes.profile.finalColumnIndex], [0, 5]);
  // Apply posture (usePdbAid: true) -> -3 L2 PDB aid shift
  const aidedDa = liveAnswer(f, postureOffer, { usePdbAid: true });
  const aidedRes = liveResolution(liveAnswer(f, aidedDa, { declare: false }));
  assert.deepEqual([aidedRes.profile.totalShift, aidedRes.profile.finalColumnIndex], [-3, 2]);
});

oracle(83, "live space.allocateLosses simultaneous barrier and whole-unit fulfillment", () => {
  const f = makeLiveSpaceFixture([["a1", 3], ["a2", 2], ["d1", 3], ["d2", 2]], { losses: "3/2" });
  const lossStep = liveAnswer(f, runLiveSpace(f));
  assert.ok(lossStep.step.kind === "await" && lossStep.step.decision.mode === "simultaneous");
  assert.equal(lossStep.step.decision.prompts.length, 2);
  // Under-allocation faults without mutating state
  const under = liveAllocate(f, lossStep, ["a2"], ["d2"]);
  assert.equal(under.step.kind, "fault");
  assert.deepEqual(under.state, lossStep.state);
  // Over-allocation faults without mutating state
  const over = liveAllocate(f, lossStep, ["a1", "a2"], ["d2"]);
  assert.equal(over.step.kind, "fault");
  assert.deepEqual(over.state, lossStep.state);
  // Exact whole-unit fulfillment succeeds and clears end_of_combat grants
  const done = liveAllocate(f, lossStep, ["a1"], ["d2"]);
  assert.equal(done.step.kind, "complete");
  assert.equal(done.state.board!.units["a1"]!.status, "eliminated");
  assert.equal(done.state.board!.units["d2"]!.status, "eliminated");
  assert.equal(done.state.board!.units["a2"]!.status, "in_orbit");
  assert.equal(done.state.board!.units["d1"]!.status, "in_orbit");
  assert.deepEqual(done.state.revealGrants, []);
});

oracle(84, "live Royalty spaceLeadership +1 applies on royal home planet space battle", () => {
  // On royal home planet: base 2 + royalty 1 = 3 vs 2 => +1 shift (col 6)
  const royal = makeLiveSpaceFixture([["a", 2], ["d", 2]], { leaders: { a: 2, d: 2 }, royal: "a", royalPlanetId: LIVE_PLANET });
  const r1 = liveResolution(liveAnswer(royal, liveAnswer(royal, liveAnswer(royal, runLiveSpace(royal)), { leaderId: "a_leader" }), { leaderId: "d_leader" }));
  assert.deepEqual([r1.profile.totalShift, r1.profile.finalColumnIndex], [1, 6]);

  // Off royal home planet: base 2 vs 2 => 0 shift (col 5)
  const nonRoyal = makeLiveSpaceFixture([["a", 2], ["d", 2]], { leaders: { a: 2, d: 2 }, royal: "a", royalPlanetId: "other_planet" });
  const r2 = liveResolution(liveAnswer(nonRoyal, liveAnswer(nonRoyal, liveAnswer(nonRoyal, runLiveSpace(nonRoyal)), { leaderId: "a_leader" }), { leaderId: "d_leader" }));
  assert.deepEqual([r2.profile.totalShift, r2.profile.finalColumnIndex], [0, 5]);

  // Base 0 on royal home planet is ineligible (royalty requires positive base)
  const zeroBase = makeLiveSpaceFixture([["a", 2], ["d", 2]], { leaders: { a: 0, d: 1 }, royal: "a", royalPlanetId: LIVE_PLANET });
  const afterDecl = liveAnswer(zeroBase, runLiveSpace(zeroBase));
  assert.equal(liveSingle(afterDecl).role, ROLE_D);
});

oracle(85, "live post-elimination squad risk warning and sovereign-only survival check", () => {
  const g = makeLiveGroundHarness();
  const queries = createRulesQuerySet();
  const catalog: PublicCatalog = {
    manifest: g.campaign.manifest, scenarioId: "scn_test_early", scenarioName: "Test", turnLimit: 10,
    ruleset: g.config, systems: g.campaign.galaxy.systems, speciesProfiles: [], creatures: [],
    factions: g.campaign.factions.factions, characters: g.campaign.characters, units: g.campaign.units,
    missions: g.campaign.missions, possessions: g.campaign.possessions.possessions,
    transports: g.campaign.possessions.transports, victorySchedule: g.campaign.scenarios[0]!.victorySchedule,
    sovereigns: g.campaign.sovereigns ?? [],
  };
  const baseView: ObservedState = {
    viewerRole: ROLE_A, campaignId: g.campaign.manifest.id, scenarioId: "scn_test_early",
    revision: 1, turn: 1, phase: "environ_military_combat", pendingDecisions: [],
    knownSecretBaseLocationId: null, secretBaseRevealed: false, actionCount: 0,
    planets: [{
      id: "planet_01", controlState: "hegemony_controlled", actualController: ROLE_D, loyalty: 0,
      coupMarker: false, pdbLevel: 1, pdbStatus: "up", popularSurgeEnvironId: null,
      environs: [{
        id: "env_01_urban", planetId: "planet_01",
        military: [
          { kind: "revealed_unit", unitId: "u_ins_1", templateId: "tpl_ins_heavy", role: ROLE_A, environCombat: 4, mobile: true },
          { kind: "revealed_unit", unitId: "u_heg_1", templateId: "tpl_heg_heavy", role: ROLE_D, environCombat: 3, mobile: true },
        ],
        operatives: [], missionGroups: [], hasInsurgentCamp: false, reactionStatus: "available",
      }],
    }],
  };
  const viewWithSov = {
    ...baseView,
    sovereigns: {
      sov_ins_1: { status: "summoned", controller: ROLE_A, location: { kind: "environ", environId: "env_01_urban" }, currentMilitaryUnitId: "u_ins_1" },
    },
  } as unknown as ObservedState;

  // previewMilitaryCombat flags postEliminationSquadRisk === true when a summoned sovereign is attached in the Environ
  const risk = queries.previewMilitaryCombat(viewWithSov, catalog, { environId: "env_01_urban", attackerRole: ROLE_A });
  assert.equal(risk.kind, "exact");
  if (risk.kind === "exact") {
    assert.equal(risk.value.postEliminationSquadRisk, true);
    assert.ok(risk.value.breakdown.notes.some((n) => n.toLowerCase().includes("squad")));
  }
  const noRisk = queries.previewMilitaryCombat(baseView, catalog, { environId: "env_01_urban", attackerRole: ROLE_A });
  assert.equal(noRisk.kind, "exact");
  if (noRisk.kind === "exact") assert.equal(noRisk.value.postEliminationSquadRisk, false);

  // Live militaryCombatFrameHandler post_elimination pushes OperativeCombatFrame(source: "squad") for sovereign-only survivor (zero operatives!)
  const sovOnlyState: GameState = {
    ...g.state,
    board: {
      ...g.state.board!,
      units: {
        u_ins_1: { ...makeSurfaceUnit("u_ins_1", "tpl_ins_heavy", ROLE_A, "env_01_urban", 1), status: "eliminated" },
        u_heg_1: makeSurfaceUnit("u_heg_1", "tpl_heg_heavy", ROLE_D, "env_01_urban", 2),
      },
      operatives: {},
      province: {
        ...g.state.board!.province!,
        sovereigns: {
          sov_ins_1: {
            status: "summoned", controller: ROLE_A, location: { kind: "environ", environId: "env_01_urban" },
            currentMilitaryUnitId: "u_ins_1", movedThisTurn: false, performedActiveActionThisTurn: false, wounds: 0, detected: false,
          } as unknown as { readonly currentMilitaryUnitId?: string | null },
        },
      },
    },
  };
  const parentFrame = makeGroundFrame("env_01_urban", ROLE_A, "post_elimination", {
    attackerRole: ROLE_A,
    frozenInputs: {
      environId: "env_01_urban",
      attackerRole: ROLE_A,
      defenderRole: ROLE_D,
      attackerStrength: 4,
      defenderStrength: 3,
      attackerLeaderId: null,
      defenderLeaderId: null,
      columnIndex: 5,
      columnKey: "1-1",
      frozenAttachedSovereignsByRole: { insurgent: ["sov_ins_1"], hegemony: [] },
    } as unknown as MilitaryCombatFrame["frozenInputs"],
  });
  const post = militaryCombatFrameHandler(sovOnlyState, parentFrame, g.services, {
    kind: "child_complete",
    result: { frameId: "loss_1", kind: "loss_allocation", status: "completed", payload: {} },
  });
  assert.equal(post.step.kind, "push");
  if (post.step.kind === "push" && post.step.child.kind === "operative_combat") {
    assert.equal(post.step.child.source, "squad");
    assert.deepEqual(post.step.child.defenderIds, ["sov_ins_1"]);
  } else {
    assert.fail("Expected post_elimination operative_combat squad push for sovereign-only survivor");
  }
});

oracle(86, "live interrupted space combat save/import/replay preserves battle state and grants", () => {
  const insTpl: UnitTemplateDef = {
    id: "tpl_ins_ship", name: "Insurgent Ship", role: ROLE_A, category: "space", unitClass: "space",
    mobile: true, spaceCapable: true, canInterceptInOrbit: true, spaceCombat: 2, environCombat: 1,
    forcePointCost: 1, hiddenStrength: true, availableTiers: ["province"],
  };
  const hegTpl: UnitTemplateDef = {
    id: "tpl_heg_ship", name: "Hegemony Ship", role: ROLE_D, category: "space", unitClass: "space",
    mobile: true, spaceCapable: true, canInterceptInOrbit: true, spaceCombat: 2, environCombat: 1,
    forcePointCost: 1, hiddenStrength: true, availableTiers: ["province"],
  };
  const { campaign, scenario } = makeSandboxProvincePack([insTpl, hegTpl], { insurgent: [], hegemony: [] });
  const initial = createProvinceInitialState({ campaign, scenarioId: scenario.id, seed: 31 });
  const baseBoard = initial.board;
  // Seed live Province state directly at space_combat phase with two opposing orbital ships
  const liveInit: GameState = {
    ...initial,
    phase: "space_combat",
    frameStack: [{ kind: "province_space_combat", frameId: "frame_sc_live" }],
    board: {
      ...baseBoard,
      activeTurnPhase: "space_combat",
      units: {
        u_a: { id: "u_a", templateId: "tpl_ins_ship", role: ROLE_A, status: "in_orbit", planetId: "home", orbitalStackKind: "unintercepted", environId: null, originEnvironId: null, movedThisSegment: false, reactedThisSegment: false, revealed: false, creationOrdinal: 1 },
        u_d: { id: "u_d", templateId: "tpl_heg_ship", role: ROLE_D, status: "in_orbit", planetId: "home", orbitalStackKind: "unintercepted", environId: null, originEnvironId: null, movedThisSegment: false, reactedThisSegment: false, revealed: false, creationOrdinal: 2 },
      },
      province: {
        ...baseBoard.province,
        clock: { ...baseBoard.province.clock, gameTurn: 1, strategicStage: "player_turn", playerTurnOrdinal: 1, turnSlot: 1, activeRole: ROLE_A, phase: "space_combat", segment: "space_combat" },
      },
    },
  };
  const kernel = composeProvinceKernel({ campaign, ruleset: compileRuleset(scenario.ruleset) });
  const makeLiveHost = () => {
    const host = new LocalGameHost(liveInit, { kernel: { ...kernel, intents: createMockIntentKernel() } });
    assert.deepEqual(host.bootstrap(), { ok: true });
    return host;
  };
  const host = makeLiveHost();
  const decl = host.getWireDecisionRequest(ROLE_A)!;
  assert.equal(decl.kind, "space.declareBattle");
  assert.ok(host.submitSessionDecision(ROLE_A, {
    decisionToken: decl.decisionToken,
    action: { kind: "space.declareBattle", payload: { planetId: "home", targetKind: "open_fleet" } },
  }).ok);

  // Now paused mid-battle at simultaneous space.allocateLosses with active end_of_combat revealGrants!
  const midIns = host.getWireDecisionRequest(ROLE_A)!;
  const midHeg = host.getWireDecisionRequest(ROLE_D)!;
  assert.equal(midIns.kind, "space.allocateLosses");
  assert.equal(midHeg.kind, "space.allocateLosses");
  const midSnap = host.getStateSnapshot();
  assert.ok((midSnap.revealGrants ?? []).length >= 2);
  assert.deepEqual((midSnap.board as ProvinceBoard).province.openFleetBattleFoughtPlanetIds, ["home"]);

  // Export scv3 save mid-battle and import into fresh host
  const save = host.exportScv3Save({ slotId: "mid_space", publicationId: "province_spc086_01", generation: 1 });
  const restored = makeLiveHost();
  restored.importScv3Save(save);
  assert.equal(restored.getStateHash(), host.getStateHash());
  assert.deepEqual(restored.getStateSnapshot().revealGrants, midSnap.revealGrants);
  assert.equal(restored.getWireDecisionRequest(ROLE_A)!.kind, "space.allocateLosses");
  assert.equal(restored.getWireDecisionRequest(ROLE_D)!.kind, "space.allocateLosses");

  // Complete simultaneous loss allocation on BOTH original and restored hosts
  const pick = (req: NonNullable<ReturnType<LocalGameHost["getWireDecisionRequest"]>>, unitId: string) => {
    const maxRem = Number(req.context["maxFeasibleRemoval"] ?? 0);
    return maxRem >= 2 ? [unitId] : [];
  };
  for (const h of [host, restored]) {
    const rA = h.getWireDecisionRequest(ROLE_A)!;
    const rD = h.getWireDecisionRequest(ROLE_D)!;
    const source = rA.context["lossSource"];
    assert.ok(h.submitSessionDecision(ROLE_A, {
      decisionToken: rA.decisionToken,
      action: { kind: "space.allocateLosses", payload: { source, selectedUnitIds: pick(rA, "u_a") } },
    }).ok);
    assert.ok(h.submitSessionDecision(ROLE_D, {
      decisionToken: rD.decisionToken,
      action: { kind: "space.allocateLosses", payload: { source, selectedUnitIds: pick(rD, "u_d") } },
    }).ok);
  }
  assert.equal(restored.getStateHash(), host.getStateHash());

  // Full action-log replay on a third fresh host achieves exact state hash parity
  const replayed = makeLiveHost();
  for (const rec of host.getActionLog()) {
    assert.ok(replayed.replayRecordedAction(rec).ok);
  }
  assert.equal(replayed.getStateHash(), host.getStateHash());
});
