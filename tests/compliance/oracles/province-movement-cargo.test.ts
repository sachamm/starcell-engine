import type { StarSystemDef, PossessionMode } from "../../../engine/core/campaign.js";
import { unitCanDescendFromOrbitToSurface, unitCanOccupySurface } from "../../../engine/core/unit-resolve.js";
import { applyDriftRecovery, applyIntraSystemSpaceMove } from "../../../engine/rules/province/hyperjump.js";
import { classifyOrbitalLanding, resolveOrbitalLandingBlockade } from "../../../engine/rules/province/landings.js";
import {
  loadGroundUnitsOntoCarrier, unloadGroundUnitsFromCarrier, transferCharacterInSpace,
  reorganizeOrbitUnits, buildSpaceCombatProfile,
} from "../../../engine/rules/province/space-combat.js";
import { previewOrbitalLanding } from "../../../engine/rules/queries/province-queries.js";
import { computeMilitaryHyperjumpProfile } from "../../../engine/rules/queries/tables/hyperjump.js";
import { computeEnvironStackingUsage } from "../../../engine/rules/queries/stacking.js";
import { resolveProvincePossessionDurability } from "../../../engine/rules/queries/possessions.js";
import { evaluateLandingBlockadeEligibility } from "../../../engine/rules/variants/space-and-orbital.js";
import { resolveVariants } from "../../../engine/rules/variants/resolver.js";
import { movementFrameHandler } from "../../../engine/rules/movement/movement.js";
import { listBoardingCandidates } from "../../../engine/rules/legal/boarding.js";
import { canActivatePossessionMode } from "../../../engine/rules/possessions/activation.js";
import { createWs3aTestHarness, createWs3aTestCampaign } from "../../rules/politics/test-fixture.js";
import { DECISION_FIXTURES, createSyntheticPublicCatalog } from "../../fixtures/observed/index.js";
import assert from "node:assert/strict";
import test, { after } from "node:test";
import { createOracleEvidenceCollector } from "./oracle-evidence-recorder.js";
import type { SpaceUnitState } from "../../../engine/rules/province/types.js";
import { DEFAULT_STAR_SYSTEM_RULESET_CONFIG as defaults } from "../../../engine/core/config.js";
import { compileRuleset } from "../../../engine/rules/compile.js";

const collector = createOracleEvidenceCollector("province-movement-cargo.test.ts");
after(() => { collector.flush(); });

function oracle(index: number, title: string, check: () => void) {
  const id = "T2-ORC-MOV-" + String(index).padStart(3, "0");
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

// Cases marked "model" specify cross-action constraints for which the current
// unit-level interfaces do not yet accept a ledger, partition or action payload.
const carrier = ship("a");
const specialist = ship("x", 1, { unitClass: "specialist_ambush" });
const orbitalOnly = ship("o", 2, { environCombat: 0 });
const loaded = ship("a", 3, { loadedGroundUnitIds: ["g"] });
const ground = { id: "g", role: "insurgent", status: "loaded_cargo", carrierUnitId: "a", environId: null } as const;
const surface = { id: "a", role: "insurgent", status: "on_map", environId: "e" } as const;
const systems: StarSystemDef[] = [{ id: "s", name: "S", planets: ["p", "q"].map(id => ({
  id, name: id, earlyStart: 0, lateStart: 0, defaultPdbLevel: 0, environs: [],
})) }];

for (const capacity of [1, 2]) {
  oracle(capacity, "capacity " + capacity + " including existing cargo", () => {
    const unit = ship("a", 3, { transportCapacity: capacity });
    const ids = ["g", "h"].slice(0, capacity);
    const full = loadGroundUnitsOntoCarrier(unit, ids);
    assert.ok(full.ok);
    assert.deepEqual(full.carrier.loadedGroundUnitIds, ids);
    assert.equal(loadGroundUnitsOntoCarrier(full.carrier, ["extra"]).ok, false);
    assert.equal(loadGroundUnitsOntoCarrier(unit, [...ids, "extra"]).ok, false);
  });
}

function canCarry(unit: SpaceUnitState) {
  return unitCanOccupySurface({ environCombat: unit.environCombat }) &&
    loadGroundUnitsOntoCarrier(unit, ["new"]).ok;
}
oracle(3, "surface capability required for carriers", () => {
  assert.equal(canCarry(orbitalOnly), false);
  assert.equal(canCarry(carrier), true);
});
oracle(4, "cargo counts once for stacking and adds no combat", () => {
  assert.equal(computeEnvironStackingUsage([{ ...surface, loadedGroundUnitIds: ["g"] }, ground], "e", "insurgent"), 2);
  const profile = buildSpaceCombatProfile({
    attackerUnits: [loaded, ship("g", 0, { status: "loaded_cargo" })], defenderUnits: [ship("d")],
    attackerSpaceLeadership: 0, defenderSpaceLeadership: 0,
  });
  assert.equal(profile.attackerStrength, 3);
});
oracle(5, "specialist stacking weight", () => {
  assert.equal(computeEnvironStackingUsage([surface, { ...surface, id: "x", unitClass: "specialist_ambush" }],
    "e", "insurgent"), 1);
});

oracle(6, "model: distinct load, unload and transfer ledger keys", () => {
  const visited = new Set<string>();
  function once(action: string, actor: string, target: string, valid: boolean) {
    const key = JSON.stringify([action, actor, target]);
    if (!valid || visited.has(key)) return false;
    visited.add(key);
    return true;
  }
  const load = () => once("load", "a", "g", loadGroundUnitsOntoCarrier(carrier, ["g"]).ok);
  const unload = () => once("unload", "a", "g", unloadGroundUnitsFromCarrier(loaded, ["g"]).ok);
  const transfer = (id: string) => once("transfer", "pilot", id, transferCharacterInSpace(operative, id).ok);
  assert.deepEqual([load(), unload(), load(), unload()], [true, true, false, false]);
  assert.deepEqual([transfer("a"), transfer("b"), transfer("a")], [true, true, false]);
  visited.clear();
  assert.ok(load() && transfer("a"));
});
oracle(7, "model: unloaded cargo must fit the destination", () => {
  for (const origin of ["in_orbit", "on_map"]) {
    const result = unloadGroundUnitsFromCarrier({ ...loaded, status: origin }, ["g"]);
    assert.ok(result.ok);
    assert.deepEqual(result.carrier.loadedGroundUnitIds, []);
    assert.equal(unloadGroundUnitsFromCarrier(result.carrier, ["g"]).ok, false);
    const usage = computeEnvironStackingUsage([surface, { ...surface, id: "g" }], "e", "insurgent");
    assert.deepEqual([1, 2].map(limit => usage <= limit), [false, true]);
  }
});

const operative = {
  operativeId: "pilot", role: "insurgent", currentMilitaryUnitId: "b", startOfTurnMilitaryUnitIds: ["a", "b", "x"],
  spaceLeadership: 1, groundLeadership: 1, navigation: 1, intelligence: 1, diplomacy: 1,
  eliteOfficer: false, homePlanetIds: [], royalAffiliationIds: [],
} as const;

function hosts(stack: readonly SpaceUnitState[]) {
  return stack.filter(u => u.unitClass !== "specialist_ambush" && u.status !== "loaded_cargo" && u.spaceCombat > 0);
}
oracle(8, "model: transfer destination must be an ordinary host", () => {
  const targets = hosts([specialist, carrier]).filter(u => transferCharacterInSpace(operative, u.unitId).ok);
  assert.deepEqual(targets.map(u => u.unitId), ["a"]);
});
oracle(9, "start-of-turn transfer restriction", () => {
  const result = transferCharacterInSpace(operative, "a");
  assert.ok(result.ok);
  assert.equal(result.operative.currentMilitaryUnitId, "a");
  assert.equal(transferCharacterInSpace(operative, "new").ok, false);
});

function blockade(alternateLandingBlockadeEligibility: boolean) {
  const variants = resolveVariants({ ...defaults, tier: "province",
    variantFlags: { ...defaults.variantFlags, alternateLandingBlockadeEligibility } });
  const enemy = { role: "hegemony", status: "in_orbit", orbitalStackKind: "unintercepted" } as const;
  return evaluateLandingBlockadeEligibility({
    movingRole: "insurgent", landingUnitCount: 3, orbitalUnits: [
      { ...enemy, unitId: "friendly", role: "insurgent" }, { ...enemy, unitId: "free" },
      { ...enemy, unitId: "pinned", orbitalStackKind: "intercepted" },
      { ...enemy, unitId: "x", unitClass: "specialist_ambush" },
      { ...enemy, unitId: "g", status: "loaded_cargo" },
    ],
  }, variants);
}
oracle(10, "opposing side blocks one for one", () => {
  const result = blockade(false);
  assert.equal(result.blockingRole, "hegemony");
  assert.equal(result.maxUnitsBlocked, 1);
  const order = resolveOrbitalLandingBlockade({
    planetId: "p", targetEnvironId: "e", landingUnitIds: ["a", "b", "c"],
    landingPriorityOrder: ["c", "a", "b"], opposingOrbitalBlockerCount: result.maxUnitsBlocked,
  });
  assert.ok(order.ok);
  assert.deepEqual(order.blockedUnitIds, ["b"]);
  assert.deepEqual(order.landedUnitIds, ["c", "a"]);
});
oracle(11, "standard blocker exclusions", () => {
  assert.deepEqual(blockade(false).eligibleBlockadingUnitIds, ["free"]);
});
oracle(12, "alternate blockade adds intercepted opponents only", () => {
  assert.deepEqual(blockade(true).eligibleBlockadingUnitIds, ["free", "pinned"]);
  assert.equal(blockade(true).widensMovers, false);
});
oracle(13, "alternate blockade hides specialist and excludes cargo", () => {
  assert.equal(blockade(true).publicEnemyBlockCandidateCount, 3);
  assert.equal(blockade(true).maxUnitsBlocked, 2);
});
oracle(14, "orbital-only unit cannot descend", () => {
  const result = classifyOrbitalLanding([carrier, orbitalOnly].map(u => ({
    id: u.unitId, role: u.role, status: "in_orbit", orbitalStackKind: "unintercepted",
    template: { mobile: true, environCombat: u.environCombat },
  })), "insurgent");
  assert.deepEqual(result.eligibleMovingOrbitalUnits, ["a"]);
});

const orbit = { status: "in_orbit", orbitalStackKind: "unintercepted" };
const mobile = { mobile: true, environCombat: 1 };
for (const allowed of [true, false]) {
  oracle(allowed ? 15 : 16, "model: direct descent policy " + allowed, () => {
    const { config } = compileRuleset({ ...defaults, tier: "province",
      corrections: { ...defaults.corrections, allowDirectDescentFromInterplanetary: allowed } });
    const choices = [mobile, { ...mobile, environCombat: 0 }].map(t =>
      config.corrections.allowDirectDescentFromInterplanetary && unitCanDescendFromOrbitToSurface(orbit, t));
    assert.deepEqual(choices, allowed ? [true, false] : [false, false]);
  });
}
oracle(17, "model: deployment destinations", () => {
  for (const purchaseDeploymentMode of ["tier_source_specific", "surface_only"] as const) {
    const { config } = compileRuleset({ ...defaults, tier: "province", purchaseDeploymentMode });
    const destinations = [carrier, orbitalOnly].map(u => [
      config.purchaseDeploymentMode !== "surface_only" && u.spaceCombat > 0,
      unitCanOccupySurface({ environCombat: u.environCombat }),
    ]);
    assert.deepEqual(destinations, purchaseDeploymentMode === "surface_only"
      ? [[false, true], [false, false]] : [[true, true], [true, false]]);
  }
});
oracle(18, "no second orbital move", () => {
  const first = applyIntraSystemSpaceMove(carrier, "q", systems);
  assert.ok(first.ok);
  const second = applyIntraSystemSpaceMove(first.unit, "p", systems);
  assert.ok(!second.ok);
  assert.equal(second.code, "ALREADY_MOVED");
});
oracle(19, "surviving intercepted stack remains pinned", () => {
  assert.equal(unitCanDescendFromOrbitToSurface({ ...orbit, orbitalStackKind: "intercepted" }, mobile), false);
  assert.equal(unitCanDescendFromOrbitToSurface(orbit, mobile), true);
});
oracle(20, "arrival permits one descent", () => {
  const arrival = applyIntraSystemSpaceMove(carrier, "q", systems);
  assert.ok(arrival.ok);
  assert.equal(arrival.unit.planetId, "q");
  assert.equal(unitCanDescendFromOrbitToSurface({ ...orbit, ...arrival.unit, status: arrival.unit.status! }, mobile), true);
  assert.equal(unitCanDescendFromOrbitToSurface({ ...orbit, status: "on_map" }, mobile), false);
});

for (const origin of ["orbit", "surface"] as const) {
  oracle(origin === "orbit" ? 21 : 22, "model: " + origin + " military reaction limits", () => {
    const legal = (units: number, leaders: number[], transports: string[]) =>
      units === 1 && leaders.length <= 1 && leaders.every(n => n >= 1) && !transports.length &&
      (origin === "surface" || unitCanDescendFromOrbitToSurface(orbit, mobile));
    assert.deepEqual([
      legal(1, [], []), legal(1, [1], []), legal(2, [], []), legal(1, [0], []),
      legal(1, [1, 1], []), legal(1, [], ["t"]), legal(0, [2], []),
    ], [true, true, false, false, false, false, false]);
  });
  oracle(origin === "orbit" ? 23 : 24, "model: " + origin + " leave-behind partition", () => {
    const legal = [[], [specialist], [specialist, carrier]].map(stack =>
      hosts(stack).length > 0 || origin === "surface");
    assert.deepEqual(legal, origin === "orbit" ? [false, false, true] : [true, true, true]);
  });
}

for (const damaged of [true, false]) {
  oracle(damaged ? 25 : 26, "transport arrival with damage " + damaged, () => {
    const { state, campaign, services } = createWs3aTestHarness();
    const transportId = "tr_ins_sloop", pilot = "op_ins_pilot";
    const possessions = { ...campaign.possessions, transports: campaign.possessions.transports.map(t =>
      ({ ...t, nonRepairable: true })) };
    const context = { ...services.context, campaign: { ...campaign, possessions } };
    const board = state.board!;
    const input = { ...state, board: { ...board,
      transports: { ...board.transports, [transportId]: { ...board.transports[transportId]!,
        ownerOperativeId: pilot, zone: "in_transit" as const, environId: null, damaged } },
      operatives: { ...board.operatives, [pilot]: { ...board.operatives[pilot]!,
        transportId, lane: "in_transit" as const, environId: null } },
    } };
    const landed = movementFrameHandler(input, {
      kind: "movement", frameId: "m", role: "insurgent", mode: "transport", stage: "landing",
      transportId, originEnvironId: "env_01_urban", destinationEnvironId: "env_02_urban",
      cohortIds: [pilot], passengerIds: [pilot], escortUnitIds: [], consumedMovementEntityIds: [],
    }, { ...services, context }, { kind: "child_complete", result: {
      kind: "detection", frameId: "d", status: "completed",
      payload: { survivorIds: [pilot], outcome: "U", accumulatedDamage: Number(damaged) },
    } });
    assert.equal(landed.step.kind, "complete");
    const after = landed.state.board!;
    const t = after.transports[transportId]!;
    assert.deepEqual([t.zone, t.ownerOperativeId, t.environId, after.operatives[pilot]!.transportId],
      damaged ? ["deck", null, null, null] : ["on_map", pilot, "env_02_urban", transportId]);
    assert.equal(input.board.operatives[pilot]!.transportId, transportId);
  });
}

function boarding() {
  const { observed, prompt, role } = DECISION_FIXTURES["ops.move"];
  const planet = observed.planets![0]!, area = planet.environs[0]!;
  const campaign = createWs3aTestCampaign();
  const companion = campaign.possessions.possessions[0]!;
  const catalog = { ...createSyntheticPublicCatalog(), characters: campaign.characters,
    possessions: [{ ...companion, classificationByProfile: { ...companion.classificationByProfile,
      faq: { ...companion.classificationByProfile.faq, countsAsPassenger: true } } }] };
  const operatives = ["op_ins_pilot", "guest", "otherPilot", "solo"].map((id, i) => ({
    id, role, lane: "mission_stack" as const, environId: area.id, wounds: 0, detected: false,
    actedThisTurn: false, disabledThisPhase: false, ownedPossessionIds: i < 2 ? [companion.id] : [],
    possessionCount: i < 2 ? 1 : 0, guardedById: null, transportId: ["t", null, "u", null][i] ?? null,
  }));
  const view = { ...observed, planets: [{ ...planet, environs: [{ ...area, operatives }] }] };
  return listBoardingCandidates(view, catalog, prompt, "op_ins_pilot");
}

oracle(27, "model: exact passenger partition with companion seats", () => {
  const seats = boarding().map(c => c.seats);
  assert.deepEqual(seats, [2, 2, 1]);
  // Enumerate the two optional passengers, always reserving the pilot.
  const counts = [2, 3, 4, 5].map(capacity => {
    const choices = [[], [1], [2], [1, 2]];
    return Math.max(...choices.filter(ids => ids.reduce((n, i) => n + seats[i]!, seats[0]!) <= capacity)
      .map(ids => 1 + ids.length));
  });
  assert.deepEqual(counts, [1, 2, 2, 3]);
});
function acceptsEscorts(stack: SpaceUnitState[], operatives: string[], transports: string[]) {
  return !(operatives.length || transports.length) || !computeMilitaryHyperjumpProfile(stack, false, false).allSpecialists;
}
oracle(28, "model: all-specialist escort exclusion", () => {
  assert.equal(acceptsEscorts([specialist], [], ["t"]), false);
  assert.equal(acceptsEscorts([specialist], [], []), true);
});
oracle(29, "model: ordinary host in mixed stack", () => {
  assert.equal(acceptsEscorts([specialist, carrier], ["pilot"], ["t"]), true);
  assert.deepEqual(hosts([specialist, carrier]).map(u => u.unitId), ["a"]);
});
oracle(30, "passengers cannot own another ship", () => {
  assert.deepEqual(boarding().map(c => c.id), ["op_ins_pilot", "guest", "solo"]);
});

type Host = { id: string; creationOrdinal: number };
function reassign(cause: number, prior: string, eligible: Host[]) {
  const initial = eligible.filter(u => transferCharacterInSpace(operative, u.id).ok);
  const pool = cause === 1 ? initial : eligible;
  if (pool.some(u => u.id === prior)) return prior;
  const preferred = cause === 3 && initial.length ? initial : pool;
  return [...preferred].sort((a, b) => a.creationOrdinal - b.creationOrdinal)[0]?.id ?? null;
}
const candidates = [{ id: "a", creationOrdinal: 9 }, { id: "b", creationOrdinal: 4 }, { id: "z", creationOrdinal: 2 }];
oracle(31, "model: four host precedence rules", () => {
  const causes = [1, 2, 3, 4];
  assert.deepEqual(causes.map(c => reassign(c, "a", candidates)), ["a", "a", "a", "a"]);
  assert.deepEqual(causes.map(c => reassign(c, "lost", candidates)), ["b", "z", "b", "z"]);
  assert.deepEqual(causes.map(c => reassign(c, "lost", candidates.slice(2))), [null, "z", "z", "z"]);
});
oracle(32, "model: loading removes a linked surface host", () => {
  const result = loadGroundUnitsOntoCarrier({ ...carrier, status: "on_map" }, ["z"]);
  assert.ok(result.ok);
  const remaining = candidates.filter(u => !result.carrier.loadedGroundUnitIds.includes(u.id));
  assert.equal(reassign(4, "z", remaining), "b");
  assert.equal(reassign(4, "z", []), null);
});

oracle(33, "model: no declarations and atomic drift recovery", () => {
  function recover(items: string[], entry: SpaceUnitState[]) {
    if (items.length) return null;
    const results = entry.map(unit => applyDriftRecovery(unit, "s", "p", systems, 2));
    return results.every(r => r.ok) ? results.map(r => r.unit) : null;
  }
  const entry = [carrier, specialist].map(u => ({ ...u, planetId: null, driftState: "minor_drift" as const }));
  assert.equal(recover(["item"], entry), null);
  assert.equal(recover([], [...entry, carrier]), null);
  assert.deepEqual(recover([], entry)?.map(u => [u.unitId, u.planetId, u.driftState]),
    [["a", "p", "none"], ["x", "p", "none"]]);
  assert.equal(entry[0]!.planetId, null);
});
oracle(34, "model: only executed checks spend durability", () => {
  const modes = [
    { kind: "single_use", returnToDeck: true },
    { kind: "breakdown", failOn: [1], rollCadence: "per_use", effectStillApplies: true, returnToDeck: true },
  ] as const;
  for (const executed of [true, false]) {
    const results = modes.map(mode => executed ? resolveProvincePossessionDurability({}, mode, true)
      : { zone: "owned", inoperative: false });
    assert.deepEqual(results, executed
      ? [{ zone: "deck", inoperative: false }, { zone: "owned", inoperative: true }]
      : [{ zone: "owned", inoperative: false }, { zone: "owned", inoperative: false }]);
  }
});
oracle(35, "reaction detection and passive declaration windows", () => {
  const { campaign, context, state } = createWs3aTestHarness();
  const item = campaign.possessions.possessions[0]!;
  const modes: PossessionMode[] = (["on_detection_check", "passive", "on_character_combat"] as const)
    .map(trigger => ({ id: trigger, label: trigger, trigger, durability: { kind: "permanent" }, effects: [] }));
  const ruleContext = { ...context, campaign: { ...campaign,
    possessions: { ...campaign.possessions, possessions: [{ ...item, modes }] } } };
  const board = state.board!;
  const owned = { ...state, board: { ...board,
    operatives: { ...board.operatives, op_ins_pilot: { ...board.operatives["op_ins_pilot"]!,
      lane: "mission_stack" as const, environId: "env_01_urban" } },
    possessions: { ...board.possessions,
    [item.id]: { ...board.possessions[item.id]!, zone: "owned" as const, ownerOperativeId: "op_ins_pilot" } } } };
  assert.deepEqual(modes.map(mode => canActivatePossessionMode(owned, item.id, mode.id, {
    trigger: "on_detection_check", activeTurnRole: "hegemony", currentPhase: "movement",
    evalContext: { ruleContext, actorRole: "insurgent" },
  }).ok), [true, true, false]);
});
oracle(36, "model: off-map cargo requires a free surface carrier", () => {
  assert.equal([orbitalOnly, loaded].some(canCarry), false);
  assert.equal([orbitalOnly, loaded, carrier].some(canCarry), true);
});
oracle(37, "orbit reorganization keeps cargo and ordinary attachment hosts", () => {
  const result = reorganizeOrbitUnits([{ ...loaded, isIntercepting: true }, specialist]);
  assert.deepEqual(result.map(u => [u.unitId, u.loadedGroundUnitIds, u.isIntercepting]),
    [["a", ["g"], false], ["x", [], false]]);
  assert.deepEqual(hosts(result).map(u => u.unitId), ["a"]);
});
oracle(38, "landing slot preview", () => {
  for (const [count, blocked, landed] of [[0, 0, 3], [1, 1, 2], [3, 3, 0], [5, 3, 0]] as const) {
    const result = previewOrbitalLanding({ landingUnitIds: ["a", "b", "c"], opposingOrbitalBlockerCount: count });
    assert.equal(result.kind, "exact");
    assert.deepEqual([result.value.requiredBlockedCount, result.value.guaranteedLandedCount], [blocked, landed]);
  }
});
oracle(39, "mobile and space-capable template required", () => {
  for (const [mobile, spaceCapable] of [[true, true], [true, false], [false, true], [false, false]] as const) {
    const unit = { ...carrier, mobile, spaceCapable };
    const jump = () => computeMilitaryHyperjumpProfile([unit], false, false);
    if (mobile && spaceCapable) assert.deepEqual(jump().eligibleLossUnits, [unit]);
    else assert.throws(jump, RangeError);
  }
});
