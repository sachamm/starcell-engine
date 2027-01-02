import assert from "node:assert/strict";
import test from "node:test";
import type { DetectionFrame, MovementFrame } from "../../engine/core/frames.js";
import { LocalGameHost, type TransactionStage } from "../../engine/core/host.js";
import { createRng } from "../../engine/core/rng.js";
import { rollDieRouted } from "../../engine/core/rng-adapter.js";
import type { GameState } from "../../engine/core/state.js";
import { composeRulesKernel } from "../../engine/rules/compose.js";
import type { FrameHandler } from "../../engine/rules/contracts.js";
import {
  createMockDomainModuleA,
  createMockDomainModuleB,
  createMockIntentKernel,
  createMockRuleContext,
} from "../fixtures/mock-kernels/index.js";

function makeBaseState(): GameState {
  return {
    campaignId: "mock-campaign",
    scenarioId: "scn_spark",
    revision: 0,
    turn: 1,
    phase: "movement",
    rng: createRng(888),
    pendingDecisions: [{ role: "insurgent", kind: "ops.move", promptId: "p_move_1" }],
    secretBase: { locationId: null, revealed: false },
    actionLog: [],
    viewRevisions: { insurgent: 0, hegemony: 0 },
    activeTurnRole: "insurgent",
    frameStack: [],
    activeDecisionWindow: {
      mode: "single",
      prompt: {
        promptId: "p_move_1",
        role: "insurgent",
        kind: "ops.move",
        context: {},
      },
    },
    events: [],
    actionDeck: {
      drawPile: ["c1", "c2", "c3"],
      discardPile: [],
      resolving: [],
      reservedBonusBatches: {},
    },
  };
}

test("Gate D: fault injection at every transaction stage rolls back byte-identically with zero listener notifications", async () => {
  const stages: TransactionStage[] = [
    "after_clone",
    "after_scheduler",
    "after_invariants",
    "before_commit",
  ];

  for (const faultStage of stages) {
    const modA = createMockDomainModuleA();
    const modB = createMockDomainModuleB();
    const kernel = composeRulesKernel(
      [
        {
          ...modA,
          phaseDriver: {
            advance(state) {
              const rolled = rollDieRouted(state.rng, 6, { legacyStream: "dice", v3Domain: "combat" });
              return {
                state: {
                  ...state,
                  rng: rolled.next,
                  events: [
                    ...(state.events ?? []),
                    {
                      id: "evt_should_rollback",
                      seq: 1,
                      turn: 1,
                      phase: "movement",
                      kind: "test.mutated",
                      actorRole: "insurgent",
                      visibility: "public",
                      payload: {},
                    },
                  ],
                },
                step: {
                  kind: "complete",
                  result: {
                    frameId: "noop",
                    kind: "stabilization",
                    status: "completed",
                    payload: {},
                  },
                },
              };
            },
          },
        },
        modB,
      ],
      createMockRuleContext(),
      createMockIntentKernel(),
    );

    const host = new LocalGameHost(makeBaseState(), {
      kernel,
      onFaultTestHook(stage, workingState) {
        if (stage === faultStage) {
          (workingState.pendingDecisions as unknown[]).pop();
          throw new Error(`INJECTED_SECRET_FAULT_${stage}`);
        }
      },
    });

    const ins = host.createSeatClient("insurgent");
    let notifications = 0;
    ins.subscribe(() => {
      notifications += 1;
    });

    const snapshotBefore = host.getStateSnapshot();
    const hashBefore = host.getStateHash();

    const insViewBefore = await ins.getView();
    const res = await ins.submit({
      expectedView: insViewBefore.view,
      promptId: insViewBefore.observed.visiblePrompts![0]!.promptId,
      action: { kind: "ops.move", payload: {} },
    });

    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.code, "ENGINE_FAULT");
      assert.equal(res.message.includes("INJECTED_SECRET_FAULT"), false);
    }

    assert.deepEqual(host.getStateSnapshot(), snapshotBefore);
    assert.equal(host.getStateHash(), hashBefore);
    assert.equal(notifications, 0);
  }
});

test("Gate E: nested LIFO push -> await -> child_complete -> parent resume -> terminal clears stack and prompts without publishing intermediate steps", async () => {
  const trace: string[] = [];

  const movementHandler: FrameHandler<"movement"> = (state, frame, _services, input) => {
    trace.push(`movement:${input.kind}:${frame.stage}`);

    if (input.kind === "action") {
      const updatedParent: MovementFrame = { ...frame, stage: "departure_check" };
      const child: DetectionFrame = {
        kind: "detection",
        frameId: "det_1",
        role: "hegemony",
        leg: "departure",
        planetId: "planet_01",
        baseLevel: 1,
        transportId: "tr_1",
        pilotId: "op_ins_1",
        declaredItemIds: [],
        outcome: null,
        accumulatedDamage: 0,
        survivorIds: ["op_ins_1"],
      };
      return { state, step: { kind: "push", parent: updatedParent, child } };
    }

    if (input.kind === "child_complete") {
      assert.equal(input.result.kind, "detection");
      assert.equal(input.result.payload["outcome"], "D");
      // Parent resumes and completes cleanly!
      return {
        state: {
          ...state,
          events: [
            ...(state.events ?? []),
            {
              id: "evt_landed",
              seq: 1,
              turn: 1,
              phase: "movement",
              kind: "movement.landed",
              actorRole: "insurgent",
              visibility: "public",
              payload: { summary: "Transport landed" },
            },
          ],
        },
        step: {
          kind: "complete",
          result: { frameId: frame.frameId, kind: "movement", status: "completed", payload: { landed: true } },
        },
      };
    }

    return {
      state,
      step: { kind: "fault", code: "INVARIANT_VIOLATION" },
    };
  };

  const detectionHandler: FrameHandler<"detection"> = (state, frame, _services, input) => {
    trace.push(`detection:${input.kind}`);
    if (input.kind === "enter") {
      // Yield an await decision for hegemony
      return {
        state,
        step: {
          kind: "await",
          frame,
          decision: {
            mode: "single",
            prompt: {
              promptId: "p_detect_1",
              role: "hegemony",
              kind: "base.detect",
              context: { planetId: "planet_01" },
            },
          },
        },
      };
    }
    if (input.kind === "action") {
      return {
        state,
        step: {
          kind: "complete",
          result: {
            frameId: frame.frameId,
            kind: "detection",
            status: "completed",
            payload: { outcome: "D" },
          },
        },
      };
    }
    return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
  };

  const modA = createMockDomainModuleA();
  const modB = createMockDomainModuleB();
  const kernel = composeRulesKernel(
    [
      {
        ...modA,
        handlers: {
          ...modA.handlers,
          movement: movementHandler,
          detection: detectionHandler,
        },
        phaseDriver: {
          advance(state, _services, input) {
            trace.push(`phaseDriver:${input?.kind ?? "none"}`);
            return {
              state,
              step: {
                kind: "terminal",
                outcome: {
                  winner: "insurgent",
                  reason: "instant_victory",
                  insurgentVp: 15,
                  vpThreshold: 12,
                  turn: 1,
                },
              },
            };
          },
        },
      },
      modB,
    ],
    createMockRuleContext(),
    createMockIntentKernel(),
  );

  const initialMoveFrame: MovementFrame = {
    kind: "movement",
    frameId: "mov_1",
    role: "insurgent",
    originEnvironId: "env_01",
    destinationEnvironId: "env_02",
    cohortIds: ["op_ins_1"],
    passengerIds: [],
    escortUnitIds: [],
    transportId: "tr_1",
    mode: "transport",
    stage: "in_transit",
    consumedMovementEntityIds: ["op_ins_1"],
  };

  const state: GameState = {
    ...makeBaseState(),
    frameStack: [initialMoveFrame],
  };

  const host = new LocalGameHost(state, { kernel });
  const ins = host.createSeatClient("insurgent");
  const heg = host.createSeatClient("hegemony");

  let insUpdates = 0;
  ins.subscribe(() => {
    insUpdates += 1;
  });

  // 1. Insurgent submits move -> pushes detection -> enters detection -> awaits hegemony
  const insView1 = await ins.getView();
  const res1 = await ins.submit({
    expectedView: insView1.view,
    promptId: insView1.observed.visiblePrompts![0]!.promptId,
    action: { kind: "ops.move", payload: {} },
  });
  assert.equal(res1.ok, true);
  assert.equal(insUpdates, 1); // Only 1 published notification, no intermediate step leaks
  assert.equal(host.getStateSnapshot().frameStack?.length, 2);

  // 2. Hegemony responds to detection -> detection completes -> movement resumes with child_complete
  //    -> movement completes -> phaseDriver returns terminal -> stack & prompts cleared!
  const hegView1 = await heg.getView();
  const res2 = await heg.submit({
    expectedView: hegView1.view,
    promptId: hegView1.observed.visiblePrompts![0]!.promptId,
    action: { kind: "base.detect", payload: {} },
  });
  assert.equal(res2.ok, true);

  const finalState = host.getStateSnapshot();
  assert.equal(finalState.phase, "game_over");
  assert.equal(finalState.frameStack?.length, 0);
  assert.equal(finalState.activeDecisionWindow, null);
  assert.equal(finalState.pendingDecisions.length, 0);
  assert.deepEqual(trace, [
    "movement:action:in_transit",
    "detection:enter",
    "detection:action",
    "movement:child_complete:departure_check",
    "phaseDriver:child_complete",
  ]);
});
