import assert from "node:assert/strict";
import { test } from "node:test";
import type { GameState } from "../../../engine/core/state.js";
import type { GameAction } from "../../../engine/core/actions.js";
import { createRngForTier, rollDieRouted } from "../../../engine/core/rng-adapter.js";
import type { HandlerServices } from "../../../engine/rules/contracts.js";
import { activatePossessionMode, canActivatePossessionMode } from "../../../engine/rules/possessions/activation.js";
import {
  computeMilitaryHyperjumpProfile,
  handleProvinceDriftRecoveryFrame as recover,
  handleProvinceInterplanetaryMoveFrame as move,
  handleProvinceOffmapEntryFrame as enter,
  resolveProvinceJumpRoute,
} from "../../../engine/rules/province/hyperjump.js";

const role = "hegemony";
const frame = { kind: "province_interplanetary_move", frameId: "province_move_1" } as const;
const driftFrame = { kind: "province_drift_recovery", frameId: "province_drift_1" } as const;
const entryFrame = { kind: "province_offmap_entry", frameId: "province_offmap_1" } as const;
const destination = { kind: "orbit", planetId: "p2" };
const personal = { kind: "personal_transport", transportId: "ship", pilotId: "pilot", passengerIds: ["guest"] };
const escorts = { escortOperativeIds: ["pilot"], escortTransportIds: ["ship"] };
const action = (kind: GameAction["kind"], payload: GameAction["payload"]) =>
  ({ kind: "action", role, action: { kind, payload } } as const);
const jump = (unitIds: string[], extra = {}) => action("space.hyperjump", {
  mover: { kind: "military_stack", unitIds, ...extra }, fromSystemId: "s1", toSystemId: "s2", destination,
});
const done = { kind: "child_complete", result: { kind: "province_transit_interrupt", frameId: "province_interrupt_1",
  status: "completed", payload: {} } } as const;

function fixture(distance = 1, navigation = 4, options: {
  ids?: string[]; die?: number; personal?: boolean; retain?: boolean; hazard?: number; entry?: string;
} = {}) {
  const ids = options.ids ?? ["a"];
  const route = { routeId: "in", externalSystemId: "outside", entrySystemId: "s1",
    entryJumpDistance: distance, entryHazardModifier: options.hazard ?? 0 };
  const system = (id: string, planetId: string) => ({ id, planets: [{ id: planetId }] });
  const services = { context: {
    campaign: { scenarios: [], galaxy: { systems: [
      { ...system("s1", "p1"), planets: [{ id: "p1" }, { id: "local" }], offMapEntryRoutes: [route],
        spaceRoutes: [{ toSystemId: "s2", jumpDistance: options.entry ? 1 : distance, hazardModifier: options.entry ? 0 : options.hazard ?? 0 }] },
      system("s2", "p2"),
    ] }, units: [
      { id: "line", mobile: true, spaceCombat: navigation, spaceCapable: true, environCombat: 1 },
      { id: "special", mobile: true, spaceCombat: 0, spaceCapable: true, unitClass: "specialist_ambush", navigationRating: navigation },
      { id: "ground", mobile: false, spaceCombat: 0, environCombat: 1 },
    ], characters: [{ id: "pilot", navigation }], possessions: { transports: [{ id: "ship", passengers: 2 }],
      possessions: [{ id: "item", modes: ["on_detection_check", "on_activated_use"].map(trigger =>
        ({ id: trigger, trigger, effects: [], durability: { kind: "permanent" } })) }] } },
    ruleset: { config: { variantFlags: { persistInspectedMobileVisibility: options.retain }, corrections: {} } },
  } } as unknown as HandlerServices;
  let rng = createRngForTier("province", 1);
  for (let seed = 2; options.die && rollDieRouted(rng, 6, { legacyStream: "dice", v3Domain: "movement" }).value !== options.die; seed++) {
    assert.ok(seed < 1000);
    rng = createRngForTier("province", seed);
  }
  const loc = { role, planetId: options.entry ? null : "p1", environId: null, movedThisSegment: false, orbitalStackKind: "unintercepted" };
  const order = { unitIds: ids, entryRouteId: "in", entrySystemId: "s1", targetSystemId: options.entry,
    destination: { kind: "orbit", planetId: options.entry === "s1" ? "p1" : "p2" } };
  const state = { rng, turn: 1, phase: "interplanetary_movement", board: {
    allocators: { nextGrantSeq: 1, nextFrameSeq: 2, nextEntitySeq: 1, nextEventSeq: 1, nextPromptSeq: 1 },
    units: Object.fromEntries(ids.map((id, i) => [id, { ...loc, id, templateId: id.startsWith("k") ? "special" : "line",
      creationOrdinal: i, revealed: false, status: options.entry ? "off_map_reserve" : "in_orbit" }])),
    operatives: Object.fromEntries(["pilot", "guest"].map(id => [id, { ...loc, id, lane: "mission_stack", detected: true,
      currentMilitaryUnitId: null, transportId: options.personal ? "ship" : null }])),
    transports: { ship: { ...loc, id: "ship", zone: "in_orbit", damaged: false } },
    missionGroups: {}, possessions: { item: { id: "item", ownerOperativeId: "guest", zone: "owned", usedThisPhaseCount: {} } },
    province: { clock: { activeRole: role, playerTurnOrdinal: 1, phase: options.personal ? "character_movement" : "interplanetary_movement" },
      driftStacks: {}, driftRecoveryEligibleStackIds: [], economy: { pendingPurchases: options.entry ?
        [{ role, unitIds: ids, committedEntryOrders: [order] }] : [] } },
  } } as unknown as GameState;
  return { state, services };
}

function nextTurn(state: GameState): GameState {
  const b = state.board!, p = b.province!;
  const reset = <T extends { movedThisSegment: boolean }>(all: Readonly<Record<string, T>>) =>
    Object.fromEntries(Object.entries(all).map(([id, entity]) => [id, { ...entity, movedThisSegment: false }]));
  return { ...state, board: { ...b, units: reset(b.units), operatives: reset(b.operatives), transports: reset(b.transports),
    province: { ...p, clock: { ...p.clock, playerTurnOrdinal: 3 }, driftRecoveryEligibleStackIds: Object.keys(p.driftStacks!) } } };
}

test("automatic arrival consumes no movement draw and reveals strength only through a grant", () => {
  for (const retain of [false, true]) {
    const { state, services } = fixture(1, 4, { retain });
    const result = move({ ...state, revealGrants: [{ id: "grant_0", viewerRole: "insurgent", targetEntityId: "a",
      expiry: { kind: "end_of_turn", turn: 1 } }] }, frame, services, jump(["a"]));
    assert.equal(result.state.rng, state.rng);
    assert.equal(result.state.board!.units["a"]!.planetId, "p2");
    assert.equal(result.state.board!.units["a"]!.revealed, false);
    assert.equal(result.state.events![0]!.kind, "military.hyperjump_strength_revealed");
    assert.equal(result.state.events![0]!.payload["spaceCombat"], 4);
    assert.deepEqual(result.state.revealGrants!.map(g => g.expiry.kind), retain ? ["end_of_turn", "permanent"] : ["end_of_turn"]);
  }
});

test("concealed navigation locks on first declaration and rejects a change", () => {
  const { state, services } = fixture(1, 5, { ids: ["a", "b"] });
  const first = move(state, frame, services, jump(["a"], { useConcealedNav2: true }));
  assert.equal(Reflect.get(first.state.board!.province!, "concealedNav2DeclaredThisSegment"), true);
  assert.ok(!first.state.events?.some(e => e.kind === "military.hyperjump_strength_revealed"));
  assert.equal(move(first.state, frame, services, jump(["b"], { useConcealedNav2: false })).step.kind, "fault");
  const end = move(first.state, frame, services, action("space.move", { pass: true }));
  assert.equal(Reflect.get(end.state.board!.province!, "concealedNav2DeclaredThisSegment"), null);
});

test("local moves spend movement without jumping and personal flights check both legs", () => {
  const local = { kind: "orbit", planetId: "local" };
  const military = fixture();
  const moved = move(military.state, frame, military.services, action("space.move", { unitIds: ["a"], destination: local }));
  assert.equal(moved.state.board!.units["a"]!.planetId, "local");
  assert.equal(moved.state.rng, military.state.rng);
  assert.equal(moved.state.events?.length ?? 0, 0);
  assert.equal(move(moved.state, frame, military.services, jump(["a"])).step.kind, "fault");
  const { state, services } = fixture(1, 4, { personal: true });
  const departure = move(state, frame, services, action("ops.move", { ...personal, destination: local }));
  assert.ok(departure.step.kind === "push" && departure.step.parent.kind === frame.kind);
  const arrival = move(departure.state, departure.step.parent, services, done);
  assert.ok(arrival.step.kind === "push" && arrival.step.parent.kind === frame.kind);
  const landed = move(arrival.state, arrival.step.parent, services, done);
  assert.equal(landed.state.board!.transports["ship"]!.planetId, "local");
  assert.equal(landed.state.board!.operatives["guest"]!.detected, true);
});

test("minor and deep drift use destination system, next-turn recovery is compulsory and indivisible", () => {
  for (const [distance, severity] of [[4, "minor"], [6, "deep"]] as const) {
    const { state, services } = fixture(distance, 2, { die: 3, ids: ["a", "b"] });
    const out = move(state, frame, services, jump(["a", "b"]));
    const drift = out.state.board!.province!.driftStacks!["drift_1"];
    assert.deepEqual(drift, { severity, originSystemId: "s1", driftSystemId: "s2", enteredPlayerTurnOrdinal: 1,
      memberUnitIds: ["a", "b"], transportIds: [], operativeIds: [] });
    assert.equal(recover(out.state, driftFrame, services, { kind: "enter" }).step.kind, "complete");
    const next = nextTurn(out.state);
    assert.equal(recover(next, driftFrame, services, { kind: "enter" }).step.kind, "await");
    assert.equal(recover(next, driftFrame, services, action("space.recoverDrift", { pass: true })).step.kind, "fault");
    const recovery = (unitIds: string[]) => recover(next, driftFrame, services,
      action("space.recoverDrift", { mover: { unitIds }, targetSystemId: "s2", destination }));
    assert.equal(recovery(["a"]).step.kind, "fault");
    const recovered = recovery(["a", "b"]);
    assert.equal(recovered.step.kind, "complete");
    assert.equal(recovered.state.rng === next.rng, severity === "minor");
    assert.ok(!recovered.state.board!.province!.driftStacks!["drift_1"]);
  }
});

test("specialists use minimum navigation without stacking and reject either escort type", () => {
  const ids = ["k1", "k2", "k3", "k4", "k5"];
  const profile = computeMilitaryHyperjumpProfile(ids.map((_, i) => ({
    unitClass: "specialist_ambush", spaceCombat: 0, navigationRating: i + 3,
  })), false, false);
  assert.deepEqual([profile.effectiveNavigation, profile.stackPenalty, profile.lossD, profile.lossE], [3n, 0, 1, 3]);
  const { state, services } = fixture(12, 3, { ids, die: 3 });
  for (const extra of [{ escortOperativeIds: ["pilot"] }, { escortTransportIds: ["ship"] }])
    assert.equal(move(state, frame, services, jump(ids, extra)).step.kind, "fault");
  const out = move(state, frame, services, jump(ids));
  assert.ok(out.step.kind === "await" && out.step.frame.kind === frame.kind);
  assert.equal(out.step.decision.mode === "single" && out.step.decision.prompt.kind, "space.allocateLosses");
  assert.equal(out.state.revealGrants![0]!.expiry.kind, "end_of_hyperjump");
  const result = move(out.state, out.step.frame, services, action("space.allocateLosses", { selectedUnitIds: ids.slice(0, 3) }));
  assert.deepEqual(Object.keys(result.state.board!.units), ["k4", "k5"]);
  assert.equal(result.state.board!.units["k5"]!.driftSystemId, "s2");
});

test("mixed losses reattach to the remaining ordinary host or eliminate the cohort", () => {
  for (const ids of [["a", "k"], ["a", "b", "k"]]) {
    const { state, services } = fixture(9, 2, { ids, die: 3 });
    const out = move(state, frame, services, jump(ids, escorts));
    assert.ok(out.step.kind === "await" && out.step.frame.kind === frame.kind);
    assert.equal(out.state.board!.operatives["pilot"]!.detected, false);
    const result = move(out.state, out.step.frame, services, action("space.allocateLosses", { selectedUnitIds: ["a"] }));
    const b = result.state.board!;
    if (ids.includes("b")) {
      assert.equal(b.operatives["pilot"]!.currentMilitaryUnitId, "b");
      assert.equal(b.transports["ship"]!.currentMilitaryUnitId, "b");
      assert.equal(b.units["k"]!.status, "in_drift");
    } else {
      assert.deepEqual(Object.keys(b.units), []);
      assert.deepEqual(b.province!.driftStacks, {});
      assert.equal(b.operatives["pilot"]!.lane, "eliminated");
      assert.equal(b.transports["ship"]!.zone, "removed");
    }
  }
});

test("independent 1D, 2D and 2E clear detection, strand damaged ships and destroy crew on disaster", () => {
  for (const distance of [9, 10, 11]) {
    const { state, services } = fixture(distance, 2, { die: 3, personal: true });
    const out = move(state, frame, services, action("space.hyperjump", { mover: personal, destination }));
    assert.ok(out.step.kind === "push" && out.step.parent.kind === frame.kind);
    const result = move(out.state, out.step.parent, services, done);
    const board = result.state.board!;
    assert.equal(board.transports["ship"]!.damaged, true);
    for (const op of Object.values(board.operatives)) {
      assert.equal(op.detected, false);
      assert.equal(op.lane, distance === 11 ? "eliminated" : "mission_stack");
    }
    if (distance === 11) assert.equal(board.transports["ship"]!.zone, "removed");
    else {
      assert.equal(Reflect.get(board.province!.driftStacks!["drift_1"] as object, "severity"), distance === 9 ? "minor" : "deep");
      const next = nextTurn(result.state);
      assert.equal(recover(next, driftFrame, services, { kind: "enter" }).step.kind, "complete");
      assert.equal(recover(next, driftFrame, services, action("space.recoverDrift", { mover: personal, destination })).step.kind, "fault");
    }
  }
});

test("off-map orders always pay entry distance including same-system, plus onward distance", () => {
  for (const entry of ["s1", "s2"]) {
    const { state, services } = fixture(2, 2, { entry, die: 1 });
    const out = enter(state, entryFrame, services, { kind: "enter" });
    assert.equal(out.step.kind, "continue");
    const b = out.state.board!;
    assert.equal(b.units["a"]!.movedThisSegment, true);
    assert.equal(b.units["a"]!.status, entry === "s1" ? "in_drift" : "in_orbit");
    assert.deepEqual(b.province!.economy!.pendingPurchases, []);
    assert.equal(enter(out.state, entryFrame, services, { kind: "enter" }).step.kind, "complete");
  }
});

test("exact MAX_SAFE_INTEGER + 2 deficit for ordinary, specialist and external routes", () => {
  for (const ids of [["a"], ["k"]]) for (const entry of [false, true]) {
    const max = Number.MAX_SAFE_INTEGER;
    const { state, services } = fixture(max, max, { ids, die: 3, hazard: 2, ...(entry && { entry: "s1" }) });
    const out = entry ? enter(state, entryFrame, services, { kind: "enter" }) : move(state, frame, services, jump(ids));
    assert.equal(out.state.board!.units[ids[0]!]!.status, "in_drift");
    assert.equal(out.state.events!.at(-1)!.payload["cell"], "1");
    assert.deepEqual(out.state.rng, rollDieRouted(state.rng, 6, { legacyStream: "dice", v3Domain: "movement" }).next);
  }
});

test("waypoints choose another shortest path but cannot impose a detour", () => {
  const system = (id: string, ...to: string[]) => ({ id, name: id, planets: [],
    spaceRoutes: to.map(toSystemId => ({ toSystemId, jumpDistance: 1 })) });
  const systems = [system("a", "b", "c"), system("b", "c", "d"), system("c", "d"), system("d")];
  assert.deepEqual(resolveProvinceJumpRoute(systems, "a", "d")?.path, ["a", "b", "d"]);
  assert.deepEqual(resolveProvinceJumpRoute(systems, "a", "d", ["c"])?.path, ["a", "c", "d"]);
  assert.equal(resolveProvinceJumpRoute(systems, "a", "d", ["b", "c"]), null);
});

test("only a declared item belonging to a Province flight member can activate in transit", () => {
  const { state, services } = fixture(1, 4, { personal: true });
  const out = move(state, frame, services, action("space.hyperjump", { mover: { ...personal, declaredItemIds: ["item"] }, destination }));
  assert.ok(out.step.kind === "push");
  const current = { ...out.state, frameStack: [out.step.parent, out.step.child] };
  for (const trigger of ["on_detection_check", "on_activated_use"] as const) {
    const check = { trigger, activeTurnRole: role, currentPhase: "movement", evalContext: { ruleContext: services.context, actorRole: role } } as const;
    const used = activatePossessionMode(current, "item", trigger, check);
    assert.equal(used.state.board!.possessions["item"]!.usedThisPhaseCount[trigger], 1);
    const { province, ...legacy } = current.board!;
    assert.ok(province);
    assert.equal(canActivatePossessionMode({ ...current, board: legacy }, "item", trigger, check).ok, false);
    assert.equal(canActivatePossessionMode(out.state, "item", trigger, check).ok, false);
    const interrupt = { kind: "province_transit_interrupt", frameId: "province_interrupt_1" } as const;
    const other = { ...interrupt, flight: { operativeIds: ["pilot"], declaredItemIds: ["item"] } };
    assert.equal(canActivatePossessionMode({ ...current, frameStack: [other] }, "item", trigger, check).ok, false);
    const undeclared = { ...interrupt, flight: { operativeIds: ["guest"], declaredItemIds: [] } };
    assert.equal(canActivatePossessionMode({ ...current, frameStack: [undeclared] }, "item", trigger, check).ok, false);
  }
});

test("entry into a contested orbit suspends with the grant active and resumes without rerolling", () => {
  const { state, services } = fixture(1, 4, { entry: "s2" });
  const b = state.board!;
  const enemy = { ...b.units["a"]!, id: "enemy", role: "insurgent" as const, status: "in_orbit" as const, planetId: "p2" };
  const result = enter({ ...state, board: { ...b, units: { ...b.units, enemy } } }, entryFrame, services, { kind: "enter" });
  assert.ok(result.step.kind === "push" && result.step.parent.kind === entryFrame.kind);
  assert.equal(result.step.child.kind, "province_orbital_intercept");
  assert.equal(result.state.revealGrants![0]!.expiry.kind, "end_of_hyperjump");
  assert.equal(result.state.board!.units["a"]!.status, "in_transit");
  const after = enter(result.state, JSON.parse(JSON.stringify(result.step.parent)), services, {
    ...done, result: { ...done.result, kind: result.step.child.kind, frameId: result.step.child.frameId },
  });
  assert.equal(after.state.board!.units["a"]!.planetId, "p2");
  assert.equal(after.state.revealGrants!.length, 0);
  assert.equal(after.state.rng, state.rng);
});

test("pre-move load reassigns the linked host and a transfer cannot revisit its target", () => {
  const { state, services } = fixture(1, 4, { ids: ["a", "g"] });
  const b = state.board!;
  const surface = { status: "on_map" as const, planetId: null, orbitalStackKind: null, environId: "e" };
  const start = { ...state, board: { ...b, units: {
    a: { ...b.units["a"]!, ...surface }, g: { ...b.units["g"]!, ...surface, templateId: "ground" },
  }, operatives: { pilot: { ...b.operatives["pilot"]!, ...surface, currentMilitaryUnitId: "g", lane: "military_stack" as const } },
  startOfTurnMilitaryUnitIdsByActor: { pilot: ["a"] } } };
  const load = action("space.loadTransport", { carrierUnitId: "a", groundUnitId: "g" });
  const loaded = move(start, frame, services, load);
  assert.equal(loaded.state.board!.units["g"]!.status, "loaded_cargo");
  assert.equal(loaded.state.board!.operatives["pilot"]!.currentMilitaryUnitId, "a");
  assert.equal(move(loaded.state, frame, services, load).step.kind, "fault");
  const transfer = action("space.transferCharacters", { operativeId: "pilot", destination: { kind: "mission_stack" } });
  const transferred = move(loaded.state, frame, services, transfer);
  assert.equal(transferred.state.board!.operatives["pilot"]!.currentMilitaryUnitId, null);
  assert.equal(move(transferred.state, frame, services, transfer).step.kind, "fault");
});
