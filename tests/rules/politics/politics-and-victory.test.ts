import assert from "node:assert/strict";
import test from "node:test";
import type {
  RebellionSpawnFrame,
  StabilizationFrame,
} from "../../../engine/core/frames.js";
import { runInterphase } from "../../../engine/rules/interphase.js";
import { applyEliteOfficerTransportReplacement, applyNaturalHealing } from "../../../engine/rules/phases.js";
import {
  computeRebellionEnvironFp,
  rebellionCombatSequenceFrameHandler,
  rebellionSpawnFrameHandler,
  stabilizationFrameHandler,
  ws3aDomainModule,
} from "../../../engine/rules/politics/index.js";
import { computeInsurgentVp, evaluateInstantVictory } from "../../../engine/rules/victory.js";
import { createWs3aTestHarness } from "./test-fixture.js";

test("ws3aDomainModule composes cleanly with WS-3B mock and exposes all 9 handlers + 5 profiles + phaseDriver", () => {
  const { kernel } = createWs3aTestHarness("scn_test_early", 1);
  assert.equal(ws3aDomainModule.id, "ws3a-military-movement-politics");
  assert.equal(Object.keys(ws3aDomainModule.handlers).length, 9);
  assert.equal(Object.keys(ws3aDomainModule.profiles).length, 5);
  assert.ok(kernel.phaseDriver !== undefined);
});

test("Setup: early_uprising, late_uprising, planetOverrides, from-space Turn 1 flag when 0 planets controlled", () => {
  const early = createWs3aTestHarness("scn_test_early", 123);
  // Insurgent controls 0 planets in early_uprising -> operatives & transports start in_transit ("from space")
  assert.equal(early.state.board!.operatives["op_ins_pilot"]!.lane, "in_transit");
  assert.equal(early.state.board!.transports["tr_ins_sloop"]!.zone, "in_transit");
  assert.equal(early.state.board!.operatives["op_ins_reserve"]!.lane, "reserve");
  // Hegemony controls planets -> starts mission_stack / on_map
  assert.equal(early.state.board!.operatives["op_heg_elite"]!.lane, "mission_stack");
  assert.equal(early.state.activeTurnRole, "hegemony"); // Hegemony places first

  const late = createWs3aTestHarness("scn_test_late", 123);
  assert.equal(late.state.board!.planets["planet_02"]!.controlState, "insurgent_controlled");
  assert.equal(late.state.board!.planets["planet_01"]!.pdbLevel, 1); // planetOverride
  assert.equal(late.state.board!.planets["planet_01"]!.pdbStatus, "down");
  assert.equal(late.state.board!.operatives["op_ins_pilot"]!.lane, "mission_stack");
});

test("RebellionSpawnFrame (popular_surge scaling, withheld over-stack units, queued reinforcements) & RebellionCombatSequenceFrame", () => {
  const { state, services, context } = createWs3aTestHarness("scn_test_early", 55);
  const surgeState = {
    ...state,
    board: {
      ...state.board!,
      planets: {
        ...state.board!.planets,
        planet_01: {
          ...state.board!.planets["planet_01"]!,
          popularSurgeEnvironId: "env_01_urban",
        },
      },
      units: {
        ...state.board!.units,
        unit_hegemony_1: {
          ...state.board!.units["unit_hegemony_1"]!,
          status: "on_map" as const,
          environId: "env_01_urban",
        },
      },
    },
  };

  // popular_surge on hegemony_controlled -> 2x surged Environ (3*2=6 FP), 1x other (2 FP)
  const fpMap = computeRebellionEnvironFp(surgeState, context, "planet_01");
  assert.equal(fpMap["env_01_urban"], 6);
  assert.equal(fpMap["env_01_wild"], 2);

  const spawnFrame: RebellionSpawnFrame = {
    kind: "rebellion_spawn",
    frameId: "reb_1",
    planetId: "planet_01",
    remainingPlacementEnvironIds: ["env_01_urban"],
    withheldUnitIds: [],
    placedCombatEnvironIds: [],
  };

  const enterRes = rebellionSpawnFrameHandler(surgeState, spawnFrame, services, { kind: "enter" });
  assert.equal(enterRes.step.kind, "await");
  assert.equal(enterRes.state.board!.planets["planet_01"]!.controlState, "rebellion");
  // Rebellion-triggered Hegemony reinforcement queued
  assert.equal(enterRes.state.board!.queuedReinforcements.length, 1);

  // Purchase 4 units in size-3 env_01_urban -> 3 placed on_map, 1 withheld (originEnvironId = env_01_urban)
  const purchaseRes = rebellionSpawnFrameHandler(
    enterRes.state,
    enterRes.step.frame as RebellionSpawnFrame,
    services,
    {
      kind: "action",
      role: "insurgent",
      action: {
        kind: "rebellion.purchase",
        payload: {
          availableFp: 6,
          unitTemplateIds: [
            "u_ins_urban_1",
            "u_ins_urban_1",
            "u_ins_urban_1",
            "u_ins_urban_1",
          ],
        },
      },
    },
  );
  assert.equal(purchaseRes.step.kind, "push");
  assert.equal(purchaseRes.step.child.kind, "rebellion_combat_sequence");
  const withheld = Object.values(purchaseRes.state.board!.units).filter(
    (u) => u.status === "withheld",
  );
  assert.equal(withheld.length, 1);
  assert.equal(withheld[0]!.originEnvironId, "env_01_urban");

  // RebellionCombatSequenceFrame offers optional immediate combat
  if (purchaseRes.step.child.kind === "rebellion_combat_sequence") {
    const cEnter = rebellionCombatSequenceFrameHandler(
      purchaseRes.state,
      purchaseRes.step.child,
      services,
      { kind: "enter" },
    );
    assert.equal(cEnter.step.kind, "await");
    const cAttack = rebellionCombatSequenceFrameHandler(
      cEnter.state,
      purchaseRes.step.child,
      services,
      {
        kind: "action",
        role: "insurgent",
        action: { kind: "rebellion.attack", payload: { attack: true } },
      },
    );
    assert.equal(cAttack.step.kind, "push");
    assert.equal(cAttack.step.child.kind, "military_combat");
  }
});

test("StabilizationFrame: custody auto-free, exclusive transport removal, Note 3 instant hegemony_controlled & Interphase (ERR-06, RUL-08, RUL-09)", () => {
  const { state, services, context } = createWs3aTestHarness("scn_test_early", 77);
  const board = state.board!;

  const stabState = {
    ...state,
    board: {
      ...board,
      planets: {
        ...board.planets,
        planet_01: {
          ...board.planets["planet_01"]!,
          controlState: "rebellion_stopped" as const,
          loyalty: -2 as const,
        },
      },
      units: {
        ...board.units,
        unit_hegemony_1: {
          ...board.units["unit_hegemony_1"]!,
          status: "on_map" as const,
          environId: "env_01_urban",
        },
      },
      operatives: {
        ...board.operatives,
        op_ins_nav0: {
          ...board.operatives["op_ins_nav0"]!,
          lane: "prisoner" as const,
          environId: "env_02_urban", // No hegemony guard in env_02_urban -> auto-freed!
          guardedById: null,
        },
        op_heg_elite: {
          ...board.operatives["op_heg_elite"]!,
          lane: "eliminated" as const, // Exclusive pilot eliminated -> tr_heg_excl permanently removed
          environId: null,
        },
      },
      transports: {
        ...board.transports,
        tr_heg_excl: {
          ...board.transports["tr_heg_excl"]!,
          zone: "on_map" as const,
          environId: "env_01_urban",
        },
      },
    },
  };

  const stabFrame: StabilizationFrame = {
    kind: "stabilization",
    frameId: "stab_test",
    pendingCustodyIds: ["op_ins_nav0"],
    pendingTransportReassignments: ["tr_heg_excl"],
    pendingStackOverflowEnvironIds: [],
    controlFixpointPending: true,
    instantVictoryCheckPending: true,
  };

  const stabRes = stabilizationFrameHandler(stabState, stabFrame, services, { kind: "enter" });
  assert.equal(stabRes.step.kind, "complete");
  assert.equal(stabRes.state.board!.operatives["op_ins_nav0"]!.lane, "mission_stack");
  assert.equal(stabRes.state.board!.transports["tr_heg_excl"]!.zone, "removed");
  // Note 3: rebellion_stopped + Hegemony-only -> instant hegemony_controlled
  assert.equal(stabRes.state.board!.planets["planet_01"]!.controlState, "hegemony_controlled");

  // Interphase ERR-06 + RUL-08 + RUL-09 + VP schedule (intelObjective scored once)
  const interphaseState = {
    ...state,
    turn: 6,
    board: {
      ...board,
      planets: {
        ...board.planets,
        planet_01: {
          ...board.planets["planet_01"]!,
          controlState: "rebellion" as const,
          pdbStatus: "up" as const,
        },
        planet_02: {
          ...board.planets["planet_02"]!,
          controlState: "insurgent_controlled" as const,
          pdbStatus: "up" as const,
        },
      },
      intelObjective: { insurgent: true, hegemony: false },
    },
  };

  const interRes = runInterphase(interphaseState, context);
  // planet_01 transitions from rebellion -> insurgent_controlled via Note 1 (ERR-06), then Instant Victory triggers (RUL-08)!
  assert.equal(interRes.state.board!.planets["planet_01"]!.controlState, "insurgent_controlled");
  assert.ok(interRes.outcome !== null);
  assert.equal(interRes.outcome.winner, "insurgent");
  assert.equal(interRes.outcome.reason, "instant_victory");
  assert.equal(computeInsurgentVp(interRes.state, context), 19); // 9 + 9 + 1 intelObjective

  // RUL-09 simultaneous Instant Victory tie-break (active turn vs interphase)
  const tieState = {
    ...interRes.state,
    activeTurnRole: "hegemony" as const,
    board: {
      ...interRes.state.board!,
      operatives: {
        ...interRes.state.board!.operatives,
        op_ins_pilot: { ...interRes.state.board!.operatives["op_ins_pilot"]!, lane: "eliminated" as const },
        op_ins_nav0: { ...interRes.state.board!.operatives["op_ins_nav0"]!, lane: "eliminated" as const },
      },
    },
  };
  assert.equal(evaluateInstantVictory(tieState, context, "active_turn")?.winner, "hegemony");
  assert.equal(evaluateInstantVictory(tieState, context, "interphase")?.winner, "insurgent"); // VP 17 >= 12
});

test("End-of-turn Natural Healing (incl. wounded prisoners ERR-21) & Elite Officer transport replacement (ERR-20)", () => {
  const { state, context } = createWs3aTestHarness("scn_test_early", 88);
  const woundedState = {
    ...state,
    board: {
      ...state.board!,
      operatives: {
        ...state.board!.operatives,
        op_ins_nav0: {
          ...state.board!.operatives["op_ins_nav0"]!,
          lane: "prisoner" as const,
          wounds: 2,
          actedThisTurn: false,
        },
        op_heg_elite: {
          ...state.board!.operatives["op_heg_elite"]!,
          environId: "env_01_urban",
          lane: "mission_stack" as const,
          transportId: null,
        },
      },
      transports: {
        ...state.board!.transports,
        tr_heg_excl: {
          ...state.board!.transports["tr_heg_excl"]!,
          zone: "removed" as const,
          ownerOperativeId: null,
        },
      },
    },
  };

  const healed = applyNaturalHealing(woundedState, "insurgent");
  assert.equal(healed.board!.operatives["op_ins_nav0"]!.wounds, 0);

  const replaced = applyEliteOfficerTransportReplacement(healed, context);
  assert.equal(replaced.board!.operatives["op_heg_elite"]!.transportId, "tr_heg_std");
  assert.equal(replaced.board!.transports["tr_heg_std"]!.zone, "on_map");
});
