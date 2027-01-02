import type { CampaignPack, PossessionMode, ScenarioDef, StarSystemDef, UnitTemplateDef } from "../../../engine/core/campaign.js";
import type { GameAction } from "../../../engine/core/actions.js";
import type { ProvinceLandingBlockadeFrame, ReactionFrame, RebellionSpawnFrame } from "../../../engine/core/frames.js";
import { LocalGameHost } from "../../../engine/core/host.js";
import type { Role } from "../../../engine/core/ids.js";
import { checkStateInvariants } from "../../../engine/core/invariants.js";
import { createRngForTier, rollDieRouted } from "../../../engine/core/rng-adapter.js";
import { createRngV2 } from "../../../engine/core/rng-v2.js";
import type { GameState, OperativeState, StarSystemBoardState, TransportState, UnitState } from "../../../engine/core/state.js";
import { loadCampaignPackFromDir } from "../../../engine/loader/node.js";
import type { HandlerServices } from "../../../engine/rules/contracts.js";
import { unitCanDescendFromOrbitToSurface, unitCanOccupySurface } from "../../../engine/core/unit-resolve.js";
import {
  applyDriftRecovery,
  applyIntraSystemSpaceMove,
  handleProvinceDriftRecoveryFrame,
  handleProvinceInterplanetaryMoveFrame,
  handleProvinceOffmapEntryFrame,
} from "../../../engine/rules/province/hyperjump.js";
import {
  classifyOrbitalLanding,
  handleProvinceLandingBlockadeFrame,
  resolveOrbitalLandingBlockade,
} from "../../../engine/rules/province/landings.js";
import {
  loadGroundUnitsOntoCarrier, unloadGroundUnitsFromCarrier, transferCharacterInSpace,
  reorganizeOrbitUnits, buildSpaceCombatProfile,
  handleProvinceOrbitalInterceptFrame, handleProvinceSpaceCombatFrame,
} from "../../../engine/rules/province/space-combat.js";
import {
  handleProvinceTransitInterruptFrame,
  type ProvinceFlightFrame,
} from "../../../engine/rules/province/orbital-detection.js";
import { composeProvinceKernel } from "../../../engine/rules/province/kernel.js";
import { createProvinceInitialState } from "../../../engine/rules/province/session.js";
import { handleProvinceSetupStageFrame } from "../../../engine/rules/province/setup-frame.js";
import {
  expireProvinceTreasury,
  handleProvinceTurnEconomyFrame,
  pendingBatch,
} from "../../../engine/rules/province/economy.js";
import type { ProvinceBoard, ProvincePhase } from "../../../engine/rules/province/types.js";
import { previewOrbitalLanding } from "../../../engine/rules/queries/province-queries.js";
import { computeMilitaryHyperjumpProfile } from "../../../engine/rules/queries/tables/hyperjump.js";
import { computeEnvironStackingUsage } from "../../../engine/rules/queries/stacking.js";
import { resolveProvincePossessionDurability } from "../../../engine/rules/queries/possessions.js";
import { evaluateLandingBlockadeEligibility } from "../../../engine/rules/variants/space-and-orbital.js";
import { resolveVariants } from "../../../engine/rules/variants/resolver.js";
import { movementFrameHandler } from "../../../engine/rules/movement/movement.js";
import { reactionFrameHandler } from "../../../engine/rules/movement/reaction.js";
import { rebellionSpawnFrameHandler } from "../../../engine/rules/politics/rebellion-spawn.js";
import {
  listBoardingCandidates,
  resolveCauseReassignmentHost,
  resolveLoadTransportCause4Reassignment,
  resolvePostBlockadeAttachmentDisposition,
  validateAttachmentPartition,
  type PartitionAttachment,
  type PartitionUnit,
} from "../../../engine/rules/legal/boarding.js";
import { createIntentKernel } from "../../../engine/rules/legal/index.js";
import { canActivatePossessionMode } from "../../../engine/rules/possessions/activation.js";
import { detectionPossessionModifier } from "../../../engine/rules/possessions/modifiers.js";
import { MILITARY_CRT_COLUMNS } from "../../../engine/rules/tables/military-crt.js";
import { createWs3aTestHarness, createWs3aTestCampaign } from "../../rules/politics/test-fixture.js";
import { DECISION_FIXTURES, createSyntheticPublicCatalog } from "../../fixtures/observed/index.js";
import { createMockIntentKernel } from "../../fixtures/mock-kernels/index.js";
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

// ============================================================================
// Wave 2 Live Oracle Suite (T2-ORC-MOV-040..074)
// ============================================================================

const w2SandboxLoaded = loadCampaignPackFromDir("examples/minimal-sandbox");
assert.ok(w2SandboxLoaded.ok);
const w2SandboxBase = w2SandboxLoaded.value;

function w2Cells(columns: readonly string[], value: string): Record<string, string> {
  return Object.fromEntries(columns.flatMap(c => [1, 2, 3, 4, 5, 6].map(d => [`${c}:${d}`, value])));
}

function w2MakeUnit(id: string, overrides: Partial<UnitState> = {}): UnitState {
  return {
    id,
    templateId: "tpl_ins_mob",
    role: "insurgent",
    environId: null,
    planetId: "pln_1",
    orbitalStackKind: "unintercepted",
    status: "in_orbit",
    originEnvironId: null,
    movedThisSegment: false,
    reactedThisSegment: false,
    revealed: true,
    creationOrdinal: 1,
    ...overrides,
  };
}

function w2MakeOp(id: string, overrides: Partial<OperativeState> = {}): OperativeState {
  return {
    id,
    role: "insurgent",
    environId: null,
    planetId: "pln_1",
    orbitalStackKind: "unintercepted",
    lane: "military_stack",
    wounds: 0,
    detected: false,
    actedThisTurn: false,
    disabledThisPhase: false,
    movedThisSegment: false,
    guardedById: null,
    transportId: null,
    currentMilitaryUnitId: null,
    activeModifiers: [],
    ...overrides,
  };
}

function w2MakeTransport(id: string, overrides: Partial<TransportState> = {}): TransportState {
  return {
    id,
    role: "insurgent",
    zone: "in_orbit",
    environId: null,
    planetId: "pln_1",
    orbitalStackKind: "unintercepted",
    ownerOperativeId: "op_lead",
    damaged: false,
    nonRepairable: false,
    movedThisSegment: false,
    currentMilitaryUnitId: null,
    ...overrides,
  };
}

function w2MakeSyntheticCampaign(extra: {
  units?: UnitTemplateDef[];
  possessions?: CampaignPack["possessions"]["possessions"];
  transports?: CampaignPack["possessions"]["transports"];
} = {}): CampaignPack {
  const baseUnits: UnitTemplateDef[] = [
    {
      id: "tpl_ins_mob", name: "Insurgent Carrier", role: "insurgent", category: "insurgent_mobile",
      unitClass: "detachment", environCombat: 3, spaceCombat: 3, forcePointCost: 4,
      mobile: true, spaceCapable: true, canInterceptInOrbit: true, transportCapacity: 1, hiddenStrength: false, availableTiers: ["province"],
      provinceOverrides: { purchasableEnvironTypes: ["urban", "wild"], spaceCapable: true, canInterceptInOrbit: true, transportCapacity: 1 },
    },
    {
      id: "tpl_ins_cap2", name: "Heavy Carrier", role: "insurgent", category: "insurgent_mobile",
      unitClass: "detachment", environCombat: 2, spaceCombat: 3, forcePointCost: 5,
      mobile: true, spaceCapable: true, transportCapacity: 2, hiddenStrength: false, availableTiers: ["province"],
      provinceOverrides: { purchasableEnvironTypes: ["urban", "wild"], spaceCapable: true, transportCapacity: 2 },
    },
    {
      id: "tpl_ins_orb_only", name: "Orbital Cruiser", role: "insurgent", category: "space",
      unitClass: "space", environCombat: 0, spaceCombat: 4, forcePointCost: 4,
      mobile: true, spaceCapable: true, transportCapacity: 1, hiddenStrength: false, availableTiers: ["province"],
      provinceOverrides: { purchasableEnvironTypes: ["urban"], spaceCapable: true, transportCapacity: 1 },
    },
    {
      id: "tpl_ins_ground", name: "Local Militia", role: "insurgent", category: "insurgent_garrison",
      unitClass: "garrison", environCombat: 1, spaceCombat: 0, forcePointCost: 1,
      mobile: false, spaceCapable: false, hiddenStrength: false, availableTiers: ["province"],
      provinceOverrides: { purchasableEnvironTypes: ["urban", "wild"] },
    },
    {
      id: "tpl_ins_spec", name: "Ambush Raider", role: "insurgent", category: "patrol",
      unitClass: "specialist_ambush", environCombat: 1, spaceCombat: 0, forcePointCost: 3,
      mobile: true, spaceCapable: true, hiddenStrength: true, availableTiers: ["province"],
      provinceOverrides: { navigationRating: 3, spaceCapable: true },
    },
    {
      id: "tpl_heg_mob", name: "Hegemony Line", role: "hegemony", category: "line",
      unitClass: "ground", environCombat: 3, spaceCombat: 4, forcePointCost: 4,
      mobile: true, spaceCapable: true, canInterceptInOrbit: true, transportCapacity: 1, hiddenStrength: false, availableTiers: ["province"],
      provinceOverrides: { purchasableEnvironTypes: ["urban", "wild"], spaceCapable: true, canInterceptInOrbit: true, transportCapacity: 1 },
    },
    {
      id: "tpl_heg_spec", name: "Hegemony Ambush", role: "hegemony", category: "patrol",
      unitClass: "specialist_ambush", environCombat: 1, spaceCombat: 0, forcePointCost: 3,
      mobile: true, spaceCapable: true, hiddenStrength: true, availableTiers: ["province"],
      provinceOverrides: { navigationRating: 3, spaceCapable: true },
    },
    {
      id: "tpl_heg_ground", name: "Hegemony Garrison", role: "hegemony", category: "line",
      unitClass: "garrison", environCombat: 1, spaceCombat: 0, forcePointCost: 1,
      mobile: false, spaceCapable: false, hiddenStrength: false, availableTiers: ["province"],
      provinceOverrides: { purchasableEnvironTypes: ["urban", "wild"] },
    },
    ...(extra.units ?? []),
  ];
  return {
    manifest: { id: "syn_mov_w2", name: "Synthetic MOV W2", version: "0.2.0", schemaVersion: "0.2.0", supportedTiers: ["province"] } as unknown as CampaignPack["manifest"],
    factions: {
      factions: [
        { id: "insurgent", name: "Insurgent", provinceUnitPoolLimits: { tpl_ins_mob: 4, tpl_ins_cap2: 2, tpl_ins_orb_only: 2, tpl_ins_ground: 4, tpl_ins_spec: 2 } },
        { id: "hegemony", name: "Hegemony", provinceUnitPoolLimits: { tpl_heg_mob: 4, tpl_heg_spec: 2, tpl_heg_ground: 4 } },
      ],
    } as unknown as CampaignPack["factions"],
    galaxy: {
      systems: [
        {
          id: "sys_1",
          name: "System 1",
          spaceRoutes: [{ toSystemId: "sys_2", jumpDistance: 1, hazardModifier: 0 }],
          offMapEntryRoutes: [{ routeId: "route_1", externalSystemId: "ext_0", entrySystemId: "sys_1", entryJumpDistance: 1, entryHazardModifier: 0 }],
          planets: [
            {
              id: "pln_1", name: "Planet 1", earlyStart: 0, lateStart: 0, defaultPdbLevel: 1,
              environs: [
                { id: "env_a", name: "Environ A", environType: "urban", size: 4, resourceRating: 2, searchModifier: 0, adjacentEnvironIds: ["env_b"] } as never,
                { id: "env_b", name: "Environ B", environType: "wild", size: 4, resourceRating: 1, searchModifier: 0, adjacentEnvironIds: ["env_a", "env_c"] } as never,
                { id: "env_c", name: "Environ C", environType: "urban", size: 4, resourceRating: 1, searchModifier: 0, adjacentEnvironIds: ["env_b"] } as never,
              ],
            },
            {
              id: "pln_1b", name: "Planet 1B", earlyStart: 0, lateStart: 0, defaultPdbLevel: 0,
              environs: [
                { id: "env_1b", name: "Environ 1B", environType: "urban", size: 4, resourceRating: 1, searchModifier: 0 } as never,
              ],
            },
          ],
        },
        {
          id: "sys_2",
          name: "System 2",
          spaceRoutes: [{ toSystemId: "sys_1", jumpDistance: 1, hazardModifier: 0 }],
          planets: [
            {
              id: "pln_2", name: "Planet 2", earlyStart: 0, lateStart: 0, defaultPdbLevel: 0,
              environs: [
                { id: "env_2a", name: "Environ 2A", environType: "urban", size: 4, resourceRating: 1, searchModifier: 0 } as never,
              ],
            },
          ],
        },
      ],
    } as unknown as CampaignPack["galaxy"],
    units: baseUnits,
    characters: [
      { id: "op_lead", name: "Lead", role: "insurgent", combat: 2, endurance: 3, intelligence: 2, leadership: 2, spaceLeadership: 2, groundLeadership: 2, diplomacy: 1, navigation: 3, hiding: 2 } as never,
      { id: "op_lead2", name: "Lead 2", role: "insurgent", combat: 2, endurance: 3, intelligence: 2, leadership: 1, spaceLeadership: 1, groundLeadership: 1, diplomacy: 1, navigation: 2, hiding: 2 } as never,
      { id: "op_nolead", name: "Scout", role: "insurgent", combat: 1, endurance: 2, intelligence: 2, leadership: 0, spaceLeadership: 0, groundLeadership: 0, diplomacy: 1, navigation: 1, hiding: 2 } as never,
      { id: "op_pass", name: "Passenger", role: "insurgent", combat: 1, endurance: 2, intelligence: 2, leadership: 0, spaceLeadership: 0, groundLeadership: 0, diplomacy: 1, navigation: 0, hiding: 2 } as never,
      { id: "op_heg_lead", name: "Heg Lead", role: "hegemony", combat: 2, endurance: 3, intelligence: 2, leadership: 2, spaceLeadership: 2, groundLeadership: 2, diplomacy: 1, navigation: 2, hiding: 2 } as never,
      { id: "op_heg_nolead", name: "Heg Scout", role: "hegemony", combat: 1, endurance: 2, intelligence: 2, leadership: 0, spaceLeadership: 0, groundLeadership: 0, diplomacy: 1, navigation: 1, hiding: 2 } as never,
      { id: "op_heg_pass", name: "Heg Pass", role: "hegemony", combat: 1, endurance: 2, intelligence: 2, leadership: 0, spaceLeadership: 0, groundLeadership: 0, diplomacy: 1, navigation: 0, hiding: 2 } as never,
    ],
    possessions: {
      possessions: extra.possessions ?? [],
      transports: extra.transports ?? [
        { id: "trp_shuttle", name: "Shuttle", role: "insurgent", maneuver: 2, shields: 1, offense: 0, passengers: 3, ignorePilotNavCap: false } as never,
        { id: "trp_ghost", name: "Ghost Skiff", role: "insurgent", maneuver: 3, shields: 1, offense: 1, passengers: 2, nonRepairable: true, ignorePilotNavCap: false } as never,
        { id: "trp_heg_shuttle", name: "Heg Shuttle", role: "hegemony", maneuver: 2, shields: 1, offense: 0, passengers: 2, ignorePilotNavCap: false } as never,
      ],
    } as unknown as CampaignPack["possessions"],
    missions: [] as CampaignPack["missions"],
    scenarios: [] as CampaignPack["scenarios"],
  } as unknown as CampaignPack;
}

function w2MakeServices(options: {
  corrections?: Partial<typeof defaults.corrections>;
  variantFlags?: Partial<typeof defaults.variantFlags>;
  purchaseDeploymentMode?: "tier_source_specific" | "surface_only";
  tableOverrides?: typeof defaults.tableOverrides;
  allowStationaryOrbitalInterception?: boolean;
  campaignExtra?: Parameters<typeof w2MakeSyntheticCampaign>[0];
  modifiers?: HandlerServices["modifiers"];
} = {}): HandlerServices {
  const config = {
    ...defaults,
    tier: "province" as const,
    ...(options.purchaseDeploymentMode ? { purchaseDeploymentMode: options.purchaseDeploymentMode } : {}),
    ...(options.allowStationaryOrbitalInterception !== undefined
      ? { allowStationaryOrbitalInterception: options.allowStationaryOrbitalInterception } : {}),
    corrections: {
      ...defaults.corrections,
      orbitalLandingBlocking: true,
      orbitalReactionBlockingAndRaking: true,
      ...(options.corrections ?? {}),
    },
    variantFlags: {
      ...defaults.variantFlags,
      ...(options.variantFlags ?? {}),
    },
    ...(options.tableOverrides ? { tableOverrides: options.tableOverrides } : {}),
  };
  const campaign = w2MakeSyntheticCampaign(options.campaignExtra);
  return {
    context: { campaign, ruleset: compileRuleset(config) },
    profiles: {},
    modifiers: options.modifiers ?? { all: [], forHook: () => [] },
  };
}

function w2MakeState(boardOverrides: Partial<StarSystemBoardState> = {}, phase: ProvincePhase = "interplanetary_movement", activeRole: Role = "insurgent"): GameState {
  const envBase = (id: string, planetId: string) => ({
    id,
    planetId,
    hasInsurgentCamp: false,
    campUsableTurn: null,
    reactionEligible: id === "env_a",
    reactionUsed: false,
    missionPhaseFlags: {
      blockEnemySearch: false, blockCreatures: false, blockBonusDraws: false,
      extraBonusDraws: 0, usedFirstIgnoreEventTagsByGroup: {},
    },
  });
  const board: StarSystemBoardState = {
    activeTurnPhase: phase,
    province: {
      clock: {
        gameTurn: 1, strategicStage: "player_turn", playerTurnOrdinal: 1, turnSlot: activeRole === "insurgent" ? 1 : 2,
        activeRole, phase, segment: phase, interruptStack: [],
      },
      driftStacks: {},
      driftRecoveryEligibleStackIds: [],
      cargoByCarrier: {},
      sovereigns: {},
      orbits: {
        pln_1: { uninterceptedIdsByRole: { insurgent: [], hegemony: [] }, interceptionStack: null, pdbTemporarilySuppressed: false },
        pln_1b: { uninterceptedIdsByRole: { insurgent: [], hegemony: [] }, interceptionStack: null, pdbTemporarilySuppressed: false },
        pln_2: { uninterceptedIdsByRole: { insurgent: [], hegemony: [] }, interceptionStack: null, pdbTemporarilySuppressed: false },
      },
    },
    turnLimit: 10,
    planets: {
      pln_1: { id: "pln_1", controlState: "hegemony_controlled", loyalty: 0, coupMarker: false, pdbLevel: 1, pdbStatus: "up", popularSurgeEnvironId: null, environIds: ["env_a", "env_b", "env_c"] },
      pln_1b: { id: "pln_1b", controlState: "insurgent_controlled", loyalty: 0, coupMarker: false, pdbLevel: 0, pdbStatus: "down", popularSurgeEnvironId: null, environIds: ["env_1b"] },
      pln_2: { id: "pln_2", controlState: "insurgent_controlled", loyalty: 0, coupMarker: false, pdbLevel: 0, pdbStatus: "down", popularSurgeEnvironId: null, environIds: ["env_2a"] },
    },
    environs: {
      env_a: envBase("env_a", "pln_1"),
      env_b: envBase("env_b", "pln_1"),
      env_c: envBase("env_c", "pln_1"),
      env_1b: envBase("env_1b", "pln_1b"),
      env_2a: envBase("env_2a", "pln_2"),
    },
    units: {},
    operatives: {},
    possessions: {},
    transports: {},
    missionGroups: {},
    intelObjective: { insurgent: false, hegemony: false },
    startingOperativeCountByRole: { insurgent: 2, hegemony: 2 },
    queuedReinforcements: [],
    oncePerGameCreaturesUsed: [],
    itemRespondOptOutsByRole: { insurgent: [], hegemony: [] },
    outcome: null,
    allocators: { nextPromptSeq: 1, nextEventSeq: 1, nextFrameSeq: 1, nextGrantSeq: 1, nextEntitySeq: 1 },
    ...boardOverrides,
  };
  return {
    campaignId: "syn_mov_w2",
    scenarioId: "scn_mov_w2",
    revision: 1,
    turn: 1,
    phase,
    rng: createRngForTier("province", 17),
    pendingDecisions: [],
    secretBase: { locationId: null, revealed: false },
    actionLog: [],
    activeTurnRole: activeRole,
    events: [],
    board,
  };
}

function w2EconomyFixture(options: {
  policy?: "off_map_entry_turn1" | "designated_planets" | "reject";
  cargoCapacityPolicy?: "one_non_mobile_per_mobile" | "template_capacity";
  purchaseDeploymentMode?: "tier_source_specific" | "surface_only";
  allowDirectDescentFromInterplanetary?: boolean;
  insurgentFp?: number;
  hegemonyFp?: number;
  roster?: { operativeIds: string[]; transportIds: string[] };
  transports?: { id: string; ownerOperativeId: string | null; passengers: number; damaged?: boolean }[];
  medicOnMap?: boolean;
  pool?: Record<string, number>;
} = {}) {
  const sys = w2SandboxBase.galaxy.systems[0]!;
  const pln = sys.planets[0]!;
  const env = pln.environs[0]!;
  const planets = ["capital", "home"].map(id => ({
    ...pln, id, isProvincialCapital: id === "capital", isCentralGovernmentSeat: id === "capital",
    defaultPdbLevel: 0 as const, forcePointValue: 2,
    environs: [{ ...env, id: id + "_e", environType: "urban" as const, size: 4, isHqEligible: id === "capital" }],
  }));
  const ruleset = {
    ...defaults,
    tier: "province" as const,
    hqMode: "disabled" as const,
    purchaseDeploymentMode: options.purchaseDeploymentMode ?? "tier_source_specific",
    corrections: {
      ...defaults.corrections,
      cargoCapacityPolicy: options.cargoCapacityPolicy ?? "one_non_mobile_per_mobile",
      allowDirectDescentFromInterplanetary: options.allowDirectDescentFromInterplanetary ?? true,
    },
  };
  const schedule = {
    mode: "scenario_schedule" as const,
    hegemony: { turn1: options.hegemonyFp ?? 6, perTurnAfterTurn1: 4 },
    insurgent: { turn1: options.insurgentFp ?? 12, perTurnAfterTurn1: 10, allowedEntrySystemIds: ["sys_1"] },
  };
  const opDefs = [
    { ...w2SandboxBase.characters[0]!, id: "op_1", role: "insurgent" as const, navigation: 3, leadership: 2 },
    { ...w2SandboxBase.characters[0]!, id: "op_2", role: "insurgent" as const, navigation: 2, leadership: 1 },
    { ...w2SandboxBase.characters[0]!, id: "op_3", role: "insurgent" as const, navigation: 0, leadership: 0 },
    {
      ...w2SandboxBase.characters[0]!, id: "op_medic", role: "insurgent" as const, navigation: 2, leadership: 1,
      traits: [{ id: "heal", label: "Heal", boostable: false, trigger: "turn_start" as const,
        effects: [{ kind: "heal_operatives" as const, amount: "all" as const, scope: "same_stack" as const }] }],
    },
  ];
  const transportDefs = (options.transports ?? [
    { id: "trp_1", ownerOperativeId: "op_1", passengers: 2 },
    { id: "trp_2", ownerOperativeId: "op_2", passengers: 2 },
  ]).map(t => ({
    id: t.id, name: t.id, role: "insurgent" as const, maneuver: 2, passengers: t.passengers,
    ...(t.ownerOperativeId !== null ? { ownerOperativeId: t.ownerOperativeId } : {}),
  }));

  const unitTemplates: UnitTemplateDef[] = [
    {
      id: "u_cap1", name: "Carrier 1", role: "insurgent", category: "line", unitClass: "detachment",
      mobile: true, spaceCapable: true, spaceCombat: 3, environCombat: 2, forcePointCost: 4, transportCapacity: 1,
      hiddenStrength: false, availableTiers: ["province"], provinceOverrides: { purchasableEnvironTypes: ["urban"], spaceCapable: true, transportCapacity: 1 },
    },
    {
      id: "u_cap2", name: "Carrier 2", role: "insurgent", category: "line", unitClass: "detachment",
      mobile: true, spaceCapable: true, spaceCombat: 3, environCombat: 2, forcePointCost: 5, transportCapacity: 2,
      hiddenStrength: false, availableTiers: ["province"], provinceOverrides: { purchasableEnvironTypes: ["urban"], spaceCapable: true, transportCapacity: 2 },
    },
    {
      id: "u_orb0", name: "Orbital Only", role: "insurgent", category: "space", unitClass: "space",
      mobile: true, spaceCapable: true, spaceCombat: 4, environCombat: 0, forcePointCost: 4, transportCapacity: 2,
      hiddenStrength: false, availableTiers: ["province"], provinceOverrides: { purchasableEnvironTypes: ["urban"], spaceCapable: true, transportCapacity: 2 },
    },
    {
      id: "u_gnd", name: "Ground 1-0", role: "insurgent", category: "line", unitClass: "garrison",
      mobile: false, spaceCapable: false, spaceCombat: 0, environCombat: 1, forcePointCost: 1,
      hiddenStrength: false, availableTiers: ["province"], provinceOverrides: { purchasableEnvironTypes: ["urban"] },
    },
    {
      id: "u_spec", name: "Specialist", role: "insurgent", category: "patrol", unitClass: "specialist_ambush",
      mobile: true, spaceCapable: true, spaceCombat: 0, environCombat: 1, forcePointCost: 3,
      hiddenStrength: true, availableTiers: ["province"], provinceOverrides: { navigationRating: 3, spaceCapable: true },
    },
    {
      id: "u_heg_ship", name: "Heg Ship", role: "hegemony", category: "line", unitClass: "ground",
      mobile: true, spaceCapable: true, spaceCombat: 3, environCombat: 2, forcePointCost: 2,
      hiddenStrength: false, availableTiers: ["province"], provinceOverrides: { purchasableEnvironTypes: ["urban"], spaceCapable: true },
    },
  ];

  const scenario: ScenarioDef = {
    ...w2SandboxBase.scenarios[0]!,
    id: "scn_eco",
    ruleset,
    activeSystemIds: ["sys_1"],
    turnLimit: 6,
    setupMode: "early_uprising",
    startingForcePoints: { hegemony: 0, insurgent: 0 },
    provinceSetup: { recurringFpSchedule: schedule, insurgentZeroControlledStartPolicy: options.policy ?? "reject" },
    planetOverrides: {
      capital: { controlState: "hegemony_controlled" },
      home: { controlState: options.policy === "off_map_entry_turn1" ? "hegemony_controlled" : "insurgent_controlled" },
    },
    startingForces: {
      hegemony: { operativeIds: [], transportIds: [], units: [] },
      insurgent: {
        operativeIds: options.roster?.operativeIds ?? (options.medicOnMap ? ["op_medic"] : []),
        transportIds: options.roster?.transportIds ?? [],
        possessionIds: [],
        units: [],
      },
    },
    reinforcements: [],
  };

  const pool = options.pool ?? { u_cap1: 4, u_cap2: 2, u_orb0: 2, u_gnd: 4, u_spec: 3, u_heg_ship: 4 };
  const campaign: CampaignPack = {
    ...w2SandboxBase,
    scenarios: [scenario],
    characters: opDefs,
    possessions: { possessions: [], transports: transportDefs },
    galaxy: {
      ...w2SandboxBase.galaxy,
      populationHomeworlds: {},
      systems: [{
        ...sys, id: "sys_1", planets,
        offMapEntryRoutes: [{ routeId: "route_1", externalSystemId: "ext_0", entrySystemId: "sys_1", entryJumpDistance: 1 }],
      }],
    },
    units: unitTemplates,
    factions: {
      ...w2SandboxBase.factions,
      factions: w2SandboxBase.factions.factions.map(f => ({ ...f, provinceUnitPoolLimits: pool })),
    },
    missions: w2SandboxBase.missions.map(m => ({ ...m, availableTiers: ["province"] })),
  };

  let state: GameState = createProvinceInitialState({ campaign, scenarioId: scenario.id, seed: 31 });
  // Mark any requested transports as damaged right after initial creation.
  if (options.transports?.some(t => t.damaged)) {
    const b = state.board!;
    const transports = { ...b.transports };
    for (const t of options.transports) {
      if (t.damaged && transports[t.id]) {
        transports[t.id] = { ...transports[t.id]!, damaged: true };
      }
    }
    state = { ...state, board: { ...b, transports } };
  }

  const compiled = compileRuleset(ruleset);
  const services: HandlerServices = { context: { campaign, ruleset: compiled }, profiles: {}, modifiers: { all: [], forHook: () => [] } };
  const kernel = composeProvinceKernel({ campaign, ruleset: compiled });

  const board = () => state.board as ProvinceBoard;
  const setTurn = (role: Role, gameTurn: number) => {
    const b = expireProvinceTreasury(board());
    state = {
      ...state, turn: gameTurn, activeTurnRole: role, phase: "reinforcements_and_fp",
      board: {
        ...b, province: {
          ...b.province, clock: {
            ...b.province.clock, gameTurn, activeRole: role,
            playerTurnOrdinal: gameTurn * 2 - (role === "insurgent" ? 1 : 0),
            strategicStage: "reinforcements", turnSlot: role === "insurgent" ? 1 : 2, phase: "reinforcements_and_fp",
          },
        },
      },
    };
  };
  const step = (kind?: GameAction["kind"], payload: Record<string, unknown> = {}, role = board().province.clock.activeRole) => {
    const input = kind ? { kind: "action" as const, role, action: { kind, payload: { role, ...payload } } } : { kind: "enter" as const };
    const result = board().province.clock.strategicStage === "setup"
      ? handleProvinceSetupStageFrame(state, { kind: "province_setup_stage", frameId: "f_setup" }, services, input)
      : handleProvinceTurnEconomyFrame(state, { kind: "province_turn_economy", frameId: "f_econ" }, services, input);
    state = result.state;
    return result.step.kind === "await" && result.step.decision.mode === "single"
      ? result.step.decision.prompt.kind : result.step.kind;
  };

  return {
    getState: () => state,
    setState: (s: GameState) => { state = s; },
    board,
    campaign,
    services,
    kernel,
    setTurn,
    step,
    entryDest: (extra: Record<string, unknown> = {}) => ({
      kind: "off_map_entry" as const,
      entryRouteId: "route_1",
      entrySystemId: "sys_1",
      targetSystemId: "sys_1",
      targetPlanetId: "home",
      destination: { kind: "orbit" as const, planetId: "home" },
      ...extra,
    }),
  };
}

// T2-ORC-MOV-040: Live 1-cargo load, unload on either side, Environ stacking count, and wipeout on carrier death
oracle(40, "live 1-cargo load, unload on either side, Environ stacking count, and wipeout on carrier death", () => {
  const services = w2MakeServices();
  const moveFrame = { kind: "province_interplanetary_move", frameId: "f_mov_40" } as const;
  const start = w2MakeState({
    units: {
      u_car: w2MakeUnit("u_car", { status: "on_map", environId: "env_a", planetId: null, orbitalStackKind: null, creationOrdinal: 1 }),
      u_g1: w2MakeUnit("u_g1", { templateId: "tpl_ins_ground", status: "on_map", environId: "env_a", planetId: null, orbitalStackKind: null, creationOrdinal: 2 }),
      u_g2: w2MakeUnit("u_g2", { templateId: "tpl_ins_ground", status: "on_map", environId: "env_a", planetId: null, orbitalStackKind: null, creationOrdinal: 3 }),
    },
  });
  // Load 1st ground unit onto surface carrier
  const s1 = handleProvinceInterplanetaryMoveFrame(start, moveFrame, services, {
    kind: "action", role: "insurgent", action: { kind: "space.loadTransport", payload: { carrierUnitId: "u_car", groundUnitId: "u_g1" } },
  });
  assert.equal(s1.step.kind, "await");
  assert.equal(s1.state.board!.units["u_g1"]!.status, "loaded_cargo");
  assert.equal(s1.state.board!.units["u_g1"]!.carrierUnitId, "u_car");

  // 2nd cargo load onto capacity-1 carrier rejected
  const s2 = handleProvinceInterplanetaryMoveFrame(s1.state, moveFrame, services, {
    kind: "action", role: "insurgent", action: { kind: "space.loadTransport", payload: { carrierUnitId: "u_car", groundUnitId: "u_g2" } },
  });
  assert.equal(s2.step.kind, "fault");

  // Environ stacking usage counts carrier + loaded cargo (2) + remaining ground (1) = 3
  const stackingUnits = Object.values(s1.state.board!.units).map(u => ({
    ...u,
    loadedGroundUnitIds: u.id === "u_car" ? ["u_g1"] : [],
  }));
  assert.equal(computeEnvironStackingUsage(stackingUnits, "env_a", "insurgent"), 3);

  // Unload on surface via live landing frame
  const landFrame: ProvinceLandingBlockadeFrame = { kind: "province_landing_blockade", frameId: "f_land_40" };
  const surfState: GameState = {
    ...s1.state,
    phase: "surface_movement_and_landings",
    board: {
      ...s1.state.board!,
      activeTurnPhase: "surface_movement_and_landings",
      units: {
        ...s1.state.board!.units,
        u_g1: { ...s1.state.board!.units["u_g1"]!, environId: "env_a" },
      },
      province: {
        ...s1.state.board!.province!,
        clock: { ...s1.state.board!.province!.clock, phase: "surface_movement_and_landings" },
      },
    },
  };
  const l0 = handleProvinceLandingBlockadeFrame(surfState, landFrame, services, { kind: "enter" });
  const l1 = handleProvinceLandingBlockadeFrame(l0.state, (l0.step as { frame: ProvinceLandingBlockadeFrame }).frame, services, {
    kind: "action", role: "insurgent", action: { kind: "space.unloadTransport", payload: { carrierUnitId: "u_car", groundUnitId: "u_g1" } },
  });
  assert.equal(l1.step.kind, "await");
  assert.equal(l1.state.board!.units["u_g1"]!.status, "on_map");
  assert.equal(l1.state.board!.units["u_g1"]!.carrierUnitId, null);

  // Wipeout on carrier death in live space combat
  const crt = w2Cells(MILITARY_CRT_COLUMNS, "3/0");
  const combatServices = w2MakeServices({ tableOverrides: { militaryCrt: crt } });
  const spaceState = w2MakeState({
    planets: {
      pln_1: { id: "pln_1", controlState: "hegemony_controlled", loyalty: 0, coupMarker: false, pdbLevel: 0, pdbStatus: "down", popularSurgeEnvironId: null, environIds: ["env_a"] },
    },
    units: {
      u_car: w2MakeUnit("u_car", { status: "in_orbit", planetId: "pln_1", orbitalStackKind: "unintercepted", creationOrdinal: 1 }),
      u_g1: w2MakeUnit("u_g1", { templateId: "tpl_ins_ground", status: "loaded_cargo", carrierUnitId: "u_car", planetId: "pln_1", creationOrdinal: 2 }),
      u_heg: w2MakeUnit("u_heg", { role: "hegemony", templateId: "tpl_heg_mob", status: "in_orbit", planetId: "pln_1", orbitalStackKind: "unintercepted", creationOrdinal: 3 }),
    },
  }, "space_combat", "insurgent");
  let sp = handleProvinceSpaceCombatFrame(spaceState, { kind: "province_space_combat", frameId: "f_sp_40" }, combatServices, { kind: "enter" });
  while (sp.step.kind === "continue") {
    sp = handleProvinceSpaceCombatFrame(sp.state, sp.step.frame as { kind: "province_space_combat"; frameId: string }, combatServices, { kind: "enter" });
  }
  assert.equal(sp.step.kind, "await");
  assert.equal(sp.step.decision.mode, "single");
  const decl = handleProvinceSpaceCombatFrame(sp.state, sp.step.frame as { kind: "province_space_combat"; frameId: string }, combatServices, {
    kind: "action", role: "insurgent", action: { kind: "space.declareBattle", payload: { ...sp.step.decision.prompt.context } },
  });
  let afterDecl = decl;
  while (afterDecl.step.kind === "continue") {
    afterDecl = handleProvinceSpaceCombatFrame(afterDecl.state, afterDecl.step.frame as { kind: "province_space_combat"; frameId: string }, combatServices, { kind: "enter" });
  }
  // Answer any intermediate single prompts (posture, leader, determined assault) before simultaneous loss allocation
  while (afterDecl.step.kind === "await" && afterDecl.step.decision.mode === "single") {
    const p = afterDecl.step.decision.prompt;
    const payload =
      p.kind === "space.combatPosture" ? { ...p.context, usePdbAid: false } :
      p.kind === "space.nameLeader" ? { ...p.context, leaderId: null } :
      p.kind === "landing.determinedAssault" ? { ...p.context, declare: false } :
      { ...p.context };
    afterDecl = handleProvinceSpaceCombatFrame(afterDecl.state, afterDecl.step.frame as { kind: "province_space_combat"; frameId: string }, combatServices, {
      kind: "action", role: p.role, action: { kind: p.kind, payload },
    });
    while (afterDecl.step.kind === "continue") {
      afterDecl = handleProvinceSpaceCombatFrame(afterDecl.state, afterDecl.step.frame as { kind: "province_space_combat"; frameId: string }, combatServices, { kind: "enter" });
    }
  }
  assert.equal(afterDecl.step.kind, "await");
  assert.equal(afterDecl.step.decision.mode, "simultaneous");
  const lossSrc = afterDecl.step.decision.prompts[0]!.context["lossSource"];
  const done = handleProvinceSpaceCombatFrame(afterDecl.state, afterDecl.step.frame as { kind: "province_space_combat"; frameId: string }, combatServices, {
    kind: "simultaneous",
    actions: {
      insurgent: { kind: "space.allocateLosses", payload: { source: lossSrc, selectedUnitIds: ["u_car"] } },
      hegemony: { kind: "space.allocateLosses", payload: { source: lossSrc, selectedUnitIds: [] } },
    },
  });
  assert.equal(done.state.board!.units["u_car"]!.status, "eliminated");
  assert.equal(done.state.board!.units["u_g1"]!.status, "eliminated");
});

// T2-ORC-MOV-041: Live preMoveLedger non-cycling load/unload/transfer enforcement
oracle(41, "live preMoveLedger non-cycling load/unload/transfer enforcement", () => {
  const services = w2MakeServices();
  const moveFrame = { kind: "province_interplanetary_move", frameId: "f_mov_41" } as const;
  const start = w2MakeState({
    units: {
      u_a: w2MakeUnit("u_a", { status: "on_map", environId: "env_a", planetId: null, orbitalStackKind: null, creationOrdinal: 1 }),
      u_b: w2MakeUnit("u_b", { status: "on_map", environId: "env_a", planetId: null, orbitalStackKind: null, creationOrdinal: 2 }),
      u_g: w2MakeUnit("u_g", { templateId: "tpl_ins_ground", status: "on_map", environId: "env_a", planetId: null, orbitalStackKind: null, creationOrdinal: 3 }),
    },
    operatives: {
      op_lead: w2MakeOp("op_lead", { environId: "env_a", planetId: null, orbitalStackKind: null, currentMilitaryUnitId: "u_a", lane: "military_stack" }),
    },
    startOfTurnMilitaryUnitIdsByActor: { op_lead: ["u_a", "u_b"] },
  });

  // Load (u_a, u_g) succeeds and records in preMoveLedger.loadedPairKeys
  const loadAct = { kind: "action" as const, role: "insurgent" as const, action: { kind: "space.loadTransport" as const, payload: { carrierUnitId: "u_a", groundUnitId: "u_g" } } };
  const s1 = handleProvinceInterplanetaryMoveFrame(start, moveFrame, services, loadAct);
  assert.equal(s1.step.kind, "await");
  assert.deepEqual(s1.state.board!.province!.preMoveLedger?.["loadedPairKeys"], ["u_a:u_g"]);
  // Repeating the same load pair is rejected
  assert.equal(handleProvinceInterplanetaryMoveFrame(s1.state, moveFrame, services, loadAct).step.kind, "fault");

  // Transfer op_lead to u_b succeeds, then to mission_stack succeeds, then revisiting u_b is rejected
  const toB = { kind: "action" as const, role: "insurgent" as const, action: { kind: "space.transferCharacters" as const, payload: { operativeId: "op_lead", destination: { kind: "military_unit", unitId: "u_b" } } } };
  const toMission = { kind: "action" as const, role: "insurgent" as const, action: { kind: "space.transferCharacters" as const, payload: { operativeId: "op_lead", destination: { kind: "mission_stack" } } } };
  const s2 = handleProvinceInterplanetaryMoveFrame(s1.state, moveFrame, services, toB);
  assert.equal(s2.step.kind, "await");
  assert.equal(s2.state.board!.operatives["op_lead"]!.currentMilitaryUnitId, "u_b");
  const s3 = handleProvinceInterplanetaryMoveFrame(s2.state, moveFrame, services, toMission);
  assert.equal(s3.step.kind, "await");
  assert.equal(s3.state.board!.operatives["op_lead"]!.currentMilitaryUnitId, null);
  assert.equal(handleProvinceInterplanetaryMoveFrame(s3.state, moveFrame, services, toB).step.kind, "fault");
  assert.equal(handleProvinceInterplanetaryMoveFrame(s3.state, moveFrame, services, toMission).step.kind, "fault");
});

// T2-ORC-MOV-042: Live off-map cargoAssignments with capacity=2 carrier and orbital-only carrier rejection
oracle(42, "live off-map cargoAssignments with capacity=2 carrier and orbital-only carrier rejection", () => {
  const f = w2EconomyFixture({ cargoCapacityPolicy: "template_capacity", insurgentFp: 12 });
  f.setTurn("insurgent", 1);
  assert.equal(f.step(), "province.purchaseUnits");

  // Purchase capacity=2 surface-capable carrier + 2 ground units
  assert.equal(f.step("province.purchaseUnits", {
    source: "off_map_fp",
    purchases: [
      { unitTemplateId: "u_cap2", count: 1, environType: "urban" },
      { unitTemplateId: "u_gnd", count: 2, environType: "urban" },
    ],
  }), "province.deployReinforcements");
  const batch = pendingBatch(f.board())!;
  assert.equal(batch.unitIds.length, 3);
  const [carrierId, g1, g2] = batch.unitIds;
  assert.equal(f.step("province.deployReinforcements", {
    deploymentKind: "staged_purchase",
    placements: [{
      unitIds: batch.unitIds,
      destination: f.entryDest({
        cargoAssignments: [
          { carrierUnitId: carrierId, groundUnitId: g1 },
          { carrierUnitId: carrierId, groundUnitId: g2 },
        ],
      }),
    }],
  }), "province.purchaseUnits");
  assert.equal(f.board().province.committedEntryOrders?.length, 1);
  assert.equal(f.board().province.committedEntryOrders![0]!.cargoAssignments?.length, 2);

  // Orbital-only carrier (environCombat === 0) + ground 1-0 rejected at purchase feasibility
  const fOrb = w2EconomyFixture({ cargoCapacityPolicy: "template_capacity", insurgentFp: 12 });
  fOrb.setTurn("insurgent", 1);
  assert.equal(fOrb.step(), "province.purchaseUnits");
  assert.equal(fOrb.step("province.purchaseUnits", {
    source: "off_map_fp",
    purchases: [
      { unitTemplateId: "u_orb0", count: 1, environType: "urban" },
      { unitTemplateId: "u_gnd", count: 1, environType: "urban" },
    ],
  }), "fault");
});

// T2-ORC-MOV-043: Live unpaired 1-0 off-map purchase rejection
oracle(43, "live unpaired 1-0 off-map purchase rejection", () => {
  const f = w2EconomyFixture({ insurgentFp: 12 });
  f.setTurn("insurgent", 1);
  assert.equal(f.step(), "province.purchaseUnits");
  // Lone 1-0 ground unit off-map purchase rejected
  assert.equal(f.step("province.purchaseUnits", {
    source: "off_map_fp",
    purchases: [{ unitTemplateId: "u_gnd", count: 1, environType: "urban" }],
  }), "fault");
  // 2 ground units with only 1 capacity-1 carrier rejected
  assert.equal(f.step("province.purchaseUnits", {
    source: "off_map_fp",
    purchases: [
      { unitTemplateId: "u_cap1", count: 1, environType: "urban" },
      { unitTemplateId: "u_gnd", count: 2, environType: "urban" },
    ],
  }), "fault");
});

// T2-ORC-MOV-044: Live on_detection_check single_use/per_use items consume on executed leg and 0 on skipped/declined
oracle(44, "live on_detection_check single_use/per_use items consume on executed leg and 0 on skipped/declined", () => {
  const charterMode: PossessionMode = {
    id: "charter_evade", label: "Charter Evade", trigger: "on_detection_check",
    durability: { kind: "single_use", returnToDeck: true },
    effects: [{ kind: "modify_pdb_level", delta: -1, owner: "opponent", effectiveOnly: true }],
  };
  const beaconMode: PossessionMode = {
    id: "beacon_spoof", label: "Beacon Spoof", trigger: "on_detection_check",
    durability: { kind: "breakdown", failOn: [1, 2, 3, 4, 5, 6], rollCadence: "per_use", effectStillApplies: true, returnToDeck: true },
    effects: [{ kind: "modify_pdb_level", delta: -1, owner: "opponent", effectiveOnly: true }],
  };
  const makeFixture = (pdbDown: boolean) => {
    const services = w2MakeServices({
      corrections: { detectionDeclineMode: "optional_decline_clears_on_departure" },
      tableOverrides: { detection: w2Cells(["0", "1", "2", "3", "4", "5-6", "7-8", "9+"], "U") },
      modifiers: { all: [detectionPossessionModifier], forHook: () => [detectionPossessionModifier] },
      campaignExtra: {
        possessions: [
          { id: "pos_charter", name: "Charter", classificationByProfile: { faq: {}, as_printed: {} }, modes: [charterMode] } as never,
          { id: "pos_beacon", name: "Beacon", classificationByProfile: { faq: {}, as_printed: {} }, modes: [beaconMode] } as never,
        ],
      },
    });
    const baseState = w2MakeState({
      planets: {
        pln_1: { id: "pln_1", controlState: "hegemony_controlled", loyalty: 0, coupMarker: false, pdbLevel: 2, pdbStatus: pdbDown ? "down" : "up", popularSurgeEnvironId: null, environIds: ["env_a"] },
      },
      units: pdbDown ? {} : {
        u_heg: w2MakeUnit("u_heg", { role: "hegemony", templateId: "tpl_heg_mob", status: "in_orbit", planetId: "pln_1" }),
      },
      operatives: {
        op_lead: w2MakeOp("op_lead", { lane: "in_transit", transportId: "trp_shuttle", detected: true }),
      },
      transports: {
        trp_shuttle: w2MakeTransport("trp_shuttle", { zone: "in_transit", ownerOperativeId: "op_lead" }),
      },
      possessions: {
        pos_charter: { id: "pos_charter", zone: "owned", ownerOperativeId: "op_lead", confiscatedByRole: null, declaredInContext: null, usedThisPhaseCount: {} },
        pos_beacon: { id: "pos_beacon", zone: "owned", ownerOperativeId: "op_lead", confiscatedByRole: null, declaredInContext: null, usedThisPhaseCount: {} },
      },
    }, "character_movement", "insurgent");
    const flight: ProvinceFlightFrame = {
      kind: "province_transit_interrupt", frameId: "f_det_44", planetId: "pln_1", role: "insurgent",
      pilotId: "op_lead", transportId: "trp_shuttle", leg: "departure", survivorIds: ["op_lead"],
      declaredItemIds: ["pos_charter", "pos_beacon"], accumulatedDamage: 0, frozenEscortedPrisonerIds: [],
    };
    return { services, state: baseState, flight };
  };

  // 1) Skipped detection (PDB down, 0 enemy orbital strength): 0 uses consumed
  const skipped = makeFixture(true);
  const resSkip = handleProvinceTransitInterruptFrame(skipped.state, skipped.flight, skipped.services, { kind: "enter" });
  assert.equal(resSkip.step.kind, "complete");
  assert.equal(resSkip.state.board!.possessions["pos_charter"]!.zone, "owned");
  assert.deepEqual(resSkip.state.board!.possessions["pos_beacon"]!.usedThisPhaseCount, {});

  // 2) Declined optional detection: 0 uses consumed
  const declined = makeFixture(false);
  const askDecline = handleProvinceTransitInterruptFrame(declined.state, declined.flight, declined.services, { kind: "enter" });
  assert.equal(askDecline.step.kind, "await");
  const resDecline = handleProvinceTransitInterruptFrame(askDecline.state, askDecline.step.frame as ProvinceFlightFrame, declined.services, {
    kind: "action", role: "hegemony", action: { kind: "base.detect", payload: { attempt: false } },
  });
  assert.equal(resDecline.step.kind, "complete");
  assert.equal(resDecline.state.board!.possessions["pos_charter"]!.zone, "owned");
  assert.deepEqual(resDecline.state.board!.possessions["pos_beacon"]!.usedThisPhaseCount, {});

  // 3) Executed detection: single_use returns to deck, per_use records use and breaks down
  const resExec = handleProvinceTransitInterruptFrame(askDecline.state, askDecline.step.frame as ProvinceFlightFrame, declined.services, {
    kind: "action", role: "hegemony", action: { kind: "base.detect", payload: { attempt: true } },
  });
  assert.equal(resExec.step.kind, "complete");
  assert.equal(resExec.state.board!.possessions["pos_charter"]!.zone, "deck");
  assert.equal(resExec.state.board!.possessions["pos_beacon"]!.usedThisPhaseCount["beacon_spoof"], 1);
  assert.equal(Reflect.get(resExec.state.board!.possessions["pos_beacon"]!, "inoperative"), true);
});

// T2-ORC-MOV-045: Live space.recoverDrift rejects declaredItemIds
oracle(45, "live space.recoverDrift rejects declaredItemIds", () => {
  const services = w2MakeServices();
  const driftFrame = { kind: "province_drift_recovery", frameId: "f_drift_45" } as const;
  const state = w2MakeState({
    units: {
      u_1: w2MakeUnit("u_1", { status: "in_drift", planetId: null, driftSystemId: "sys_1", creationOrdinal: 1 }),
    },
    operatives: {
      op_lead: w2MakeOp("op_lead", { planetId: null, driftSystemId: "sys_1", currentMilitaryUnitId: "u_1", lane: "military_stack" }),
    },
    possessions: {
      pos_item: { id: "pos_item", zone: "owned", ownerOperativeId: "op_lead", confiscatedByRole: null, declaredInContext: null, usedThisPhaseCount: {} },
    },
    province: {
      clock: { gameTurn: 2, strategicStage: "player_turn", playerTurnOrdinal: 3, turnSlot: 1, activeRole: "insurgent", phase: "interplanetary_movement", segment: "interplanetary_movement", interruptStack: [] },
      driftStacks: {
        drift_1: { severity: "minor", originSystemId: "sys_2", driftSystemId: "sys_1", enteredPlayerTurnOrdinal: 1, memberUnitIds: ["u_1"], operativeIds: ["op_lead"], transportIds: [] },
      },
      driftRecoveryEligibleStackIds: ["drift_1"],
      cargoByCarrier: {},
      sovereigns: {},
    },
  });
  // Reject non-empty declaredItemIds
  const bad = handleProvinceDriftRecoveryFrame(state, driftFrame, services, {
    kind: "action", role: "insurgent",
    action: {
      kind: "space.recoverDrift",
      payload: { mover: { kind: "military_stack", unitIds: ["u_1"], declaredItemIds: ["pos_item"] }, targetSystemId: "sys_1", destination: { kind: "orbit", planetId: "pln_1" } },
    },
  });
  assert.equal(bad.step.kind, "fault");

  // Accept without declaredItemIds
  const good = handleProvinceDriftRecoveryFrame(state, driftFrame, services, {
    kind: "action", role: "insurgent",
    action: {
      kind: "space.recoverDrift",
      payload: { mover: { kind: "military_stack", unitIds: ["u_1"] }, targetSystemId: "sys_1", destination: { kind: "orbit", planetId: "pln_1" } },
    },
  });
  assert.equal(good.step.kind, "complete");
  assert.equal(good.state.board!.units["u_1"]!.status, "in_orbit");
});

// T2-ORC-MOV-046: Live surface-origin and orbital reaction.move declared-item acceptance, decline, and save/restore
oracle(46, "live surface-origin and orbital reaction.move declared-item acceptance, decline, and save/restore", () => {
  const mode: PossessionMode = {
    id: "react_evade", label: "React Evade", trigger: "on_detection_check",
    durability: { kind: "single_use", returnToDeck: true },
    effects: [{ kind: "modify_pdb_level", delta: -1, owner: "opponent", effectiveOnly: true }],
  };
  const services = w2MakeServices({
    corrections: { detectionDeclineMode: "optional_decline_clears_on_departure" },
    tableOverrides: { detection: w2Cells(["0", "1", "2", "3", "4", "5-6", "7-8", "9+"], "U") },
    modifiers: { all: [detectionPossessionModifier], forHook: () => [detectionPossessionModifier] },
    campaignExtra: {
      possessions: [{ id: "pos_evade", name: "Evade Kit", classificationByProfile: { faq: {}, as_printed: {} }, modes: [mode] } as never],
    },
  });

  // 1) Surface-origin reaction.move with declaredItemIds pushes detection child carrying declaredItemIds
  const surfState = w2MakeState({
    activeTurnPhase: "enemy_reaction",
    planets: {
      pln_1: { id: "pln_1", controlState: "insurgent_controlled", loyalty: 0, coupMarker: false, pdbLevel: 1, pdbStatus: "up", popularSurgeEnvironId: null, environIds: ["env_a", "env_b"] },
    },
    units: {
      u_ins: w2MakeUnit("u_ins", { status: "on_map", environId: "env_a", planetId: null, orbitalStackKind: null }),
    },
    operatives: {
      op_heg_lead: w2MakeOp("op_heg_lead", { role: "hegemony", environId: "env_b", planetId: null, orbitalStackKind: null, transportId: "trp_heg_shuttle", lane: "mission_stack" }),
    },
    transports: {
      trp_heg_shuttle: w2MakeTransport("trp_heg_shuttle", { role: "hegemony", zone: "on_map", environId: "env_b", planetId: null, orbitalStackKind: null, ownerOperativeId: "op_heg_lead" }),
    },
    possessions: {
      pos_evade: { id: "pos_evade", zone: "owned", ownerOperativeId: "op_heg_lead", confiscatedByRole: null, declaredInContext: null, usedThisPhaseCount: {} },
    },
  }, "enemy_reaction", "insurgent");
  const reactFrame: ReactionFrame = {
    kind: "reaction", frameId: "f_react_46", reactingRole: "hegemony",
    eligibleDestinationIds: ["env_a"], consumedDestinationIds: [], currentDestinationId: null, usedMoverIds: [], reactionAllowed: false,
  };
  const s0 = reactionFrameHandler(surfState, reactFrame, services, { kind: "enter" });
  const s1 = reactionFrameHandler(s0.state, (s0.step as { frame: ReactionFrame }).frame, services, {
    kind: "action", role: "hegemony",
    action: { kind: "reaction.move", payload: { destinationEnvironId: "env_a", operativeId: "op_heg_lead", transportId: "trp_heg_shuttle", declaredItemIds: ["pos_evade"] } },
  });
  assert.equal(s1.step.kind, "push");
  assert.equal(s1.step.child.kind, "detection");
  assert.deepEqual((s1.step.child as { declaredItemIds?: readonly string[] }).declaredItemIds, ["pos_evade"]);

  // 2) Orbit-origin reaction.move with declaredItemIds -> save/restore -> decline (0 uses) vs accept (consumes)
  const orbState = w2MakeState({
    activeTurnPhase: "enemy_reaction",
    planets: {
      pln_1: { id: "pln_1", controlState: "insurgent_controlled", loyalty: 0, coupMarker: false, pdbLevel: 2, pdbStatus: "up", popularSurgeEnvironId: null, environIds: ["env_a"] },
    },
    units: {
      u_ins: w2MakeUnit("u_ins", { status: "on_map", environId: "env_a", planetId: null, orbitalStackKind: null }),
    },
    operatives: {
      op_heg_lead: w2MakeOp("op_heg_lead", { role: "hegemony", planetId: "pln_1", transportId: "trp_heg_shuttle", lane: "mission_stack" }),
    },
    transports: {
      trp_heg_shuttle: w2MakeTransport("trp_heg_shuttle", { role: "hegemony", zone: "in_orbit", planetId: "pln_1", ownerOperativeId: "op_heg_lead" }),
    },
    possessions: {
      pos_evade: { id: "pos_evade", zone: "owned", ownerOperativeId: "op_heg_lead", confiscatedByRole: null, declaredInContext: null, usedThisPhaseCount: {} },
    },
  }, "enemy_reaction", "insurgent");
  const o0 = reactionFrameHandler(orbState, reactFrame, services, { kind: "enter" });
  const o1 = reactionFrameHandler(o0.state, (o0.step as { frame: ReactionFrame }).frame, services, {
    kind: "action", role: "hegemony",
    action: { kind: "reaction.move", payload: { destinationEnvironId: "env_a", operativeId: "op_heg_lead", transportId: "trp_heg_shuttle", declaredItemIds: ["pos_evade"] } },
  });
  assert.equal(o1.step.kind, "push");
  assert.equal(o1.step.child.kind, "province_transit_interrupt");
  // Save/restore round-trip of suspended transit child
  const restoredState = JSON.parse(JSON.stringify(o1.state)) as GameState;
  const restoredChild = JSON.parse(JSON.stringify(o1.step.child)) as ProvinceFlightFrame;
  assert.deepEqual(restoredChild.declaredItemIds, ["pos_evade"]);
  const askDet = handleProvinceTransitInterruptFrame(restoredState, restoredChild, services, { kind: "enter" });
  assert.equal(askDet.step.kind, "await");
  // Decline -> 0 uses consumed
  const declined = handleProvinceTransitInterruptFrame(askDet.state, askDet.step.frame as ProvinceFlightFrame, services, {
    kind: "action", role: "insurgent", action: { kind: "base.detect", payload: { attempt: false } },
  });
  assert.equal(declined.state.board!.possessions["pos_evade"]!.zone, "owned");
  // Accept -> single_use consumed to deck
  const accepted = handleProvinceTransitInterruptFrame(askDet.state, askDet.step.frame as ProvinceFlightFrame, services, {
    kind: "action", role: "insurgent", action: { kind: "base.detect", payload: { attempt: true } },
  });
  assert.equal(accepted.state.board!.possessions["pos_evade"]!.zone, "deck");
});

// T2-ORC-MOV-047: Live PendingPurchaseBatch.committedEntryOrders survives active_healing and save/import
oracle(47, "live PendingPurchaseBatch.committedEntryOrders survives active_healing and save/import", () => {
  const f = w2EconomyFixture({ medicOnMap: true, insurgentFp: 10 });
  assert.equal(f.step(), "complete");
  // Wound the medic so active_healing pauses for a live turn.heal decision
  const initBoard = f.board();
  const initialWithWound: GameState = {
    ...f.getState(),
    frameStack: [],
    board: {
      ...initBoard,
      operatives: {
        ...initBoard.operatives,
        op_medic: { ...initBoard.operatives["op_medic"]!, wounds: 1, environId: "home_e" },
      },
    },
  };
  const liveKernel = { ...f.kernel, intents: createMockIntentKernel() };
  const host = new LocalGameHost(initialWithWound, { kernel: liveKernel });
  assert.deepEqual(host.bootstrap(), { ok: true });

  const submit = (h: LocalGameHost, role: Role, payload: Record<string, unknown>) => {
    const req = h.getWireDecisionRequest(role)!;
    assert.ok(req, `expected prompt for ${role}`);
    const res = h.submitSessionDecision(role, { decisionToken: req.decisionToken, action: { kind: req.kind, payload } });
    assert.ok(res.ok, `${req.kind}: ${JSON.stringify(res)}`);
    return req.kind;
  };

  assert.equal(submit(host, "insurgent", {
    role: "insurgent", source: "off_map_fp",
    purchases: [{ unitTemplateId: "u_cap1", count: 1, environType: "urban" }],
  }), "province.purchaseUnits");
  const stagedIds = pendingBatch(host.getStateSnapshot().board as ProvinceBoard)!.unitIds;
  const handles = host.getObservedStateV2("insurgent").setupPool!.map(u => u.id);
  assert.equal(handles.length, 1);
  assert.match(handles[0]!, /^vh_u_/);
  assert.ok(!stagedIds.includes(handles[0]!));
  assert.deepEqual(host.getObservedStateV2("hegemony").setupPool, []);
  const deployment = (unitIds: readonly string[]) => ({
    role: "insurgent", deploymentKind: "staged_purchase",
    placements: [{ unitIds, destination: f.entryDest() }],
  });
  const request = host.getWireDecisionRequest("insurgent")!;
  assert.equal(host.submitSessionDecision("insurgent", {
    decisionToken: request.decisionToken, action: { kind: request.kind, payload: deployment(stagedIds) },
  }).ok, false);
  assert.equal(submit(host, "insurgent", deployment(handles)), "province.deployReinforcements");
  assert.equal(submit(host, "insurgent", { role: "insurgent", pass: true }), "province.purchaseUnits");
  assert.equal(submit(host, "insurgent", { role: "insurgent", pass: true }), "province.upgradePdb");

  // Now paused at active_healing with committedEntryOrders intact!
  assert.equal(host.getStateSnapshot().phase, "active_healing");
  assert.equal((host.getStateSnapshot().board as ProvinceBoard).province.committedEntryOrders?.length, 1);

  // Save/import into fresh host and verify exact hash & committedEntryOrders survival
  const save = host.exportScv3Save({ slotId: "mov47", publicationId: "province_mov47_pub_01", generation: 1 });
  const restored = new LocalGameHost(initialWithWound, { kernel: liveKernel });
  assert.deepEqual(restored.bootstrap(), { ok: true });
  restored.importScv3Save(save);
  assert.equal(restored.getStateHash(), host.getStateHash());
  assert.deepEqual(
    (restored.getStateSnapshot().board as ProvinceBoard).province.committedEntryOrders,
    (host.getStateSnapshot().board as ProvinceBoard).province.committedEntryOrders,
  );

  // Heal medic -> advances into interplanetary_movement and executes off-map entry
  assert.equal(submit(restored, "insurgent", { medicOperativeId: "op_medic" }), "turn.heal");
  const afterBoard = restored.getStateSnapshot().board as ProvinceBoard;
  assert.equal(afterBoard.units[stagedIds[0]!]!.status, "in_orbit");
  assert.deepEqual(afterBoard.province.committedEntryOrders, []);
});

// T2-ORC-MOV-048: Live zero-controlled-start pendingOffMapEntryByRole survives active_healing and save/import
oracle(48, "live zero-controlled-start pendingOffMapEntryByRole survives active_healing and save/import", () => {
  const f = w2EconomyFixture({
    policy: "off_map_entry_turn1",
    insurgentFp: 0,
    roster: { operativeIds: ["op_1", "op_medic"], transportIds: ["trp_1"] },
    transports: [{ id: "trp_1", ownerOperativeId: "op_1", passengers: 2 }],
  });
  const initBoard = f.board();
  // Wound op_1 so active_healing pauses before Turn 1 entry
  const initial: GameState = {
    ...f.getState(),
    board: {
      ...initBoard,
      operatives: {
        ...initBoard.operatives,
        op_1: { ...initBoard.operatives["op_1"]!, wounds: 1 },
      },
    },
  };
  const liveKernel = { ...f.kernel, intents: createMockIntentKernel() };
  const host = new LocalGameHost(initial, { kernel: liveKernel });
  assert.deepEqual(host.bootstrap(), { ok: true });

  const submit = (h: LocalGameHost, payload: Record<string, unknown>) => {
    const req = h.getWireDecisionRequest("insurgent")!;
    assert.ok(req);
    const res = h.submitSessionDecision("insurgent", { decisionToken: req.decisionToken, action: { kind: req.kind, payload } });
    assert.ok(res.ok, `${req.kind}: ${JSON.stringify(res)}`);
    return req.kind;
  };

  assert.equal(submit(host, { role: "insurgent", pass: true }), "province.purchaseUnits");
  assert.equal(submit(host, {
    role: "insurgent",
    deploymentKind: "personal_off_map_manifest",
    placements: [],
    personalEntryOrders: [{ transportId: "trp_1", pilotId: "op_1", passengerIds: ["op_medic"] }],
  }), "province.deployReinforcements");
  assert.equal(submit(host, { role: "insurgent", pass: true }), "province.upgradePdb");

  // Verify pendingOffMapEntryByRole survives through save/import
  const beforeSave = host.getStateSnapshot().board as ProvinceBoard;
  assert.equal(beforeSave.province.pendingOffMapEntryByRole?.insurgent?.committedPersonalEntryOrders?.length, 1);

  const save = host.exportScv3Save({ slotId: "mov48", publicationId: "province_mov48_pub_01", generation: 1 });
  const restored = new LocalGameHost(initial, { kernel: liveKernel });
  assert.deepEqual(restored.bootstrap(), { ok: true });
  restored.importScv3Save(save);
  assert.equal(restored.getStateHash(), host.getStateHash());
  assert.deepEqual(
    (restored.getStateSnapshot().board as ProvinceBoard).province.pendingOffMapEntryByRole,
    beforeSave.province.pendingOffMapEntryByRole,
  );
});

// T2-ORC-MOV-049: Live CommittedOffMapEntryOrder.escortOperativeIds chooses between two stacks across drift/casualties
oracle(49, "live CommittedOffMapEntryOrder.escortOperativeIds chooses between two stacks across drift/casualties", () => {
  const f = w2EconomyFixture({
    policy: "off_map_entry_turn1",
    insurgentFp: 12,
    roster: { operativeIds: ["op_1"], transportIds: [] },
    transports: [],
  });
  assert.equal(f.step(), "complete");
  assert.equal(f.step("province.purchaseUnits", {
    source: "off_map_fp",
    purchases: [{ unitTemplateId: "u_cap1", count: 2, environType: "urban" }],
  }), "province.deployReinforcements");
  const [u1, u2] = pendingBatch(f.board())!.unitIds as [string, string];
  // Commit 2 military stacks, assigning op_1 specifically to stack 2 (u2)
  assert.equal(f.step("province.deployReinforcements", {
    deploymentKind: "staged_purchase",
    placements: [
      { unitIds: [u1], destination: f.entryDest() },
      { unitIds: [u2], destination: f.entryDest({ escortOperativeIds: ["op_1"] }) },
    ],
  }), "province.purchaseUnits");
  const orders = f.board().province.committedEntryOrders!;
  assert.equal(orders.length, 2);
  assert.deepEqual(orders[0]!.escortOperativeIds ?? [], []);
  assert.deepEqual(orders[1]!.escortOperativeIds, ["op_1"]);

  // Execute stack 2 off-map entry with high distance causing drift; op_1 follows stack 2 into drift while u1 is unaffected
  const entryFrame = { kind: "province_offmap_entry", frameId: "f_off_49" } as const;
  let driftRng = createRngForTier("province", 1);
  for (let seed = 2; rollDieRouted(driftRng, 6, { legacyStream: "dice", v3Domain: "movement" }).value !== 3; seed++) {
    driftRng = createRngForTier("province", seed);
  }
  const sysWithLongRoute = f.campaign.galaxy.systems.map(s => ({
    ...s,
    offMapEntryRoutes: [{ routeId: "route_1", externalSystemId: "ext_0", entrySystemId: "sys_1", entryJumpDistance: 5 }],
  }));
  const driftServices: HandlerServices = {
    ...f.services,
    context: { ...f.services.context, campaign: { ...f.campaign, galaxy: { ...f.campaign.galaxy, systems: sysWithLongRoute } } },
  };
  const b = f.board();
  const entryState: GameState = {
    ...f.getState(),
    rng: driftRng,
    phase: "interplanetary_movement",
    board: {
      ...b,
      province: {
        ...b.province,
        clock: { ...b.province.clock, phase: "interplanetary_movement" },
        economy: { ...b.province.economy, pendingPurchases: [{ id: "b_2", role: "insurgent", source: "off_map_fp", unitIds: [u2], committedEntryOrders: [orders[1]!] }] },
      },
    },
  };
  const res = handleProvinceOffmapEntryFrame(entryState, entryFrame, driftServices, { kind: "enter" });
  const afterBoard = res.state.board as ProvinceBoard;
  assert.equal(afterBoard.units[u2]!.status, "in_drift");
  assert.equal(afterBoard.units[u1]!.status, "off_map_reserve");
  assert.equal(afterBoard.operatives["op_1"]!.currentMilitaryUnitId, u2);
  assert.equal(afterBoard.operatives["op_1"]!.driftSystemId, "sys_1");
});

// T2-ORC-MOV-050: Live ops.prisoners rejects duplicate prisoner assignments
oracle(50, "live ops.prisoners rejects duplicate prisoner assignments", () => {
  const f = w2EconomyFixture();
  const b = f.board();
  const state: GameState = {
    ...f.getState(),
    phase: "character_movement",
    activeTurnRole: "insurgent",
    frameStack: [],
    board: {
      ...b,
      activeTurnPhase: "character_movement",
      units: {
        u_1: w2MakeUnit("u_1", { templateId: "u_cap1", planetId: "home", status: "in_orbit" }),
        u_2: w2MakeUnit("u_2", { templateId: "u_cap1", planetId: "home", status: "in_orbit" }),
      },
      operatives: {
        op_p: w2MakeOp("op_p", { role: "hegemony", lane: "prisoner", planetId: "home", guardedById: "u_1" }),
      },
      province: {
        ...b.province,
        clock: { ...b.province.clock, phase: "character_movement", activeRole: "insurgent", strategicStage: "player_turn" },
      },
    },
  };
  // Prompt ops.prisoners
  const offered = f.kernel.phaseDriver.advance(state, f.kernel);
  assert.equal(offered.step.kind, "await");
  assert.equal(offered.step.decision.mode === "single" && offered.step.decision.prompt.kind, "ops.prisoners");

  // Duplicate prisoner assignment rejected with fault
  const dup = f.kernel.phaseDriver.advance(offered.state, f.kernel, {
    kind: "action", role: "insurgent",
    action: { kind: "ops.prisoners", payload: { assignments: [{ prisonerId: "op_p", guardId: "u_1" }, { prisonerId: "op_p", guardId: "u_2" }] } },
  });
  assert.equal(dup.step.kind, "fault");

  // Single valid assignment accepted
  const ok = f.kernel.phaseDriver.advance(offered.state, f.kernel, {
    kind: "action", role: "insurgent",
    action: { kind: "ops.prisoners", payload: { assignments: [{ prisonerId: "op_p", guardId: "u_2" }] } },
  });
  assert.notEqual(ok.step.kind, "fault");
  assert.equal(ok.state.board!.operatives["op_p"]!.guardedById, "u_2");
});

// T2-ORC-MOV-051: Live committedPersonalEntryOrders personal-only zero-military-purchase start across save/import
oracle(51, "live committedPersonalEntryOrders personal-only zero-military-purchase start across save/import", () => {
  const f = w2EconomyFixture({
    policy: "off_map_entry_turn1",
    insurgentFp: 0,
    roster: { operativeIds: ["op_1", "op_2"], transportIds: ["trp_1", "trp_2"] },
    transports: [
      { id: "trp_1", ownerOperativeId: "op_1", passengers: 2 },
      { id: "trp_2", ownerOperativeId: "op_2", passengers: 2 },
    ],
  });
  const liveKernel = { ...f.kernel, intents: createMockIntentKernel() };
  const host = new LocalGameHost(f.getState(), { kernel: liveKernel });
  assert.deepEqual(host.bootstrap(), { ok: true });

  const submit = (h: LocalGameHost, payload: Record<string, unknown>) => {
    const req = h.getWireDecisionRequest("insurgent")!;
    assert.ok(req);
    const res = h.submitSessionDecision("insurgent", { decisionToken: req.decisionToken, action: { kind: req.kind, payload } });
    assert.ok(res.ok, `${req.kind}: ${JSON.stringify(res)}`);
    return req.kind;
  };

  assert.equal(submit(host, { role: "insurgent", pass: true }), "province.purchaseUnits");
  const orders = [
    { transportId: "trp_1", pilotId: "op_1", passengerIds: [] },
    { transportId: "trp_2", pilotId: "op_2", passengerIds: [] },
  ];
  assert.equal(submit(host, {
    role: "insurgent", deploymentKind: "personal_off_map_manifest", placements: [], personalEntryOrders: orders,
  }), "province.deployReinforcements");
  assert.deepEqual((host.getStateSnapshot().board as ProvinceBoard).province.committedPersonalEntryOrders, orders);

  // Save/import + replay parity
  const save = host.exportScv3Save({ slotId: "mov51", publicationId: "province_mov51_pub_01", generation: 1 });
  const restored = new LocalGameHost(f.getState(), { kernel: liveKernel });
  assert.deepEqual(restored.bootstrap(), { ok: true });
  restored.importScv3Save(save);
  assert.equal(restored.getStateHash(), host.getStateHash());

  const replay = new LocalGameHost(f.getState(), { kernel: liveKernel });
  assert.deepEqual(replay.bootstrap(), { ok: true });
  for (const rec of host.getActionLog()) assert.ok(replay.replayRecordedAction(rec).ok);
  assert.equal(replay.getStateHash(), host.getStateHash());
});

// T2-ORC-MOV-052: Live committedPersonalEntryOrders mixed 2-transport + 2-military-stack start and passenger validation
oracle(52, "live committedPersonalEntryOrders mixed 2-transport + 2-military-stack start and passenger validation", () => {
  const f = w2EconomyFixture({
    policy: "off_map_entry_turn1",
    insurgentFp: 12,
    roster: { operativeIds: ["op_1", "op_2", "op_3"], transportIds: ["trp_1", "trp_2"] },
    transports: [
      { id: "trp_1", ownerOperativeId: "op_1", passengers: 2 },
      { id: "trp_2", ownerOperativeId: "op_2", passengers: 2 },
    ],
  });
  assert.equal(f.step(), "complete");
  assert.equal(f.step("province.purchaseUnits", {
    source: "off_map_fp",
    purchases: [{ unitTemplateId: "u_cap1", count: 2, environType: "urban" }],
  }), "province.deployReinforcements");
  const [u1, u2] = pendingBatch(f.board())!.unitIds as [string, string];

  // Omitting passenger op_3 when capacity exists is rejected
  assert.equal(f.step("province.deployReinforcements", {
    deploymentKind: "staged_purchase",
    placements: [
      { unitIds: [u1], destination: f.entryDest() },
      { unitIds: [u2], destination: f.entryDest() },
    ],
    personalEntryOrders: [
      { transportId: "trp_1", pilotId: "op_1", passengerIds: [] },
      { transportId: "trp_2", pilotId: "op_2", passengerIds: [] },
    ],
  }), "fault");

  // Assigning op_3 as passenger on trp_1 alongside 2 military stacks succeeds
  assert.equal(f.step("province.deployReinforcements", {
    deploymentKind: "staged_purchase",
    placements: [
      { unitIds: [u1], destination: f.entryDest() },
      { unitIds: [u2], destination: f.entryDest() },
    ],
    personalEntryOrders: [
      { transportId: "trp_1", pilotId: "op_1", passengerIds: ["op_3"] },
      { transportId: "trp_2", pilotId: "op_2", passengerIds: [] },
    ],
  }), "province.purchaseUnits");
  const pending = f.board().province.pendingOffMapEntryByRole?.insurgent;
  assert.deepEqual(pending?.heldOperativeIds, []);
  assert.deepEqual(pending?.heldTransportIds, []);
});

// T2-ORC-MOV-053: Live K_max anti-lockout escort-only partition clears pendingOffMapEntryByRole with zero stranded ships
oracle(53, "live K_max anti-lockout escort-only partition clears pendingOffMapEntryByRole with zero stranded ships", () => {
  const f = w2EconomyFixture({
    policy: "off_map_entry_turn1",
    insurgentFp: 10,
    roster: { operativeIds: ["op_1"], transportIds: ["trp_1"] },
    transports: [{ id: "trp_1", ownerOperativeId: "op_1", passengers: 2 }],
  });
  assert.equal(f.step(), "complete");
  assert.equal(f.step("province.purchaseUnits", {
    source: "off_map_fp",
    purchases: [{ unitTemplateId: "u_cap1", count: 1, environType: "urban" }],
  }), "province.deployReinforcements");
  const [u1] = pendingBatch(f.board())!.unitIds as [string];
  // Escort-only partition: personalEntryOrders: [], owner-pilot carries owned ship in escortTransportIds
  assert.equal(f.step("province.deployReinforcements", {
    deploymentKind: "staged_purchase",
    placements: [{ unitIds: [u1], destination: f.entryDest({ escortOperativeIds: ["op_1"], escortTransportIds: ["trp_1"] }) }],
    personalEntryOrders: [],
  }), "province.purchaseUnits");
  const pending = f.board().province.pendingOffMapEntryByRole?.insurgent;
  assert.deepEqual(pending?.heldOperativeIds, []);
  assert.deepEqual(pending?.heldTransportIds, []);

  // Execute off-map entry -> clears pendingOffMapEntryByRole.insurgent completely
  const b = f.board();
  const order = b.province.committedEntryOrders![0]!;
  const entryState: GameState = {
    ...f.getState(),
    phase: "interplanetary_movement",
    board: {
      ...b,
      province: {
        ...b.province,
        clock: { ...b.province.clock, phase: "interplanetary_movement" },
        economy: { ...b.province.economy, pendingPurchases: [{ id: "b_53", role: "insurgent", source: "off_map_fp", unitIds: [u1], committedEntryOrders: [order] }] },
      },
    },
  };
  const res = handleProvinceOffmapEntryFrame(entryState, { kind: "province_offmap_entry", frameId: "f_53" }, f.services, { kind: "enter" });
  const after = res.state.board as ProvinceBoard;
  assert.equal(after.province.pendingOffMapEntryByRole?.insurgent, undefined);
  assert.equal(after.transports["trp_1"]!.zone, "in_orbit");
});

// T2-ORC-MOV-054: Live zero-capacity K_max=0 holds unshipped operatives cleanly for Turn 2 requeue
oracle(54, "live zero-capacity K_max=0 holds unshipped operatives cleanly for Turn 2 requeue", () => {
  const f = w2EconomyFixture({
    policy: "off_map_entry_turn1",
    insurgentFp: 0,
    roster: { operativeIds: ["op_1"], transportIds: [] },
    transports: [],
  });
  assert.equal(f.step(), "complete");
  assert.equal(f.step("province.purchaseUnits", { pass: true }), "province.deployReinforcements");
  // K_max === 0: empty personalEntryOrders succeeds and holds op_1 cleanly
  assert.equal(f.step("province.deployReinforcements", {
    deploymentKind: "personal_off_map_manifest", placements: [], personalEntryOrders: [],
  }), "province.upgradePdb");
  assert.deepEqual(f.board().province.pendingOffMapEntryByRole?.insurgent?.heldOperativeIds, ["op_1"]);
  assert.deepEqual(checkStateInvariants(f.getState()), { ok: true });

  // Advance to Turn 2: held op_1 must be automatically requeued for Turn 2 entry!
  f.setTurn("insurgent", 2);
  assert.equal(f.step(), "province.purchaseUnits");
  assert.equal(f.step("province.purchaseUnits", { pass: true }), "province.deployReinforcements");
  assert.deepEqual(f.board().province.pendingOffMapEntryByRole?.insurgent, {
    operativeIds: ["op_1"], transportIds: [],
  });
});

// T2-ORC-MOV-055: Live all-specialist deployment holds surplus unusable ship vs mixed stack accepting escortTransportIds
oracle(55, "live all-specialist deployment holds surplus unusable ship vs mixed stack accepting escortTransportIds", () => {
  // 1) All-specialist deployment with 1 usable personal ship + 1 operative owning an unusable (damaged) ship
  const fSpec = w2EconomyFixture({
    policy: "off_map_entry_turn1",
    insurgentFp: 12,
    roster: { operativeIds: ["op_1", "op_2"], transportIds: ["trp_1", "trp_2"] },
    transports: [
      { id: "trp_1", ownerOperativeId: "op_1", passengers: 2, damaged: false },
      { id: "trp_2", ownerOperativeId: "op_2", passengers: 2, damaged: true },
    ],
  });
  assert.equal(fSpec.step(), "complete");
  // Mark trp_2 damaged after setup so it is unusable during Turn 1 off-map entry
  {
    const st = fSpec.getState();
    fSpec.setState({ ...st, board: { ...st.board!, transports: { ...st.board!.transports, trp_2: { ...st.board!.transports["trp_2"]!, damaged: true } } } });
  }
  assert.equal(fSpec.step("province.purchaseUnits", {
    source: "off_map_fp", purchases: [{ unitTemplateId: "u_spec", count: 1, environType: "urban" }],
  }), "province.deployReinforcements");
  const [specId] = pendingBatch(fSpec.board())!.unitIds as [string];
  // Rejects escortTransportIds on all-specialist stack
  assert.equal(fSpec.step("province.deployReinforcements", {
    deploymentKind: "staged_purchase",
    placements: [{ unitIds: [specId], destination: fSpec.entryDest({ escortOperativeIds: ["op_2"], escortTransportIds: ["trp_2"] }) }],
    personalEntryOrders: [{ transportId: "trp_1", pilotId: "op_1", passengerIds: [] }],
  }), "fault");
  // Accepts committing usable personal ship and holding unusable trp_2 + owner op_2
  assert.equal(fSpec.step("province.deployReinforcements", {
    deploymentKind: "staged_purchase",
    placements: [{ unitIds: [specId], destination: fSpec.entryDest() }],
    personalEntryOrders: [{ transportId: "trp_1", pilotId: "op_1", passengerIds: [] }],
  }), "province.purchaseUnits");
  assert.deepEqual(fSpec.board().province.pendingOffMapEntryByRole?.insurgent?.heldTransportIds, ["trp_2"]);

  // 2) Mixed ordinary + specialist stack accepts escortOperativeIds + escortTransportIds
  const fMixed = w2EconomyFixture({
    policy: "off_map_entry_turn1",
    insurgentFp: 12,
    roster: { operativeIds: ["op_1", "op_2"], transportIds: ["trp_1", "trp_2"] },
    transports: [
      { id: "trp_1", ownerOperativeId: "op_1", passengers: 2, damaged: false },
      { id: "trp_2", ownerOperativeId: "op_2", passengers: 2, damaged: true },
    ],
  });
  assert.equal(fMixed.step(), "complete");
  {
    const st = fMixed.getState();
    fMixed.setState({ ...st, board: { ...st.board!, transports: { ...st.board!.transports, trp_2: { ...st.board!.transports["trp_2"]!, damaged: true } } } });
  }
  assert.equal(fMixed.step("province.purchaseUnits", {
    source: "off_map_fp",
    purchases: [
      { unitTemplateId: "u_cap1", count: 1, environType: "urban" },
      { unitTemplateId: "u_spec", count: 1, environType: "urban" },
    ],
  }), "province.deployReinforcements");
  const mixedIds = pendingBatch(fMixed.board())!.unitIds;
  assert.equal(fMixed.step("province.deployReinforcements", {
    deploymentKind: "staged_purchase",
    placements: [{ unitIds: mixedIds, destination: fMixed.entryDest({ escortOperativeIds: ["op_2"], escortTransportIds: ["trp_2"] }) }],
    personalEntryOrders: [{ transportId: "trp_1", pilotId: "op_1", passengerIds: [] }],
  }), "province.purchaseUnits");
  assert.deepEqual(fMixed.board().province.pendingOffMapEntryByRole?.insurgent?.heldTransportIds, []);
});

// T2-ORC-MOV-056: Live space.transferCharacters rejects specialist_ambush destination
oracle(56, "live space.transferCharacters rejects specialist_ambush destination", () => {
  const services = w2MakeServices();
  const moveFrame = { kind: "province_interplanetary_move", frameId: "f_mov_56" } as const;
  const state = w2MakeState({
    units: {
      u_ord: w2MakeUnit("u_ord", { status: "in_orbit", planetId: "pln_1", creationOrdinal: 1 }),
      u_spec: w2MakeUnit("u_spec", { templateId: "tpl_ins_spec", status: "in_orbit", planetId: "pln_1", creationOrdinal: 2 }),
    },
    operatives: {
      op_lead: w2MakeOp("op_lead", { planetId: "pln_1", currentMilitaryUnitId: null, lane: "mission_stack" }),
    },
    startOfTurnMilitaryUnitIdsByActor: { op_lead: ["u_ord", "u_spec"] },
  });
  // Transfer to specialist_ambush rejected
  assert.equal(handleProvinceInterplanetaryMoveFrame(state, moveFrame, services, {
    kind: "action", role: "insurgent",
    action: { kind: "space.transferCharacters", payload: { operativeId: "op_lead", destination: { kind: "military_unit", unitId: "u_spec" } } },
  }).step.kind, "fault");

  // Transfer to ordinary host succeeds
  const ok = handleProvinceInterplanetaryMoveFrame(state, moveFrame, services, {
    kind: "action", role: "insurgent",
    action: { kind: "space.transferCharacters", payload: { operativeId: "op_lead", destination: { kind: "military_unit", unitId: "u_ord" } } },
  });
  assert.equal(ok.step.kind, "await");
  assert.equal(ok.state.board!.operatives["op_lead"]!.currentMilitaryUnitId, "u_ord");
});

// T2-ORC-MOV-057: Live landing.surfaceMove Branch A with damaged repairable, undamaged nonRepairable, and damaged nonRepairable transports
oracle(57, "live landing.surfaceMove Branch A with damaged repairable, undamaged nonRepairable, and damaged nonRepairable transports", () => {
  const services = w2MakeServices();
  const runLanding = (transportId: string, damaged: boolean, nonRepairable: boolean) => {
    const state = w2MakeState({
      planets: {
        pln_1: { id: "pln_1", controlState: "insurgent_controlled", loyalty: 0, coupMarker: false, pdbLevel: 0, pdbStatus: "down", popularSurgeEnvironId: null, environIds: ["env_a"] },
      },
      units: { u_1: w2MakeUnit("u_1", { creationOrdinal: 1 }) },
      operatives: { op_lead: w2MakeOp("op_lead", { currentMilitaryUnitId: "u_1", transportId }) },
      transports: { [transportId]: w2MakeTransport(transportId, { damaged, nonRepairable, currentMilitaryUnitId: "u_1", ownerOperativeId: "op_lead" }) },
      startOfTurnMilitaryUnitIdsByActor: { op_lead: ["u_1"], [transportId]: ["u_1"] },
    }, "surface_movement_and_landings", "insurgent");
    const f: ProvinceLandingBlockadeFrame = { kind: "province_landing_blockade", frameId: "f_57" };
    const s0 = handleProvinceLandingBlockadeFrame(state, f, services, { kind: "enter" });
    return handleProvinceLandingBlockadeFrame(s0.state, (s0.step as { frame: ProvinceLandingBlockadeFrame }).frame, services, {
      kind: "action", role: "insurgent",
      action: {
        kind: "landing.surfaceMove",
        payload: {
          planetId: "pln_1", origin: { kind: "orbit", planetId: "pln_1" }, targetEnvironId: "env_a",
          landingUnitIds: ["u_1"], accompanyingOperativeIds: ["op_lead"], escortTransportIds: [transportId],
        },
      },
    });
  };

  // (a) Damaged repairable -> lands on_map, stays damaged, retains owner
  const dmgRep = runLanding("trp_shuttle", true, false);
  assert.equal(dmgRep.state.board!.transports["trp_shuttle"]!.zone, "on_map");
  assert.equal(dmgRep.state.board!.transports["trp_shuttle"]!.damaged, true);
  assert.equal(dmgRep.state.board!.transports["trp_shuttle"]!.ownerOperativeId, "op_lead");

  // (b) Undamaged nonRepairable -> lands on_map, retains owner, no return event
  const undmgNonRep = runLanding("trp_ghost", false, true);
  assert.equal(undmgNonRep.state.board!.transports["trp_ghost"]!.zone, "on_map");
  assert.equal(undmgNonRep.state.board!.transports["trp_ghost"]!.ownerOperativeId, "op_lead");
  assert.equal(undmgNonRep.state.events?.some(e => e.kind === "transport.non_repairable_returned_to_deck"), false);

  // (c) Damaged nonRepairable -> atomic deck return, clears damaged/owner/transportId, emits event
  const dmgNonRep = runLanding("trp_ghost", true, true);
  const tr = dmgNonRep.state.board!.transports["trp_ghost"]!;
  assert.equal(tr.zone, "deck");
  assert.equal(tr.damaged, false);
  assert.equal(tr.ownerOperativeId, null);
  assert.equal(tr.currentMilitaryUnitId, null);
  assert.equal(dmgNonRep.state.board!.operatives["op_lead"]!.transportId, null);
  assert.ok(dmgNonRep.state.events?.some(e => e.kind === "transport.non_repairable_returned_to_deck"));
});

// T2-ORC-MOV-058: Live Cause (1)/(2)/(3)/(4) startOfTurnMilitaryUnitIds ERR-04 across A8/A8b/A8c/A8d/A8e/A8f fixtures
oracle(58, "live Cause (1)/(2)/(3)/(4) startOfTurnMilitaryUnitIds ERR-04 across A8/A8b/A8c/A8d/A8e/A8f fixtures", () => {
  const uA: PartitionUnit = { id: "u_a", role: "insurgent", status: "in_orbit", orbitalStackKind: "unintercepted", mobile: true, spaceCapable: true, spaceCombat: 3, environCombat: 3, unitClass: "detachment", creationOrdinal: 3 };
  const uB: PartitionUnit = { id: "u_b", role: "insurgent", status: "in_orbit", orbitalStackKind: "unintercepted", mobile: true, spaceCapable: true, spaceCombat: 3, environCombat: 3, unitClass: "detachment", creationOrdinal: 1 };
  const uC: PartitionUnit = { id: "u_c", role: "insurgent", status: "in_orbit", orbitalStackKind: "unintercepted", mobile: true, spaceCapable: true, spaceCombat: 3, environCombat: 3, unitClass: "detachment", creationOrdinal: 2 };
  const sot = ["u_a", "u_c"];

  // A8d 3-host conflict: Cause 1 departing B alone rejects ERR-04; Cause 3 picks C; Cause 4 picks B
  const c1 = resolveCauseReassignmentHost(1, [uB], "u_a", sot);
  assert.equal(c1.ok, false);
  if (!c1.ok) assert.equal(c1.code, "ERR04_NOT_STACKED_AT_TURN_START");
  const c3 = resolveCauseReassignmentHost(3, [uB, uC], "u_a", sot);
  assert.equal(c3.ok, true);
  if (c3.ok) assert.equal(c3.hostId, "u_c");
  const c4 = resolveCauseReassignmentHost(4, [uB, uC], "u_a", sot);
  assert.equal(c4.ok, true);
  if (c4.ok) assert.equal(c4.hostId, "u_b");

  // Live post-blockade Cause 3 across operative, sovereign, and transport (A8/A8b/A8c)
  const atts: PartitionAttachment[] = [
    { id: "op_1", kind: "operative", role: "insurgent", currentMilitaryUnitId: "u_a", startOfTurnMilitaryUnitIds: sot },
    { id: "sov_1", kind: "sovereign", role: "insurgent", currentMilitaryUnitId: "u_a", startOfTurnMilitaryUnitIds: sot },
    { id: "trp_1", kind: "transport", role: "insurgent", currentMilitaryUnitId: "u_a", startOfTurnMilitaryUnitIds: sot },
  ];
  const post = resolvePostBlockadeAttachmentDisposition({ landedUnits: [uB, uC], blockedUnits: [uA], accompanyingAttachments: atts });
  assert.equal(post.outcome, "landed");
  // Operatives and sovereigns reattach to Cause 3 host u_c; landed surface transports land on_map unlinked (hostUnitId: null)
  assert.deepEqual(post.assignments.map(a => a.hostUnitId), ["u_c", "u_c", null]);
  assert.equal(post.transportDispositions[0]?.zone, "on_map");

  // Live Branch A landing rejects Cause 1 ERR-04 when departing B alone with op_lead having startOfTurn=[u_a, u_c]
  const services = w2MakeServices();
  const state = w2MakeState({
    planets: {
      pln_1: { id: "pln_1", controlState: "insurgent_controlled", loyalty: 0, coupMarker: false, pdbLevel: 0, pdbStatus: "down", popularSurgeEnvironId: null, environIds: ["env_a"] },
    },
    units: {
      u_a: w2MakeUnit("u_a", { creationOrdinal: 3 }),
      u_b: w2MakeUnit("u_b", { creationOrdinal: 1 }),
      u_c: w2MakeUnit("u_c", { creationOrdinal: 2 }),
    },
    operatives: { op_lead: w2MakeOp("op_lead", { currentMilitaryUnitId: "u_a" }) },
    startOfTurnMilitaryUnitIdsByActor: { op_lead: ["u_a", "u_c"] },
  }, "surface_movement_and_landings", "insurgent");
  const f: ProvinceLandingBlockadeFrame = { kind: "province_landing_blockade", frameId: "f_58" };
  const s0 = handleProvinceLandingBlockadeFrame(state, f, services, { kind: "enter" });
  const bad = handleProvinceLandingBlockadeFrame(s0.state, (s0.step as { frame: ProvinceLandingBlockadeFrame }).frame, services, {
    kind: "action", role: "insurgent",
    action: {
      kind: "landing.surfaceMove",
      payload: { planetId: "pln_1", origin: { kind: "orbit", planetId: "pln_1" }, targetEnvironId: "env_a", landingUnitIds: ["u_b"], accompanyingOperativeIds: ["op_lead"] },
    },
  });
  assert.equal(bad.step.kind, "fault");
});

// T2-ORC-MOV-059: Live A5a/A5b surface mission_stack leader reaction and untouched unlinked transport preservation
oracle(59, "live A5a/A5b surface mission_stack leader reaction and untouched unlinked transport preservation", () => {
  const services = w2MakeServices();
  const state = w2MakeState({
    activeTurnPhase: "enemy_reaction",
    units: {
      u_ins: w2MakeUnit("u_ins", { status: "on_map", environId: "env_a", planetId: null, orbitalStackKind: null }),
      u_heg: w2MakeUnit("u_heg", { role: "hegemony", templateId: "tpl_heg_mob", status: "on_map", environId: "env_b", planetId: null, orbitalStackKind: null }),
    },
    operatives: {
      op_heg_lead: w2MakeOp("op_heg_lead", { role: "hegemony", lane: "mission_stack", environId: "env_b", planetId: null, orbitalStackKind: null, currentMilitaryUnitId: null }),
      op_heg_pass: w2MakeOp("op_heg_pass", { role: "hegemony", lane: "mission_stack", environId: "env_b", planetId: null, orbitalStackKind: null, currentMilitaryUnitId: null }),
    },
    transports: {
      trp_heg_shuttle: w2MakeTransport("trp_heg_shuttle", { role: "hegemony", zone: "on_map", environId: "env_b", planetId: null, orbitalStackKind: null, currentMilitaryUnitId: null, ownerOperativeId: "op_heg_pass" }),
    },
  }, "enemy_reaction", "insurgent");
  const frame: ReactionFrame = {
    kind: "reaction", frameId: "f_59", reactingRole: "hegemony",
    eligibleDestinationIds: ["env_a"], consumedDestinationIds: [], currentDestinationId: null, usedMoverIds: [], reactionAllowed: false,
  };
  const s0 = reactionFrameHandler(state, frame, services, { kind: "enter" });
  const s1 = reactionFrameHandler(s0.state, (s0.step as { frame: ReactionFrame }).frame, services, {
    kind: "action", role: "hegemony",
    action: { kind: "reaction.move", payload: { destinationEnvironId: "env_a", unitId: "u_heg", operativeId: "op_heg_lead" } },
  });
  assert.equal(s1.step.kind, "complete");
  const b = s1.state.board!;
  assert.equal(b.units["u_heg"]!.environId, "env_a");
  assert.equal(b.operatives["op_heg_lead"]!.environId, "env_a");
  // Bystander and unlinked transport preserved untouched at env_b
  assert.equal(b.operatives["op_heg_pass"]!.environId, "env_b");
  assert.equal(b.transports["trp_heg_shuttle"]!.environId, "env_b");
  assert.equal(b.transports["trp_heg_shuttle"]!.zone, "on_map");
});

// T2-ORC-MOV-060: Live A9/A9b orbital-only environCombat=0 landing exclusion and unitCanOccupySurface enforcement
oracle(60, "live A9/A9b orbital-only environCombat=0 landing exclusion and unitCanOccupySurface enforcement", () => {
  const services = w2MakeServices();
  // 1) Seg 4 landing rejects orbital-only unit
  const landState = w2MakeState({
    units: { u_orb: w2MakeUnit("u_orb", { templateId: "tpl_ins_orb_only", status: "in_orbit", planetId: "pln_1" }) },
  }, "surface_movement_and_landings", "insurgent");
  const lf: ProvinceLandingBlockadeFrame = { kind: "province_landing_blockade", frameId: "f_60_l" };
  const l0 = handleProvinceLandingBlockadeFrame(landState, lf, services, { kind: "enter" });
  assert.equal(handleProvinceLandingBlockadeFrame(l0.state, (l0.step as { frame: ProvinceLandingBlockadeFrame }).frame, services, {
    kind: "action", role: "insurgent",
    action: { kind: "landing.surfaceMove", payload: { planetId: "pln_1", origin: { kind: "orbit", planetId: "pln_1" }, targetEnvironId: "env_a", landingUnitIds: ["u_orb"] } },
  }).step.kind, "fault");

  // 2) Seg 1 space.move / space.hyperjump to surface destination rejects orbital-only unit
  const moveFrame = { kind: "province_interplanetary_move", frameId: "f_60_m" } as const;
  const movState = w2MakeState({
    units: { u_orb: w2MakeUnit("u_orb", { templateId: "tpl_ins_orb_only", status: "in_orbit", planetId: "pln_1" }) },
  });
  assert.equal(handleProvinceInterplanetaryMoveFrame(movState, moveFrame, services, {
    kind: "action", role: "insurgent",
    action: { kind: "space.move", payload: { unitIds: ["u_orb"], destination: { kind: "environ", planetId: "pln_1b", environId: "env_1b" } } },
  }).step.kind, "fault");
  assert.equal(handleProvinceInterplanetaryMoveFrame(movState, moveFrame, services, {
    kind: "action", role: "insurgent",
    action: { kind: "space.hyperjump", payload: { mover: { kind: "military_stack", unitIds: ["u_orb"] }, fromSystemId: "sys_1", toSystemId: "sys_2", destination: { kind: "environ", planetId: "pln_2", environId: "env_2a" } } },
  }).step.kind, "fault");

  // 3) Drift recovery to surface destination rejects orbital-only unit, accepts orbit destination
  const driftFrame = { kind: "province_drift_recovery", frameId: "f_60_d" } as const;
  const driftState = w2MakeState({
    units: { u_orb: w2MakeUnit("u_orb", { templateId: "tpl_ins_orb_only", status: "in_drift", planetId: null, driftSystemId: "sys_1" }) },
    province: {
      clock: { gameTurn: 2, strategicStage: "player_turn", playerTurnOrdinal: 3, turnSlot: 1, activeRole: "insurgent", phase: "interplanetary_movement", segment: "interplanetary_movement", interruptStack: [] },
      driftStacks: { d1: { severity: "minor", originSystemId: "sys_2", driftSystemId: "sys_1", enteredPlayerTurnOrdinal: 1, memberUnitIds: ["u_orb"], operativeIds: [], transportIds: [] } },
      driftRecoveryEligibleStackIds: ["d1"],
      cargoByCarrier: {}, sovereigns: {},
    },
  });
  assert.equal(handleProvinceDriftRecoveryFrame(driftState, driftFrame, services, {
    kind: "action", role: "insurgent",
    action: { kind: "space.recoverDrift", payload: { mover: { kind: "military_stack", unitIds: ["u_orb"] }, targetSystemId: "sys_1", destination: { kind: "environ", planetId: "pln_1", environId: "env_a" } } },
  }).step.kind, "fault");
  assert.equal(handleProvinceDriftRecoveryFrame(driftState, driftFrame, services, {
    kind: "action", role: "insurgent",
    action: { kind: "space.recoverDrift", payload: { mover: { kind: "military_stack", unitIds: ["u_orb"] }, targetSystemId: "sys_1", destination: { kind: "orbit", planetId: "pln_1" } } },
  }).step.kind, "complete");
});

// T2-ORC-MOV-061: Live A10 space.loadTransport loading linked non-mobile surface host triggers Cause (4) reassignment
oracle(61, "live A10 space.loadTransport loading linked non-mobile surface host triggers Cause (4) reassignment", () => {
  const services = w2MakeServices();
  const moveFrame = { kind: "province_interplanetary_move", frameId: "f_61" } as const;
  const state = w2MakeState({
    units: {
      u_car: w2MakeUnit("u_car", { status: "on_map", environId: "env_a", planetId: null, orbitalStackKind: null, creationOrdinal: 2 }),
      u_g1: w2MakeUnit("u_g1", { templateId: "tpl_ins_ground", status: "on_map", environId: "env_a", planetId: null, orbitalStackKind: null, creationOrdinal: 1 }),
    },
    operatives: {
      op_lead: w2MakeOp("op_lead", { environId: "env_a", planetId: null, orbitalStackKind: null, currentMilitaryUnitId: "u_g1", lane: "military_stack" }),
    },
  });
  const res = handleProvinceInterplanetaryMoveFrame(state, moveFrame, services, {
    kind: "action", role: "insurgent", action: { kind: "space.loadTransport", payload: { carrierUnitId: "u_car", groundUnitId: "u_g1" } },
  });
  assert.equal(res.step.kind, "await");
  assert.equal(res.state.board!.units["u_g1"]!.status, "loaded_cargo");
  // Cause (4) reassigns op_lead to remaining surface host u_car
  assert.equal(res.state.board!.operatives["op_lead"]!.currentMilitaryUnitId, "u_car");

  // Also verify demotion when no remaining host exists via resolveLoadTransportCause4Reassignment
  const g1: PartitionUnit = { id: "g1", role: "insurgent", status: "on_map", mobile: false, spaceCombat: 0, environCombat: 1, creationOrdinal: 1 };
  const linked: PartitionAttachment = { id: "op_lead", kind: "operative", role: "insurgent", lane: "military_stack", currentMilitaryUnitId: "g1" };
  const demoted = resolveLoadTransportCause4Reassignment([g1], "g1", [linked]);
  assert.equal(demoted[0]?.demoted, true);
  assert.equal(demoted[0]?.nextLane, "mission_stack");
});

// T2-ORC-MOV-062: Live orbit-origin and surface-origin military reaction.move 1-unit + <=1-leader + 0-escort rules
oracle(62, "live orbit-origin and surface-origin military reaction.move 1-unit + <=1-leader + 0-escort rules", () => {
  const services = w2MakeServices();
  const makeReactState = (originOrbit: boolean) => w2MakeState({
    activeTurnPhase: "enemy_reaction",
    units: {
      u_ins: w2MakeUnit("u_ins", { status: "on_map", environId: "env_a", planetId: null, orbitalStackKind: null }),
      u_heg: w2MakeUnit("u_heg", {
        role: "hegemony", templateId: "tpl_heg_mob",
        status: originOrbit ? "in_orbit" : "on_map",
        planetId: originOrbit ? "pln_1" : null,
        environId: originOrbit ? null : "env_b",
        orbitalStackKind: originOrbit ? "unintercepted" : null,
      }),
    },
    operatives: {
      op_heg_lead: w2MakeOp("op_heg_lead", {
        role: "hegemony", lane: "military_stack", currentMilitaryUnitId: "u_heg",
        planetId: originOrbit ? "pln_1" : null, environId: originOrbit ? null : "env_b",
        orbitalStackKind: originOrbit ? "unintercepted" : null,
      }),
      op_heg_nolead: w2MakeOp("op_heg_nolead", {
        role: "hegemony", lane: "military_stack", currentMilitaryUnitId: "u_heg",
        planetId: originOrbit ? "pln_1" : null, environId: originOrbit ? null : "env_b",
        orbitalStackKind: originOrbit ? "unintercepted" : null,
      }),
    },
    startOfTurnMilitaryUnitIdsByActor: { op_heg_lead: ["u_heg"], op_heg_nolead: ["u_heg"] },
  }, "enemy_reaction", "insurgent");

  const frame: ReactionFrame = {
    kind: "reaction", frameId: "f_62", reactingRole: "hegemony",
    eligibleDestinationIds: ["env_a"], consumedDestinationIds: [], currentDestinationId: null, usedMoverIds: [], reactionAllowed: false,
  };

  for (const originOrbit of [true, false]) {
    const base = makeReactState(originOrbit);
    const s0 = reactionFrameHandler(base, frame, services, { kind: "enter" });
    const f0 = (s0.step as { frame: ReactionFrame }).frame;
    // Non-leader (leadership === 0) rejected
    const badNoLead = reactionFrameHandler(s0.state, f0, services, {
      kind: "action", role: "hegemony",
      action: { kind: "reaction.move", payload: { destinationEnvironId: "env_a", unitId: "u_heg", operativeId: "op_heg_nolead" } },
    });
    assert.equal(badNoLead.step.kind, "fault");

    // 1 unit + 1 valid leader (leadership >= 1) + 0 escorts succeeds
    // (For orbit-origin, remove op_heg_nolead so orbital remainder isn't left empty)
    const cleanOps = { op_heg_lead: base.board!.operatives["op_heg_lead"]! };
    const cleanState = { ...s0.state, board: { ...s0.state.board!, operatives: cleanOps } };
    const good = reactionFrameHandler(cleanState, f0, services, {
      kind: "action", role: "hegemony",
      action: { kind: "reaction.move", payload: { destinationEnvironId: "env_a", unitId: "u_heg", operativeId: "op_heg_lead" } },
    });
    assert.notEqual(good.step.kind, "fault");
  }

  // 0-escort rule enforced by validateAttachmentPartition
  const u1: PartitionUnit = { id: "u_heg", role: "hegemony", status: "in_orbit", orbitalStackKind: "unintercepted", mobile: true, spaceCapable: true, spaceCombat: 3, environCombat: 3, creationOrdinal: 1 };
  const trp: PartitionAttachment = { id: "trp_heg_shuttle", kind: "transport", role: "hegemony", currentMilitaryUnitId: "u_heg", startOfTurnMilitaryUnitIds: ["u_heg"] };
  assert.equal(validateAttachmentPartition({
    originKind: "orbit", movementDomain: "space", destinationKind: "environ", isReaction: true,
    originUnits: [u1], departingUnitIds: ["u_heg"], allOriginAttachments: [trp], escortTransportIds: ["trp_heg_shuttle"],
  }).ok, false);
});

// T2-ORC-MOV-063: Live surface-origin Branch B / ascent leave-behind (0 units, militia, specialist-only, sovereign demotion)
oracle(63, "live surface-origin Branch B / ascent leave-behind (0 units, militia, specialist-only, sovereign demotion)", () => {
  const services = w2MakeServices();
  const landFrame: ProvinceLandingBlockadeFrame = { kind: "province_landing_blockade", frameId: "f_63" };

  // 1) Branch B leaving 0 units -> linked operative demotes to mission_stack
  const sZero = w2MakeState({
    units: { u_mob: w2MakeUnit("u_mob", { status: "on_map", environId: "env_a", planetId: null, orbitalStackKind: null, creationOrdinal: 1 }) },
    operatives: { op_lead: w2MakeOp("op_lead", { environId: "env_a", planetId: null, orbitalStackKind: null, currentMilitaryUnitId: "u_mob", lane: "military_stack" }) },
  }, "surface_movement_and_landings", "insurgent");
  const r0 = handleProvinceLandingBlockadeFrame(sZero, landFrame, services, { kind: "enter" });
  const r1 = handleProvinceLandingBlockadeFrame(r0.state, (r0.step as { frame: ProvinceLandingBlockadeFrame }).frame, services, {
    kind: "action", role: "insurgent",
    action: { kind: "landing.surfaceMove", payload: { planetId: "pln_1", origin: { kind: "environ", environId: "env_a" }, targetEnvironId: "env_b", landingUnitIds: ["u_mob"] } },
  });
  assert.equal(r1.step.kind, "await");
  assert.equal(r1.state.board!.units["u_mob"]!.environId, "env_b");
  assert.equal(r1.state.board!.operatives["op_lead"]!.lane, "mission_stack");
  assert.equal(r1.state.board!.operatives["op_lead"]!.currentMilitaryUnitId, null);

  // 2) Surface ascent leaving militia vs specialist-only
  const moveFrame = { kind: "province_interplanetary_move", frameId: "f_63_m" } as const;
  for (const remTemplate of ["tpl_ins_ground", "tpl_ins_spec"] as const) {
    const st = w2MakeState({
      units: {
        u_mob: w2MakeUnit("u_mob", { status: "on_map", environId: "env_a", planetId: null, orbitalStackKind: null, creationOrdinal: 1 }),
        u_rem: w2MakeUnit("u_rem", { templateId: remTemplate, status: "on_map", environId: "env_a", planetId: null, orbitalStackKind: null, creationOrdinal: 2 }),
      },
      operatives: { op_lead: w2MakeOp("op_lead", { environId: "env_a", planetId: null, orbitalStackKind: null, currentMilitaryUnitId: "u_mob", lane: "military_stack" }) },
    });
    const out = handleProvinceInterplanetaryMoveFrame(st, moveFrame, services, {
      kind: "action", role: "insurgent",
      action: { kind: "space.move", payload: { unitIds: ["u_mob"], origin: { kind: "environ", environId: "env_a" }, destination: { kind: "orbit", planetId: "pln_1" } } },
    });
    assert.notEqual(out.step.kind, "fault");
    if (remTemplate === "tpl_ins_ground") {
      assert.equal(out.state.board!.operatives["op_lead"]!.currentMilitaryUnitId, "u_rem");
      assert.equal(out.state.board!.operatives["op_lead"]!.lane, "military_stack");
    } else {
      assert.equal(out.state.board!.operatives["op_lead"]!.currentMilitaryUnitId, null);
      assert.equal(out.state.board!.operatives["op_lead"]!.lane, "mission_stack");
    }
  }

  // 3) Sovereign demotion on 0-unit surface leave-behind
  const surfMob: PartitionUnit = { id: "u_mob", role: "insurgent", status: "on_map", mobile: true, spaceCombat: 3, environCombat: 3, creationOrdinal: 1 };
  const sov: PartitionAttachment = { id: "sov_1", kind: "sovereign", role: "insurgent", currentMilitaryUnitId: "u_mob" };
  const sovRes = validateAttachmentPartition({
    originKind: "environ", movementDomain: "surface", destinationKind: "environ", isReaction: false,
    originUnits: [surfMob], departingUnitIds: ["u_mob"], allOriginAttachments: [sov],
  });
  assert.equal(sovRes.ok, true);
  if (sovRes.ok) {
    assert.equal(sovRes.remainingHostAssignments[0]?.demoted, true);
    assert.equal(sovRes.remainingHostAssignments[0]?.hostUnitId, null);
  }
});

// T2-ORC-MOV-064: Live space.interceptEntryExit and space.interceptStationary follow attachments consistently
oracle(64, "live space.interceptEntryExit and space.interceptStationary follow attachments consistently", () => {
  const services = w2MakeServices({ allowStationaryOrbitalInterception: true });
  const makeState = () => w2MakeState({
    units: {
      u_ins: w2MakeUnit("u_ins", { status: "in_orbit", planetId: "pln_1", orbitalStackKind: "unintercepted", creationOrdinal: 1 }),
      u_heg: w2MakeUnit("u_heg", { role: "hegemony", templateId: "tpl_heg_mob", status: "in_orbit", planetId: "pln_1", orbitalStackKind: "unintercepted", creationOrdinal: 2 }),
      u_heg_cargo: w2MakeUnit("u_heg_cargo", { role: "hegemony", templateId: "tpl_heg_ground", status: "loaded_cargo", carrierUnitId: "u_heg", planetId: "pln_1", orbitalStackKind: "unintercepted", creationOrdinal: 3 }),
    },
    operatives: {
      op_heg_lead: w2MakeOp("op_heg_lead", { role: "hegemony", planetId: "pln_1", currentMilitaryUnitId: "u_heg", orbitalStackKind: "unintercepted" }),
    },
    transports: {
      trp_heg_shuttle: w2MakeTransport("trp_heg_shuttle", { role: "hegemony", planetId: "pln_1", currentMilitaryUnitId: "u_heg", orbitalStackKind: "unintercepted", ownerOperativeId: "op_heg_lead" }),
    },
  }, "stationary_interception", "insurgent");

  // 1) space.interceptEntryExit
  const fEntry = { kind: "province_orbital_intercept" as const, frameId: "f_64_e", planetId: "pln_1", enteringUnitIds: ["u_ins"], enteringStackId: "stack_in" };
  const e0 = handleProvinceOrbitalInterceptFrame(makeState(), fEntry, services, { kind: "enter" });
  assert.equal(e0.step.kind, "await");
  assert.equal(e0.step.decision.mode === "single" && e0.step.decision.prompt.kind, "space.interceptEntryExit");
  const e1 = handleProvinceOrbitalInterceptFrame(e0.state, e0.step.frame as typeof fEntry, services, {
    kind: "action", role: "hegemony",
    action: { kind: "space.interceptEntryExit", payload: { ...(e0.step.decision.mode === "single" ? e0.step.decision.prompt.context : {}), interceptorUnitIds: ["u_heg"] } },
  });
  assert.equal(e1.step.kind, "complete");
  assert.equal(e1.state.board!.units["u_heg"]!.orbitalStackKind, "interception");
  assert.equal(e1.state.board!.units["u_heg_cargo"]!.orbitalStackKind, "interception");
  assert.equal(e1.state.board!.operatives["op_heg_lead"]!.orbitalStackKind, "interception");
  assert.equal(e1.state.board!.transports["trp_heg_shuttle"]!.orbitalStackKind, "interception");

  // 2) space.interceptStationary
  const fStat = { kind: "province_orbital_intercept" as const, frameId: "f_64_s" };
  const s0 = handleProvinceOrbitalInterceptFrame(makeState(), fStat, services, { kind: "enter" });
  assert.equal(s0.step.kind, "await");
  assert.equal(s0.step.decision.mode === "single" && s0.step.decision.prompt.kind, "space.interceptStationary");
  let s1 = handleProvinceOrbitalInterceptFrame(s0.state, s0.step.frame as typeof fStat, services, {
    kind: "action", role: "hegemony",
    action: { kind: "space.interceptStationary", payload: { ...(s0.step.decision.mode === "single" ? s0.step.decision.prompt.context : {}), interceptorUnitIds: ["u_heg"] } },
  });
  while (s1.step.kind === "continue") {
    s1 = handleProvinceOrbitalInterceptFrame(s1.state, s1.step.frame as typeof fStat, services, { kind: "enter" });
  }
  assert.equal(s1.step.kind, "complete");
  assert.equal(s1.state.board!.units["u_heg"]!.orbitalStackKind, "interception");
  assert.equal(s1.state.board!.operatives["op_heg_lead"]!.orbitalStackKind, "interception");
  assert.equal(s1.state.board!.transports["trp_heg_shuttle"]!.orbitalStackKind, "interception");
});

// T2-ORC-MOV-065: Live atomic whole-entry space.recoverDrift preserves attachment partition
oracle(65, "live atomic whole-entry space.recoverDrift preserves attachment partition", () => {
  const services = w2MakeServices();
  const driftFrame = { kind: "province_drift_recovery", frameId: "f_65" } as const;
  const state = w2MakeState({
    units: {
      u_1: w2MakeUnit("u_1", { status: "in_drift", planetId: null, driftSystemId: "sys_1", creationOrdinal: 1 }),
      u_2: w2MakeUnit("u_2", { status: "in_drift", planetId: null, driftSystemId: "sys_1", creationOrdinal: 2 }),
    },
    operatives: {
      op_lead: w2MakeOp("op_lead", { planetId: null, driftSystemId: "sys_1", currentMilitaryUnitId: "u_1", lane: "military_stack" }),
    },
    transports: {
      trp_shuttle: w2MakeTransport("trp_shuttle", { zone: "in_drift", planetId: null, driftSystemId: "sys_1", currentMilitaryUnitId: "u_1", ownerOperativeId: "op_lead" }),
    },
    province: {
      clock: { gameTurn: 2, strategicStage: "player_turn", playerTurnOrdinal: 3, turnSlot: 1, activeRole: "insurgent", phase: "interplanetary_movement", segment: "interplanetary_movement", interruptStack: [] },
      driftStacks: {
        d_entry: { severity: "minor", originSystemId: "sys_2", driftSystemId: "sys_1", enteredPlayerTurnOrdinal: 1, memberUnitIds: ["u_1", "u_2"], operativeIds: ["op_lead"], transportIds: ["trp_shuttle"] },
      },
      driftRecoveryEligibleStackIds: ["d_entry"],
      cargoByCarrier: {}, sovereigns: {},
    },
  });

  // Partial subset rejected
  assert.equal(handleProvinceDriftRecoveryFrame(state, driftFrame, services, {
    kind: "action", role: "insurgent",
    action: { kind: "space.recoverDrift", payload: { mover: { kind: "military_stack", unitIds: ["u_1"] }, targetSystemId: "sys_1", destination: { kind: "orbit", planetId: "pln_1" } } },
  }).step.kind, "fault");

  // Whole entry recovered atomically, preserving attachments
  const ok = handleProvinceDriftRecoveryFrame(state, driftFrame, services, {
    kind: "action", role: "insurgent",
    action: { kind: "space.recoverDrift", payload: { mover: { kind: "military_stack", unitIds: ["u_1", "u_2"], escortOperativeIds: ["op_lead"], escortTransportIds: ["trp_shuttle"] }, targetSystemId: "sys_1", destination: { kind: "orbit", planetId: "pln_1" } } },
  });
  assert.equal(ok.step.kind, "complete");
  const b = ok.state.board!;
  assert.equal(b.units["u_1"]!.status, "in_orbit");
  assert.equal(b.units["u_2"]!.status, "in_orbit");
  assert.equal(b.operatives["op_lead"]!.planetId, "pln_1");
  assert.equal(b.operatives["op_lead"]!.currentMilitaryUnitId, "u_1");
  assert.equal(b.transports["trp_shuttle"]!.zone, "in_orbit");
  assert.equal(b.transports["trp_shuttle"]!.currentMilitaryUnitId, "u_1");
  assert.deepEqual(b.province!.driftStacks, {});
});

// T2-ORC-MOV-066: Live partial-capacity Turn 1 hold -> save/import -> Turn 2 automatic requeue with zero STRANDED_IN_TRANSIT
oracle(66, "live partial-capacity Turn 1 hold -> save/import -> Turn 2 automatic requeue with zero STRANDED_IN_TRANSIT", () => {
  const f = w2EconomyFixture({
    policy: "off_map_entry_turn1",
    insurgentFp: 0,
    roster: { operativeIds: ["op_1", "op_2"], transportIds: ["trp_1", "trp_2"] },
    transports: [
      { id: "trp_1", ownerOperativeId: "op_1", passengers: 2, damaged: false },
      { id: "trp_2", ownerOperativeId: "op_2", passengers: 2, damaged: true },
    ],
  });
  // Setup creates the transport instances, so apply damage after roster placement.
  assert.equal(f.step(), "complete");
  const board = f.board();
  f.setState({ ...f.getState(), frameStack: [], board: { ...board, transports: {
    ...board.transports, trp_2: { ...board.transports["trp_2"]!, damaged: true },
  } } });
  const liveKernel = { ...f.kernel, intents: createMockIntentKernel() };
  const host = new LocalGameHost(f.getState(), { kernel: liveKernel });
  assert.deepEqual(host.bootstrap(), { ok: true });

  const submit = (h: LocalGameHost, role: Role, payload: Record<string, unknown>) => {
    const req = h.getWireDecisionRequest(role)!;
    assert.ok(req, `expected prompt for ${role}`);
    const res = h.submitSessionDecision(role, { decisionToken: req.decisionToken, action: { kind: req.kind, payload } });
    assert.ok(res.ok, `${req.kind}: ${JSON.stringify(res)}`);
    return req.kind;
  };

  // Turn 1: pass purchase, commit trp_1 (op_1), holding op_2 + unusable trp_2
  assert.equal(submit(host, "insurgent", { role: "insurgent", pass: true }), "province.purchaseUnits");
  assert.equal(submit(host, "insurgent", {
    role: "insurgent", deploymentKind: "personal_off_map_manifest", placements: [],
    personalEntryOrders: [{ transportId: "trp_1", pilotId: "op_1", passengerIds: [] }],
  }), "province.deployReinforcements");
  assert.equal(submit(host, "insurgent", { role: "insurgent", pass: true }), "province.upgradePdb");
  assert.equal(submit(host, "insurgent", { role: "insurgent", pass: true }), "space.move");

  // op_1 enters in character_movement via space.hyperjump on entry route
  assert.equal(submit(host, "insurgent", {
    mover: { kind: "personal_transport", transportId: "trp_1", pilotId: "op_1", passengerIds: [], entryRouteId: "route_1" },
    fromSystemId: "ext_0", toSystemId: "sys_1", destination: { kind: "orbit", planetId: "home" },
  }), "space.hyperjump");
  assert.equal(submit(host, "insurgent", { role: "insurgent", pass: true }), "ops.move");

  // Save/import and verify zero STRANDED_IN_TRANSIT / OPERATIVE_INVALID_TRANSPORT
  const save = host.exportScv3Save({ slotId: "mov66", publicationId: "province_mov66_pub_01", generation: 1 });
  const restored = new LocalGameHost(f.getState(), { kernel: liveKernel });
  assert.deepEqual(restored.bootstrap(), { ok: true });
  restored.importScv3Save(save);
  assert.equal(restored.getStateHash(), host.getStateHash());
  assert.deepEqual(checkStateInvariants(restored.getStateSnapshot()), { ok: true });

  // Finish Turn 1 (insurgent landings + hegemony turn) to reach Turn 2 insurgent reinforcements_and_fp
  assert.equal(submit(restored, "insurgent", { role: "insurgent", pass: true }), "landing.surfaceMove");
  for (const expected of ["province.purchaseUnits", "province.upgradePdb", "space.move", "landing.surfaceMove"]) {
    assert.equal(submit(restored, "hegemony", { role: "hegemony", pass: true }), expected);
  }
  assert.equal(restored.getStateSnapshot().turn, 2);
  assert.equal(submit(restored, "insurgent", { role: "insurgent", pass: true }), "province.purchaseUnits");
  // Turn 2 MUST automatically requeue held op_2 + trp_2 with province.deployReinforcements!
  const t2Next = restored.getWireDecisionRequest("insurgent")!;
  assert.equal(t2Next.kind, "province.deployReinforcements");
  const requeued = (restored.getStateSnapshot().board as ProvinceBoard).province.pendingOffMapEntryByRole?.insurgent;
  assert.deepEqual(requeued, { operativeIds: ["op_2"], transportIds: ["trp_2"] });
});

// T2-ORC-MOV-067: Live rebellion.purchase two-identical-unit bounded-multiset regression
oracle(67, "live rebellion.purchase two-identical-unit bounded-multiset regression", () => {
  const h = createWs3aTestHarness("scn_test_early", 77);
  const civicDef: UnitTemplateDef = {
    id: "unit_ins_civic", name: "Civic Cell", role: "insurgent", category: "insurgent_garrison",
    unitClass: "garrison", environCombat: 1, spaceCombat: 0, mobile: false, hiddenStrength: true,
    forcePointCost: 1, availableTiers: ["star_system", "province"],
    provinceOverrides: { purchasableEnvironTypes: ["urban"], recruitmentSources: ["setup", "local_rebellion"] },
  };
  const campaign: CampaignPack = { ...h.campaign, units: [...h.campaign.units, civicDef] };
  const services: HandlerServices = {
    ...h.services,
    context: {
      ...h.services.context,
      campaign,
      ruleset: { ...h.services.context.ruleset, config: { ...h.services.context.ruleset.config, tier: "province" } },
    },
  };
  const b = h.state.board!;
  const state: GameState = {
    ...h.state,
    board: {
      ...b,
      province: {
        clock: { gameTurn: 1, strategicStage: "player_turn", playerTurnOrdinal: 1, turnSlot: 1, activeRole: "insurgent", phase: "active_missions", segment: "active_missions", interruptStack: [] },
        economy: {
          forcePointsByRole: { insurgent: 5, hegemony: 5 },
          poolRemainingByTemplate: { unit_ins_civic: 2 },
        },
        orbits: {}, driftStacks: {}, cargoByCarrier: {}, sovereigns: {},
      },
    },
  };
  const frame: RebellionSpawnFrame = {
    kind: "rebellion_spawn", frameId: "f_reb_67", planetId: "planet_01",
    remainingPlacementEnvironIds: ["env_01_urban"], withheldUnitIds: [],
    placedCombatEnvironIds: [], fpByEnviron: { env_01_urban: 4 },
  };
  // Purchasing 3 identical units when pool=2 is rejected
  const overPool = rebellionSpawnFrameHandler(state, frame, services, {
    kind: "action", role: "insurgent",
    action: { kind: "rebellion.purchase", payload: { environId: "env_01_urban", unitTemplateIds: ["unit_ins_civic", "unit_ins_civic", "unit_ins_civic"] } },
  });
  assert.equal(overPool.step.kind, "fault");

  // Purchasing 2 identical units within pool=2 and FP=4 succeeds and spawns 2 units
  const ok = rebellionSpawnFrameHandler(state, frame, services, {
    kind: "action", role: "insurgent",
    action: { kind: "rebellion.purchase", payload: { environId: "env_01_urban", unitTemplateIds: ["unit_ins_civic", "unit_ins_civic"] } },
  });
  assert.equal(ok.step.kind, "complete");
  const spawned = Object.values(ok.state.board!.units).filter(u => u.templateId === "unit_ins_civic");
  assert.equal(spawned.length, 2);
});

// T2-ORC-MOV-068: Live Seg 4 intercepted-stack mobility bar and paired surface-move vs orbital-descent cases
oracle(68, "live Seg 4 intercepted-stack mobility bar and paired surface-move vs orbital-descent cases", () => {
  const services = w2MakeServices();
  const state = w2MakeState({
    planets: {
      pln_1: { id: "pln_1", controlState: "insurgent_controlled", loyalty: 0, coupMarker: false, pdbLevel: 0, pdbStatus: "down", popularSurgeEnvironId: null, environIds: ["env_a", "env_b"] },
    },
    units: {
      u_pinned: w2MakeUnit("u_pinned", { status: "in_orbit", planetId: "pln_1", orbitalStackKind: "interception", creationOrdinal: 1 }),
      u_free: w2MakeUnit("u_free", { status: "in_orbit", planetId: "pln_1", orbitalStackKind: "unintercepted", creationOrdinal: 2 }),
      u_surf: w2MakeUnit("u_surf", { status: "on_map", environId: "env_a", planetId: null, orbitalStackKind: null, movedThisSegment: true, creationOrdinal: 3 }),
    },
  }, "surface_movement_and_landings", "insurgent");
  const f: ProvinceLandingBlockadeFrame = { kind: "province_landing_blockade", frameId: "f_68" };
  const s0 = handleProvinceLandingBlockadeFrame(state, f, services, { kind: "enter" });
  const f0 = (s0.step as { frame: ProvinceLandingBlockadeFrame }).frame;

  // Intercepted stack barred from orbital descent
  assert.equal(handleProvinceLandingBlockadeFrame(s0.state, f0, services, {
    kind: "action", role: "insurgent",
    action: { kind: "landing.surfaceMove", payload: { planetId: "pln_1", origin: { kind: "orbit", planetId: "pln_1" }, targetEnvironId: "env_a", landingUnitIds: ["u_pinned"] } },
  }).step.kind, "fault");

  // Unintercepted orbital unit descends cleanly
  const s1 = handleProvinceLandingBlockadeFrame(s0.state, f0, services, {
    kind: "action", role: "insurgent",
    action: { kind: "landing.surfaceMove", payload: { planetId: "pln_1", origin: { kind: "orbit", planetId: "pln_1" }, targetEnvironId: "env_a", landingUnitIds: ["u_free"] } },
  });
  assert.equal(s1.step.kind, "await");
  assert.equal(s1.state.board!.units["u_free"]!.status, "on_map");

  // Surface unit with Seg 1 movedThisSegment=true can perform 1 Seg 4 surface move; 2nd Seg 4 move rejected
  const s2 = handleProvinceLandingBlockadeFrame(s1.state, (s1.step as { frame: ProvinceLandingBlockadeFrame }).frame, services, {
    kind: "action", role: "insurgent",
    action: { kind: "landing.surfaceMove", payload: { planetId: "pln_1", origin: { kind: "environ", environId: "env_a" }, targetEnvironId: "env_b", landingUnitIds: ["u_surf"] } },
  });
  assert.equal(s2.step.kind, "await");
  assert.equal(s2.state.board!.units["u_surf"]!.environId, "env_b");
  assert.equal(handleProvinceLandingBlockadeFrame(s2.state, (s2.step as { frame: ProvinceLandingBlockadeFrame }).frame, services, {
    kind: "action", role: "insurgent",
    action: { kind: "landing.surfaceMove", payload: { planetId: "pln_1", origin: { kind: "environ", environId: "env_b" }, targetEnvironId: "env_a", landingUnitIds: ["u_surf"] } },
  }).step.kind, "fault");
});

// T2-ORC-MOV-069: Live purchaseDeploymentMode and allowDirectDescentFromInterplanetary paired profile cases
oracle(69, "live purchaseDeploymentMode and allowDirectDescentFromInterplanetary paired profile cases", () => {
  // 1) purchaseDeploymentMode: tier_source_specific (orbit allowed) vs surface_only (orbit rejected, surface allowed)
  for (const mode of ["tier_source_specific", "surface_only"] as const) {
    const f = w2EconomyFixture({ purchaseDeploymentMode: mode, hegemonyFp: 6 });
    f.setTurn("hegemony", 1);
    assert.equal(f.step(), "province.purchaseUnits");
    assert.equal(f.step("province.purchaseUnits", {
      source: "turn_fp", purchases: [{ unitTemplateId: "u_heg_ship", count: 1, environType: "urban" }],
    }), "province.deployReinforcements");
    const ids = pendingBatch(f.board())!.unitIds;
    const orbRes = f.step("province.deployReinforcements", {
      deploymentKind: "staged_purchase", placements: [{ unitIds: ids, destination: { kind: "orbit", planetId: "capital" } }],
    });
    assert.equal(orbRes, mode === "surface_only" ? "fault" : "province.purchaseUnits");
    if (mode === "surface_only") {
      assert.equal(f.step("province.deployReinforcements", {
        deploymentKind: "staged_purchase", placements: [{ unitIds: ids, destination: { kind: "environ", environId: "capital_e" } }],
      }), "province.purchaseUnits");
    }
  }

  // 2) allowDirectDescentFromInterplanetary: true vs false on live space.move
  for (const allowed of [true, false]) {
    const services = w2MakeServices({ corrections: { allowDirectDescentFromInterplanetary: allowed } });
    const moveFrame = { kind: "province_interplanetary_move", frameId: "f_69" } as const;
    const st = w2MakeState({
      units: { u_1: w2MakeUnit("u_1", { status: "in_orbit", planetId: "pln_1" }) },
    });
    const out = handleProvinceInterplanetaryMoveFrame(st, moveFrame, services, {
      kind: "action", role: "insurgent",
      action: { kind: "space.move", payload: { unitIds: ["u_1"], destination: { kind: "environ", planetId: "pln_1b", environId: "env_1b" } } },
    });
    assert.equal(out.step.kind === "fault", !allowed);
  }
});

// T2-ORC-MOV-070: Live asymmetric blockingRole landingPriorityOrder and VAR-EO-06 across both role orientations
oracle(70, "live asymmetric blockingRole landingPriorityOrder and VAR-EO-06 across both role orientations", () => {
  for (const movingRole of ["insurgent", "hegemony"] as const) {
    const blockingRole: Role = movingRole === "insurgent" ? "hegemony" : "insurgent";
    const moverTpl = movingRole === "insurgent" ? "tpl_ins_mob" : "tpl_heg_mob";
    const blockerTpl = blockingRole === "insurgent" ? "tpl_ins_mob" : "tpl_heg_mob";
    const specTpl = blockingRole === "insurgent" ? "tpl_ins_spec" : "tpl_heg_spec";
    const gndTpl = blockingRole === "insurgent" ? "tpl_ins_ground" : "tpl_heg_ground";

    for (const varEo06 of [false, true]) {
      const services = w2MakeServices({ variantFlags: { alternateLandingBlockadeEligibility: varEo06 } });
      const state = w2MakeState({
        planets: {
          pln_1: { id: "pln_1", controlState: movingRole === "insurgent" ? "insurgent_controlled" : "hegemony_controlled", loyalty: 0, coupMarker: false, pdbLevel: 0, pdbStatus: "down", popularSurgeEnvironId: null, environIds: ["env_a"] },
        },
        units: {
          m1: w2MakeUnit("m1", { role: movingRole, templateId: moverTpl, creationOrdinal: 1 }),
          m2: w2MakeUnit("m2", { role: movingRole, templateId: moverTpl, creationOrdinal: 2 }),
          m3: w2MakeUnit("m3", { role: movingRole, templateId: moverTpl, creationOrdinal: 3 }),
          b_free: w2MakeUnit("b_free", { role: blockingRole, templateId: blockerTpl, orbitalStackKind: "unintercepted", creationOrdinal: 4 }),
          b_pin: w2MakeUnit("b_pin", { role: blockingRole, templateId: blockerTpl, orbitalStackKind: "interception", creationOrdinal: 5 }),
          b_spec: w2MakeUnit("b_spec", { role: blockingRole, templateId: specTpl, orbitalStackKind: "unintercepted", creationOrdinal: 6 }),
          b_cargo: w2MakeUnit("b_cargo", { role: blockingRole, templateId: gndTpl, status: "loaded_cargo", carrierUnitId: "b_free", creationOrdinal: 7 }),
        },
      }, "surface_movement_and_landings", movingRole);
      const f: ProvinceLandingBlockadeFrame = { kind: "province_landing_blockade", frameId: "f_70" };
      const s0 = handleProvinceLandingBlockadeFrame(state, f, services, { kind: "enter" });
      const s1 = handleProvinceLandingBlockadeFrame(s0.state, (s0.step as { frame: ProvinceLandingBlockadeFrame }).frame, services, {
        kind: "action", role: movingRole,
        action: { kind: "landing.surfaceMove", payload: { planetId: "pln_1", origin: { kind: "orbit", planetId: "pln_1" }, targetEnvironId: "env_a", landingUnitIds: ["m1", "m2", "m3"] } },
      });
      assert.equal(s1.step.kind, "await");
      assert.equal(s1.step.decision.mode === "single" && s1.step.decision.prompt.kind, "landing.blockadeSelect");
      const candCount = s1.step.decision.mode === "single" ? s1.step.decision.prompt.context["publicEnemyBlockCandidateCount"] : -1;
      assert.equal(candCount, varEo06 ? 3 : 2);

      // Submit priority order [m3, m1, m2]: 1 blocked without VAR-EO-06 (m2), 2 blocked with VAR-EO-06 (m1, m2)
      const s2 = handleProvinceLandingBlockadeFrame(s1.state, (s1.step as { frame: ProvinceLandingBlockadeFrame }).frame, services, {
        kind: "action", role: movingRole,
        action: { kind: "landing.blockadeSelect", payload: { planetId: "pln_1", landingPriorityOrder: ["m3", "m1", "m2"] } },
      });
      assert.equal(s2.state.board!.units["m3"]!.status, "on_map");
      assert.equal(s2.state.board!.units["m2"]!.status, "in_orbit");
      assert.equal(s2.state.board!.units["m1"]!.status, varEo06 ? "in_orbit" : "on_map");
    }
  }
});

// T2-ORC-MOV-071: Live Seg 5 non-adjacent same-planet surface reaction and unblocked independent personal transport
oracle(71, "live Seg 5 non-adjacent same-planet surface reaction and unblocked independent personal transport", () => {
  const services = w2MakeServices({ variantFlags: { alternateLandingBlockadeEligibility: true } });
  const frame: ReactionFrame = {
    kind: "reaction", frameId: "f_71", reactingRole: "hegemony",
    eligibleDestinationIds: ["env_a"], consumedDestinationIds: [], currentDestinationId: null, usedMoverIds: [], reactionAllowed: false,
  };

  // 1) Non-adjacent same-planet surface reaction (env_c -> env_a, not adjacent in galaxy graph!) succeeds
  const surfState = w2MakeState({
    activeTurnPhase: "enemy_reaction",
    units: {
      u_ins: w2MakeUnit("u_ins", { status: "on_map", environId: "env_a", planetId: null, orbitalStackKind: null }),
      u_heg: w2MakeUnit("u_heg", { role: "hegemony", templateId: "tpl_heg_mob", status: "on_map", environId: "env_c", planetId: null, orbitalStackKind: null }),
    },
  }, "enemy_reaction", "insurgent");
  const s0 = reactionFrameHandler(surfState, frame, services, { kind: "enter" });
  const s1 = reactionFrameHandler(s0.state, (s0.step as { frame: ReactionFrame }).frame, services, {
    kind: "action", role: "hegemony",
    action: { kind: "reaction.move", payload: { destinationEnvironId: "env_a", unitId: "u_heg" } },
  });
  assert.equal(s1.step.kind, "complete");
  assert.equal(s1.state.board!.units["u_heg"]!.environId, "env_a");

  // 2) Orbit-origin independent personal transport with passengerIds is NOT blocked by opposing orbital military (even under VAR-EO-06)
  const orbState = w2MakeState({
    activeTurnPhase: "enemy_reaction",
    units: {
      u_ins: w2MakeUnit("u_ins", { status: "on_map", environId: "env_a", planetId: null, orbitalStackKind: null }),
      u_ins_orb: w2MakeUnit("u_ins_orb", { status: "in_orbit", planetId: "pln_1", orbitalStackKind: "unintercepted" }),
    },
    operatives: {
      op_heg_lead: w2MakeOp("op_heg_lead", { role: "hegemony", planetId: "pln_1", transportId: "trp_heg_shuttle", lane: "mission_stack" }),
      op_heg_pass: w2MakeOp("op_heg_pass", { role: "hegemony", planetId: "pln_1", transportId: null, lane: "mission_stack" }),
    },
    transports: {
      trp_heg_shuttle: w2MakeTransport("trp_heg_shuttle", { role: "hegemony", zone: "in_orbit", planetId: "pln_1", ownerOperativeId: "op_heg_lead" }),
    },
  }, "enemy_reaction", "insurgent");
  const o0 = reactionFrameHandler(orbState, frame, services, { kind: "enter" });
  const o1 = reactionFrameHandler(o0.state, (o0.step as { frame: ReactionFrame }).frame, services, {
    kind: "action", role: "hegemony",
    action: { kind: "reaction.move", payload: { destinationEnvironId: "env_a", operativeId: "op_heg_lead", transportId: "trp_heg_shuttle", passengerIds: ["op_heg_pass"] } },
  });
  assert.equal(o1.step.kind, "complete");
  assert.equal(o1.state.board!.operatives["op_heg_lead"]!.environId, "env_a");
  assert.equal(o1.state.board!.operatives["op_heg_pass"]!.environId, "env_a");
  assert.equal(o1.state.events?.some(e => e.kind === "reaction.blocked"), false);
});

// T2-ORC-MOV-072: Live Seg 1->Seg 3 double-move latch blocks second orbital move
oracle(72, "live Seg 1->Seg 3 double-move latch blocks second orbital move", () => {
  const services = w2MakeServices();
  const moveFrame = { kind: "province_interplanetary_move", frameId: "f_72" } as const;
  const st = w2MakeState({
    units: { u_1: w2MakeUnit("u_1", { status: "in_orbit", planetId: "pln_1" }) },
  });
  const first = handleProvinceInterplanetaryMoveFrame(st, moveFrame, services, {
    kind: "action", role: "insurgent",
    action: { kind: "space.move", payload: { unitIds: ["u_1"], destination: { kind: "orbit", planetId: "pln_1b" } } },
  });
  assert.equal(first.step.kind, "await");
  assert.equal(first.state.board!.units["u_1"]!.movedThisSegment, true);
  // Second orbital move (space.move or space.hyperjump) blocked
  assert.equal(handleProvinceInterplanetaryMoveFrame(first.state, moveFrame, services, {
    kind: "action", role: "insurgent",
    action: { kind: "space.move", payload: { unitIds: ["u_1"], destination: { kind: "orbit", planetId: "pln_1" } } },
  }).step.kind, "fault");
  assert.equal(handleProvinceInterplanetaryMoveFrame(first.state, moveFrame, services, {
    kind: "action", role: "insurgent",
    action: { kind: "space.hyperjump", payload: { mover: { kind: "military_stack", unitIds: ["u_1"] }, fromSystemId: "sys_1", toSystemId: "sys_2", destination: { kind: "orbit", planetId: "pln_2" } } },
  }).step.kind, "fault");
});

// T2-ORC-MOV-073: Live zero base.fire offered on Province landings (uses space.rakeFire instead)
oracle(73, "live zero base.fire offered on Province landings (uses space.rakeFire instead)", () => {
  const services = w2MakeServices();
  const st = w2MakeState({
    planets: {
      pln_1: { id: "pln_1", controlState: "hegemony_controlled", loyalty: 0, coupMarker: false, pdbLevel: 1, pdbStatus: "up", popularSurgeEnvironId: null, environIds: ["env_a"] },
    },
    units: { u_1: w2MakeUnit("u_1", { status: "in_orbit", planetId: "pln_1" }) },
  }, "surface_movement_and_landings", "insurgent");
  const f: ProvinceLandingBlockadeFrame = { kind: "province_landing_blockade", frameId: "f_73" };
  const s0 = handleProvinceLandingBlockadeFrame(st, f, services, { kind: "enter" });
  const s1 = handleProvinceLandingBlockadeFrame(s0.state, (s0.step as { frame: ProvinceLandingBlockadeFrame }).frame, services, {
    kind: "action", role: "insurgent",
    action: { kind: "landing.surfaceMove", payload: { planetId: "pln_1", origin: { kind: "orbit", planetId: "pln_1" }, targetEnvironId: "env_a", landingUnitIds: ["u_1"] } },
  });
  assert.equal(s1.step.kind, "await");
  assert.equal(s1.step.decision.mode, "single");
  assert.equal(s1.step.decision.prompt.kind, "space.rakeFire");
  assert.notEqual(s1.step.decision.prompt.kind, "base.fire");
  const s2 = handleProvinceLandingBlockadeFrame(s1.state, (s1.step as { frame: ProvinceLandingBlockadeFrame }).frame, services, {
    kind: "action", role: "hegemony", action: { kind: "space.rakeFire", payload: { fire: true } },
  });
  assert.ok(s2.state.events?.some(e => e.kind === "space.raking_fire_resolved"));
  assert.equal(s2.state.events?.some(e => e.kind === "defense_fire.resolved"), false);
});

// T2-ORC-MOV-074: Live space.reorganizeOrbit and widened ops.move save/import/replay parity
oracle(74, "live space.reorganizeOrbit and widened ops.move save/import/replay parity", () => {
  const f = w2EconomyFixture();
  const b = f.board();
  // Seed an interception stack in orbit of home + personal transport in orbit of home ready for widened ops.move -> surface
  const seeded: GameState = {
    ...f.getState(),
    phase: "orbit_reorganization",
    activeTurnRole: "insurgent",
    frameStack: [],
    board: {
      ...b,
      activeTurnPhase: "orbit_reorganization",
      units: {
        u_a: w2MakeUnit("u_a", { templateId: "u_cap1", planetId: "home", orbitalStackKind: "interception", creationOrdinal: 1 }),
        u_d: w2MakeUnit("u_d", { role: "hegemony", templateId: "u_heg_ship", planetId: "home", orbitalStackKind: "interception", creationOrdinal: 2 }),
      },
      operatives: {
        op_1: w2MakeOp("op_1", { planetId: "home", transportId: "trp_1", lane: "mission_stack", orbitalStackKind: "unintercepted" }),
      },
      transports: {
        trp_1: w2MakeTransport("trp_1", { planetId: "home", zone: "in_orbit", ownerOperativeId: "op_1", orbitalStackKind: "unintercepted" }),
      },
      province: {
        ...b.province,
        clock: { ...b.province.clock, phase: "orbit_reorganization", activeRole: "insurgent", strategicStage: "player_turn" },
        orbits: {
          ...b.province.orbits,
          home: {
            uninterceptedIdsByRole: { insurgent: [], hegemony: [] },
            interceptionStack: { committedByRole: { insurgent: ["u_a"], hegemony: ["u_d"] }, attackerRole: "hegemony" },
            pdbTemporarilySuppressed: false,
          },
        },
      },
    },
  };

  // 1) space.reorganizeOrbit via live LocalGameHost + save/import + replay parity
  const liveKernel = { ...f.kernel, intents: createMockIntentKernel() };
  const host1 = new LocalGameHost(seeded, { kernel: liveKernel });
  assert.deepEqual(host1.bootstrap(), { ok: true });
  const req1 = host1.getWireDecisionRequest("insurgent")!;
  assert.equal(req1.kind, "space.reorganizeOrbit");
  const r1 = host1.submitSessionDecision("insurgent", { decisionToken: req1.decisionToken, action: { kind: "space.reorganizeOrbit", payload: { planetId: "home" } } });
  assert.ok(r1.ok);
  assert.equal(host1.getStateSnapshot().board!.units["u_a"]!.orbitalStackKind, "unintercepted");
  assert.equal(host1.getStateSnapshot().board!.units["u_d"]!.orbitalStackKind, "unintercepted");

  const save1 = host1.exportScv3Save({ slotId: "mov74a", publicationId: "province_mov74a_pub_01", generation: 1 });
  const imp1 = new LocalGameHost(seeded, { kernel: liveKernel });
  assert.deepEqual(imp1.bootstrap(), { ok: true });
  imp1.importScv3Save(save1);
  assert.equal(imp1.getStateHash(), host1.getStateHash());

  const rep1 = new LocalGameHost(seeded, { kernel: liveKernel });
  assert.deepEqual(rep1.bootstrap(), { ok: true });
  for (const rec of host1.getActionLog()) assert.ok(rep1.replayRecordedAction(rec).ok);
  assert.equal(rep1.getStateHash(), host1.getStateHash());

  // 2) Widened ops.move (orbit -> surface) via live LocalGameHost + save/import + replay parity
  const charSeed: GameState = {
    ...seeded,
    phase: "character_movement",
    board: {
      ...seeded.board!,
      activeTurnPhase: "character_movement",
      units: {},
      province: {
        ...seeded.board!.province!,
        clock: { ...seeded.board!.province!.clock, phase: "character_movement" },
        orbits: {
          ...seeded.board!.province!.orbits,
          home: { uninterceptedIdsByRole: { insurgent: [], hegemony: [] }, interceptionStack: null, pdbTemporarilySuppressed: false },
        },
      },
    },
  };
  const host2 = new LocalGameHost(charSeed, { kernel: liveKernel });
  assert.deepEqual(host2.bootstrap(), { ok: true });
  const req2 = host2.getWireDecisionRequest("insurgent")!;
  assert.equal(req2.kind, "ops.move");
  const r2 = host2.submitSessionDecision("insurgent", {
    decisionToken: req2.decisionToken,
    action: {
      kind: "ops.move",
      payload: {
        mover: { kind: "personal_transport", transportId: "trp_1", pilotId: "op_1", passengerIds: [] },
        origin: { kind: "orbit", planetId: "home" },
        destination: { kind: "environ", planetId: "home", environId: "home_e" },
      },
    },
  });
  assert.ok(r2.ok);
  assert.equal(host2.getStateSnapshot().board!.operatives["op_1"]!.environId, "home_e");
  assert.equal(host2.getStateSnapshot().board!.transports["trp_1"]!.zone, "on_map");

  const save2 = host2.exportScv3Save({ slotId: "mov74b", publicationId: "province_mov74b_pub_01", generation: 1 });
  const imp2 = new LocalGameHost(charSeed, { kernel: liveKernel });
  assert.deepEqual(imp2.bootstrap(), { ok: true });
  imp2.importScv3Save(save2);
  assert.equal(imp2.getStateHash(), host2.getStateHash());

  const rep2 = new LocalGameHost(charSeed, { kernel: liveKernel });
  assert.deepEqual(rep2.bootstrap(), { ok: true });
  for (const rec of host2.getActionLog()) assert.ok(rep2.replayRecordedAction(rec).ok);
  assert.equal(rep2.getStateHash(), host2.getStateHash());
});
