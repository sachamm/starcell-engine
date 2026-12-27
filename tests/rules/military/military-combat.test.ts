import assert from "node:assert/strict";
import test from "node:test";
import type { LossAllocationFrame, MilitaryCombatFrame } from "../../../engine/core/frames.js";
import {
  lossAllocationFrameHandler,
  militaryCombatFrameHandler,
} from "../../../engine/rules/military/index.js";
import { computeMaxFeasibleLossRemoval } from "../../../engine/rules/politics/state-helpers.js";
import { createWs3aTestHarness } from "../politics/test-fixture.js";

test("LossAllocationFrame: exact subset-sum DP, private simultaneous DecisionWindow (RUL-21) & RUL-19 elimination reveal", () => {
  // Indivisible losses: [3, 3] with ceiling 2 => maxFeasibleRemoval = 0 (never exceed!)
  assert.equal(computeMaxFeasibleLossRemoval([3, 3], 2), 0);
  // [3, 2, 1] with ceiling 4 => maxFeasibleRemoval = 4 (3+1)
  assert.equal(computeMaxFeasibleLossRemoval([3, 2, 1], 4), 4);

  const { state, services } = createWs3aTestHarness("scn_test_early", 21);
  const board = state.board!;

  const combatState = {
    ...state,
    board: {
      ...board,
      units: {
        ...board.units,
        unit_hegemony_1: {
          ...board.units["unit_hegemony_1"]!,
          status: "on_map" as const,
          environId: "env_01_urban",
          revealed: false, // Concealed Line unit (str 3)
        },
        unit_insurgent_4: {
          ...board.units["unit_insurgent_4"]!,
          status: "on_map" as const,
          environId: "env_01_urban",
          revealed: true, // Insurgent Mobile (str 2)
        },
      },
    },
  };

  const lossFrame: LossAllocationFrame = {
    kind: "loss_allocation",
    frameId: "loss_sim_1",
    context: "military_combat",
    environId: "env_01_urban",
    eligibleUnitSnapshot: {
      insurgent: ["unit_insurgent_4"],
      hegemony: ["unit_hegemony_1"],
    },
    lossCeiling: { insurgent: 2, hegemony: 3 },
    maxFeasibleRemoval: { insurgent: 2, hegemony: 3 },
    simultaneousSelections: {},
    applied: false,
  };

  // Enter -> opens simultaneous DecisionWindow for both roles
  const enterRes = lossAllocationFrameHandler(combatState, lossFrame, services, { kind: "enter" });
  assert.equal(enterRes.step.kind, "await");
  assert.equal(enterRes.step.decision.mode, "simultaneous");
  assert.equal(enterRes.step.decision.prompts.length, 2);

  // Submitting simultaneous selections eliminates both & reveals concealed Hegemony unit (RUL-19)
  const appliedRes = lossAllocationFrameHandler(enterRes.state, lossFrame, services, {
    kind: "simultaneous",
    actions: {
      insurgent: { kind: "loss.allocate", payload: { unitIds: ["unit_insurgent_4"] } },
      hegemony: { kind: "loss.allocate", payload: { unitIds: ["unit_hegemony_1"] } },
    },
  });
  assert.equal(appliedRes.step.kind, "complete");
  assert.equal(appliedRes.state.board!.units["unit_insurgent_4"]!.status, "eliminated");
  assert.equal(appliedRes.state.board!.units["unit_hegemony_1"]!.status, "eliminated");
  assert.equal(appliedRes.state.board!.units["unit_hegemony_1"]!.revealed, true);
  const revealEvt = appliedRes.state.events!.find(
    (e) => e.kind === "unit.eliminated" && e.payload["unitId"] === "unit_hegemony_1",
  );
  assert.ok(revealEvt !== undefined);
  assert.equal(revealEvt.payload["revealedOnElimination"], true);
});

test("MilitaryCombatFrame: RUL-07 leader naming order, mission->military transfer, Squad interrupt & mutual elimination skip", () => {
  const { state, services } = createWs3aTestHarness("scn_test_early", 33);
  const board = state.board!;

  const setupCombatState = {
    ...state,
    board: {
      ...board,
      units: {
        ...board.units,
        unit_hegemony_1: {
          ...board.units["unit_hegemony_1"]!,
          status: "on_map" as const,
          environId: "env_01_urban",
        },
        unit_insurgent_4: {
          ...board.units["unit_insurgent_4"]!,
          status: "on_map" as const,
          environId: "env_01_urban",
        },
      },
      operatives: {
        ...board.operatives,
        op_ins_pilot: {
          ...board.operatives["op_ins_pilot"]!,
          environId: "env_01_urban",
          lane: "mission_stack" as const,
        },
        op_heg_elite: {
          ...board.operatives["op_heg_elite"]!,
          environId: "env_01_urban",
          lane: "military_stack" as const,
        },
      },
    },
  };

  let curState = setupCombatState;
  let frame: MilitaryCombatFrame = {
    kind: "military_combat",
    frameId: "mc_1",
    phasingRole: "insurgent",
    remainingEnvironIds: ["env_01_urban"],
    currentEnvironId: null,
    declarationStage: "select_environ",
    attackerRole: null,
    attackerLeaderId: null,
    defenderLeaderId: null,
    revealGrantIds: [],
    frozenInputs: null,
    rolledLosses: null,
  };

  // Auto-select single Environ -> phasing_declare
  const s1 = militaryCombatFrameHandler(curState, frame, services, { kind: "enter" });
  assert.equal(s1.step.kind, "continue");
  frame = s1.step.frame as MilitaryCombatFrame;
  assert.equal(frame.declarationStage, "phasing_declare");

  // Phasing declares attack
  const s2 = militaryCombatFrameHandler(s1.state, frame, services, {
    kind: "action",
    role: "insurgent",
    action: { kind: "combat.declare", payload: { attack: true } },
  });
  assert.equal(s2.step.kind, "continue");
  frame = s2.step.frame as MilitaryCombatFrame;
  assert.equal(frame.declarationStage, "name_leaders");

  // RUL-07: Attacker names leader first -> op_ins_pilot transfers from mission_stack to military_stack
  const s3 = militaryCombatFrameHandler(s2.state, frame, services, { kind: "enter" });
  assert.equal(s3.step.kind, "await");
  assert.equal(s3.step.decision.mode, "single");
  assert.equal(s3.step.decision.prompt.role, "insurgent");

  const s4 = militaryCombatFrameHandler(s3.state, frame, services, {
    kind: "action",
    role: "insurgent",
    action: { kind: "combat.nameLeader", payload: { leaderId: "op_ins_pilot" } },
  });
  assert.equal(s4.step.kind, "continue");
  assert.equal(s4.state.board!.operatives["op_ins_pilot"]!.lane, "military_stack");
  frame = s4.step.frame as MilitaryCombatFrame;

  // Defender names leader second
  const s5 = militaryCombatFrameHandler(s4.state, frame, services, { kind: "enter" });
  assert.equal(s5.step.kind, "await");
  assert.equal(s5.step.decision.mode, "single");
  assert.equal(s5.step.decision.prompt.role, "hegemony");

  // Post-elimination: one side eliminated -> pushes OperativeCombatFrame(source:"squad")
  const oneElimState = {
    ...s4.state,
    board: {
      ...s4.state.board!,
      units: {
        ...s4.state.board!.units,
        unit_insurgent_4: {
          ...s4.state.board!.units["unit_insurgent_4"]!,
          status: "eliminated" as const,
          environId: null,
        },
      },
    },
  };
  const postFrame: MilitaryCombatFrame = {
    ...frame,
    declarationStage: "post_elimination",
    attackerRole: "insurgent",
    defenderLeaderId: "op_heg_elite",
  };
  const squadPush = militaryCombatFrameHandler(oneElimState, postFrame, services, {
    kind: "child_complete",
    result: { frameId: "loss_1", kind: "loss_allocation", status: "completed", payload: {} },
  });
  assert.equal(squadPush.step.kind, "push");
  assert.equal(squadPush.step.child.kind, "operative_combat");
  if (squadPush.step.child.kind === "operative_combat") {
    assert.equal(squadPush.step.child.source, "squad");
    assert.equal(squadPush.step.child.attackerRole, "hegemony");
    assert.equal(squadPush.step.child.defenderRole, "insurgent");
    assert.equal(squadPush.step.child.modifiers["hasLeaderBonus"], true);
  }

  // Mutual elimination: both sides eliminated -> skips Squad combat, moves operatives to mission_stack
  const mutualElimState = {
    ...oneElimState,
    board: {
      ...oneElimState.board,
      units: {
        ...oneElimState.board.units,
        unit_hegemony_1: {
          ...s4.state.board!.units["unit_hegemony_1"]!,
          status: "eliminated" as const,
          environId: null,
        },
      },
    },
  };
  const mutualRes = militaryCombatFrameHandler(mutualElimState, postFrame, services, {
    kind: "child_complete",
    result: { frameId: "loss_2", kind: "loss_allocation", status: "completed", payload: {} },
  });
  assert.equal(mutualRes.step.kind, "continue");
  assert.equal(mutualRes.state.board!.operatives["op_ins_pilot"]!.lane, "mission_stack");
  assert.equal(mutualRes.state.board!.operatives["op_heg_elite"]!.lane, "mission_stack");
});
