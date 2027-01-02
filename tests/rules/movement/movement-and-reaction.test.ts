import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_STAR_SYSTEM_RULESET_CONFIG, type RulesetConfig } from "../../../engine/core/config.js";
import type { DefenseFireFrame, DetectionFrame, MovementFrame, ReactionFrame } from "../../../engine/core/frames.js";
import {
  applyBeginMovementDecision,
  defenseFireFrameHandler,
  detectionFrameHandler,
  movementFrameHandler,
  placeWithheldRebellionUnits,
  reactionFrameHandler,
} from "../../../engine/rules/movement/index.js";
import { createWs3aTestHarness } from "../politics/test-fixture.js";

test("ops.begin_movement: PDB odd/even repair, voluntary reduction (RUL-10/ERR-14), PDB-repair reinforcement downgrade & forfeit", () => {
  const { state, context } = createWs3aTestHarness("scn_test_early", 7);
  // Turn 2 Hegemony: planet_01 has down Level 2 base -> repair on even turn downgrades reinf_heg_even from u_heg_line to u_heg_patrol
  const turn2State = {
    ...state,
    turn: 2,
    activeTurnRole: "hegemony" as const,
    board: {
      ...state.board!,
      planets: {
        ...state.board!.planets,
        planet_01: { ...state.board!.planets["planet_01"]!, pdbStatus: "down" as const },
      },
    },
  };

  const after = applyBeginMovementDecision(turn2State, context, "hegemony", {
    repairBaseId: "planet_01",
    voluntaryReductions: [{ planetId: "planet_02", newLevel: 0 }],
    placements: [{ reinforcementId: "reinf_heg_even_t2", environId: "env_01_urban" }],
  });

  assert.equal(after.board!.planets["planet_01"]!.pdbStatus, "up");
  assert.equal(after.board!.planets["planet_02"]!.pdbLevel, 0); // RUL-10 / ERR-14
  const placedUnit = Object.values(after.board!.units).find(
    (u) => u.environId === "env_01_urban" && u.role === "hegemony",
  );
  assert.ok(placedUnit !== undefined);
  assert.equal(placedUnit.templateId, "u_heg_patrol"); // downgraded by PDB repair!
});

test("Withheld rebellion units return strictly to originating Environ and are never forfeited", () => {
  const { state, context } = createWs3aTestHarness("scn_test_early", 11);
  const withWithheld = {
    ...state,
    board: {
      ...state.board!,
      units: {
        ...state.board!.units,
        unit_withheld_1: {
          id: "unit_withheld_1",
          templateId: "u_ins_urban_1",
          role: "insurgent" as const,
          environId: null,
          status: "withheld" as const,
          originEnvironId: "env_01_urban",
          movedThisSegment: false,
          reactedThisSegment: false,
          revealed: true,
        },
      },
    },
  };

  const placed = placeWithheldRebellionUnits(withWithheld, context, "insurgent");
  assert.equal(placed.board!.units["unit_withheld_1"]!.status, "on_map");
  assert.equal(placed.board!.units["unit_withheld_1"]!.environId, "env_01_urban");
});

test("ERR-01, ERR-13, RUL-11, Dd departure + U arrival losing damaged transport & foot surface clear", () => {
  const { state, services } = createWs3aTestHarness("scn_test_early", 99);
  const board = state.board!;

  // ERR-13: nav 0 operative cannot pilot transport_uncapped_proto
  const badPilotState = {
    ...state,
    board: {
      ...board,
      operatives: {
        ...board.operatives,
        op_ins_nav0: {
          ...board.operatives["op_ins_nav0"]!,
          environId: "env_01_urban",
          lane: "mission_stack" as const,
          transportId: "tr_ins_proto",
        },
      },
      transports: {
        ...board.transports,
        tr_ins_proto: {
          ...board.transports["tr_ins_proto"]!,
          zone: "on_map" as const,
          environId: "env_01_urban",
          ownerOperativeId: "op_ins_nav0",
        },
      },
    },
  };
  const badMoveFrame: MovementFrame = {
    kind: "movement",
    frameId: "m_bad",
    role: "insurgent",
    originEnvironId: "env_01_urban",
    destinationEnvironId: "env_02_urban",
    cohortIds: ["op_ins_nav0"],
    passengerIds: ["op_ins_nav0"],
    escortUnitIds: [],
    transportId: "tr_ins_proto",
    mode: "transport",
    stage: "in_transit",
    consumedMovementEntityIds: [],
  };
  const badRes = movementFrameHandler(badPilotState, badMoveFrame, services, { kind: "enter" });
  assert.equal(badRes.step.kind, "fault");

  // ERR-01: detected transport leaving planet with DOWN enemy base clears `detected` before arrival check
  const err01State = {
    ...state,
    board: {
      ...board,
      planets: {
        ...board.planets,
        planet_01: { ...board.planets["planet_01"]!, pdbStatus: "down" as const },
      },
      operatives: {
        ...board.operatives,
        op_ins_pilot: {
          ...board.operatives["op_ins_pilot"]!,
          environId: "env_01_urban",
          lane: "mission_stack" as const,
          detected: true,
        },
      },
      transports: {
        ...board.transports,
        tr_ins_sloop: {
          ...board.transports["tr_ins_sloop"]!,
          zone: "on_map" as const,
          environId: "env_01_urban",
          ownerOperativeId: "op_ins_pilot",
        },
      },
    },
  };
  const moveErr01: MovementFrame = {
    kind: "movement",
    frameId: "m_err01",
    role: "insurgent",
    originEnvironId: "env_01_urban",
    destinationEnvironId: "env_02_urban",
    cohortIds: ["op_ins_pilot"],
    passengerIds: ["op_ins_pilot"],
    escortUnitIds: [],
    transportId: "tr_ins_sloop",
    mode: "transport",
    stage: "in_transit",
    consumedMovementEntityIds: [],
  };
  const stepErr01 = movementFrameHandler(err01State, moveErr01, services, { kind: "enter" });
  assert.equal(stepErr01.step.kind, "push");
  assert.equal(stepErr01.step.child.kind, "detection");
  assert.equal(stepErr01.state.board!.operatives["op_ins_pilot"]!.detected, false); // Cleared before arrival!

  // Dd on departure followed by U on arrival clears detected while STILL losing damaged transport
  const landedAfterDdU = movementFrameHandler(
    stepErr01.state,
    { ...moveErr01, stage: "landing" },
    services,
    {
      kind: "child_complete",
      result: {
        frameId: "det_arr",
        kind: "detection",
        status: "completed",
        payload: { outcome: "U", accumulatedDamage: 1, survivorIds: ["op_ins_pilot"] },
      },
    },
  );
  assert.equal(landedAfterDdU.step.kind, "complete");
  assert.equal(landedAfterDdU.state.board!.transports["tr_ins_sloop"]!.zone, "deck");
  assert.equal(landedAfterDdU.state.board!.operatives["op_ins_pilot"]!.environId, "env_02_urban");
  assert.equal(landedAfterDdU.state.board!.operatives["op_ins_pilot"]!.detected, false);

  // RUL-11 optional decline detection clears detected on departure and consumes 0 RNG draws
  const optCfg: RulesetConfig = {
    ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
    corrections: {
      ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG.corrections,
      detectionDeclineMode: "optional_decline_clears_on_departure",
    },
  };
  const optHarness = createWs3aTestHarness("scn_test_early", 99, optCfg);
  const detState = {
    ...optHarness.state,
    board: {
      ...optHarness.state.board!,
      operatives: {
        ...optHarness.state.board!.operatives,
        op_ins_pilot: {
          ...optHarness.state.board!.operatives["op_ins_pilot"]!,
          detected: true,
        },
      },
    },
  };
  const detFrame: DetectionFrame = {
    kind: "detection",
    frameId: "det_opt",
    role: "insurgent",
    leg: "departure",
    planetId: "planet_01",
    baseLevel: 2,
    transportId: "tr_ins_sloop",
    pilotId: "op_ins_pilot",
    declaredItemIds: [],
    outcome: null,
    accumulatedDamage: 0,
    survivorIds: ["op_ins_pilot"],
  };
  const awaitDecline = detectionFrameHandler(detState, detFrame, optHarness.services, { kind: "enter" });
  assert.equal(awaitDecline.step.kind, "await");
  const declined = detectionFrameHandler(awaitDecline.state, detFrame, optHarness.services, {
    kind: "action",
    role: "hegemony",
    action: { kind: "base.detect", payload: { attempt: false } },
  });
  assert.equal(declined.step.kind, "complete");
  assert.equal(declined.state.rng.algorithm, "xoshiro128ss-v1");
  assert.equal(declined.state.rng.streams.dice.draws, 0);
  assert.equal(declined.state.board!.operatives["op_ins_pilot"]!.detected, false);
});

test("RUL-05 escort destruction in transit + Reaction segment (reactionAllowed:false, foot clear)", () => {
  const { state, services } = createWs3aTestHarness("scn_test_early", 5);
  const board = state.board!;

  // Set up escort cohort in transit with 1 friendly operative, 1 transport, and 1 enemy prisoner
  const transitState = {
    ...state,
    board: {
      ...board,
      units: {
        ...board.units,
        unit_insurgent_4: {
          ...board.units["unit_insurgent_4"]!,
          status: "eliminated" as const, // Simulate all escort units eliminated by LossAllocationFrame
          environId: null,
        },
      },
      operatives: {
        ...board.operatives,
        op_ins_pilot: {
          ...board.operatives["op_ins_pilot"]!,
          lane: "in_transit" as const,
          environId: null,
          detected: false,
        },
        op_heg_cmd: {
          ...board.operatives["op_heg_cmd"]!,
          lane: "prisoner" as const,
          environId: null,
          guardedById: "unit_insurgent_4",
        },
      },
      transports: {
        ...board.transports,
        tr_ins_sloop: {
          ...board.transports["tr_ins_sloop"]!,
          zone: "in_transit" as const,
          environId: null,
        },
      },
    },
  };

  const fireFrame: DefenseFireFrame = {
    kind: "defense_fire",
    frameId: "df_1",
    attackerRole: "hegemony",
    targetRole: "insurgent",
    planetId: "planet_01",
    destinationEnvironId: "env_02_urban",
    frozenCohortUnitIds: ["unit_insurgent_4"],
    frozenProfile: { pdbLevel: 2 },
    rolledUnitLosses: 2,
    returnBaseDamage: 1,
    destinationSurvivorsHandled: false,
  };

  const res = defenseFireFrameHandler(transitState, fireFrame, services, {
    kind: "child_complete",
    result: { frameId: "loss_1", kind: "loss_allocation", status: "completed", payload: {} },
  });
  assert.equal(res.step.kind, "complete");
  assert.equal(res.state.board!.operatives["op_ins_pilot"]!.lane, "mission_stack");
  assert.equal(res.state.board!.operatives["op_ins_pilot"]!.environId, "env_02_urban");
  assert.equal(res.state.board!.operatives["op_ins_pilot"]!.detected, true);
  assert.equal(res.state.board!.transports["tr_ins_sloop"]!.zone, "on_map");
  assert.equal(res.state.board!.transports["tr_ins_sloop"]!.environId, "env_02_urban");
  // Freed enemy prisoner lands at destination opposing mission_stack
  assert.equal(res.state.board!.operatives["op_heg_cmd"]!.lane, "mission_stack");
  assert.equal(res.state.board!.operatives["op_heg_cmd"]!.environId, "env_02_urban");
  assert.equal(res.state.board!.operatives["op_heg_cmd"]!.guardedById, null);

  // Reaction segment: foot clear & reactionAllowed: false
  const reactState = {
    ...state,
    board: {
      ...board,
      units: {
        ...board.units,
        unit_insurgent_4: {
          ...board.units["unit_insurgent_4"]!,
          status: "on_map" as const,
          environId: "env_01_urban",
        },
      },
      operatives: {
        ...board.operatives,
        op_heg_cmd: {
          ...board.operatives["op_heg_cmd"]!,
          environId: "env_01_wild",
          lane: "mission_stack" as const,
          detected: true,
        },
      },
    },
  };
  const reactFrame: ReactionFrame = {
    kind: "reaction",
    frameId: "react_1",
    reactingRole: "hegemony",
    eligibleDestinationIds: ["env_01_urban"],
    consumedDestinationIds: [],
    currentDestinationId: null,
    usedMoverIds: [],
    reactionAllowed: false,
  };
  const rEnter = reactionFrameHandler(reactState, reactFrame, services, { kind: "enter" });
  assert.equal(rEnter.step.kind, "await");
  const rMove = reactionFrameHandler(rEnter.state, reactFrame, services, {
    kind: "action",
    role: "hegemony",
    action: {
      kind: "reaction.move",
      payload: {
        destinationEnvironId: "env_01_urban",
        operativeId: "op_heg_cmd",
        targetLane: "mission_stack",
      },
    },
  });
  assert.equal(rMove.step.kind, "complete");
  assert.equal(rMove.state.board!.operatives["op_heg_cmd"]!.environId, "env_01_urban");
  assert.equal(rMove.state.board!.operatives["op_heg_cmd"]!.detected, false);
});

test("Detection outcome E completes MovementFrame cleanly even after ownerOperativeId is cleared", () => {
  const { state, services } = createWs3aTestHarness("scn_test_early", 136);
  const board = state.board!;
  const destroyedState = {
    ...state,
    board: {
      ...board,
      transports: {
        ...board.transports,
        tr_ins_sloop: {
          ...board.transports["tr_ins_sloop"]!,
          zone: "removed" as const,
          environId: null,
          ownerOperativeId: null,
          damaged: false,
        },
      },
      operatives: {
        ...board.operatives,
        op_ins_pilot: {
          ...board.operatives["op_ins_pilot"]!,
          lane: "eliminated" as const,
          environId: null,
          transportId: null,
        },
      },
    },
  };

  const moveFrame: MovementFrame = {
    kind: "movement",
    frameId: "mv_det_e",
    role: "insurgent",
    originEnvironId: "env_01_urban",
    destinationEnvironId: "env_02_urban",
    cohortIds: ["op_ins_pilot"],
    passengerIds: ["op_ins_pilot"],
    escortUnitIds: [],
    transportId: "tr_ins_sloop",
    mode: "transport",
    stage: "arrival_check",
    consumedMovementEntityIds: [],
  };

  const res = movementFrameHandler(destroyedState, moveFrame, services, {
    kind: "child_complete",
    result: {
      frameId: "det_dep",
      kind: "detection",
      status: "completed",
      payload: { outcome: "E", accumulatedDamage: 0, survivorIds: [] },
    },
  });
  assert.equal(res.step.kind, "complete");
  assert.equal(res.step.result.payload["destroyed"], true);
});
