import assert from "node:assert/strict";
import test from "node:test";
import type { UnitTemplateDef } from "../../engine/core/campaign.js";
import { canonicalStringify, deepCloneJson } from "../../engine/core/canonical.js";
import type { DomainEvent, RevealGrant } from "../../engine/core/events.js";
import type { LossAllocationFrame } from "../../engine/core/frames.js";
import { LocalGameHost } from "../../engine/core/host.js";
import { checkStateInvariants } from "../../engine/core/invariants.js";
import {
  materializeBeatsForRole,
  projectEventsForRole,
  projectStateForSide,
} from "../../engine/core/projection/index.js";
import {
  computeStateHash,
  deserializeSaveBlob,
  ReplayValidationError,
  serializeSaveBlob,
  verifyReplay,
  type AuthoritativeSaveSnapshot,
} from "../../engine/core/replay.js";
import { createRng, rollDie } from "../../engine/core/rng.js";
import type { GameState, StarSystemBoardState } from "../../engine/core/state.js";
import { composeRulesKernel } from "../../engine/rules/compose.js";
import type { FrameHandler } from "../../engine/rules/contracts.js";
import {
  createMockDomainModuleA,
  createMockDomainModuleB,
  createMockIntentKernel,
  createMockRuleContext,
} from "../fixtures/mock-kernels/index.js";

function makeTemplates(): Map<string, UnitTemplateDef> {
  return new Map<string, UnitTemplateDef>([
    [
      "heg_patrol",
      {
        id: "heg_patrol",
        name: "Patrol",
        role: "hegemony",
        category: "patrol",
        environCombat: 1,
        spaceCombat: 2,
        mobile: true,
        hiddenStrength: true,
        forcePointCost: 2,
        availableTiers: ["star_system"],
      },
    ],
    [
      "heg_line",
      {
        id: "heg_line",
        name: "Line",
        role: "hegemony",
        category: "line",
        environCombat: 3,
        spaceCombat: 2,
        mobile: true,
        hiddenStrength: true,
        forcePointCost: 4,
        availableTiers: ["star_system"],
      },
    ],
    [
      "ins_militia",
      {
        id: "ins_militia",
        name: "Militia",
        role: "insurgent",
        category: "militia",
        environCombat: 1,
        spaceCombat: 0,
        mobile: false,
        hiddenStrength: false,
        forcePointCost: 1,
        availableTiers: ["star_system"],
      },
    ],
  ]);
}

function makeBoard(overrides?: Partial<StarSystemBoardState>): StarSystemBoardState {
  return {
    activeTurnPhase: "movement",
    turnLimit: 6,
    planets: {
      planet_01: {
        id: "planet_01",
        controlState: "hegemony_controlled",
        loyalty: 1,
        coupMarker: false,
        pdbLevel: 1,
        pdbStatus: "up",
        popularSurgeEnvironId: null,
        environIds: ["env_01"],
      },
    },
    environs: {
      env_01: {
        id: "env_01",
        planetId: "planet_01",
        hasInsurgentCamp: false,
        campUsableTurn: null,
        reactionEligible: false,
        reactionUsed: false,
        missionPhaseFlags: {
          blockEnemySearch: false,
          blockCreatures: false,
          blockBonusDraws: false,
          extraBonusDraws: 0,
          usedFirstIgnoreEventTagsByGroup: {},
        },
      },
    },
    units: {
      u_heg_1: {
        id: "u_heg_1",
        templateId: "heg_patrol",
        role: "hegemony",
        environId: "env_01",
        status: "on_map",
        originEnvironId: null,
        movedThisSegment: false,
        reactedThisSegment: false,
        revealed: false,
      },
    },
    operatives: {
      op_ins_1: {
        id: "op_ins_1",
        role: "insurgent",
        environId: "env_01",
        lane: "mission_stack",
        wounds: 0,
        detected: false,
        actedThisTurn: false,
        disabledThisPhase: false,
        movedThisSegment: false,
        guardedById: null,
        transportId: null,
        activeModifiers: [],
      },
    },
    possessions: {},
    transports: {},
    missionGroups: {},
    intelObjective: { insurgent: false, hegemony: false },
    startingOperativeCountByRole: { insurgent: 1, hegemony: 0 },
    queuedReinforcements: [],
    oncePerGameCreaturesUsed: [],
    itemRespondOptOutsByRole: { insurgent: [], hegemony: [] },
    outcome: null,
    allocators: {
      nextPromptSeq: 10,
      nextEventSeq: 10,
      nextFrameSeq: 10,
      nextGrantSeq: 10,
      nextEntitySeq: 10,
    },
    ...overrides,
  };
}

function makeState(overrides?: Partial<GameState>): GameState {
  return {
    campaignId: "mock-campaign",
    scenarioId: "scn_spark",
    revision: 0,
    turn: 1,
    phase: "movement",
    rng: createRng(42),
    pendingDecisions: [{ role: "insurgent", kind: "ops.reorganize", promptId: "prompt_1" }],
    secretBase: { locationId: "env_01", revealed: false },
    actionLog: [],
    board: makeBoard(),
    viewRevisions: { insurgent: 0, hegemony: 0 },
    activeTurnRole: "insurgent",
    frameStack: [],
    activeDecisionWindow: {
      mode: "single",
      prompt: {
        promptId: "prompt_1",
        role: "insurgent",
        kind: "ops.reorganize",
        context: { environId: "env_01" },
      },
    },
    events: [],
    revealGrants: [],
    lastKnownByRole: { insurgent: [], hegemony: [] },
    actionDeck: {
      drawPile: ["c1", "c2"],
      discardPile: [],
      resolving: [],
      reservedBonusBatches: {},
    },
    rulesFingerprint: "mock-ruleset-fingerprint",
    campaignFingerprint: "mock-campaign-fp",
    ...overrides,
  };
}

test("C-P1-1: concealed military prisoner guard ID is masked in twin worlds and eliminatedOperativeCountsByRole is populated", () => {
  const templates = makeTemplates();
  const makeTwin = (guardUnitId: string): GameState =>
    makeState({
      board: makeBoard({
        units: {
          u_heg_a: {
            id: "u_heg_a",
            templateId: "heg_patrol",
            role: "hegemony",
            environId: "env_01",
            status: "on_map",
            originEnvironId: null,
            movedThisSegment: false,
            reactedThisSegment: false,
            revealed: false,
          },
          u_heg_b: {
            id: "u_heg_b",
            templateId: "heg_line",
            role: "hegemony",
            environId: "env_01",
            status: "on_map",
            originEnvironId: null,
            movedThisSegment: false,
            reactedThisSegment: false,
            revealed: false,
          },
        },
        operatives: {
          op_ins_prisoner: {
            id: "op_ins_prisoner",
            role: "insurgent",
            environId: "env_01",
            lane: "prisoner",
            wounds: 1,
            detected: true,
            actedThisTurn: false,
            disabledThisPhase: false,
            movedThisSegment: false,
            guardedById: guardUnitId,
            transportId: null,
            activeModifiers: [],
          },
          op_ins_dead: {
            id: "op_ins_dead",
            role: "insurgent",
            environId: null,
            lane: "eliminated",
            wounds: 4,
            detected: false,
            actedThisTurn: false,
            disabledThisPhase: false,
            movedThisSegment: false,
            guardedById: null,
            transportId: null,
            activeModifiers: [],
          },
          op_heg_dead: {
            id: "op_heg_dead",
            role: "hegemony",
            environId: null,
            lane: "eliminated",
            wounds: 4,
            detected: false,
            actedThisTurn: false,
            disabledThisPhase: false,
            movedThisSegment: false,
            guardedById: null,
            transportId: null,
            activeModifiers: [],
          },
        },
      }),
    });

  const obsA = projectStateForSide(makeTwin("u_heg_a"), "insurgent", {
    unitTemplatesById: templates,
  });
  const obsB = projectStateForSide(makeTwin("u_heg_b"), "insurgent", {
    unitTemplatesById: templates,
  });

  // Twin worlds varying only concealed guard identity MUST be byte-identical!
  assert.deepEqual(obsA, obsB);
  const prisoner = obsA.planets?.[0]?.environs[0]?.operatives.find((o) => o.id === "op_ins_prisoner");
  assert.equal(prisoner?.guardedById, null);

  // Hegemony (owner of the guard unit) still sees its own guard ID
  const hegObs = projectStateForSide(makeTwin("u_heg_a"), "hegemony", {
    unitTemplatesById: templates,
  });
  const hegViewPrisoner = hegObs.planets?.[0]?.environs[0]?.operatives.find(
    (o) => o.id === "op_ins_prisoner",
  );
  assert.equal(hegViewPrisoner?.guardedById, "u_heg_a");

  // Eliminated operative counts are exposed on ObservedState without exposing eliminated operative records on environs
  assert.deepEqual(obsA.eliminatedOperativeCountsByRole, { insurgent: 1, hegemony: 1 });
  assert.equal(
    obsA.planets?.[0]?.environs[0]?.operatives.some((o) => o.lane === "eliminated"),
    false,
  );
});

test("C-P1-2: multi-step command materializes events using occurrence-time visibility for both reveal-after-event and hide-after-event", async () => {
  const templates = makeTemplates();
  const makeMultiStepKernel = (mode: "reveal_after" | "hide_after") => {
    let stepNum = 0;
    const stabHandler: FrameHandler<"stabilization"> = (state, frame) => {
      stepNum += 1;
      const b = state.board!;
      if (stepNum === 1) {
        const evt1: DomainEvent = {
          id: "evt_10",
          seq: 10,
          turn: 1,
          phase: "movement",
          kind: "combat.encounter",
          actorRole: "hegemony",
          visibility: "public",
          payload: {
            unitId: "u_heg_1",
            templateId: "heg_patrol",
            summary: "Encounter with u_heg_1",
          },
        };
        return {
          state: {
            ...state,
            board: { ...b, allocators: { ...b.allocators, nextEventSeq: 11 } },
            events: [...(state.events ?? []), evt1],
          },
          step: { kind: "continue", frame },
        };
      }
      // Step 2: flip visibility AFTER event 10 was already emitted, and emit child event 11!
      const nextBoard: StarSystemBoardState =
        mode === "reveal_after"
          ? {
              ...b,
              units: {
                ...b.units,
                u_heg_1: { ...b.units["u_heg_1"]!, revealed: true },
              },
              allocators: { ...b.allocators, nextEventSeq: 12, nextPromptSeq: 12 },
            }
          : {
              ...b,
              units: {
                ...b.units,
                u_heg_1: { ...b.units["u_heg_1"]!, revealed: false },
              },
              allocators: { ...b.allocators, nextEventSeq: 12, nextPromptSeq: 12 },
            };
      const evt2: DomainEvent = {
        id: "evt_11",
        seq: 11,
        turn: 1,
        phase: "movement",
        kind: "combat.followup",
        actorRole: "hegemony",
        visibility: "public",
        payload: {
          unitId: "u_heg_1",
          causalParentGlobalSeq: 10,
          summary: "Follow-up with u_heg_1",
        },
      };
      return {
        state: {
          ...state,
          board: nextBoard,
          revealGrants: mode === "hide_after" ? [] : (state.revealGrants ?? []),
          events: [...(state.events ?? []), evt2],
        },
        step: {
          kind: "await",
          frame,
          decision: {
            mode: "single",
            prompt: {
              promptId: "prompt_11",
              role: "insurgent",
              kind: "ops.reorganize",
              context: { environId: "env_01" },
            },
          },
        },
      };
    };

    const modA = createMockDomainModuleA();
    const modB = createMockDomainModuleB();
    return composeRulesKernel(
      [
        {
          ...modA,
          handlers: { ...modA.handlers, stabilization: stabHandler },
          phaseDriver: {
            advance(state) {
              return {
                state,
                step: {
                  kind: "continue",
                  frame: {
                    kind: "stabilization",
                    frameId: "stab_multi",
                    pendingCustodyIds: [],
                    pendingTransportReassignments: [],
                    pendingStackOverflowEnvironIds: [],
                    controlFixpointPending: false,
                    instantVictoryCheckPending: false,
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
  };

  // Case A: Reveal-after-event within ONE command
  const hostReveal = new LocalGameHost(makeState(), {
    kernel: makeMultiStepKernel("reveal_after"),
    catalog: {
      ...new LocalGameHost(makeState()).getRoleView("insurgent").catalog,
      units: [...templates.values()],
    },
  });
  const insRev = hostReveal.createSeatClient("insurgent");
  const vRev = await insRev.getView();
  const rRev = await insRev.submit({
    expectedView: vRev.view,
    promptId: vRev.observed.visiblePrompts![0]!.promptId,
    action: { kind: "ops.reorganize", payload: {} },
  });
  assert.equal(rRev.ok, true);
  const revEvents = await insRev.getEvents(0);
  assert.equal(revEvents.length, 2);
  // Event 1 occurred while u_heg_1 was CONCEALED -> must NOT expose u_heg_1!
  assert.equal(JSON.stringify(revEvents[0]).includes("u_heg_1"), false);
  // Event 2 occurred AFTER u_heg_1 was revealed -> exposes u_heg_1 and resolves causalParentSeq = 1!
  assert.equal(revEvents[1]?.data["unitId"], "u_heg_1");
  assert.equal(revEvents[1]?.causalParentSeq, 1);

  // Case B: Hide-after-event within ONE command (grant active at step 1, expired at step 2)
  const initialRevealedGrant: RevealGrant = {
    id: "grant_1",
    targetEntityId: "u_heg_1",
    viewerRole: "insurgent",
    expiry: { kind: "end_of_combat", combatId: "cbt_1" },
  };
  const hostHide = new LocalGameHost(makeState({ revealGrants: [initialRevealedGrant] }), {
    kernel: makeMultiStepKernel("hide_after"),
    catalog: {
      ...new LocalGameHost(makeState()).getRoleView("insurgent").catalog,
      units: [...templates.values()],
    },
  });
  const insHide = hostHide.createSeatClient("insurgent");
  const vHide = await insHide.getView();
  const rHide = await insHide.submit({
    expectedView: vHide.view,
    promptId: vHide.observed.visiblePrompts![0]!.promptId,
    action: { kind: "ops.reorganize", payload: {} },
  });
  assert.equal(rHide.ok, true);
  const hideEvents = await insHide.getEvents(0);
  assert.equal(hideEvents.length, 2);
  // Event 1 occurred while u_heg_1 had an active RevealGrant -> preserves u_heg_1!
  assert.equal(hideEvents[0]?.data["unitId"], "u_heg_1");
  // Event 2 occurred AFTER u_heg_1 was reconcealed -> redacts u_heg_1!
  assert.equal(JSON.stringify(hideEvents[1]).includes("u_heg_1"), false);
  assert.equal(hideEvents[1]?.causalParentSeq, 1);
});

test("C-P1-3 & C-P2-1: closes unfiltered unitIds/procedureRoot/patch.kind channels and prevents prefix collisions", () => {
  const templates = makeTemplates();
  const board = makeBoard({
    units: {
      unit_hegemony_1: {
        id: "unit_hegemony_1",
        templateId: "heg_patrol",
        role: "hegemony",
        environId: "env_01",
        status: "on_map",
        originEnvironId: null,
        movedThisSegment: false,
        reactedThisSegment: false,
        revealed: false,
      },
      unit_hegemony_10: {
        id: "unit_hegemony_10",
        templateId: "heg_line",
        role: "hegemony",
        environId: "env_01",
        status: "on_map",
        originEnvironId: null,
        movedThisSegment: false,
        reactedThisSegment: false,
        revealed: true,
      },
    },
  });

  const events: DomainEvent[] = [
    {
      id: "evt_1",
      seq: 1,
      turn: 1,
      phase: "military_combat",
      kind: "combat.resolved",
      actorRole: "hegemony",
      visibility: "public",
      payload: {
        unitIds: [
          "unit_hegemony_1",
          "unit_hegemony_10",
          "heg_patrol",
          "unregistered_secret_unit",
        ],
        procedureRoot: "leak_unit_hegemony_1_root",
        summary: "unit_hegemony_10 supported unit_hegemony_1 in combat",
        lossesByUnit: { unit_hegemony_1: 1, unit_hegemony_10: 2 },
        patches: [
          {
            kind: "unregistered_leak_kind:unit_hegemony_1",
            entityIds: ["env_01"],
            detail: { ok: true },
          },
          {
            kind: "unit_placed",
            entityIds: ["unit_hegemony_1", "unit_hegemony_10", "heg_patrol", "env_01"],
            detail: { note: "unit_hegemony_10 and unit_hegemony_1" },
          },
        ],
      },
    },
    {
      id: "evt_2",
      seq: 2,
      turn: 1,
      phase: "movement",
      kind: "movement.resolved",
      actorRole: "insurgent",
      visibility: "public",
      payload: {
        procedureRoot: "ops.move",
        summary: "Valid procedureRoot preserved",
      },
    },
  ];

  const projected = projectEventsForRole(events, "insurgent", 0, {
    board,
    unitTemplatesById: templates,
  });
  const beats = materializeBeatsForRole(events, "insurgent", 0, {
    board,
    unitTemplatesById: templates,
  });

  // C-P1-3: unitIds retains ONLY verified viewer-visible entity unit_hegemony_10 (no template, no unknown, no concealed)
  assert.deepEqual(projected[0]?.data["unitIds"], ["unit_hegemony_10"]);
  // C-P1-3: unregistered procedureRoot dropped -> null; registered "ops.move" preserved
  assert.equal(beats[0]?.procedureRoot, null);
  assert.equal(beats[1]?.procedureRoot, "ops.move");
  // C-P1-3: unregistered patch.kind dropped; registered "unit_placed" preserved with filtered entityIds
  assert.equal(beats[0]?.patches.length, 1);
  assert.equal(beats[0]?.patches[0]?.kind, "unit_placed");
  assert.deepEqual(beats[0]?.patches[0]?.entityIds, ["unit_hegemony_10", "env_01"]);

  // C-P2-1: prefix collision avoided — unit_hegemony_10 survives intact in summary, map keys, and patch detail!
  assert.equal(projected[0]?.summary, "unit_hegemony_10 supported concealed unit in combat");
  assert.deepEqual(projected[0]?.data["lossesByUnit"], { unit_hegemony_10: 2 });
  assert.equal(beats[0]?.patches[0]?.detail["note"], "unit_hegemony_10 and concealed unit");
});

test("C-P1-4: fault during event materialization rolls back atomically with zero partial mutation and reveal-grant validation rejects unknown target", async () => {
  const modA = createMockDomainModuleA();
  const modB = createMockDomainModuleB();
  const kernel = composeRulesKernel(
    [
      {
        ...modA,
        phaseDriver: {
          advance(state) {
            const rolled = rollDie(state.rng, 6, "dice");
            const b = state.board!;
            return {
              state: {
                ...state,
                rng: rolled.next,
                board: { ...b, allocators: { ...b.allocators, nextEventSeq: 11 } },
                events: [
                  ...(state.events ?? []),
                  {
                    id: "evt_10",
                    seq: 10,
                    turn: 1,
                    phase: "movement",
                    kind: "test.emitted",
                    actorRole: "insurgent",
                    visibility: "public",
                    payload: { summary: "Should roll back" },
                  },
                ],
              },
              step: {
                kind: "complete",
                result: { frameId: "f", kind: "stabilization", status: "completed", payload: {} },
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

  const host = new LocalGameHost(makeState(), {
    kernel,
    onFaultTestHook(stage) {
      if (stage === "during_event_materialization") {
        throw new Error("INJECTED_MATERIALIZATION_FAULT");
      }
    },
  });
  const ins = host.createSeatClient("insurgent");
  const snapBefore = host.getStateSnapshot();
  const hashBefore = host.getStateHash();
  const viewBefore = await ins.getView();

  const res = await ins.submit({
    expectedView: viewBefore.view,
    promptId: viewBefore.observed.visiblePrompts![0]!.promptId,
    action: { kind: "ops.reorganize", payload: {} },
  });
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.code, "ENGINE_FAULT");
  }
  assert.deepEqual(host.getStateSnapshot(), snapBefore);
  assert.equal(host.getStateHash(), hashBefore);
  assert.deepEqual(await ins.getEvents(0), []);
  assert.equal((await ins.getView()).observed.eventCursor, 0);

  // Reveal-grant validation rejects unknown targetEntityId
  const badGrantState = makeState({
    revealGrants: [
      {
        id: "grant_1",
        targetEntityId: "u_nonexistent",
        viewerRole: "insurgent",
        expiry: { kind: "permanent" },
      },
    ],
  });
  const inv = checkStateInvariants(badGrantState);
  assert.equal(inv.ok, false);
  if (!inv.ok) {
    assert.equal(inv.violations.some((v) => v.code === "REVEAL_GRANT_INVALID_TARGET"), true);
  }
});

test("C-P1-5: rejects RNG-consuming and simultaneous-commitment undo save-import bypasses and enforces public undo eligibility", async () => {
  const modA = createMockDomainModuleA();
  const modB = createMockDomainModuleB();

  // 1. RNG-consuming intervening transaction save-import bypass
  const rngKernel = composeRulesKernel(
    [
      {
        ...modA,
        phaseDriver: {
          advance(state) {
            const rolled = rollDie(state.rng, 6, "dice");
            const b = state.board!;
            return {
              state: {
                ...state,
                rng: rolled.next,
                board: { ...b, allocators: { ...b.allocators, nextPromptSeq: 12 } },
              },
              step: {
                kind: "await",
                frame: {
                  kind: "stabilization",
                  frameId: "stab_rng",
                  pendingCustodyIds: [],
                  pendingTransportReassignments: [],
                  pendingStackOverflowEnvironIds: [],
                  controlFixpointPending: false,
                  instantVictoryCheckPending: false,
                },
                decision: {
                  mode: "single",
                  prompt: {
                    promptId: "prompt_11",
                    role: "insurgent",
                    kind: "ops.reorganize",
                    context: { environId: "env_01" },
                  },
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

  const initial0 = makeState();
  const hostRng = new LocalGameHost(initial0, {
    kernel: rngKernel,
    sessionMode: "solo",
    humanRole: "insurgent",
    replayHeader: { campaignFingerprint: "mock-campaign-fp" },
  });
  const insRng = hostRng.createSeatClient("insurgent");
  const v0 = await insRng.getView();
  assert.equal(
    (
      await insRng.submit({
        expectedView: v0.view,
        promptId: v0.observed.visiblePrompts![0]!.promptId,
        action: { kind: "ops.reorganize", payload: {} },
      })
    ).ok,
    true,
  );
  // Forged save attempting to reinstate an undo checkpoint across the RNG-consuming command:
  const rngSave = JSON.parse(hostRng.exportSave().encoded) as Record<string, unknown>;
  rngSave["undoState"] = {
    checkpoint: {
      role: "insurgent",
      checkpointViewRevision: 0,
      checkpointAuthoritativeRevision: 0,
      state: initial0,
    },
    blockedReason: null,
  };
  assert.throws(
    () => hostRng.importSave(serializeSaveBlob(rngSave as unknown as AuthoritativeSaveSnapshot)),
    (e: unknown) => e instanceof ReplayValidationError && e.code === "UNDO_BARRIER_VIOLATION",
  );

  // 2. Simultaneous-commitment save-import bypass
  const lossFrame: LossAllocationFrame = {
    kind: "loss_allocation",
    frameId: "loss_1",
    context: "military_combat",
    environId: "env_01",
    eligibleUnitSnapshot: { insurgent: ["u1"], hegemony: ["u2"] },
    lossCeiling: { insurgent: 1, hegemony: 1 },
    maxFeasibleRemoval: { insurgent: 1, hegemony: 1 },
    simultaneousSelections: {},
    applied: false,
  };
  const simStart = makeState({
    phase: "military_combat",
    frameStack: [lossFrame],
    activeDecisionWindow: {
      mode: "simultaneous",
      barrierId: "bar_1",
      prompts: [
        { promptId: "p_i", role: "insurgent", kind: "loss.allocate", context: {} },
        { promptId: "p_h", role: "hegemony", kind: "loss.allocate", context: {} },
      ],
    },
    pendingDecisions: [
      { role: "insurgent", kind: "loss.allocate", promptId: "p_i" },
      { role: "hegemony", kind: "loss.allocate", promptId: "p_h" },
    ],
  });
  const simKernel = composeRulesKernel([modA, modB], createMockRuleContext(), createMockIntentKernel());
  const simHost = new LocalGameHost(simStart, {
    kernel: simKernel,
    sessionMode: "solo",
    humanRole: "insurgent",
    replayHeader: { campaignFingerprint: "mock-campaign-fp" },
  });
  const simIns = simHost.createSeatClient("insurgent");
  const sv0 = await simIns.getView();
  assert.equal(
    (
      await simIns.submit({
        expectedView: sv0.view,
        promptId: sv0.observed.visiblePrompts![0]!.promptId,
        action: { kind: "loss.allocate", payload: {} },
      })
    ).ok,
    true,
  );
  const simSave = JSON.parse(simHost.exportSave().encoded) as Record<string, unknown>;
  simSave["undoState"] = {
    checkpoint: {
      role: "insurgent",
      checkpointViewRevision: 0,
      checkpointAuthoritativeRevision: 0,
      state: simStart,
    },
    blockedReason: null,
  };
  assert.throws(
    () => simHost.importSave(serializeSaveBlob(simSave as unknown as AuthoritativeSaveSnapshot)),
    (e: unknown) => e instanceof ReplayValidationError && e.code === "UNDO_BARRIER_VIOLATION",
  );
});

test("C-P1-6: rejects hidden base location in imported projectedHistory data and out-of-bounds lastKnown seq before replacing live state", () => {
  const evt: DomainEvent = {
    id: "evt_1",
    seq: 1,
    turn: 1,
    phase: "movement",
    kind: "turn.started",
    actorRole: "insurgent",
    visibility: "public",
    payload: { summary: "Turn started" },
  };
  const host = new LocalGameHost(makeState({ events: [evt] }), {
    replayHeader: { campaignFingerprint: "mock-campaign-fp" },
  });
  const liveBefore = host.getStateSnapshot();
  const validSnap = JSON.parse(host.exportSave().encoded) as Record<string, unknown>;

  // 1. Inject hidden secret base location into imported projectedHistory.eventsByRole.hegemony[0].data
  const tamperedPh = JSON.parse(JSON.stringify(validSnap)) as Record<string, unknown>;
  const ph = tamperedPh["projectedHistory"] as Record<string, Record<string, Record<string, unknown>[]>>;
  ph["eventsByRole"]!["hegemony"]![0]!["data"] = { secretBaseLocationId: "env_01" };
  assert.throws(
    () => host.importSave(serializeSaveBlob(tamperedPh as unknown as AuthoritativeSaveSnapshot)),
    (e: unknown) => e instanceof ReplayValidationError && e.code === "INVALID_CONTINUATION",
  );
  assert.deepEqual(host.getStateSnapshot(), liveBefore);

  // 2. Out-of-bounds lastKnown observedSeq rejected
  const tamperedLk = JSON.parse(JSON.stringify(validSnap)) as Record<string, unknown>;
  const stLk = tamperedLk["state"] as Record<string, unknown>;
  stLk["lastKnownByRole"] = {
    insurgent: [
      {
        entityId: "u_heg_1",
        observedTurn: 1,
        observedSeq: 99,
        observedEnviron: "env_01",
        disclosedFacts: { environCombat: 1 },
      },
    ],
    hegemony: [],
  };
  tamperedLk["stateHash"] = computeStateHash(stLk as unknown as GameState);
  (tamperedLk["stateHashesByRevision"] as Record<string, string>)["0"] =
    tamperedLk["stateHash"] as string;
  assert.throws(
    () => host.importSave(serializeSaveBlob(tamperedLk as unknown as AuthoritativeSaveSnapshot)),
    (e: unknown) => e instanceof ReplayValidationError && e.code === "INVARIANT_VIOLATION",
  );
  assert.deepEqual(host.getStateSnapshot(), liveBefore);
});

test("C-P2-2: return result is snapshotted before listener callbacks and reentrant notifications dispatch in FIFO revision order", async () => {
  const modA = createMockDomainModuleA();
  const modB = createMockDomainModuleB();
  let step = 0;
  const kernel = composeRulesKernel(
    [
      {
        ...modA,
        phaseDriver: {
          advance(state) {
            step += 1;
            const b = state.board!;
            const nextSeq = b.allocators.nextPromptSeq;
            return {
              state: {
                ...state,
                secretBase: { locationId: `env_step_${step}`, revealed: false },
                board: { ...b, allocators: { ...b.allocators, nextPromptSeq: nextSeq + 1 } },
              },
              step: {
                kind: "await",
                frame: {
                  kind: "stabilization",
                  frameId: `stab_${step}`,
                  pendingCustodyIds: [],
                  pendingTransportReassignments: [],
                  pendingStackOverflowEnvironIds: [],
                  controlFixpointPending: false,
                  instantVictoryCheckPending: false,
                },
                decision: {
                  mode: "single",
                  prompt: {
                    promptId: `prompt_${nextSeq}`,
                    role: "insurgent",
                    kind: "ops.reorganize",
                    context: { environId: "env_01" },
                  },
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

  const host = new LocalGameHost(makeState(), { kernel });
  const ins = host.createSeatClient("insurgent");

  const l1Revisions: number[] = [];
  const l2Revisions: number[] = [];
  let triggeredReentrant = false;

  ins.subscribe((update) => {
    l1Revisions.push(update.view.revision);
    if (!triggeredReentrant) {
      triggeredReentrant = true;
      // Synchronously submit a second command inside listener 1!
      const nextPrompt = update.observed.visiblePrompts![0]!.promptId;
      const inner = host.submitDecision("insurgent", {
        expectedView: update.view,
        promptId: nextPrompt,
        action: { kind: "ops.reorganize", payload: {} },
      });
      assert.equal(inner.ok, true);
      if (inner.ok) {
        assert.equal(inner.view.revision, 2);
      }
    }
  });
  ins.subscribe((update) => {
    l2Revisions.push(update.view.revision);
  });

  const v0 = await ins.getView();
  const outer = await ins.submit({
    expectedView: v0.view,
    promptId: v0.observed.visiblePrompts![0]!.promptId,
    action: { kind: "ops.reorganize", payload: {} },
  });

  // Outer command MUST return its own pre-listener snapshotted revision (1), NOT post-reentrant (2)!
  assert.equal(outer.ok, true);
  if (outer.ok) {
    assert.equal(outer.view.revision, 1);
    assert.equal(outer.observed.knownSecretBaseLocationId, "env_step_1");
  }
  // Both listeners MUST observe strictly monotonic FIFO revisions [1, 2] (never reversed [2, 1])!
  assert.deepEqual(l1Revisions, [1, 2]);
  assert.deepEqual(l2Revisions, [1, 2]);
});

test("C-P2-3: seat-local session generation invalidates pre-import commands without affecting deterministic gameplay hashes", async () => {
  const modA = createMockDomainModuleA();
  const modB = createMockDomainModuleB();
  const kernel = composeRulesKernel([modA, modB], createMockRuleContext(), createMockIntentKernel());

  const host = new LocalGameHost(makeState(), {
    kernel,
    replayHeader: { campaignFingerprint: "mock-campaign-fp" },
  });
  const ins = host.createSeatClient("insurgent");
  const capturedBeforeImport = await ins.getView();
  const preImportPrompt = capturedBeforeImport.observed.visiblePrompts![0]!.promptId;
  const hashBeforeImport = host.getStateHash();

  // Export and re-import the save (bumps host-local sessionGeneration)
  const blob = host.exportSave();
  host.importSave(blob);

  // Deterministic gameplay state hash MUST be identical!
  assert.equal(host.getStateHash(), hashBeforeImport);

  // Command captured pre-import MUST be rejected with STALE_REVISION even though viewRevision & promptId match!
  const staleSubmit = await ins.submit({
    expectedView: capturedBeforeImport.view,
    promptId: preImportPrompt,
    action: { kind: "ops.reorganize", payload: {} },
  });
  assert.equal(staleSubmit.ok, false);
  if (!staleSubmit.ok) {
    assert.equal(staleSubmit.code, "STALE_REVISION");
  }

  // Fresh post-import view succeeds cleanly!
  const postImportView = await ins.getView();
  assert.notEqual(
    postImportView.view.sessionGeneration,
    capturedBeforeImport.view.sessionGeneration,
  );
  const freshSubmit = await ins.submit({
    expectedView: postImportView.view,
    promptId: postImportView.observed.visiblePrompts![0]!.promptId,
    action: { kind: "ops.reorganize", payload: {} },
  });
  assert.equal(freshSubmit.ok, true);
});

test("C-P2-4 & C-P2-5: invariants validate missing actionDeck, deck shapes, RNG, enums, reciprocal planet/environ, transport/guard refs, and allocators", () => {
  const base = makeState();

  // Missing actionDeck with board
  const noDeck = makeState();
  delete (noDeck as unknown as Record<string, unknown>)["actionDeck"];
  assert.equal(checkStateInvariants(noDeck).ok, false);

  // Malformed deck zone
  const badDeck = makeState({
    actionDeck: {
      drawPile: "not-array" as unknown as string[],
      discardPile: [],
      resolving: [],
      reservedBonusBatches: {},
    },
  });
  assert.equal(checkStateInvariants(badDeck).ok, false);

  // Invalid RNG
  const badRng = makeState({
    rng: { ...base.rng, streams: { ...base.rng.streams, dice: { s: [0, 0, 0, 0], draws: 0 } } },
  });
  assert.equal(checkStateInvariants(badRng).ok, false);

  // Invalid planet controlState enum
  const badEnum = makeState({
    board: makeBoard({
      planets: {
        planet_01: {
          ...base.board!.planets["planet_01"]!,
          controlState: "bogus_state" as never,
        },
      },
    }),
  });
  assert.equal(checkStateInvariants(badEnum).ok, false);

  // Broken reciprocal planet/environ ownership
  const badOwnership = makeState({
    board: makeBoard({
      planets: {
        planet_01: { ...base.board!.planets["planet_01"]!, environIds: ["env_01"] },
        planet_02: { ...base.board!.planets["planet_01"]!, id: "planet_02", environIds: [] },
      },
      environs: {
        env_01: { ...base.board!.environs["env_01"]!, planetId: "planet_02" },
      },
    }),
  });
  assert.equal(checkStateInvariants(badOwnership).ok, false);

  // Invalid guard reference on prisoner
  const badGuard = makeState({
    board: makeBoard({
      operatives: {
        op_ins_1: {
          ...base.board!.operatives["op_ins_1"]!,
          lane: "prisoner",
          guardedById: "nonexistent_guard",
        },
      },
    }),
  });
  assert.equal(checkStateInvariants(badGuard).ok, false);

  // Invalid transport reference on operative
  const badTransport = makeState({
    board: makeBoard({
      operatives: {
        op_ins_1: {
          ...base.board!.operatives["op_ins_1"]!,
          transportId: "missing_tr",
        },
      },
    }),
  });
  assert.equal(checkStateInvariants(badTransport).ok, false);

  // Allocator bound violation relative to existing event
  const badAlloc = makeState({
    board: makeBoard({
      allocators: {
        nextPromptSeq: 10,
        nextEventSeq: 1,
        nextFrameSeq: 10,
        nextGrantSeq: 10,
        nextEntitySeq: 10,
      },
    }),
    events: [
      {
        id: "evt_5",
        seq: 5,
        turn: 1,
        phase: "movement",
        kind: "test",
        actorRole: null,
        visibility: "public",
        payload: {},
      },
    ],
  });
  assert.equal(checkStateInvariants(badAlloc).ok, false);
});

test("C-P2-6, C-P2-7 & C-P2-8: shared command validator, non-plain hash history, legacy rev-1 migration, and RNG normalization before hashing", async () => {
  const modA = createMockDomainModuleA();
  const modB = createMockDomainModuleB();
  const kernel = composeRulesKernel([modA, modB], createMockRuleContext(), createMockIntentKernel());
  const host = new LocalGameHost(makeState(), {
    kernel,
    replayHeader: { campaignFingerprint: "mock-campaign-fp" },
  });
  const ins = host.createSeatClient("insurgent");
  const v0 = await ins.getView();
  assert.equal(
    (
      await ins.submit({
        expectedView: v0.view,
        promptId: v0.observed.visiblePrompts![0]!.promptId,
        action: { kind: "ops.reorganize", payload: { tag: "x" } },
      })
    ).ok,
    true,
  );

  // C-P2-6: verifyReplay rejects null stateHashesByRevision with typed error (no TypeError)
  const replay = host.getReplayRecord();
  const nullHist = verifyReplay(
    { ...replay, stateHashesByRevision: null as unknown as Record<number, string> },
    new LocalGameHost(makeState(), { kernel, replayHeader: { campaignFingerprint: "mock-campaign-fp" } }),
  );
  assert.equal(nullHist.ok, false);
  if (!nullHist.ok) {
    assert.equal(nullHist.code, "INVALID_STATE_HASH_HISTORY");
  }

  // C-P2-6: mismatched redundant action.data vs gameAction.payload rejected in BOTH verifyReplay and deserializeSaveBlob
  const tamperedAction = {
    ...replay.actions[0]!,
    action: { ...replay.actions[0]!.action, data: { tag: "tampered" } },
  };
  const badReplay = verifyReplay(
    { ...replay, actions: [tamperedAction] },
    new LocalGameHost(makeState(), { kernel, replayHeader: { campaignFingerprint: "mock-campaign-fp" } }),
  );
  assert.equal(badReplay.ok, false);

  const validBlob = host.exportSave();
  const validSnap = JSON.parse(validBlob.encoded) as Record<string, unknown>;
  const mismatchedDataSnap = JSON.parse(JSON.stringify(validSnap)) as Record<string, unknown>;
  (mismatchedDataSnap["state"] as Record<string, unknown>)["actionLog"] = [tamperedAction];
  assert.throws(
    () => deserializeSaveBlob(serializeSaveBlob(mismatchedDataSnap as unknown as AuthoritativeSaveSnapshot)),
    (e: unknown) => e instanceof ReplayValidationError && e.code === "INVALID_ACTION",
  );

  // C-P2-7: legacy revision-1 save WITH rev-0 hash migrates cleanly through import -> export -> import
  const rev0Hash = host.getStateHashesByRevision()[0]!;
  const legacyRev1WithRev0: Record<string, unknown> = {
    ...JSON.parse(JSON.stringify(validSnap)),
    stateHashesByRevision: { 0: rev0Hash },
  };
  delete legacyRev1WithRev0["stateHashVersion"];
  const hostMig = new LocalGameHost(makeState(), {
    kernel,
    replayHeader: { campaignFingerprint: "mock-campaign-fp" },
  });
  hostMig.importSave(serializeSaveBlob(legacyRev1WithRev0 as unknown as AuthoritativeSaveSnapshot));
  const reexported = hostMig.exportSave();
  const hostMig2 = new LocalGameHost(makeState(), {
    kernel,
    replayHeader: { campaignFingerprint: "mock-campaign-fp" },
  });
  hostMig2.importSave(reexported);
  assert.equal(hostMig2.getStateHash(), host.getStateHash());

  // C-P2-7: legacy revision-1 save MISSING rev-0 hash is rejected safely (never creates un-reimportable export)
  const legacyRev1MissingRev0: Record<string, unknown> = JSON.parse(JSON.stringify(validSnap));
  delete legacyRev1MissingRev0["stateHashVersion"];
  delete legacyRev1MissingRev0["stateHashesByRevision"];
  assert.throws(
    () => deserializeSaveBlob(serializeSaveBlob(legacyRev1MissingRev0 as unknown as AuthoritativeSaveSnapshot)),
    (e: unknown) => e instanceof ReplayValidationError && e.code === "INVALID_STATE_HASH_HISTORY",
  );

  // C-P2-8: un-normalized RNG (uppercase seed) whose stateHash was computed pre-normalization is rejected
  const unnormSnap = JSON.parse(JSON.stringify(validSnap)) as Record<string, unknown>;
  const unnormState = unnormSnap["state"] as Record<string, unknown>;
  const unnormRng = unnormState["rng"] as Record<string, unknown>;
  unnormRng["seed"] = (unnormRng["seed"] as string).toUpperCase();
  unnormSnap["stateHash"] = computeStateHash(unnormState as unknown as GameState);
  assert.throws(
    () => deserializeSaveBlob(serializeSaveBlob(unnormSnap as unknown as AuthoritativeSaveSnapshot)),
    (e: unknown) => e instanceof ReplayValidationError && e.code === "STATE_HASH_MISMATCH",
  );
});

test("C-P2-9: deepCloneJson is prototype-safe for own __proto__ properties", () => {
  const parsed = JSON.parse('{"__proto__":{"polluted":true},"safe":1}') as Record<string, unknown>;
  const cloned = deepCloneJson(parsed);

  assert.equal(Object.getPrototypeOf(cloned), Object.prototype);
  assert.equal("polluted" in cloned, false);
  assert.equal(Object.prototype.hasOwnProperty.call(cloned, "__proto__"), true);
  assert.deepEqual(Object.getOwnPropertyDescriptor(cloned, "__proto__")?.value, { polluted: true });
  assert.equal(canonicalStringify(cloned), '{"__proto__":{"polluted":true},"safe":1}');
  assert.equal(canonicalStringify(deepCloneJson(cloned)), canonicalStringify(cloned));
});
