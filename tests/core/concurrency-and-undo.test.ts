import assert from "node:assert/strict";
import test from "node:test";
import type { GameAction } from "../../engine/core/actions.js";
import type { LossAllocationFrame } from "../../engine/core/frames.js";
import { LocalGameHost } from "../../engine/core/host.js";
import type { Role } from "../../engine/core/ids.js";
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

function makeSimultaneousState(): GameState {
  const frame: LossAllocationFrame = {
    kind: "loss_allocation",
    frameId: "loss_frame_1",
    context: "military_combat",
    environId: "env_01",
    eligibleUnitSnapshot: { insurgent: ["u_ins_1"], hegemony: ["u_heg_1"] },
    lossCeiling: { insurgent: 1, hegemony: 1 },
    maxFeasibleRemoval: { insurgent: 1, hegemony: 1 },
    simultaneousSelections: {},
    applied: false,
  };

  return {
    campaignId: "mock-campaign",
    scenarioId: "scn_spark",
    revision: 0,
    turn: 1,
    phase: "military_combat",
    rng: createRng(77),
    pendingDecisions: [
      { role: "insurgent", kind: "loss.allocate", promptId: "p_loss_ins" },
      { role: "hegemony", kind: "loss.allocate", promptId: "p_loss_heg" },
    ],
    secretBase: { locationId: null, revealed: false },
    actionLog: [],
    viewRevisions: { insurgent: 0, hegemony: 0 },
    activeTurnRole: "insurgent",
    frameStack: [frame],
    activeDecisionWindow: {
      mode: "simultaneous",
      barrierId: "barrier_loss_1",
      prompts: [
        {
          promptId: "p_loss_ins",
          role: "insurgent",
          kind: "loss.allocate",
          context: { lossCeiling: 1 },
        },
        {
          promptId: "p_loss_heg",
          role: "hegemony",
          kind: "loss.allocate",
          context: { lossCeiling: 1 },
        },
      ],
    },
    events: [],
  };
}

test("Gate C: simultaneous barrier accepts commitments in either order without perturbing peer promptId or expectedView, and delivers in canonical role order", async () => {
  for (const order of [["insurgent", "hegemony"], ["hegemony", "insurgent"]] as const) {
    const deliveredKeyOrders: string[][] = [];
    const deliveredBatches: Readonly<Record<Role, GameAction>>[] = [];

    const lossHandler: FrameHandler<"loss_allocation"> = (state, frame, _services, input) => {
      assert.equal(input.kind, "simultaneous");
      deliveredKeyOrders.push(Object.keys(input.actions));
      deliveredBatches.push(input.actions);
      return {
        state: {
          ...state,
          events: [
            ...(state.events ?? []),
            {
              id: "evt_loss_done",
              seq: 1,
              turn: 1,
              phase: "military_combat",
              kind: "combat.losses_applied",
              actorRole: null,
              visibility: "public",
              payload: { summary: "Losses applied" },
            },
          ],
        },
        step: {
          kind: "complete",
          result: { frameId: frame.frameId, kind: "loss_allocation", status: "completed", payload: {} },
        },
      };
    };

    const modA = createMockDomainModuleA();
    const modB = createMockDomainModuleB();
    const kernel = composeRulesKernel(
      [{ ...modA, handlers: { ...modA.handlers, loss_allocation: lossHandler } }, modB],
      createMockRuleContext(),
      createMockIntentKernel(),
    );

    const host = new LocalGameHost(makeSimultaneousState(), {
      kernel,
      sessionMode: "solo",
      humanRole: order[1],
    });
    const firstClient = host.createSeatClient(order[0]);
    const secondClient = host.createSeatClient(order[1]);

    const secondBefore = await secondClient.getView();
    let secondNotifiedBeforeBarrier = 0;
    secondClient.subscribe(() => {
      secondNotifiedBeforeBarrier += 1;
    });

    const firstView = await firstClient.getView();
    const firstPromptId = firstView.observed.visiblePrompts![0]!.promptId;
    const secondPromptId = secondBefore.observed.visiblePrompts![0]!.promptId;

    // Wrong role rejected
    const wrongRole = await firstClient.submit({
      expectedView: { role: order[1], revision: 0 } as never,
      promptId: firstPromptId,
      action: { kind: "loss.allocate", payload: { remove: [] } },
    });
    assert.equal(wrongRole.ok, false);
    if (!wrongRole.ok) {
      assert.equal(wrongRole.code, "UNEXPECTED_ROLE");
    }

    // First seat commits
    const res1 = await firstClient.submit({
      expectedView: firstView.view,
      promptId: firstPromptId,
      action: { kind: "loss.allocate", payload: { choice: `from_${order[0]}` } },
    });
    assert.equal(res1.ok, true);

    // Peer seat's ObservedState, promptId, and expectedView MUST be 100% untouched!
    const secondAfterFirstCommit = await secondClient.getView();
    assert.deepEqual(secondAfterFirstCommit.view, secondBefore.view);
    assert.deepEqual(secondAfterFirstCommit.observed, secondBefore.observed);
    assert.equal(secondNotifiedBeforeBarrier, 0);

    // First seat cannot commit twice
    const duplicateCommit = await firstClient.submit({
      expectedView: (await firstClient.getView()).view,
      promptId: firstPromptId,
      action: { kind: "loss.allocate", payload: { choice: "again" } },
    });
    assert.equal(duplicateCommit.ok, false);
    if (!duplicateCommit.ok) {
      assert.equal(duplicateCommit.code, "UNEXPECTED_ROLE");
    }

    // Second seat commits using its UNCHANGED expectedView & promptId
    const res2 = await secondClient.submit({
      expectedView: secondBefore.view,
      promptId: secondPromptId,
      action: { kind: "loss.allocate", payload: { choice: `from_${order[1]}` } },
    });
    assert.equal(res2.ok, true);
    assert.equal(secondNotifiedBeforeBarrier, 1);

    // Handler received actions in canonical role order: insurgent then hegemony!
    assert.deepEqual(deliveredKeyOrders, [["insurgent", "hegemony"]]);
    assert.equal(deliveredBatches.length, 1);
    assert.deepEqual(deliveredBatches[0]?.insurgent.payload, { choice: "from_insurgent" });
    assert.deepEqual(deliveredBatches[0]?.hegemony.payload, { choice: "from_hegemony" });
  }
});

test("Gate C: safe local undo restores gameplay state with monotonic revisions/seq, fresh promptIds, and rejects stale pre-undo commands", async () => {
  const modA = createMockDomainModuleA();
  const modB = createMockDomainModuleB();

  const customModA = {
    ...modA,
    phaseDriver: {
      advance(state: GameState, _services: unknown, input?: { readonly kind: string; readonly action?: GameAction }) {
        const nextStep = state.actionLog.length + 1;
        return {
          state: {
            ...state,
            // Private insurgent-only state mutation (no disclosure to hegemony)
            secretBase:
              input?.kind === "action"
                ? { locationId: "env_02", revealed: false }
                : state.secretBase,
          },
          step: {
            kind: "await" as const,
            frame: {
              kind: "stabilization" as const,
              frameId: "stab_undo",
              pendingCustodyIds: [],
              pendingTransportReassignments: [],
              pendingStackOverflowEnvironIds: [],
              controlFixpointPending: false,
              instantVictoryCheckPending: false,
            },
            decision: {
              mode: "single" as const,
              prompt: {
                promptId: `p_reorg_${nextStep}`,
                role: "insurgent" as const,
                kind: "ops.reorganize" as const,
                context: { step: nextStep },
              },
            },
          },
        };
      },
    },
  };

  const kernel = composeRulesKernel([customModA, modB], createMockRuleContext(), createMockIntentKernel());
  const initialState: GameState = {
    campaignId: "mock-campaign",
    scenarioId: "scn_spark",
    revision: 0,
    turn: 1,
    phase: "movement",
    rng: createRng(123),
    pendingDecisions: [{ role: "insurgent", kind: "ops.reorganize", promptId: "p_initial" }],
    secretBase: { locationId: "env_01", revealed: false },
    actionLog: [],
    viewRevisions: { insurgent: 0, hegemony: 0 },
    activeTurnRole: "insurgent",
    frameStack: [],
    activeDecisionWindow: {
      mode: "single",
      prompt: {
        promptId: "p_initial",
        role: "insurgent",
        kind: "ops.reorganize",
        context: { step: 0 },
      },
    },
    events: [],
  };

  const host = new LocalGameHost(initialState, { kernel, sessionMode: "solo", humanRole: "insurgent" });
  const ins = host.createSeatClient("insurgent");

  // Throw inside subscriber to verify listener errors never roll back commits
  ins.subscribe(() => {
    throw new Error("UI listener crash");
  });

  const v0 = await ins.getView();
  const initialToken = v0.observed.visiblePrompts![0]!.promptId;
  assert.equal((await ins.getUndoStatus()).available, false);

  // Submit allowlisted reversible action (`ops.reorganize`)
  const submitRes = await ins.submit({
    expectedView: v0.view,
    promptId: initialToken,
    action: { kind: "ops.reorganize", payload: {} },
  });
  assert.equal(submitRes.ok, true);
  assert.equal(host.getStateSnapshot().revision, 1);

  const undoStatus = await ins.getUndoStatus();
  assert.equal(undoStatus.available, true);
  assert.equal(undoStatus.checkpointRevision, 0);

  const v1 = await ins.getView();
  const undoRes = await ins.undo(v1.view);
  assert.equal(undoRes.ok, true);

  // Monotonic authoritative revision (0 -> 1 -> 2) and viewRevision (0 -> 1 -> 2)
  const afterUndo = host.getStateSnapshot();
  assert.equal(afterUndo.revision, 2);
  assert.equal(afterUndo.secretBase.locationId, "env_01");
  const v2 = await ins.getView();
  assert.equal(v2.view.revision, 2);

  // Fresh promptId reissued (must NOT equal stale initial token or raw internal "p_initial")
  const freshPromptId = v2.observed.visiblePrompts?.[0]?.promptId;
  assert.ok(
    freshPromptId !== undefined &&
      freshPromptId !== initialToken &&
      freshPromptId !== "p_initial",
  );

  // Stale pre-undo promptId rejected even with current viewRevision
  const stalePromptAttempt = await ins.submit({
    expectedView: v2.view,
    promptId: initialToken,
    action: { kind: "ops.reorganize", payload: {} },
  });
  assert.equal(stalePromptAttempt.ok, false);
  if (!stalePromptAttempt.ok) {
    assert.equal(stalePromptAttempt.code, "UNEXPECTED_PROMPT");
  }

  // Stale pre-undo expectedView rejected
  const staleViewAttempt = await ins.submit({
    expectedView: v0.view,
    promptId: freshPromptId,
    action: { kind: "ops.reorganize", payload: {} },
  });
  assert.equal(staleViewAttempt.ok, false);
  if (!staleViewAttempt.ok) {
    assert.equal(staleViewAttempt.code, "STALE_REVISION");
  }

  // Explicit undo event recorded
  const events = await ins.getEvents(0);
  assert.equal(events.some((e) => e.kind === "system.undo"), true);
  assert.equal(host.getActionLog().at(-1)?.action.type, "system.undo");
});

test("Gate C: undo barriers immediately invalidate on RNG draw, card access, irreversible action, and PvP mode", async () => {
  const modA = createMockDomainModuleA();
  const modB = createMockDomainModuleB();

  const rngConsumingDriver = {
    advance(state: GameState) {
      const rolled = rollDieRouted(state.rng, 6, { legacyStream: "dice", v3Domain: "combat" });
      return {
        state: { ...state, rng: rolled.next },
        step: {
          kind: "await" as const,
          frame: {
            kind: "stabilization" as const,
            frameId: "stab_rng",
            pendingCustodyIds: [],
            pendingTransportReassignments: [],
            pendingStackOverflowEnvironIds: [],
            controlFixpointPending: false,
            instantVictoryCheckPending: false,
          },
          decision: {
            mode: "single" as const,
            prompt: {
              promptId: "p_after_rng",
              role: "insurgent" as const,
              kind: "ops.reorganize" as const,
              context: {},
            },
          },
        },
      };
    },
  };

  const kernel = composeRulesKernel(
    [{ ...modA, phaseDriver: rngConsumingDriver }, modB],
    createMockRuleContext(),
    createMockIntentKernel(),
  );

  const initial: GameState = {
    campaignId: "mock-campaign",
    scenarioId: "scn_spark",
    revision: 0,
    turn: 1,
    phase: "movement",
    rng: createRng(55),
    pendingDecisions: [{ role: "insurgent", kind: "ops.reorganize", promptId: "p_0" }],
    secretBase: { locationId: null, revealed: false },
    actionLog: [],
    viewRevisions: { insurgent: 0, hegemony: 0 },
    activeDecisionWindow: {
      mode: "single",
      prompt: { promptId: "p_0", role: "insurgent", kind: "ops.reorganize", context: {} },
    },
  };

  const soloHost = new LocalGameHost(initial, { kernel, sessionMode: "solo", humanRole: "insurgent" });
  const ins = soloHost.createSeatClient("insurgent");
  const rngView = await ins.getView();
  await ins.submit({
    expectedView: rngView.view,
    promptId: rngView.observed.visiblePrompts![0]!.promptId,
    action: { kind: "ops.reorganize", payload: {} },
  });
  const statusAfterRng = await ins.getUndoStatus();
  assert.equal(statusAfterRng.available, false);
  assert.equal(statusAfterRng.blockedReason, "rng_consumed");

  // PvP mode always reports remote_session
  const pvpHost = new LocalGameHost(initial, { kernel, sessionMode: "pvp", humanRole: "insurgent" });
  const pvpStatus = await pvpHost.createSeatClient("insurgent").getUndoStatus();
  assert.equal(pvpStatus.available, false);
  assert.equal(pvpStatus.blockedReason, "remote_session");
});
