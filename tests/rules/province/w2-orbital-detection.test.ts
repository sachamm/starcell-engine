import assert from "node:assert/strict";
import test from "node:test";
import type { PossessionMode } from "../../../engine/core/campaign.js";
import type { RuleTableMap } from "../../../engine/core/config.js";
import { createRngV2 } from "../../../engine/core/rng-v2.js";
import type { GameState, UnitState } from "../../../engine/core/state.js";
import type { HandlerServices } from "../../../engine/rules/contracts.js";
import { detectionFrameHandler } from "../../../engine/rules/movement/detection.js";
import { detectionPossessionModifier } from "../../../engine/rules/possessions/modifiers.js";
import {
  buildOrbitalDetectionProfile as profile, resolveOrbitalDetectionRoll as resolve,
  handleProvinceTransitInterruptFrame as run, type ProvinceFlightFrame, type ProvinceRakingFrame,
} from "../../../engine/rules/province/orbital-detection.js";
import { createWs3aTestHarness } from "../politics/test-fixture.js";

const unit = (spaceCombat: number) => ({ unitId: "fleet", spaceCombat, isIntercepting: false });
const base = { maneuver: 2, pilotNavigation: 2, pdbLevel: 1, pdbStatus: "up",
  alreadyDetected: false, orbitalUnits: [] } as const;

// Physical level, status, scanner, effective level, FAQ minimum, alternate minimum, alternate shift.
const rows = [
  [2, "up", false, 2, 0, 0, 0],
  [2, "up", true, 1, 0, 0, 0],
  [1, "up", false, 1, 0, 0, 0],
  [1, "up", true, 0, 0, 0, 0],
  [0, "up", false, 0, 0, 0, 0],
  [0, "up", true, 0, 5, 0, 2],
  [0, "down", false, 0, 5, 5, 0],
  [0, "down", true, 0, 10, 5, 2],
  [2, "down", false, 0, 5, 5, 0],
  [1, "down", true, 0, 5, 5, 2],
] as const;
rows.forEach(([pdbLevel, pdbStatus, scanner, level, faq, alt, right], i) => {
  for (const scannerMode of ["faq_down", "shift_right_2"] as const) {
    test(`DET-ROW-${String(i + 1).padStart(2, "0")} ${scannerMode}`, () => {
      const min = scannerMode === "faq_down" ? faq : alt;
      for (const s of [0, 2, 3, 4, 5, 7, 8, 10, 11, 12, 13]) {
        const p = profile({ ...base, pdbLevel, pdbStatus, scannerMode, scannerPdbShift: scanner ? -1 : 0,
          orbitalUnits: [unit(s), { ...unit(11), isIntercepting: true },
            { ...unit(12), unitClass: "specialist_ambush" }, { ...unit(8), status: "loaded_cargo" }] });
        assert.equal(p.eligibleOrbitalStrength, s);
        assert.equal(p.skipped, s < min);
        assert.equal(p.consumesRng, s >= min);
        assert.equal(p.level0Downgrade, level === 0);
        if (s >= min) {
          const shift = (level === 2 ? -2 : 0) + (scannerMode === "faq_down" ? 0 : right) - Math.floor((s - min) / 3);
          assert.equal(p.shifts[0]!.delta, shift);
          assert.equal(p.finalColumnIndex, Math.max(0, 4 + shift));
        }
      }
    });
  }
});

test("navigation cap, detected shift, corrected star and elimination gates", () => {
  assert.throws(() => profile({ ...base, pilotNavigation: 0, ignorePilotNavCap: true }), RangeError);
  assert.equal(profile({ ...base, maneuver: 7 }).baseEvasion, 5);
  assert.equal(profile({ ...base, maneuver: 7, ignorePilotNavCap: true }).baseEvasion, 9);
  assert.equal(profile({ ...base, alreadyDetected: true, orbitalUnits: [unit(3)] }).finalColumnIndex, 2);
  const low = { ...base, maneuver: 0, pilotNavigation: 1 };
  assert.equal(resolve(profile(low), 1).rawCell?.specialAttack, true);
  assert.equal(resolve(profile(low), 1).specialAttack, false);
  const present = { ...low, orbitalUnits: [unit(1)] };
  assert.equal(resolve(profile(present), 1).specialAttack, true);
  assert.equal(resolve(profile(present), 6).specialAttack, false);
  assert.equal(resolve(profile(present), 6).outcome, "E");
  const downgraded = resolve(profile({ ...present, pdbLevel: 0 }), 6);
  assert.equal(downgraded.outcome, "D");
  assert.equal(downgraded.specialAttack, true);
});

const pilotId = "op_ins_pilot", passenger = "op_ins_nav0", transportId = "tr_ins_sloop", planetId = "planet_01";
const flight: ProvinceFlightFrame = {
  kind: "province_transit_interrupt", frameId: "crossing", planetId, role: "insurgent",
  pilotId, transportId, leg: "departure", survivorIds: [pilotId, passenger],
  declaredItemIds: [], accumulatedDamage: 0, frozenEscortedPrisonerIds: [],
};
function cells(columns: string[], value: string) {
  return Object.fromEntries(columns.flatMap(c => [1, 2, 3, 4, 5, 6].map(d => [`${c}:${d}`, value])));
}
function fixture(options: { optional?: boolean; damage?: boolean; variant?: boolean; down?: boolean;
  detection?: string; overrides?: RuleTableMap; modes?: PossessionMode[] } = {}) {
  const h = createWs3aTestHarness();
  const board = h.state.board!;
  const operatives = { ...board.operatives };
  for (const id of flight.survivorIds) operatives[id] = { ...operatives[id]!, detected: true,
    lane: "in_transit", transportId, environId: null };
  const fleet: UnitState = { id: "fleet", role: "hegemony", templateId: "u_heg_line", planetId,
    status: "in_orbit", orbitalStackKind: "unintercepted", environId: null, originEnvironId: null,
    movedThisSegment: false, reactedThisSegment: false, revealed: false };
  const state: GameState = { ...h.state, rng: createRngV2(42), board: { ...board, province: { clock: {
    gameTurn: 1, strategicStage: "player_turn", playerTurnOrdinal: 1, turnSlot: 1, activeRole: "insurgent",
    phase: "character_movement", segment: "movement", interruptStack: [],
  } }, operatives,
    units: { fleet, second: { ...fleet, id: "second" }, interceptor: { ...fleet, id: "interceptor",
      orbitalStackKind: "interception" } },
    planets: { ...board.planets, [planetId]: { ...board.planets[planetId]!, controlState: "hegemony_controlled",
      pdbLevel: 2, pdbStatus: options.down ? "down" : "up" } },
    transports: { ...board.transports, [transportId]: { ...board.transports[transportId]!,
      zone: "in_transit", damaged: options.damage ?? false } },
    possessions: { pos_scanner: { id: "pos_scanner", zone: "owned", ownerOperativeId: pilotId,
      confiscatedByRole: null, declaredInContext: null, usedThisPhaseCount: {} } },
  } };
  const config = h.ruleset.config;
  const catalog = h.campaign.possessions;
  const services: HandlerServices = { ...h.services,
    modifiers: { all: [detectionPossessionModifier], forHook: () => [detectionPossessionModifier] },
    context: { campaign: { ...h.campaign,
      units: h.campaign.units.map(u => ({ ...u, spaceCombat: 2 })),
      possessions: { ...catalog, possessions: catalog.possessions.map(p => ({ ...p, modes: options.modes ?? [] })),
        transports: catalog.transports.map(t => ({ ...t, shields: 2, offense: 2 })) } },
      ruleset: { ...h.ruleset, config: { ...config, tier: "province",
        corrections: { ...config.corrections, detectionDeclineMode: options.optional
          ? "optional_decline_clears_on_departure" : "mandatory_when_eligible" },
        variantFlags: { ...config.variantFlags, shipOffenseInDefensiveEncounters: options.variant ?? false },
        tableOverrides: { detection: cells(["0","1","2","3","4","5-6","7-8","9+"], options.detection ?? "D*"),
          ...options.overrides },
      } },
    },
  };
  return { state, services };
}
const enter = { kind: "enter" } as const;
function payload(result: ReturnType<typeof run>) {
  assert.equal(result.step.kind, "complete");
  return result.step.result.payload;
}
function waiting(result: ReturnType<typeof run>, kind: string) {
  assert.equal(result.step.kind, "await");
  assert.equal(result.step.decision.mode, "single");
  assert.equal(result.step.decision.prompt.kind, kind);
  assert.equal(result.step.frame.kind, flight.kind);
  return result.step.frame;
}
function draws(state: GameState) {
  assert.equal(state.rng.algorithm, createRngV2(42).algorithm);
  return state.rng.streams.detection.draws;
}
function checkClear(state: GameState) {
  for (const id of flight.survivorIds) assert.equal(state.board!.operatives[id]!.detected, false);
}
test("uncontested departure and rolled U clear the entire flight, invalid pilot cancels", () => {
  for (const down of [false, true]) {
    const { state, services } = fixture({ down, detection: "U" });
    const result = run(state, flight, services, enter);
    assert.equal(payload(result)["outcome"], "U");
    assert.equal(draws(result.state), down ? 0 : 1);
    checkClear(result.state);
    const invalid = run(state, { ...flight, pilotId: passenger } as ProvinceFlightFrame, services, enter);
    assert.equal(payload(invalid)["reason"], "invalid_flight");
  }
});
test("optional departure decline, accept parity, mandatory and automatic covert courier", () => {
  const { state, services } = fixture({ optional: true, detection: "D" });
  const decision = run(state, flight, services, enter);
  const frame = waiting(decision, "base.detect");
  const answer = (attempt: boolean) => run(decision.state, frame, services, { kind: "action",
    role: "hegemony", action: { kind: "base.detect", payload: { attempt } } });
  checkClear(answer(false).state);
  assert.equal(draws(answer(false).state), 0);
  const mandatory = run(state, flight, fixture({ detection: "D" }).services, enter);
  assert.deepEqual(payload(answer(true)), payload(mandatory));
  assert.deepEqual(answer(true).state.rng, mandatory.state.rng);
  const covert = { ...flight, covertCourier: true };
  const courier = run(state, covert, fixture({ optional: true }).services, enter);
  assert.equal(payload(courier)["specialAttack"], true);
  assert.equal(draws(courier.state), 2);
  assert.deepEqual(courier.state.board, state.board);
  assert.deepEqual(courier.state.events, state.events);
});

function attack(options: Parameters<typeof fixture>[0], withdrawRequested = false) {
  const { state, services } = fixture(options);
  const first = run(state, flight, services, enter);
  const pending = waiting(first, "space.fleetDetachAttack");
  assert.deepEqual(pending.frozenEscortedPrisonerIds, []);
  return run(first.state, structuredClone(pending), services, { kind: "action", role: "insurgent",
    action: { kind: "space.fleetDetachAttack", payload: { withdrawRequested } } });
}
test("one round uses maximum strength, VAR-EO-07 only on intact ships, no fleet losses", () => {
  const overrides = { operativeCrt: { ...cells(["0"], "3/1"), ...cells(["-3..-2"], "4/0") } };
  for (const damage of [false, true]) {
    for (const variant of [false, true]) {
      const result = attack({ damage, variant, overrides });
      const p = payload(result);
      assert.equal(p["roundsResolved"], 1);
      assert.equal(p["fleetLosses"], 0);
      assert.equal(p["column"], variant && !damage ? 2 : 4);
      assert.equal(p["outcome"], damage ? "E" : variant ? "D" : "Dd");
      assert.equal(result.state.board!.units["fleet"]!.status, "in_orbit");
      assert.equal(draws(result.state), 2);
      if (damage) {
        assert.equal(result.state.board!.transports[transportId]!.zone, "removed");
        for (const id of flight.survivorIds) assert.equal(result.state.board!.operatives[id]!.lane, "eliminated");
        assert.equal(result.state.board!.possessions["pos_scanner"]!.zone, "removed");
      }
    }
  }
});
test("active break-off succeeds without CRT or shifts right on failure, two wounds destroy", () => {
  const success = attack({ overrides: { operativeBreakOff: { "active:0": 6 } } }, true);
  assert.equal(payload(success)["withdrew"], true);
  assert.equal(draws(success.state), 2);
  const fail = attack({ overrides: { operativeBreakOff: { "active:0": 0 },
    operativeCrt: cells(["+1"], "0/2") } }, true);
  assert.equal(payload(fail)["column"], 5);
  assert.equal(payload(fail)["outcome"], "E");
  assert.equal(draws(fail.state), 3);
});
test("declared modes activate once across detection and attack prompts, breakdown disables reuse", () => {
  const modes: PossessionMode[] = [
    { id: "scan", label: "Scan", trigger: "on_detection_check", durability: { kind: "permanent" },
      effects: [{ kind: "modify_pdb_level", delta: -1, owner: "opponent", effectiveOnly: true }] },
    { id: "pass", label: "Passive", trigger: "passive", effects: [], durability: { kind: "breakdown",
      failOn: [1,2,3,4,5,6], rollCadence: "per_use", effectStillApplies: true, returnToDeck: true } },
  ];
  const { state, services } = fixture({ optional: true, modes });
  const declared = { ...flight, declaredItemIds: ["pos_scanner", "pos_scanner"] };
  const start = run(state, declared, services, enter);
  const detect = waiting(start, "base.detect");
  assert.deepEqual(start.state.board!.possessions["pos_scanner"]!.usedThisPhaseCount, {});
  const accepted = run(start.state, detect, services, { kind: "action", role: "hegemony",
    action: { kind: "base.detect", payload: { attempt: true } } });
  const resumed = run(accepted.state, waiting(accepted, "space.fleetDetachAttack"), services, {
    kind: "action", role: "insurgent", action: { kind: "space.fleetDetachAttack", payload: {} } });
  const item = resumed.state.board!.possessions["pos_scanner"]!;
  assert.deepEqual(item.usedThisPhaseCount, { scan: 1, pass: 1 });
  assert.equal(item.zone, "owned");
  assert.equal(Reflect.get(item, "inoperative"), true);
  assert.equal(resumed.state.board!.operatives[pilotId]!.lane, "in_transit");
  assert.equal(draws(resumed.state), 2);
});
test("raking allocates losses once and leaves surviving concealed units hidden", () => {
  const { state, services } = fixture({ overrides: { militaryCrt: cells(["4-1"], "0/2") } });
  const units = { ...state.board!.units };
  for (const id of ["fleet", "second"]) units[id] = { ...units[id]!, role: "insurgent" };
  const frame: ProvinceRakingFrame = { kind: flight.kind, frameId: "rake", role: "insurgent", planetId,
    targetUnitIds: ["fleet", "second"] };
  const start = run({ ...state, board: { ...state.board!, units } }, frame, services, enter);
  const fire = run(start.state, waiting(start, "space.rakeFire"), services, { kind: "action", role: "hegemony",
    action: { kind: "space.rakeFire", payload: {} } });
  const lost = run(fire.state, waiting(fire, "space.allocateLosses"), services, { kind: "action", role: "insurgent",
    action: { kind: "space.allocateLosses", payload: { selectedUnitIds: ["fleet"] } } });
  assert.equal(lost.state.board!.units["fleet"]!.status, "eliminated");
  assert.equal(lost.state.board!.units["second"]!.revealed, false);
  assert.deepEqual(lost.state.rng, fire.state.rng);
});

test("ordinary Province detection spends one use per accepted leg and none on decline", () => {
  const { state, services } = fixture({ optional: true, detection: "U", modes: [
    { id: "check", label: "Check", trigger: "on_detection_check", effects: [], durability: { kind: "permanent" } },
  ] });
  let current = state;
  for (const leg of ["departure", "arrival"] as const) {
    const frame = { ...flight, kind: "detection" as const, leg, baseLevel: 2 as const, outcome: null,
      declaredItemIds: ["pos_scanner", "pos_scanner"] };
    const start = detectionFrameHandler(current, frame, services, enter);
    assert.equal(start.step.kind, "await");
    const answer = (attempt: boolean) => detectionFrameHandler(start.state, frame, services, {
      kind: "action", role: "hegemony", action: { kind: "base.detect", payload: { attempt } },
    });
    assert.deepEqual(answer(false).state.board!.possessions, current.board!.possessions);
    current = answer(true).state;
    assert.equal(current.board!.possessions["pos_scanner"]!.usedThisPhaseCount["check"], leg === "departure" ? 1 : 2);
  }
});

test("an exhausted scanner cannot change the next leg's column", () => {
  const { state, services } = fixture({ optional: true, detection: "D", modes: [
    { id: "scan", label: "Scan", trigger: "on_detection_check", durability: { kind: "permanent", usesPerPhase: 1 },
      effects: [{ kind: "modify_pdb_level", owner: "opponent", delta: -1, effectiveOnly: true }] },
  ] });
  let current = state;
  for (const leg of ["departure", "arrival"] as const) {
    const frame = { ...flight, leg, declaredItemIds: ["pos_scanner"] };
    const start = run(current, frame, services, enter);
    assert.equal(start.step.kind, "await");
    assert.equal(start.step.decision.mode, "single");
    assert.equal(start.step.decision.prompt.context["finalColumnKey"], leg === "departure" ? "2" : "0");
    current = run(start.state, waiting(start, "base.detect"), services, {
      kind: "action", role: "hegemony", action: { kind: "base.detect", payload: { attempt: true } },
    }).state;
    assert.equal(current.board!.possessions["pos_scanner"]!.usedThisPhaseCount["scan"], 1);
  }
});
