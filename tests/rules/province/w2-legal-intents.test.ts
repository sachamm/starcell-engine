import assert from "node:assert/strict";
import test from "node:test";
import type { DecisionKind, ObservedState, PublicCatalog, VisiblePrompt } from "../../../engine/core/client.js";
import { TIER2_DECISION_KINDS } from "../../../engine/core/decisions.js";
import { createIntentKernel, listEligibleViewerItems } from "../../../engine/rules/legal/index.js";
import { createSyntheticPublicCatalog, DECISION_FIXTURES } from "../../fixtures/observed/index.js";

const kernel = createIntentKernel();
const base = createSyntheticPublicCatalog();
const system = base.systems[0]!, world = system.planets[0]!, env = world.environs[0]!;
const role = "insurgent" as const, planetId = world.id, environId = env.id;
const seat = DECISION_FIXTURES["ops.move"].observed;
const observed = seat.planets![0]!;
const ship = { id: "ship", name: "Ship", role, category: "line", mobile: true, hiddenStrength: false,
  environCombat: 3, spaceCombat: 3, forcePointCost: 2, availableTiers: ["province"] } as const;
const local = { ...ship, id: "local", environCombat: 2, spaceCombat: 1, environAffinity: "wild",
  provinceOverrides: { purchasableEnvironTypes: ["urban", "wild"] } } as const;
const catalog: PublicCatalog = {
  ...base, ruleset: { ...base.ruleset, tier: "province", allowStationaryOrbitalInterception: true,
    corrections: { ...base.ruleset.corrections, driftAllowsMaintenanceActions: true } },
  systems: [{ ...system, id: "a", spaceRoutes: [{ toSystemId: "b", jumpDistance: 1 }],
    offMapEntryRoutes: [{ routeId: "entry", externalSystemId: "outside", entrySystemId: "a", entryJumpDistance: 1 }],
    planets: [{ ...world, environs: [{ ...env, size: 6, resourceStarred: true }, { ...env, id: "other" }] }] },
    { ...system, id: "b", planets: [{ ...world, id: "remote", environs: [] }] }],
  units: [ship, local, { ...ship, id: "orbital", environCombat: 0 },
    { ...ship, id: "cargo", mobile: false, environCombat: 1, spaceCombat: 0 },
    { ...ship, id: "special", unitClass: "specialist_ambush" },
    { ...local, id: "elite", unitClass: "elite" }, { ...ship, id: "heavy", environCombat: 4 }],
  characters: [{ id: "pilot", name: "Pilot", navigation: 2, traits: [
    { trigger: "turn_start", effects: [{ kind: "heal_operatives" }] }] }] as unknown as PublicCatalog["characters"],
  transports: [{ id: "craft", passengers: 3 }] as unknown as PublicCatalog["transports"],
  possessions: [{ id: "kit", name: "Kit", classificationByProfile: { faq: {}, as_printed: {} },
    modes: [{ id: "mode", trigger: "passive", activationWindows: [{ turn: "any", phase: "mission" }] }] }] as unknown as PublicCatalog["possessions"],
  sovereigns: [{ id: "leader", name: "Leader", groundLeadership: 1 }] as unknown as NonNullable<PublicCatalog["sovereigns"]>,
  specialPurchaseCapsByRole: { insurgent: { elite: 1 }, hegemony: {} },
};
const unit = (unitId: string, templateId = "ship") => ({
  kind: "revealed_unit" as const, role, unitId, templateId, mobile: true, environCombat: 3, spaceCombat: 3,
});
const pilot = { id: "pilot", role, lane: "mission_stack", wounds: 0, transportId: "craft",
  ownedPossessionIds: ["kit"], disabledThisPhase: false, environId: null } as const;
const prisoner = { ...pilot, id: "held", role: "hegemony", lane: "prisoner", transportId: null } as const;
const box = { military: [unit("one"), unit("two"), unit("ambush", "special"), unit("zero", "orbital")],
  operatives: [pilot, prisoner], transports: [{ id: "craft", currentMilitaryUnitId: null }] };
const economy = { unitPoolRemaining: { ship: 4, local: 2, elite: 2, heavy: 2, cargo: 1, orbital: 1 } };
const province = { economy, orbits: { [planetId]: box },
  sovereigns: { leader: { controller: role, status: "summoned", location: { environId } } },
  setupPool: ["ship", "cargo", "orbital", "special"].map(templateId => ({ id: templateId, templateId })),
  driftStacks: { group: { driftSystemId: "a", severity: "deep", military: [unit("d1"), unit("d2")], operatives: [] } } };
const surface = { ...observed.environs[0]!, military: [unit("carrier"), unit("ground", "cargo"),
  unit("bad", "orbital"), { ...unit("loaded"), loadedGroundUnitIds: ["inside"] }] };
const planet = { ...observed, actualController: role, controlState: "insurgent_controlled",
  pdbStatus: "down", environs: [surface] } as const;
const view = { ...seat, viewerRole: role, phase: "interplanetary_movement", planets: [planet], province };
type Data = Record<string, unknown>;
function check(kind: DecisionKind, context: Data, payload: Data, expected = true,
  snapshot: ObservedState = view, rules = catalog) {
  const prompt: VisiblePrompt = { kind, role: snapshot.viewerRole, promptId: "choice", context };
  const actions = kernel.legalFor(snapshot, prompt, rules);
  assert.equal(actions.mode, "composed");
  const { builder } = actions;
  const message = kind + " " + JSON.stringify(payload);
  assert.equal(builder.describe(payload).canCommit, expected, message);
  const action = builder.build(payload);
  assert.equal(action !== null, expected, message);
  assert.equal(kernel.validateIntent(snapshot, prompt, action ?? { kind, payload }, rules).valid, expected, message);
  return action;
}
const orbit = { kind: "orbit", planetId }, remote = { kind: "orbit", planetId: "remote" };
const mover = { kind: "military_stack", unitIds: ["one"] };
const personal = { transportId: "craft", pilotId: "pilot", passengerIds: [] };
const jump = { mover, fromSystemId: "a", toSystemId: "b", destination: remote };
const battleId = "battle", crossingId = "crossing", eligibleUnitIds = ["one", "two"];
const budget = { role, turn: 1, availableFp: 6 };
const setup = { ...view, phase: "setup_purchase_deploy" };
const line = { unitTemplateId: "local", count: 1, environType: "urban" };
const buy = { role, source: "setup_fp", purchases: [line] };
const entry = { kind: "off_map_entry", entryRouteId: "entry", entrySystemId: "a",
  targetSystemId: "a", targetPlanetId: planetId, destination: orbit };
const staged = { role, deploymentKind: "staged_purchase" };
const source = { kind: "space_battle", battleId };
const loss = { lossSource: source, eligibleUnitIds, lossCeiling: 4, maxFeasibleRemoval: 3 };
const intercept = { planetId, interceptorUnitIds: eligibleUnitIds };
const stationary = { planetId, eligibleUnitIds, eligibleTargetStackIds: ["vh_t_1"] };

const cases: readonly [DecisionKind, Data, Data, Data][] = [
  ["province.purchaseUnits", budget, { ...buy, source: "off_map_fp" }, buy],
  ["province.upgradePdb", { role, availableFp: 3, eligiblePdbPlanetIds: [planetId] },
    { role, planetId, action: "raise_level" }, { role, planetId, action: "skip" }],
  ["province.deployReinforcements", { role, queuedReinforcementCount: 1 },
    { ...staged, placements: [{ unitIds: ["ship"], destination: entry }] }, { ...staged, placements: [] }],
  ["hq.setupSelect", { eligibleEnvironIds: [environId] }, { planetId, environId }, { planetId, environId: "other" }],
  ["space.move", { eligibleUnitIds: ["carrier"] }, { unitIds: ["carrier"], origin: { kind: "environ", environId },
    destination: orbit, stopInOrbit: true }, { mover, destination: remote }],
  ["space.hyperjump", { eligibleUnitIds }, jump, { ...jump, waypointSystemIds: ["missing"] }],
  ["space.recoverDrift", { eligibleUnitIds: ["d1", "d2"] },
    { mover: { ...mover, unitIds: ["d1", "d2"] }, targetSystemId: "a", destination: orbit },
    { mover: { ...mover, unitIds: ["d1"] }, targetSystemId: "a", destination: orbit }],
  ["space.interceptEntryExit", { planetId, eligibleUnitIds, enteringStackId: "in", crossingId },
    { ...intercept, enteringStackId: "in", crossingId }, { ...intercept, enteringStackId: "in", crossingId: "old" }],
  ["space.interceptStationary", stationary, { ...intercept, targetStackId: "vh_t_1" }, { ...intercept, targetStackId: "one" }],
  ["space.declareBattle", { planetId, targetKind: "pdb" }, { planetId, targetKind: "pdb" }, { planetId, targetKind: "open_fleet" }],
  ["space.nameLeader", { battleId, eligibleOperativeIds: ["pilot"] }, { battleId, leaderId: "pilot" }, { battleId, leaderId: "held" }],
  ["space.combatPosture", { battleId, mode: "fleet_aid_for_pdb", eligibleUnitIds },
    { battleId, mode: "fleet_aid_for_pdb", aidingUnitIds: ["one"] },
    { battleId, mode: "fleet_aid_for_pdb", aidingUnitIds: ["one", "one"] }],
  ["space.allocateLosses", loss, { source, selectedUnitIds: ["one"] }, { source, selectedUnitIds: eligibleUnitIds }],
  ["space.fleetDetachAttack", { planetId, transportId: "craft" },
    { planetId, targetTransportId: "craft", attemptBreakOff: true }, { planetId, targetTransportId: "craft" }],
  ["space.rakeFire", { planetId, crossingId }, { planetId, crossingId, fire: true }, { planetId, crossingId: "old", fire: true }],
  ["space.reorganizeOrbit", { planetId }, { planetId }, { planetId: "remote" }],
  ["space.loadTransport", {}, { carrierUnitId: "carrier", groundUnitId: "ground" }, { carrierUnitId: "bad", groundUnitId: "ground" }],
  ["space.unloadTransport", {}, { carrierUnitId: "loaded", groundUnitId: "inside" }, { carrierUnitId: "loaded", groundUnitId: "ground" }],
  ["space.transferCharacters", { eligibleOperativeIds: ["pilot"] },
    { operativeId: "pilot", destination: { kind: "military_unit", unitId: "one" } },
    { operativeId: "pilot", destination: { kind: "military_unit", unitId: "ambush" } }],
  ["landing.surfaceMove", { planetId }, { planetId, origin: orbit, targetEnvironId: environId, landingUnitIds: ["one"] },
    { planetId, origin: orbit, targetEnvironId: environId, landingUnitIds: ["zero"] }],
  ["landing.blockadeSelect", { planetId, eligibleUnitIds }, { planetId, landingPriorityOrder: ["two", "one"] },
    { planetId, landingPriorityOrder: ["one", "one"] }],
  ["landing.determinedAssault", { environId, eligibleUnitIds: ["carrier"] }, { declare: true }, { declare: 1 }],
];
for (const [kind, context, good, bad] of cases) test(kind + " validates the composed action", () => {
  check(kind, context, good);
  check(kind, context, bad, false);
  check(kind, context, { ...good, surplus: 1 }, false);
});

test("all remaining Province decisions are unavailable", () => {
  const remaining = TIER2_DECISION_KINDS.filter(k => !cases.some(([kind]) => k === kind));
  assert.equal(remaining.length, 5);
  for (const kind of remaining) check(kind, {}, { pass: true }, false);
});

test("stationary interception accepts only the offered viewer alias", () => {
  const kind = "space.interceptStationary";
  const legal = kernel.legalFor(view, { kind, role, promptId: "scope", context: stationary }, catalog);
  assert.equal(legal.mode, "composed");
  const chosen = legal.builder.describe({}).options.find(o => o.data?.["targetStackId"] === "vh_t_1");
  assert.deepEqual(check(kind, stationary, chosen!.data!)?.payload, { ...intercept, targetStackId: "vh_t_1" });
  for (const key of ["one", "stack_1", "vh_u_1", "vh_t_0", "vh_t_01"])
    check(kind, { ...stationary, eligibleTargetStackIds: [key] }, { ...intercept, targetStackId: key }, false);
  check(kind, stationary, { ...intercept, targetStackId: "vh_t_2" }, false);
});

test("purchases aggregate pool and cap consumption by template across distinct terrain lines", () => {
  const purchase = (purchases: Data[], ok: boolean) => check("province.purchaseUnits", budget, { ...buy, purchases }, ok, setup);
  const wild = { ...line, environType: "wild" };
  purchase([line, wild], true);
  purchase([line, line], false);
  purchase([line, { ...wild, count: 2 }], false);
  purchase([{ ...line, unitTemplateId: "elite" }], false);
  purchase([{ unitTemplateId: "local", count: 1 }], false);
  purchase([], true);
  check("province.purchaseUnits", budget, { ...buy, source: "off_map_fp",
    purchases: [line, wild].map(l => ({ ...l, unitTemplateId: "elite" })) }, false);
  check("province.purchaseUnits", { ...budget, turn: 2 }, buy, false, setup);
  check("province.purchaseUnits", { ...budget, availableFp: 1 }, buy, false, setup);
  check("province.purchaseUnits", budget, { ...buy, role: "hegemony" }, false, setup);
});

test("rebellion allows a bounded multi-terrain multiset, including starred choices", () => {
  const localBuy = (unitTemplateIds: string[], ok: boolean) => check("rebellion.purchase",
    { environId, availableFp: 6 }, { environId, unitTemplateIds }, ok);
  localBuy(["local", "local"], true);
  localBuy(["local", "local", "local"], false);
  localBuy(["elite"], false);
  localBuy(["heavy"], true);
});

test("entry orders partition units, pilots and ships and require surface-capable carriers", () => {
  const deploy = (carrierUnitId: string, ok: boolean, duplicate = false) => {
    const placement = { unitIds: [carrierUnitId, "cargo"], destination: { ...entry,
      cargoAssignments: [{ carrierUnitId, groundUnitId: "cargo" }] } };
    check("province.deployReinforcements", { role }, { ...staged, placements: duplicate ? [placement, placement] : [placement] }, ok);
  };
  deploy("ship", true);
  deploy("ship", false, true);
  deploy("orbital", false);
  const manifest = { role, deploymentKind: "personal_off_map_manifest", placements: [], personalEntryOrders: [personal] };
  check("province.deployReinforcements", { role }, manifest);
  check("province.deployReinforcements", { role }, { ...manifest, personalEntryOrders: [personal, personal] }, false);
  for (const key of ["special", "ship"]) check("province.deployReinforcements", { role },
    { ...staged, placements: [{ unitIds: [key], destination: { ...entry, escortTransportIds: ["craft"] } }] }, key === "ship");
});

test("base upgrades observe setup restrictions, remaining allowance and control", () => {
  const ctx = { role, eligiblePdbPlanetIds: [planetId], availableFp: 4 };
  const action = { role, planetId, action: "place_up" };
  const spent = { ...view, province: { ...province, economy: { pdbUpgradesThisTurn: { [planetId]: 3 } } } };
  check("province.upgradePdb", ctx, action, false, setup);
  check("province.upgradePdb", ctx, action, true, spent);
  check("province.upgradePdb", ctx, { ...action, action: "raise_level" }, false, spent);
  check("province.upgradePdb", { ...ctx, availableFp: 0 }, { ...action, action: "reduce_level" });
  const rebel = { ...view, planets: [{ ...planet, controlState: "rebellion", actualController: "neither" }] } as const;
  check("province.upgradePdb", ctx, action, true, rebel);
  check("province.upgradePdb", ctx, { ...action, action: "raise_level" }, false, rebel);
  check("province.upgradePdb", ctx, action, false, view, { ...catalog, ruleset: { ...catalog.ruleset,
    corrections: { ...catalog.ruleset.corrections, capitalLossLocksPdbPosture: true } } });
});

test("nested flight declarations, compulsory drift, route and navigation constraints", () => {
  const shipMover = { ...personal, kind: "personal_transport" };
  for (const moving of [mover, shipMover]) {
    check("space.hyperjump", {}, { ...jump, mover: { ...moving, declaredItemIds: [] } });
    check("space.hyperjump", {}, { ...jump, mover: moving, declaredItemIds: [] }, false);
    check("space.hyperjump", {}, { ...jump, mover: { ...moving, declaredItemIds: ["kit", "kit"] } }, false);
  }
  check("space.hyperjump", {}, { ...jump, mover: { ...shipMover, entryRouteId: "entry" }, fromSystemId: "outside" });
  check("space.hyperjump", { concealedNav2DeclaredThisSegment: true },
    { ...jump, mover: { ...mover, useConcealedNav2: false } }, false);
  check("space.hyperjump", {}, { ...jump, mover: { ...mover, unitIds: ["ambush"], escortTransportIds: ["craft"] } }, false);
  check("space.recoverDrift", {}, { pass: true }, false);
  check("space.recoverDrift", {}, { mover: { ...mover, unitIds: ["d1", "d2"] }, targetSystemId: "b", destination: remote }, false);
  check("ops.move", {}, { mover: shipMover, origin: orbit, destination: { kind: "environ", planetId, environId } });
  check("space.move", {}, { pass: true });
});

test("guards must be offered, unique and in the same stack", () => {
  const ctx = { prisonerIds: ["held"] }, a = { prisonerId: "held", guardId: "one" };
  check("ops.prisoners", ctx, { assignments: [a] });
  check("ops.prisoners", ctx, { assignments: [a, { ...a, guardId: "two" }] }, false);
  check("ops.prisoners", { prisonerIds: [] }, { assignments: [a] }, false);
  check("ops.prisoners", ctx, { assignments: [{ ...a, guardId: "d1" }] }, false);
  check("ops.prisoners", ctx, { assignments: [{ ...a, extra: 1 }] }, false);
});

test("drift healing never crosses entries in the same system", () => {
  const medic = { medicOperativeId: "pilot" };
  const wounded = { ...pilot, id: "hurt", wounds: 1, transportId: null };
  const stack = { military: [], driftSystemId: "a", operatives: [pilot, wounded] };
  const together = { ...view, province: { driftStacks: { group: stack } } };
  const separate = { ...view, province: { driftStacks: {
    first: { ...stack, operatives: [pilot] }, second: { ...stack, operatives: [wounded] } } } };
  check("turn.heal", {}, medic, true, together);
  check("turn.heal", {}, medic, false, separate);
  check("turn.heal", {}, medic, false, together, { ...catalog, ruleset: { ...catalog.ruleset,
    corrections: { ...catalog.ruleset.corrections, driftAllowsMaintenanceActions: false } } });
  const orbital = { ...view, province: { orbits: { [planetId]: stack } } };
  check("turn.heal", {}, medic, true, orbital);
});

test("orbital possessions use the Province activation phase and exclude inoperative items", () => {
  const items = (inoperativePossessionIds: string[]) => {
    const snapshot = { ...view, phase: "active_missions", province: { ...province, inoperativePossessionIds } };
    return listEligibleViewerItems(snapshot, catalog, role, ["passive"], { planetId });
  };
  assert.equal(items([]).length, 1);
  assert.equal(items(["kit"]).length, 0);
});

test("ground leaders and assault use the observed Province roster", () => {
  check("combat.nameLeader", { environId }, { leaderId: "leader" });
  check("combat.declare", { environId, stage: "determined_assault", eligibleUnitIds: ["ground"] }, { declare: true }, false);
  check("landing.determinedAssault", { environId, eligibleUnitIds: ["ground"] }, { declare: true }, false, view,
    { ...catalog, ruleset: { ...catalog.ruleset, variantFlags: { ...catalog.ruleset.variantFlags, largeBattleCasualtyScaling: true } } });
});

test("free parity repair remains available only on the original tier", () => {
  const ctx = { eligiblePdbPlanetIds: [planetId] }, repair = { repairBaseId: planetId };
  check("ops.begin_movement", ctx, repair, false);
  check("ops.begin_movement", ctx, repair, true, view, base);
  check("space.move", {}, { pass: true }, false, seat, base);
});

test("the movement hub honors its offered kinds and prior actions", () => {
  const context = { availableKinds: ["space.move", "space.hyperjump"], eligibleUnitIds };
  const prompt: VisiblePrompt = { kind: "space.move", role, promptId: "hub", context };
  const validate = (kind: DecisionKind) => kernel.validateIntent(view, prompt, { kind, payload: jump }, catalog).valid;
  assert.equal(validate("space.hyperjump"), true);
  assert.equal(validate("ops.move"), false);
  const ledger = { ...view, province: { ...province, preMoveLedger: {
    loadedPairKeys: ["carrier:ground"], visitedTransferTargetsByOperative: { pilot: ["one"] },
  } } };
  check("space.loadTransport", {}, { carrierUnitId: "carrier", groundUnitId: "ground" }, false, ledger);
  check("space.transferCharacters", {}, { operativeId: "pilot", destination: { kind: "military_unit", unitId: "one" } }, false, ledger);
});

test("mandatory battles and loss windows cannot be skipped or underpaid", () => {
  check("space.declareBattle", { planetId, targetKind: "interception" }, { pass: true }, false);
  check("space.allocateLosses", loss, { pass: true }, false);
  check("space.allocateLosses", loss, { source, selectedUnitIds: [] }, false);
  check("space.allocateLosses", loss, { source: { ...source, battleId: "other" }, selectedUnitIds: ["one"] }, false);
  const jumpLoss = { kind: "hyperjump", transitId: "flight" };
  check("space.allocateLosses", { lossSource: jumpLoss, eligibleUnitIds: ["ambush"], lossCeiling: 1 },
    { source: jumpLoss, selectedUnitIds: ["ambush"] });
  const fought = { ...view, province: { ...province, openFleetBattleFoughtPlanetIds: [planetId] } };
  check("space.declareBattle", { planetId }, { planetId, targetKind: "pdb" }, false, fought);
});

test("the last surface slot admits one landing and excludes a second unit", () => {
  check("landing.surfaceMove", { planetId }, { planetId, origin: orbit, targetEnvironId: environId,
    landingUnitIds: ["one", "two"] }, false);
  check("landing.surfaceMove", { planetId }, { planetId, origin: { kind: "environ", environId },
    targetEnvironId: "other", landingUnitIds: ["carrier"] });
});

test("designated_planets setup deployment restricts Hegemony to controlled worlds and allows Insurgent designated worlds", () => {
  const designatedCatalog: PublicCatalog = {
    ...catalog,
    provinceSetup: {
      recurringFpSchedule: {
        mode: "scenario_schedule",
        hegemony: { turn1: 0, perTurnAfterTurn1: 2 },
        insurgent: { turn1: 0, perTurnAfterTurn1: 2, allowedEntrySystemIds: ["a"] },
      },
      insurgentZeroControlledStartPolicy: "designated_planets",
      insurgentStartsOffMap: false,
      startingInsurgentDeploymentPlanetIds: [planetId],
    },
  };
  const hegPlanet = { ...planet, id: "remote", controlState: "hegemony_controlled" as const, actualController: "hegemony" as const,
    environs: [{ ...surface, id: "heg_env", military: [] }] };
  const neutralDesignated = { ...planet, controlState: "rebellion_stopped" as const, actualController: "neither" as const,
    environs: [{ ...surface, military: [] }] };
  const hegCatalog: PublicCatalog = {
    ...designatedCatalog,
    units: [...designatedCatalog.units, { ...ship, id: "heg_ship", role: "hegemony" as const }],
    systems: [
      designatedCatalog.systems[0]!,
      { ...designatedCatalog.systems[1]!, planets: [{ ...world, id: "remote", environs: [{ ...env, id: "heg_env", size: 4 }] }] },
    ],
  };
  const hegView = {
    ...setup,
    viewerRole: "hegemony" as const,
    planets: [neutralDesignated, hegPlanet],
    province: { ...province, economy: { unitPoolRemaining: { heg_ship: 2 } },
      setupPool: [{ id: "h1", templateId: "heg_ship" }] },
  };
  check("province.deployReinforcements", { role: "hegemony", queuedReinforcementCount: 1 },
    { role: "hegemony", deploymentKind: "staged_purchase", placements: [{ unitIds: ["h1"], destination: { kind: "environ", environId } }] },
    false, hegView, hegCatalog);
  check("province.deployReinforcements", { role: "hegemony", queuedReinforcementCount: 1 },
    { role: "hegemony", deploymentKind: "staged_purchase", placements: [{ unitIds: ["h1"], destination: { kind: "environ", environId: "heg_env" } }] },
    true, hegView, hegCatalog);

  const insView = {
    ...setup,
    viewerRole: "insurgent" as const,
    planets: [neutralDesignated, hegPlanet],
    province: { ...province, setupPool: [{ id: "i1", templateId: "ship" }] },
  };
  check("province.deployReinforcements", { role: "insurgent", queuedReinforcementCount: 1 },
    { role: "insurgent", deploymentKind: "staged_purchase", placements: [{ unitIds: ["i1"], destination: { kind: "environ", environId } }] },
    true, insView, designatedCatalog);
  check("province.deployReinforcements", { role: "insurgent", queuedReinforcementCount: 1 },
    { role: "insurgent", deploymentKind: "staged_purchase", placements: [{ unitIds: ["i1"], destination: { kind: "environ", environId: "heg_env" } }] },
    false, insView, designatedCatalog);
});

test("isFixedStartingBatch exempts starred-unit starting forces from resourceStarred requirement", () => {
  const raiderCatalog: PublicCatalog = {
    ...catalog,
    units: [...catalog.units, { ...ship, id: "raider", environCombat: 2, spaceCombat: 3 }],
    systems: [{ ...catalog.systems[0]!, planets: [{ ...world, environs: [{ ...env, size: 4, resourceStarred: false }] }] }],
    provinceSetup: {
      recurringFpSchedule: {
        mode: "scenario_schedule",
        hegemony: { turn1: 0, perTurnAfterTurn1: 2 },
        insurgent: { turn1: 0, perTurnAfterTurn1: 2, allowedEntrySystemIds: ["a"] },
      },
      insurgentZeroControlledStartPolicy: "designated_planets",
      insurgentStartsOffMap: false,
      startingInsurgentDeploymentPlanetIds: [planetId],
    },
  };
  const raiderView = {
    ...setup,
    planets: [{ ...planet, controlState: "rebellion_stopped" as const, actualController: "neither" as const, environs: [{ ...surface, military: [] }] }],
    province: { ...province, setupPool: [{ id: "r1", templateId: "raider", environAffinity: env.environType }] },
  };
  const placeSurface = { ...staged, placements: [{ unitIds: ["r1"], destination: { kind: "environ", environId } }] };
  const placeOrbit = { ...staged, placements: [{ unitIds: ["r1"], destination: orbit }] };
  check("province.deployReinforcements", { role, queuedReinforcementCount: 1, isFixedStartingBatch: true },
    placeSurface, true, raiderView, raiderCatalog);
  check("province.deployReinforcements", { role, queuedReinforcementCount: 1, isFixedStartingBatch: true },
    placeOrbit, true, raiderView, raiderCatalog);
  check("province.deployReinforcements", { role, queuedReinforcementCount: 1 },
    placeSurface, false, raiderView, raiderCatalog);
  check("province.deployReinforcements", { role, queuedReinforcementCount: 1 },
    placeOrbit, false, raiderView, raiderCatalog);
});

test("Hegemony setup deployment rejects occupying the last HQ-eligible Environ when hqMode is enabled", () => {
  const hqCatalog: PublicCatalog = {
    ...catalog,
    ruleset: { ...catalog.ruleset, hqMode: "relocatable_extension" },
    units: [...catalog.units, { ...ship, id: "heg_ship", role: "hegemony" as const }],
    systems: [{
      ...catalog.systems[0]!,
      hqForbidden: false,
      planets: [{
        ...world,
        environs: [
          { ...env, id: environId, size: 4, isHqEligible: true },
          { ...env, id: "other", size: 4, isHqEligible: false },
        ],
      }],
    }],
  };
  const hqView = {
    ...setup,
    viewerRole: "hegemony" as const,
    planets: [{
      ...planet,
      controlState: "hegemony_controlled" as const,
      actualController: "hegemony" as const,
      environs: [
        { ...surface, id: environId, military: [] },
        { ...surface, id: "other", military: [] },
      ],
    }],
    province: { ...province, economy: { unitPoolRemaining: { heg_ship: 2 } },
      setupPool: [{ id: "h1", templateId: "heg_ship" }] },
  };
  check("province.deployReinforcements", { role: "hegemony", queuedReinforcementCount: 1 },
    { role: "hegemony", deploymentKind: "staged_purchase", placements: [{ unitIds: ["h1"], destination: { kind: "environ", environId } }] },
    false, hqView, hqCatalog);
  check("province.deployReinforcements", { role: "hegemony", queuedReinforcementCount: 1 },
    { role: "hegemony", deploymentKind: "staged_purchase", placements: [{ unitIds: ["h1"], destination: { kind: "environ", environId: "other" } }] },
    true, hqView, hqCatalog);
});
