import assert from "node:assert/strict";
import test from "node:test";
import type { UnitTemplateDef } from "../../engine/core/campaign.js";
import { canonicalStringify, deepCloneJson } from "../../engine/core/canonical.js";
import type { DomainEvent, RevealGrant } from "../../engine/core/events.js";
import type { LossAllocationFrame } from "../../engine/core/frames.js";
import { LocalGameHost } from "../../engine/core/host.js";
import { checkStateInvariants } from "../../engine/core/invariants.js";
import {
  hasActiveRevealGrant,
  materializeBeatsForRole,
  projectEventsForRole,
  projectLastKnownForRole,
  projectStateForSide,
} from "../../engine/core/projection/index.js";
import {
  computeStateHash,
  CURRENT_PROJECTION_POLICY_VERSION,
  deserializeSaveBlob,
  ReplayValidationError,
  serializeSaveBlob,
  validateRecordedAction,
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
    const stabHandler: FrameHandler<"stabilization"> = (state, frame) => {
      const b = state.board!;
      if ((state.events?.length ?? 0) === 0) {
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
            assert.equal(state.rng.algorithm, "xoshiro128ss-v1");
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
            assert.equal(state.rng.algorithm, "xoshiro128ss-v1");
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
    assert.ok(!("awaitingPeer" in outer));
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
  assert.equal(base.rng.algorithm, "xoshiro128ss-v1");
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

test("TA-P1-1 & TA-P2-6: rejects final-board tampered history and combat-prefix disclosures while allowing ops.encounter temporary-reveal round-trip", async () => {
  const templates = makeTemplates();
  const makeTempRevealKernel = (firstKind: string) => {
    const stabHandler: FrameHandler<"stabilization"> = (state, frame) => {
      const b = state.board!;
      if ((state.events?.length ?? 0) === 0) {
        return {
          state: {
            ...state,
            board: { ...b, allocators: { ...b.allocators, nextEventSeq: 11 } },
            events: [
              ...(state.events ?? []),
              {
                id: "evt_10",
                seq: 10,
                turn: 1,
                phase: "movement",
                kind: firstKind,
                actorRole: "hegemony",
                visibility: "public",
                payload: {
                  unitId: "u_heg_1",
                  templateId: "heg_patrol",
                  summary: "Encounter with u_heg_1",
                },
              },
            ],
          },
          step: { kind: "continue", frame },
        };
      }
      return {
        state: {
          ...state,
          board: {
            ...b,
            units: {
              ...b.units,
              u_heg_1: { ...b.units["u_heg_1"]!, revealed: false },
            },
            allocators: { ...b.allocators, nextEventSeq: 12, nextPromptSeq: 12 },
          },
          revealGrants: [],
          events: [
            ...(state.events ?? []),
            {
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
            },
          ],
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
                    frameId: "stab_ta1",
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

  // TA-P2-6: valid ops.encounter temporary reveal round-trips through exportSave -> importSave
  const grant: RevealGrant = {
    id: "grant_1",
    targetEntityId: "u_heg_1",
    viewerRole: "insurgent",
    expiry: { kind: "end_of_combat", combatId: "cbt_1" },
  };
  const catalogWithUnits = {
    ...new LocalGameHost(makeState()).getRoleView("insurgent").catalog,
    units: [...templates.values()],
  };
  const hostOps = new LocalGameHost(makeState({ revealGrants: [grant] }), {
    kernel: makeTempRevealKernel("ops.encounter"),
    catalog: catalogWithUnits,
    replayHeader: { campaignFingerprint: "mock-campaign-fp" },
  });
  const insOps = hostOps.createSeatClient("insurgent");
  const v0 = await insOps.getView();
  assert.equal(
    (
      await insOps.submit({
        expectedView: v0.view,
        promptId: v0.observed.visiblePrompts![0]!.promptId,
        action: { kind: "ops.reorganize", payload: {} },
      })
    ).ok,
    true,
  );
  const opsSave = hostOps.exportSave();
  const hostOps2 = new LocalGameHost(makeState({ revealGrants: [grant] }), {
    kernel: makeTempRevealKernel("ops.encounter"),
    catalog: catalogWithUnits,
    replayHeader: { campaignFingerprint: "mock-campaign-fp" },
  });
  hostOps2.importSave(opsSave);
  assert.equal(hostOps2.getEventsForRole("insurgent", 0)[0]?.data["unitId"], "u_heg_1");
  assert.equal(JSON.stringify(hostOps2.getEventsForRole("insurgent", 0)[1]).includes("u_heg_1"), false);

  // TA-P1-1: unauthorized disclosure in combat.followup is rejected (no combat. prefix bypass!)
  const tamperedCombat = JSON.parse(opsSave.encoded) as Record<string, unknown>;
  const ph = tamperedCombat["projectedHistory"] as Record<string, Record<string, Record<string, unknown>[]>>;
  ph["eventsByRole"]!["insurgent"]![1]!["data"] = { unitId: "u_heg_1", causalParentSeq: 1 };
  assert.throws(
    () =>
      hostOps2.importSave(serializeSaveBlob(tamperedCombat as unknown as AuthoritativeSaveSnapshot)),
    (e: unknown) => e instanceof ReplayValidationError && e.code === "INVALID_CONTINUATION",
  );

  // TA-P1-1: forging eventVisibilityBySeq to expose concealed unit on genesis replay is rejected
  const tamperedVis = JSON.parse(opsSave.encoded) as Record<string, unknown>;
  const stVis = tamperedVis["state"] as Record<string, unknown>;
  stVis["eventVisibilityBySeq"] = {
    10: { insurgent: [], hegemony: [] },
    11: { insurgent: [], hegemony: [] },
  };
  tamperedVis["stateHash"] = computeStateHash(stVis as unknown as GameState);
  (tamperedVis["stateHashesByRevision"] as Record<string, string>)["1"] = tamperedVis["stateHash"] as string;
  assert.throws(
    () => hostOps2.importSave(serializeSaveBlob(tamperedVis as unknown as AuthoritativeSaveSnapshot)),
    (e: unknown) => e instanceof ReplayValidationError && e.code === "INVALID_CONTINUATION",
  );
});

test("TA-P1-2 & TA-P2-7: rejects temporary card-access undo save injection and normalizes checkpoint RNG seed", async () => {
  const modA = createMockDomainModuleA();
  const modB = createMockDomainModuleB();

  // Temporary card access (pure state-driven): step 1 puts c1 in resolving, step 2 restores identical deck.
  const deckTouchKernel = composeRulesKernel(
    [
      {
        ...modA,
        handlers: {
          ...modA.handlers,
          stabilization(state, frame) {
            if ((state.actionDeck?.resolving.length ?? 0) === 0) {
              return {
                state: {
                  ...state,
                  actionDeck: {
                    drawPile: ["c2"],
                    discardPile: [],
                    resolving: ["c1"],
                    reservedBonusBatches: {},
                  },
                },
                step: { kind: "continue", frame },
              };
            }
            return {
              state: {
                ...state,
                actionDeck: {
                  drawPile: ["c1", "c2"],
                  discardPile: [],
                  resolving: [],
                  reservedBonusBatches: {},
                },
                board: {
                  ...state.board!,
                  allocators: { ...state.board!.allocators, nextPromptSeq: 12 },
                },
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
          },
        },
        phaseDriver: {
          advance(state) {
            return {
              state,
              step: {
                kind: "continue",
                frame: {
                  kind: "stabilization",
                  frameId: "stab_card_inj",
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

  const initial0 = makeState();
  const host = new LocalGameHost(initial0, {
    kernel: deckTouchKernel,
    sessionMode: "solo",
    humanRole: "insurgent",
    replayHeader: { campaignFingerprint: "mock-campaign-fp" },
  });
  const ins = host.createSeatClient("insurgent");
  const v0 = await ins.getView();
  assert.equal(
    (
      await ins.submit({
        expectedView: v0.view,
        promptId: v0.observed.visiblePrompts![0]!.promptId,
        action: { kind: "ops.reorganize", payload: {} },
      })
    ).ok,
    true,
  );
  assert.equal((await ins.getUndoStatus()).blockedReason, "card_accessed");

  const injected = JSON.parse(host.exportSave().encoded) as Record<string, unknown>;
  injected["undoState"] = {
    checkpoint: {
      role: "insurgent",
      checkpointViewRevision: 0,
      checkpointAuthoritativeRevision: 0,
      state: initial0,
    },
    blockedReason: null,
  };
  assert.throws(
    () => host.importSave(serializeSaveBlob(injected as unknown as AuthoritativeSaveSnapshot)),
    (e: unknown) => e instanceof ReplayValidationError && e.code === "UNDO_BARRIER_VIOLATION",
  );

  // TA-P2-7: genuinely reversible undo checkpoint with uppercase RNG seed normalizes on restore
  const makeReversibleKernel = () =>
    composeRulesKernel(
      [
        {
          ...modA,
          phaseDriver: {
            advance(state) {
              const b = state.board!;
              const nextSeq = b.allocators.nextPromptSeq;
              return {
                state: {
                  ...state,
                  secretBase: { locationId: "env_01", revealed: false },
                  board: { ...b, allocators: { ...b.allocators, nextPromptSeq: nextSeq + 1 } },
                },
                step: {
                  kind: "await",
                  frame: {
                    kind: "stabilization",
                    frameId: `stab_rev_${nextSeq}`,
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
  const revKernel = makeReversibleKernel();
  const revHost = new LocalGameHost(makeState(), {
    kernel: revKernel,
    sessionMode: "solo",
    humanRole: "insurgent",
    replayHeader: { campaignFingerprint: "mock-campaign-fp" },
  });
  const revIns = revHost.createSeatClient("insurgent");
  const rv0 = await revIns.getView();
  assert.equal(
    (
      await revIns.submit({
        expectedView: rv0.view,
        promptId: rv0.observed.visiblePrompts![0]!.promptId,
        action: { kind: "ops.reorganize", payload: {} },
      })
    ).ok,
    true,
  );
  const revSnap = JSON.parse(revHost.exportSave().encoded) as Record<string, unknown>;
  const cpState = (
    (revSnap["undoState"] as Record<string, unknown>)["checkpoint"] as Record<string, unknown>
  )["state"] as Record<string, unknown>;
  (cpState["rng"] as Record<string, unknown>)["seed"] = (
    (cpState["rng"] as Record<string, unknown>)["seed"] as string
  ).toUpperCase();
  const revHost2 = new LocalGameHost(makeState(), {
    kernel: revKernel,
    sessionMode: "solo",
    humanRole: "insurgent",
    replayHeader: { campaignFingerprint: "mock-campaign-fp" },
  });
  revHost2.importSave(serializeSaveBlob(revSnap as unknown as AuthoritativeSaveSnapshot));
  const rv1 = await revHost2.createSeatClient("insurgent").getView();
  const undone = await revHost2.createSeatClient("insurgent").undo(rv1.view);
  assert.equal(undone.ok, true);
  // Re-export and re-import MUST succeed (lowercase normalized RNG seed)
  const reexport = revHost2.exportSave();
  revHost2.importSave(reexport);
});

test("TA-P1-3, TA-P1-4, TA-P1-5: strict lastKnown disclosure, transient invalid revealGrant rollback, and composite-string redaction", async () => {
  const templates = makeTemplates();
  const host = new LocalGameHost(makeState(), {
    catalog: {
      ...new LocalGameHost(makeState()).getRoleView("insurgent").catalog,
      units: [...templates.values()],
    },
    replayHeader: { campaignFingerprint: "mock-campaign-fp" },
  });

  // TA-P1-3: unverified lastKnown at observedSeq: 0 for concealed enemy unit fails invariants & import
  const badLk = JSON.parse(host.exportSave().encoded) as Record<string, unknown>;
  const stLk = badLk["state"] as Record<string, unknown>;
  stLk["lastKnownByRole"] = {
    insurgent: [
      {
        entityId: "u_heg_1",
        observedTurn: 1,
        observedSeq: 0,
        observedEnviron: "env_01",
        disclosedFacts: { templateId: "heg_patrol" },
      },
    ],
    hegemony: [],
  };
  badLk["stateHash"] = computeStateHash(stLk as unknown as GameState);
  (badLk["stateHashesByRevision"] as Record<string, string>)["0"] = badLk["stateHash"] as string;
  assert.throws(
    () => host.importSave(serializeSaveBlob(badLk as unknown as AuthoritativeSaveSnapshot)),
    (e: unknown) => e instanceof ReplayValidationError && e.code === "INVARIANT_VIOLATION",
  );

  // TA-P1-3: arbitrary string in `detected` rejected
  const badDetected = makeState({
    board: makeBoard({
      operatives: {
        ...makeBoard().operatives,
        op_heg_1: {
          id: "op_heg_1",
          role: "hegemony",
          environId: "env_01",
          lane: "mission_stack",
          wounds: 0,
          detected: true,
          actedThisTurn: false,
          disabledThisPhase: false,
          movedThisSegment: false,
          guardedById: null,
          transportId: null,
          activeModifiers: [],
        },
      },
    }),
    lastKnownByRole: {
      insurgent: [
        {
          entityId: "op_heg_1",
          observedTurn: 1,
          observedSeq: 0,
          observedEnviron: "env_01",
          disclosedFacts: { detected: "arbitrary_string" },
        },
      ],
      hegemony: [],
    },
  });
  assert.equal(checkStateInvariants(badDetected).ok, false);

  // TA-P1-4: invalid transient reveal grant emitted in step 1 and removed in step 2 rolls back with ENGINE_FAULT
  const badTransientKernel = composeRulesKernel(
    [
      {
        ...createMockDomainModuleA(),
        handlers: {
          ...createMockDomainModuleA().handlers,
          stabilization(state, frame) {
            if ((state.events?.length ?? 0) === 0) {
              return {
                state: {
                  ...state,
                  revealGrants: [
                    {
                      id: "grant_bad",
                      targetEntityId: "u_heg_1",
                      viewerRole: "insurgent",
                      expiry: { kind: "bogus_expiry" } as never,
                    },
                  ],
                  events: [
                    {
                      id: "evt_10",
                      seq: 10,
                      turn: 1,
                      phase: "movement",
                      kind: "ops.encounter",
                      actorRole: "hegemony",
                      visibility: "public",
                      payload: { unitId: "u_heg_1", summary: "Saw u_heg_1" },
                    },
                  ],
                  board: { ...state.board!, allocators: { ...state.board!.allocators, nextEventSeq: 11 } },
                },
                step: { kind: "continue", frame },
              };
            }
            return {
              state: { ...state, revealGrants: [] },
              step: {
                kind: "complete",
                result: { frameId: frame.frameId, kind: "stabilization", status: "completed", payload: {} },
              },
            };
          },
        },
        phaseDriver: {
          advance(state) {
            return {
              state,
              step: {
                kind: "continue",
                frame: {
                  kind: "stabilization",
                  frameId: "stab_bad_grant",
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
      createMockDomainModuleB(),
    ],
    createMockRuleContext(),
    createMockIntentKernel(),
  );
  const badGrantHost = new LocalGameHost(makeState(), {
    kernel: badTransientKernel,
    catalog: {
      ...new LocalGameHost(makeState()).getRoleView("insurgent").catalog,
      units: [...templates.values()],
    },
  });
  const bgIns = badGrantHost.createSeatClient("insurgent");
  const bgv = await bgIns.getView();
  const bgRes = await bgIns.submit({
    expectedView: bgv.view,
    promptId: bgv.observed.visiblePrompts![0]!.promptId,
    action: { kind: "ops.reorganize", payload: {} },
  });
  assert.equal(bgRes.ok, false);
  if (!bgRes.ok) assert.equal(bgRes.code, "ENGINE_FAULT");
  assert.deepEqual(await bgIns.getEvents(0), []);

  // TA-P1-5: composite-string redaction catches u_heg_1-moved, loss_u_heg_1, id-u_heg_1 while preserving unit_hegemony_10
  const compBoard = makeBoard({
    units: {
      u_heg_1: { ...makeBoard().units["u_heg_1"]!, revealed: false },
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
  const compEvents: DomainEvent[] = [
    {
      id: "evt_comp",
      seq: 1,
      turn: 1,
      phase: "movement",
      kind: "movement.resolved",
      actorRole: "hegemony",
      visibility: "public",
      payload: {
        summary: "u_heg_1-moved and unit_hegemony_10 stayed",
        loss_u_heg_1: 1,
        unitIds: ["constructor", "toString", "__proto__", "unit_hegemony_10", "u_heg_1"],
        patches: [
          {
            kind: "unit_moved",
            entityIds: ["id-u_heg_1", "u_heg_1", "unit_hegemony_10", "env_01"],
            detail: { note: "u_heg_1-moved" },
          },
        ],
      },
    },
  ];
  const compProj = projectEventsForRole(compEvents, "insurgent", 0, {
    board: compBoard,
    unitTemplatesById: templates,
  });
  const compBeats = materializeBeatsForRole(compEvents, "insurgent", 0, {
    board: compBoard,
    unitTemplatesById: templates,
  });
  assert.equal(compProj[0]?.summary, "concealed unit-moved and unit_hegemony_10 stayed");
  assert.equal("loss_u_heg_1" in (compProj[0]?.data ?? {}), false);
  // TA-P2-9: inherited properties constructor/toString/__proto__ stripped from unitIds
  assert.deepEqual(compProj[0]?.data["unitIds"], ["unit_hegemony_10"]);
  assert.deepEqual(compBeats[0]?.patches[0]?.entityIds, ["unit_hegemony_10", "env_01"]);
  assert.equal(compBeats[0]?.patches[0]?.detail["note"], "concealed unit-moved");
});

test("TA-P2-8, TA-P2-9, TA-P2-10, TA-P2-11, TA-P2-12: allocator bounds, own-property grants, undo metadata, MAX_SAFE_INTEGER revision overflow, and malformed save containers", async () => {
  // TA-P2-8: unit_hegemony_10 and grp_insurgent_10 caught by nextEntitySeq bound check
  const unitCollState = makeState({
    board: makeBoard({
      units: {
        unit_hegemony_10: {
          id: "unit_hegemony_10",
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
      allocators: {
        nextPromptSeq: 10,
        nextEventSeq: 10,
        nextFrameSeq: 10,
        nextGrantSeq: 10,
        nextEntitySeq: 10,
      },
    }),
  });
  assert.equal(checkStateInvariants(unitCollState).ok, false);

  const grpCollState = makeState({
    board: makeBoard({
      missionGroups: {
        grp_insurgent_10: {
          id: "grp_insurgent_10",
          role: "insurgent",
          environId: "env_01",
          missionCode: "D",
          memberIds: ["op_ins_1"],
          targetOperativeId: null,
          isCamp: false,
          declaredPossessionIds: [],
          accumulatedLetters: 0,
          banked: false,
          aborted: false,
          completed: false,
          searchedThisPhase: false,
        },
      },
      allocators: {
        nextPromptSeq: 10,
        nextEventSeq: 10,
        nextFrameSeq: 10,
        nextGrantSeq: 10,
        nextEntitySeq: 10,
      },
    }),
  });
  assert.equal(checkStateInvariants(grpCollState).ok, false);

  // TA-P2-9: reveal grant targeting "constructor" fails invariants
  const ctorGrantState = makeState({
    revealGrants: [
      {
        id: "grant_1",
        targetEntityId: "constructor",
        viewerRole: "insurgent",
        expiry: { kind: "permanent" },
      },
    ],
  });
  const ctorInv = checkStateInvariants(ctorGrantState);
  assert.equal(ctorInv.ok, false);
  if (!ctorInv.ok) {
    assert.equal(ctorInv.violations.some((v) => v.code === "REVEAL_GRANT_INVALID_TARGET"), true);
  }

  // TA-P2-10: verifyReplay rejects revision-2 undo with restoredCheckpointRevision: 1 or extra fields
  const revKernel = composeRulesKernel(
    [
      {
        ...createMockDomainModuleA(),
        phaseDriver: {
          advance(state) {
            const b = state.board!;
            const nextSeq = b.allocators.nextPromptSeq;
            return {
              state: {
                ...state,
                board: { ...b, allocators: { ...b.allocators, nextPromptSeq: nextSeq + 1 } },
              },
              step: {
                kind: "await",
                frame: {
                  kind: "stabilization",
                  frameId: `stab_u_${nextSeq}`,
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
      createMockDomainModuleB(),
    ],
    createMockRuleContext(),
    createMockIntentKernel(),
  );
  const revHost = new LocalGameHost(makeState(), {
    kernel: revKernel,
    sessionMode: "solo",
    humanRole: "insurgent",
    replayHeader: { campaignFingerprint: "mock-campaign-fp" },
  });
  const revIns = revHost.createSeatClient("insurgent");
  const v0 = await revIns.getView();
  assert.equal(
    (
      await revIns.submit({
        expectedView: v0.view,
        promptId: v0.observed.visiblePrompts![0]!.promptId,
        action: { kind: "ops.reorganize", payload: {} },
      })
    ).ok,
    true,
  );
  const v1 = await revIns.getView();
  assert.equal((await revIns.undo(v1.view)).ok, true);
  const replay = revHost.getReplayRecord();
  const badUndoActions = [...replay.actions];
  badUndoActions[1] = {
    ...badUndoActions[1]!,
    action: { type: "system.undo", data: { restoredCheckpointRevision: 1 } },
  };
  const badReplay = verifyReplay(
    { ...replay, actions: badUndoActions },
    new LocalGameHost(makeState(), {
      kernel: revKernel,
      sessionMode: "solo",
      humanRole: "insurgent",
      replayHeader: { campaignFingerprint: "mock-campaign-fp" },
    }),
  );
  assert.equal(badReplay.ok, false);

  // TA-P2-11: viewRevisions at Number.MAX_SAFE_INTEGER fails with ENGINE_FAULT rather than overflowing
  const maxRevHost = new LocalGameHost(
    makeState({
      viewRevisions: { insurgent: Number.MAX_SAFE_INTEGER, hegemony: 0 },
    }),
    { kernel: revKernel },
  );
  const maxIns = maxRevHost.createSeatClient("insurgent");
  const maxV = await maxIns.getView();
  const maxRes = await maxIns.submit({
    expectedView: maxV.view,
    promptId: maxV.observed.visiblePrompts![0]!.promptId,
    action: { kind: "ops.reorganize", payload: {} },
  });
  assert.equal(maxRes.ok, false);
  if (!maxRes.ok) assert.equal(maxRes.code, "ENGINE_FAULT");
  assert.equal(maxRevHost.getViewRevision("insurgent"), Number.MAX_SAFE_INTEGER);

  // TA-P2-12: malformed saves (events: [null], board: null, terminal pendingDecisions: null) never throw TypeError
  const malformedCases = [
    { ...makeState(), events: [null] },
    { ...makeState(), board: null },
    { ...makeState(), phase: "game_over", pendingDecisions: null },
  ];
  for (const mc of malformedCases) {
    const res = checkStateInvariants(mc as unknown as GameState);
    assert.equal(res.ok, false);
  }
  const baseSnap = JSON.parse(revHost.exportSave().encoded) as Record<string, unknown>;
  (baseSnap["state"] as Record<string, unknown>)["events"] = [null];
  assert.throws(
    () => deserializeSaveBlob(serializeSaveBlob(baseSnap as unknown as AuthoritativeSaveSnapshot)),
    (e: unknown) => e instanceof ReplayValidationError,
  );
});

test("F1, F2, F3, F4, F5, F6, F15: genesis hash enforcement, lastKnown template auth, expired grant rejection, longest-match redaction, undo record checks, null entity guards, and v2->v3 replay migration", async () => {
  const templates = makeTemplates();
  const catalogWithUnits = {
    ...new LocalGameHost(makeState()).getRoleView("insurgent").catalog,
    units: [...templates.values()],
  };

  // --- Shared temp-reveal kernel for F1 & F15 ---
  const makeTempRevealKernel = () => {
    const stabHandler: FrameHandler<"stabilization"> = (state, frame) => {
      const b = state.board!;
      if ((state.events?.length ?? 0) === 0) {
        return {
          state: {
            ...state,
            board: { ...b, allocators: { ...b.allocators, nextEventSeq: 11 } },
            events: [
              {
                id: "evt_10",
                seq: 10,
                turn: 1,
                phase: "movement",
                kind: "ops.encounter",
                actorRole: "hegemony",
                visibility: "public",
                payload: {
                  unitId: "u_heg_1",
                  templateId: "heg_patrol",
                  summary: "Encounter with u_heg_1",
                },
              },
            ],
          },
          step: { kind: "continue", frame },
        };
      }
      return {
        state: {
          ...state,
          board: {
            ...b,
            units: { ...b.units, u_heg_1: { ...b.units["u_heg_1"]!, revealed: false } },
            allocators: { ...b.allocators, nextEventSeq: 12, nextPromptSeq: 12 },
          },
          revealGrants: [],
          events: [
            ...(state.events ?? []),
            {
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
            },
          ],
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
                    frameId: "stab_f1",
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

  const grant: RevealGrant = {
    id: "grant_1",
    targetEntityId: "u_heg_1",
    viewerRole: "insurgent",
    expiry: { kind: "end_of_combat", combatId: "cbt_1" },
  };
  const kernelF1 = makeTempRevealKernel();
  const hostF1 = new LocalGameHost(makeState({ revealGrants: [grant] }), {
    kernel: kernelF1,
    catalog: catalogWithUnits,
    replayHeader: { campaignFingerprint: "mock-campaign-fp" },
  });
  const insF1 = hostF1.createSeatClient("insurgent");
  const fv0 = await insF1.getView();
  assert.equal(
    (
      await insF1.submit({
        expectedView: fv0.view,
        promptId: fv0.observed.visiblePrompts![0]!.promptId,
        action: { kind: "ops.reorganize", payload: {} },
      })
    ).ok,
    true,
  );
  const validSave = hostF1.exportSave();
  assert.equal(CURRENT_PROJECTION_POLICY_VERSION, 3);

  // F1: tampering eventVisibilityBySeq, regenerating projectedHistory, AND replacing stateHashesByRevision[0] MUST fail
  const f1Tampered = JSON.parse(validSave.encoded) as Record<string, unknown>;
  const f1State = f1Tampered["state"] as GameState;
  const forgedVis: Record<number, { readonly insurgent: readonly string[]; readonly hegemony: readonly string[] }> = {
    10: { insurgent: [], hegemony: [] },
    11: { insurgent: [], hegemony: [] },
  };
  const f1ForgedState: GameState = { ...f1State, eventVisibilityBySeq: forgedVis };
  const f1InsEvents = projectEventsForRole(f1ForgedState.events, "insurgent", 0, {
    ...(f1ForgedState.board !== undefined ? { board: f1ForgedState.board } : {}),
    unitTemplatesById: templates,
    overrideConcealedEnemyUnitIds: new Set(),
  });
  const f1InsBeats = materializeBeatsForRole(f1ForgedState.events, "insurgent", 0, {
    ...(f1ForgedState.board !== undefined ? { board: f1ForgedState.board } : {}),
    unitTemplatesById: templates,
    overrideConcealedEnemyUnitIds: new Set(),
  });
  const f1Ph = f1Tampered["projectedHistory"] as Record<string, Record<string, unknown>>;
  f1Ph["eventsByRole"]!["insurgent"] = f1InsEvents;
  f1Ph["beatsByRole"]!["insurgent"] = f1InsBeats;
  f1Tampered["state"] = f1ForgedState;
  f1Tampered["stateHash"] = computeStateHash(f1ForgedState);
  f1Tampered["stateHashesByRevision"] = {
    0: "f".repeat(64),
    1: f1Tampered["stateHash"] as string,
  };
  const hostF1Target = new LocalGameHost(makeState({ revealGrants: [grant] }), {
    kernel: kernelF1,
    catalog: catalogWithUnits,
    replayHeader: { campaignFingerprint: "mock-campaign-fp" },
  });
  assert.throws(
    () => hostF1Target.importSave(serializeSaveBlob(f1Tampered as unknown as AuthoritativeSaveSnapshot)),
    (e: unknown) => e instanceof ReplayValidationError && e.code === "INVALID_CONTINUATION",
  );

  // F1: rev-0 tampered save on kernel host is also rejected
  const hostRev0 = new LocalGameHost(makeState(), {
    kernel: kernelF1,
    catalog: catalogWithUnits,
    replayHeader: { campaignFingerprint: "mock-campaign-fp" },
  });
  const rev0Forged = JSON.parse(hostRev0.exportSave().encoded) as Record<string, unknown>;
  const rev0State = rev0Forged["state"] as Record<string, unknown>;
  rev0State["lastKnownByRole"] = {
    insurgent: [
      {
        entityId: "u_heg_1",
        observedTurn: 1,
        observedSeq: 0,
        observedEnviron: "env_01",
        disclosedFacts: { templateId: "heg_patrol" },
      },
    ],
    hegemony: [],
  };
  rev0Forged["stateHash"] = computeStateHash(rev0State as unknown as GameState);
  rev0Forged["stateHashesByRevision"] = { 0: rev0Forged["stateHash"] as string };
  assert.throws(
    () => hostRev0.importSave(serializeSaveBlob(rev0Forged as unknown as AuthoritativeSaveSnapshot)),
    (e: unknown) => e instanceof ReplayValidationError,
  );

  // F15: legacy projectionVersion 2 save WITHOUT eventVisibilityBySeq fails closed standalone,
  // migrates cleanly to v3 on kernel-backed importSave via deterministic replay, and rejects tampered v2 history
  const legacyV2 = JSON.parse(validSave.encoded) as Record<string, unknown>;
  const legacyV2State = deepCloneJson(legacyV2["state"] as Record<string, unknown>);
  delete legacyV2State["eventVisibilityBySeq"];
  const legacyV2Genesis = makeState({ revealGrants: [grant] });
  const { eventVisibilityBySeq: _dropVis, ...legacyGenStripped } = legacyV2Genesis;
  const legacyV2Hash1 = computeStateHash(legacyV2State as unknown as GameState);
  legacyV2["state"] = legacyV2State;
  legacyV2["stateHash"] = legacyV2Hash1;
  legacyV2["stateHashesByRevision"] = {
    0: computeStateHash(legacyGenStripped as GameState),
    1: legacyV2Hash1,
  };
  (legacyV2["projectedHistory"] as Record<string, unknown>)["projectionVersion"] = 2;
  const legacyV2Blob = serializeSaveBlob(legacyV2 as unknown as AuthoritativeSaveSnapshot);

  // Standalone (no kernel) fails closed
  assert.throws(
    () => deserializeSaveBlob(legacyV2Blob, { unitTemplatesById: templates }),
    (e: unknown) => e instanceof ReplayValidationError && e.code === "INVALID_CONTINUATION",
  );
  // Kernel-backed import reconstructs occurrence visibility and upgrades re-export to v3
  const hostV2Mig = new LocalGameHost(makeState({ revealGrants: [grant] }), {
    kernel: kernelF1,
    catalog: catalogWithUnits,
    replayHeader: { campaignFingerprint: "mock-campaign-fp" },
  });
  hostV2Mig.importSave(legacyV2Blob);
  assert.equal(hostV2Mig.getEventsForRole("insurgent", 0)[0]?.data["unitId"], "u_heg_1");
  assert.equal(JSON.stringify(hostV2Mig.getEventsForRole("insurgent", 0)[1]).includes("u_heg_1"), false);
  const reexportedV3 = JSON.parse(hostV2Mig.exportSave().encoded) as Record<string, unknown>;
  assert.equal(
    (reexportedV3["projectedHistory"] as Record<string, unknown>)["projectionVersion"],
    3,
  );
  // Tampered v2 projectedHistory is rejected during replay migration
  const tamperedV2 = JSON.parse(legacyV2Blob.encoded) as Record<string, unknown>;
  ((tamperedV2["projectedHistory"] as Record<string, Record<string, Record<string, unknown>[]>>)["eventsByRole"]!["insurgent"]![1]!)["data"] = {
    unitId: "u_heg_1",
    causalParentSeq: 1,
  };
  assert.throws(
    () => hostV2Mig.importSave(serializeSaveBlob(tamperedV2 as unknown as AuthoritativeSaveSnapshot)),
    (e: unknown) => e instanceof ReplayValidationError && e.code === "INVALID_CONTINUATION",
  );

  // F2: fabricated lastKnownByRole facts (category: "FAKE", environCombat: 99 vs template 1) are rejected
  const f2Host = new LocalGameHost(makeState(), { catalog: catalogWithUnits });
  const f2Snap = JSON.parse(f2Host.exportSave().encoded) as Record<string, unknown>;
  const f2State = f2Snap["state"] as Record<string, unknown>;
  f2State["board"] = makeBoard({
    units: {
      u_heg_1: { ...makeBoard().units["u_heg_1"]!, revealed: true },
    },
  });
  f2State["lastKnownByRole"] = {
    insurgent: [
      {
        entityId: "u_heg_1",
        observedTurn: 1,
        observedSeq: 0,
        observedEnviron: "env_01",
        disclosedFacts: {
          templateId: "heg_patrol",
          category: "FAKE",
          environCombat: 99,
        },
      },
    ],
    hegemony: [],
  };
  const f2Inv = checkStateInvariants(f2State as unknown as GameState, { unitTemplatesById: templates });
  assert.equal(f2Inv.ok, false);
  const f2Obs = projectStateForSide(f2State as unknown as GameState, "insurgent", {
    unitTemplatesById: templates,
  });
  assert.deepEqual(f2Obs.lastKnown?.[0]?.disclosedFacts, { templateId: "heg_patrol" });
  f2Snap["stateHash"] = computeStateHash(f2State as unknown as GameState);
  f2Snap["stateHashesByRevision"] = { 0: f2Snap["stateHash"] as string };
  assert.throws(
    () => f2Host.importSave(serializeSaveBlob(f2Snap as unknown as AuthoritativeSaveSnapshot)),
    (e: unknown) => e instanceof ReplayValidationError,
  );

  // F3: expired end_of_turn reveal grant (turn 1) on turn 2 fails invariants, projection, and event staging
  const nonMobileTemplates = new Map<string, UnitTemplateDef>([
    [
      "heg_patrol",
      {
        ...templates.get("heg_patrol")!,
        mobile: false,
      },
    ],
  ]);
  const expiredGrantState = makeState({
    turn: 2,
    revealGrants: [
      {
        id: "grant_exp",
        targetEntityId: "u_heg_1",
        viewerRole: "insurgent",
        expiry: { kind: "end_of_turn", turn: 1 },
      },
    ],
  });
  const f3Inv = checkStateInvariants(expiredGrantState, {
    keepMobileRevealed: false,
    unitTemplatesById: nonMobileTemplates,
  });
  assert.equal(f3Inv.ok, false);
  if (!f3Inv.ok) {
    assert.ok(f3Inv.violations.some((v) => v.code === "REVEAL_GRANT_EXPIRED"));
  }
  const f3Obs = projectStateForSide(expiredGrantState, "insurgent", {
    unitTemplatesById: nonMobileTemplates,
  });
  const f3Mil = f3Obs.planets?.[0]?.environs[0]?.military ?? [];
  assert.equal(
    f3Mil.some((m) => m.kind === "revealed_unit" && m.unitId === "u_heg_1"),
    false,
  );
  // Authorized mobile persistence with keepMobileRevealed: true stays valid
  const mobileGrantState = makeState({
    turn: 2,
    revealGrants: [
      {
        id: "grant_mob",
        targetEntityId: "u_heg_1",
        viewerRole: "insurgent",
        expiry: { kind: "end_of_turn", turn: 1 },
      },
    ],
  });
  assert.equal(
    checkStateInvariants(mobileGrantState, {
      keepMobileRevealed: true,
      unitTemplatesById: templates,
    }).ok,
    true,
  );

  // F4: shorter visible prefix u_heg must NOT defeat redaction of longer concealed u_heg_1
  const prefixBoard = makeBoard({
    units: {
      u_heg: {
        id: "u_heg",
        templateId: "heg_line",
        role: "hegemony",
        environId: "env_01",
        status: "on_map",
        originEnvironId: null,
        movedThisSegment: false,
        reactedThisSegment: false,
        revealed: true,
      },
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
  });
  const prefixProj = projectEventsForRole(
    [
      {
        id: "evt_prefix",
        seq: 1,
        turn: 1,
        phase: "movement",
        kind: "movement.resolved",
        actorRole: "hegemony",
        visibility: "public",
        payload: {
          summary: "loss_u_heg_1-moved while u_heg held",
          loss_u_heg_1: 1,
        },
      },
    ],
    "insurgent",
    0,
    { board: prefixBoard, unitTemplatesById: templates },
  );
  assert.equal(prefixProj[0]?.summary, "loss_concealed unit-moved while u_heg held");
  assert.equal("loss_u_heg_1" in (prefixProj[0]?.data ?? {}), false);

  // F5: extra top-level undo record field & mismatched turn/phase in direct replayRecordedAction rejected
  const extraFieldUndo = validateRecordedAction(
    {
      revision: 2,
      turn: 1,
      phase: "movement",
      role: "insurgent",
      restoredCheckpointRevision: 55,
      action: { type: "system.undo", data: { restoredCheckpointRevision: 0 } },
    },
    { expectedRevision: 2, requirePhase1: true },
  );
  assert.equal(extraFieldUndo.ok, false);

  const modA = createMockDomainModuleA();
  const revKernelF5 = composeRulesKernel(
    [
      {
        ...modA,
        phaseDriver: {
          advance(state) {
            const b = state.board!;
            const nextSeq = b.allocators.nextPromptSeq;
            return {
              state: {
                ...state,
                secretBase: { locationId: "env_01", revealed: false },
                board: { ...b, allocators: { ...b.allocators, nextPromptSeq: nextSeq + 1 } },
              },
              step: {
                kind: "await",
                frame: {
                  kind: "stabilization",
                  frameId: `stab_f5_${nextSeq}`,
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
      createMockDomainModuleB(),
    ],
    createMockRuleContext(),
    createMockIntentKernel(),
  );
  const f5Host = new LocalGameHost(makeState(), {
    kernel: revKernelF5,
    sessionMode: "solo",
    humanRole: "insurgent",
    replayHeader: { campaignFingerprint: "mock-campaign-fp" },
  });
  const f5Ins = f5Host.createSeatClient("insurgent");
  const f5v0 = await f5Ins.getView();
  assert.equal(
    (
      await f5Ins.submit({
        expectedView: f5v0.view,
        promptId: f5v0.observed.visiblePrompts![0]!.promptId,
        action: { kind: "ops.reorganize", payload: {} },
      })
    ).ok,
    true,
  );
  const badTurnUndo = f5Host.replayRecordedAction({
    revision: 2,
    turn: 404,
    phase: "movement",
    role: "insurgent",
    action: { type: "system.undo", data: { restoredCheckpointRevision: 0 } },
  });
  assert.equal(badTurnUndo.ok, false);
  const badPhaseUndo = f5Host.replayRecordedAction({
    revision: 2,
    turn: 1,
    phase: "wrong",
    role: "insurgent",
    action: { type: "system.undo", data: { restoredCheckpointRevision: 0 } },
  });
  assert.equal(badPhaseUndo.ok, false);

  // F6: null referenced entities in board maps produce invariant violations, never TypeError
  const nullUnitVis = makeState({
    events: [
      {
        id: "evt_n",
        seq: 1,
        turn: 1,
        phase: "movement",
        kind: "movement.resolved",
        actorRole: "hegemony",
        visibility: "public",
        payload: {},
      },
    ],
    eventVisibilityBySeq: { 1: { insurgent: ["u_null"], hegemony: [] } },
    board: makeBoard({
      units: { u_null: null as unknown as StarSystemBoardState["units"][string] },
    }),
  });
  assert.equal(checkStateInvariants(nullUnitVis).ok, false);

  const nullEnvPlanet = makeState({
    board: makeBoard({
      environs: { env_01: null as unknown as StarSystemBoardState["environs"][string] },
    }),
  });
  assert.equal(checkStateInvariants(nullEnvPlanet).ok, false);

  const nullTransportOp = makeState({
    board: makeBoard({
      transports: { tr_null: null as unknown as StarSystemBoardState["transports"][string] },
      operatives: {
        ...makeBoard().operatives,
        op_ins_1: { ...makeBoard().operatives["op_ins_1"]!, transportId: "tr_null" },
      },
    }),
  });
  assert.equal(checkStateInvariants(nullTransportOp).ok, false);

  const nullGuardPrisoner = makeState({
    board: makeBoard({
      units: { u_null: null as unknown as StarSystemBoardState["units"][string] },
      operatives: {
        ...makeBoard().operatives,
        op_ins_1: {
          ...makeBoard().operatives["op_ins_1"]!,
          lane: "prisoner",
          guardedById: "u_null",
        },
      },
    }),
  });
  assert.equal(checkStateInvariants(nullGuardPrisoner).ok, false);
});

test("Pre-review #2, #3, #6, #7, #8: lastKnown auth, fail-closed grant expiry, mobile undo import, legacy v2 undo migration, and safe category formatting", async () => {
  const templates = makeTemplates();
  const catalogWithUnits = {
    ...new LocalGameHost(makeState()).getRoleView("insurgent").catalog,
    units: [...templates.values()],
  };
  const nonMobileTemplates = new Map<string, UnitTemplateDef>([
    ["heg_patrol", { ...templates.get("heg_patrol")!, mobile: false }],
    ["heg_line", templates.get("heg_line")!],
  ]);

  const makeV3Snapshot = (
    state: GameState,
    projectedHistory?: AuthoritativeSaveSnapshot["projectedHistory"],
  ): AuthoritativeSaveSnapshot => {
    const hash = computeStateHash(state);
    const stateHashesByRevision: Record<number, string> = {};
    for (let r = 0; r <= state.revision; r += 1) {
      stateHashesByRevision[r] = hash;
    }
    return {
      header: {
        formatVersion: 1,
        stateSchemaVersion: 1,
        commandSchemaVersion: 1,
        rulesVersion: "0.1.0",
        rulesFingerprint: state.rulesFingerprint ?? "mock-rules-fp",
        campaignId: state.campaignId,
        campaignVersion: "0.1.0",
        campaignFingerprint: state.campaignFingerprint ?? "mock-campaign-fp",
        scenarioId: state.scenarioId,
        setup: {},
        rng: {
          algorithm: "xoshiro128ss-v1",
          initializationVersion: 1,
          seed: state.rng.seed,
        },
      },
      state,
      stateHash: hash,
      stateHashVersion: 2,
      barrierCommitments: null,
      undoState: null,
      replayPosition: state.actionLog.length,
      stateHashesByRevision,
      projectedHistory: projectedHistory ?? {
        projectionVersion: CURRENT_PROJECTION_POLICY_VERSION,
        eventsByRole: { insurgent: [], hegemony: [] },
        beatsByRole: { insurgent: [], hegemony: [] },
        projectedEventCount: 0,
      },
    };
  };

  // #2a: rev-0 enemy operative with 0 wounds rejects fabricated wounds, detected, possessionCount, lane
  const baseBoard2 = makeBoard({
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
      op_heg_1: {
        id: "op_heg_1",
        role: "hegemony",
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
  });
  for (const [label, facts] of [
    ["wounds", { wounds: 77 }],
    ["detected", { detected: true }],
    ["possessionCount", { possessionCount: 20 }],
    ["lane", { lane: "military_stack" }],
  ] as const) {
    const forgedState = makeState({
      board: baseBoard2,
      lastKnownByRole: {
        insurgent: [
          {
            entityId: "op_heg_1",
            observedTurn: 1,
            observedSeq: 0,
            observedEnviron: "env_01",
            disclosedFacts: { ...facts },
          },
        ],
        hegemony: [],
      },
    });
    const inv = checkStateInvariants(forgedState, { unitTemplatesById: templates });
    assert.equal(inv.ok, false, `checkStateInvariants must reject rev-0 ${label}`);

    const blob = serializeSaveBlob(makeV3Snapshot(forgedState));
    assert.throws(
      () => deserializeSaveBlob(blob, { unitTemplatesById: templates }),
      (err: unknown) =>
        err instanceof ReplayValidationError &&
        (err.code === "INVARIANT_VIOLATION" || err.code === "INVALID_CONTINUATION"),
      `standalone deserializeSaveBlob must reject rev-0 ${label}`,
    );

    const nonKernelHost = new LocalGameHost(makeState({ board: baseBoard2 }), {
      catalog: catalogWithUnits,
      replayHeader: {
        rulesFingerprint: forgedState.rulesFingerprint ?? "mock-rules-fp",
        campaignFingerprint: forgedState.campaignFingerprint ?? "mock-campaign-fp",
      },
    });
    assert.throws(
      () => nonKernelHost.importSave(blob),
      (err: unknown) =>
        err instanceof ReplayValidationError &&
        (err.code === "INVARIANT_VIOLATION" || err.code === "INVALID_CONTINUATION"),
      `non-kernel importSave must reject rev-0 ${label}`,
    );

    const proj = projectStateForSide(forgedState, "insurgent", { unitTemplatesById: templates });
    assert.equal(
      (proj.lastKnown ?? []).some((s) => s.entityId === "op_heg_1"),
      false,
      `projectStateForSide must drop forged rev-0 ${label}`,
    );
  }
  // #2a-extra: dynamic operative fact at observedSeq: 0 is also rejected when state.revision > 0
  const forgedAfterRev0 = makeState({
    revision: 1,
    actionLog: [
      {
        revision: 1,
        turn: 1,
        phase: "movement",
        role: "insurgent",
        action: { type: "ops.reorganize", data: {} },
      },
    ],
    board: baseBoard2,
    lastKnownByRole: {
      insurgent: [
        {
          entityId: "op_heg_1",
          observedTurn: 1,
          observedSeq: 0,
          observedEnviron: "env_01",
          disclosedFacts: { wounds: 77 },
        },
      ],
      hegemony: [],
    },
  });
  assert.equal(checkStateInvariants(forgedAfterRev0, { unitTemplatesById: templates }).ok, false);
  assert.throws(
    () => deserializeSaveBlob(serializeSaveBlob(makeV3Snapshot(forgedAfterRev0)), { unitTemplatesById: templates }),
    (err: unknown) =>
      err instanceof ReplayValidationError &&
      (err.code === "INVARIANT_VIOLATION" || err.code === "INVALID_CONTINUATION"),
  );
  assert.equal(
    (projectStateForSide(forgedAfterRev0, "insurgent", { unitTemplatesById: templates }).lastKnown ?? []).some(
      (s) => s.entityId === "op_heg_1",
    ),
    false,
  );

  // #2b: cross-entity attribution via free-text summary must be rejected
  const crossEvt: DomainEvent = {
    id: "evt_cross",
    seq: 1,
    turn: 1,
    phase: "mission",
    kind: "operative.wounded",
    actorRole: "hegemony",
    visibility: "public",
    payload: {
      operativeId: "op_ins_2",
      wounds: 1,
      environId: "env_01",
      summary: "op_ins_1 saw op_ins_2 wounded",
    },
  };
  const crossBoard = makeBoard({
    operatives: {
      ...baseBoard2.operatives,
      op_ins_2: {
        ...baseBoard2.operatives["op_ins_1"]!,
        id: "op_ins_2",
        wounds: 1,
      },
    },
  });
  const crossInsEvt = projectEventsForRole([crossEvt], "insurgent", 0, {
    board: crossBoard,
    unitTemplatesById: templates,
    currentTurn: 1,
  });
  const crossInsBeat = materializeBeatsForRole([crossEvt], "insurgent", 0, {
    board: crossBoard,
    unitTemplatesById: templates,
    currentTurn: 1,
  });
  const crossHegEvt = projectEventsForRole([crossEvt], "hegemony", 0, {
    board: crossBoard,
    unitTemplatesById: templates,
    currentTurn: 1,
  });
  const crossHegBeat = materializeBeatsForRole([crossEvt], "hegemony", 0, {
    board: crossBoard,
    unitTemplatesById: templates,
    currentTurn: 1,
  });
  const crossState = makeState({
    board: crossBoard,
    events: [crossEvt],
    eventVisibilityBySeq: { 1: { insurgent: [], hegemony: [] } },
    lastKnownByRole: {
      insurgent: [
        {
          entityId: "op_ins_1",
          observedTurn: 1,
          observedSeq: 1,
          observedEnviron: "env_01",
          disclosedFacts: { wounds: 1 },
        },
      ],
      hegemony: [],
    },
  });
  assert.throws(
    () =>
      deserializeSaveBlob(
        serializeSaveBlob(
          makeV3Snapshot(crossState, {
            projectionVersion: CURRENT_PROJECTION_POLICY_VERSION,
            eventsByRole: { insurgent: crossInsEvt, hegemony: crossHegEvt },
            beatsByRole: { insurgent: crossInsBeat, hegemony: crossHegBeat },
            projectedEventCount: 1,
          }),
        ),
        { unitTemplatesById: templates },
      ),
    (err: unknown) => err instanceof ReplayValidationError && err.code === "INVALID_CONTINUATION",
  );

  // #2c: standalone deserializeSaveBlob WITHOUT unitTemplatesById rejects template-derived unit facts
  const revealedUnitBoard = makeBoard({
    units: {
      u_heg_1: { ...makeBoard().units["u_heg_1"]!, revealed: true },
    },
  });
  for (const unitFacts of [{ category: "line" }, { environCombat: 99 }, { mobile: false }]) {
    const forgedUnitLk = makeState({
      board: revealedUnitBoard,
      lastKnownByRole: {
        insurgent: [
          {
            entityId: "u_heg_1",
            observedTurn: 1,
            observedSeq: 0,
            observedEnviron: "env_01",
            disclosedFacts: unitFacts,
          },
        ],
        hegemony: [],
      },
    });
    assert.throws(
      () => deserializeSaveBlob(serializeSaveBlob(makeV3Snapshot(forgedUnitLk))),
      (err: unknown) =>
        err instanceof ReplayValidationError &&
        (err.code === "INVARIANT_VIOLATION" || err.code === "INVALID_CONTINUATION"),
    );
  }

  // #3: direct projectEventsForRole / materializeBeatsForRole / hasActiveRevealGrant fail closed without currentTurn
  const turn1Grant: RevealGrant = {
    id: "g_t1",
    targetEntityId: "u_heg_1",
    viewerRole: "insurgent",
    expiry: { kind: "end_of_turn", turn: 1 },
  };
  const turn2Event: DomainEvent = {
    id: "evt_t2",
    seq: 1,
    turn: 2,
    phase: "movement",
    kind: "movement.resolved",
    actorRole: "hegemony",
    visibility: "public",
    payload: { unitId: "u_heg_1", summary: "u_heg_1 moved" },
  };
  const projTurn2 = projectEventsForRole([turn2Event], "insurgent", 0, {
    board: makeBoard(),
    unitTemplatesById: nonMobileTemplates,
    revealGrants: [turn1Grant],
  });
  assert.equal(projTurn2[0]?.summary.includes("u_heg_1"), false);
  const beatsTurn2 = materializeBeatsForRole([turn2Event], "insurgent", 0, {
    board: makeBoard(),
    unitTemplatesById: nonMobileTemplates,
    revealGrants: [turn1Grant],
  });
  assert.equal(beatsTurn2[0]?.summary.includes("u_heg_1"), false);
  assert.equal(
    hasActiveRevealGrant([turn1Grant], "u_heg_1", "insurgent", {
      units: makeBoard().units,
      unitTemplatesById: nonMobileTemplates,
      keepMobileRevealed: false,
    }),
    false,
  );

  // #6: Turn-2 state with mobile end_of_turn grant (turn 1), keepMobileRevealed: true, and reversible undo exports/imports/undoes cleanly
  const makeReversibleKernel = (emitInitialEvent: boolean) => {
    const modA = createMockDomainModuleA();
    return composeRulesKernel(
      [
        {
          ...modA,
          phaseDriver: {
            advance(state, _services, input) {
              const b = state.board!;
              const nextSeq = b.allocators.nextPromptSeq;
              if (input?.kind === "action" && input.action.kind === "ops.reorganize") {
                const nextEvents =
                  emitInitialEvent && (state.events?.length ?? 0) === 0
                    ? [
                        {
                          id: "evt_hist_1",
                          seq: 1,
                          turn: 1,
                          phase: "movement",
                          kind: "ops.reorganized",
                          actorRole: "insurgent" as const,
                          visibility: "public" as const,
                          payload: { environId: "env_01", summary: "reorganized env_01" },
                        },
                      ]
                    : state.events;
                return {
                  state: {
                    ...state,
                    ...(nextEvents !== undefined ? { events: nextEvents } : {}),
                    board: {
                      ...b,
                      allocators: { ...b.allocators, nextPromptSeq: nextSeq + 1 },
                    },
                  },
                  step: {
                    kind: "await",
                    frame: {
                      kind: "stabilization",
                      frameId: `stab_pr_${nextSeq}`,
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
              }
              return {
                state: {
                  ...state,
                  board: {
                    ...b,
                    allocators: { ...b.allocators, nextPromptSeq: nextSeq + 1 },
                  },
                },
                step: {
                  kind: "await",
                  frame: {
                    kind: "stabilization",
                    frameId: `stab_pr_${nextSeq}`,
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
        createMockDomainModuleB(),
      ],
      (() => {
        const baseCtx = createMockRuleContext();
        return {
          ...baseCtx,
          ruleset: {
            ...baseCtx.ruleset,
            config: {
              ...baseCtx.ruleset.config,
              variantFlags: {
                ...baseCtx.ruleset.config.variantFlags,
                keepMobileRevealed: true,
              },
            },
          },
        };
      })(),
      createMockIntentKernel(),
    );
  };

  const mobileKernel = makeReversibleKernel(false);
  const mobileBaseState = makeState({
    turn: 2,
    revealGrants: [
      {
        id: "g_mob_t1",
        targetEntityId: "u_heg_1",
        viewerRole: "insurgent",
        expiry: { kind: "end_of_turn", turn: 1 },
      },
    ],
  });
  const mobHost1 = new LocalGameHost(mobileBaseState, {
    kernel: mobileKernel,
    catalog: catalogWithUnits,
    sessionMode: "solo",
    humanRole: "insurgent",
    replayHeader: { campaignFingerprint: "mock-campaign-fp" },
  });
  const mobSeat1 = mobHost1.createSeatClient("insurgent");
  const mobV0 = await mobSeat1.getView();
  assert.equal(
    (
      await mobSeat1.submit({
        expectedView: mobV0.view,
        promptId: mobV0.observed.visiblePrompts![0]!.promptId,
        action: { kind: "ops.reorganize", payload: {} },
      })
    ).ok,
    true,
  );
  const mobBlob = mobHost1.exportSave();
  const mobHost2 = new LocalGameHost(mobileBaseState, {
    kernel: mobileKernel,
    catalog: catalogWithUnits,
    sessionMode: "solo",
    humanRole: "insurgent",
    replayHeader: { campaignFingerprint: "mock-campaign-fp" },
  });
  mobHost2.importSave(mobBlob);
  const mobSeat2 = mobHost2.createSeatClient("insurgent");
  const mobV2 = await mobSeat2.getView();
  const mobUndoRes = await mobSeat2.undo(mobV2.view);
  assert.equal(mobUndoRes.ok, true);

  // #7: Legacy v2 save WITH historical event AND reversible undo checkpoint migrates cleanly, undoes, and re-exports as v3
  const v2Kernel = makeReversibleKernel(true);
  const v2BaseState = makeState({ turn: 1 });
  const v2Host1 = new LocalGameHost(v2BaseState, {
    kernel: v2Kernel,
    sessionMode: "solo",
    humanRole: "insurgent",
    replayHeader: { campaignFingerprint: "mock-campaign-fp" },
  });
  const v2Seat1 = v2Host1.createSeatClient("insurgent");
  const v2V0 = await v2Seat1.getView();
  assert.equal(
    (
      await v2Seat1.submit({
        expectedView: v2V0.view,
        promptId: v2V0.observed.visiblePrompts![0]!.promptId,
        action: { kind: "ops.reorganize", payload: {} },
      })
    ).ok,
    true,
  );
  const v2V1 = await v2Seat1.getView();
  assert.equal(
    (
      await v2Seat1.submit({
        expectedView: v2V1.view,
        promptId: v2V1.observed.visiblePrompts![0]!.promptId,
        action: { kind: "ops.reorganize", payload: {} },
      })
    ).ok,
    true,
  );
  const modernBlob = v2Host1.exportSave();
  const modernSnap = JSON.parse(modernBlob.encoded) as Record<string, unknown>;
  const stripVis = (st: GameState): GameState => {
    const { eventVisibilityBySeq: _v, ...rest } = st;
    return rest;
  };
  const legacyFinalState = stripVis(modernSnap["state"] as GameState);
  const legacyUndoRaw = deepCloneJson(modernSnap["undoState"] as Record<string, unknown>);
  const legacyCp = legacyUndoRaw["checkpoint"] as Record<string, unknown>;
  const legacyCpState = stripVis(legacyCp["state"] as GameState);
  legacyCp["state"] = legacyCpState;
  const origHashes = modernSnap["stateHashesByRevision"] as Record<string, string>;
  // Rebuild legacy checkpoint & final hashes by stripping eventVisibilityBySeq on rev 0, rev 1, rev 2
  const legacyHashes: Record<number, string> = {
    0: origHashes["0"]!,
    1: computeStateHash(legacyCpState),
    2: computeStateHash(legacyFinalState),
  };
  const legacyPh = deepCloneJson(modernSnap["projectedHistory"] as Record<string, unknown>);
  legacyPh["projectionVersion"] = 2;
  const legacyBlob = serializeSaveBlob({
    ...(modernSnap as unknown as AuthoritativeSaveSnapshot),
    state: legacyFinalState,
    stateHash: legacyHashes[2]!,
    stateHashesByRevision: legacyHashes,
    undoState: legacyUndoRaw as unknown as AuthoritativeSaveSnapshot["undoState"],
    projectedHistory: legacyPh as unknown as NonNullable<AuthoritativeSaveSnapshot["projectedHistory"]>,
  });
  const v2Host2 = new LocalGameHost(v2BaseState, {
    kernel: v2Kernel,
    sessionMode: "solo",
    humanRole: "insurgent",
    replayHeader: { campaignFingerprint: "mock-campaign-fp" },
  });
  v2Host2.importSave(legacyBlob);
  const v2Seat2 = v2Host2.createSeatClient("insurgent");
  const v2V2 = await v2Seat2.getView();
  const v2UndoRes = await v2Seat2.undo(v2V2.view);
  assert.equal(v2UndoRes.ok, true);
  const reexported = JSON.parse(v2Host2.exportSave().encoded) as AuthoritativeSaveSnapshot;
  assert.equal(reexported.projectedHistory?.projectionVersion, CURRENT_PROJECTION_POLICY_VERSION);

  // #8: JSON-parsed category: { toString: null } returns structured INVARIANT_VIOLATION, never TypeError
  const safeFmtState = JSON.parse(
    JSON.stringify(
      makeState({
        lastKnownByRole: {
          insurgent: [
            {
              entityId: "u_heg_1",
              observedTurn: 1,
              observedSeq: 0,
              observedEnviron: "env_01",
              disclosedFacts: { category: { toString: null } },
            },
          ],
          hegemony: [],
        },
      }),
    ),
  ) as GameState;
  const safeFmtInv = checkStateInvariants(safeFmtState, { unitTemplatesById: templates });
  assert.equal(safeFmtInv.ok, false);
  if (!safeFmtInv.ok) {
    assert.ok(safeFmtInv.violations.length > 0);
  }
  assert.throws(
    () =>
      deserializeSaveBlob(serializeSaveBlob(makeV3Snapshot(safeFmtState)), {
        unitTemplatesById: templates,
      }),
    (err: unknown) => err instanceof ReplayValidationError && err.code === "INVARIANT_VIOLATION",
  );
});

test("Pre-review b3519b8 fixes: nested attribution, initial entity visibility, rev-0 lifecycle, interrupt options, and safe board diagnostics", async () => {
  const templates = makeTemplates();
  const catalogWithUnits = {
    ...new LocalGameHost(makeState()).getRoleView("insurgent").catalog,
    units: [...templates.values()],
  };
  const makeV3Snapshot = (
    state: GameState,
    projectedHistory?: AuthoritativeSaveSnapshot["projectedHistory"],
  ): AuthoritativeSaveSnapshot => {
    const hash = computeStateHash(state);
    const stateHashesByRevision: Record<number, string> = {};
    for (let r = 0; r <= state.revision; r += 1) {
      stateHashesByRevision[r] = hash;
    }
    return {
      header: {
        formatVersion: 1,
        stateSchemaVersion: 1,
        commandSchemaVersion: 1,
        rulesVersion: "0.1.0",
        rulesFingerprint: state.rulesFingerprint ?? "mock-rules-fp",
        campaignId: state.campaignId,
        campaignVersion: "0.1.0",
        campaignFingerprint: state.campaignFingerprint ?? "mock-campaign-fp",
        scenarioId: state.scenarioId,
        setup: {},
        rng: {
          algorithm: "xoshiro128ss-v1",
          initializationVersion: 1,
          seed: state.rng.seed,
        },
      },
      state,
      stateHash: hash,
      stateHashVersion: 2,
      barrierCommitments: null,
      undoState: null,
      replayPosition: state.actionLog.length,
      stateHashesByRevision,
      projectedHistory: projectedHistory ?? {
        projectionVersion: CURRENT_PROJECTION_POLICY_VERSION,
        eventsByRole: { insurgent: [], hegemony: [] },
        beatsByRole: { insurgent: [], hegemony: [] },
        projectedEventCount: 0,
      },
    };
  };

  const baseBoard = makeBoard({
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
      op_ins_2: {
        id: "op_ins_2",
        role: "insurgent",
        environId: "env_01",
        lane: "mission_stack",
        wounds: 1,
        detected: false,
        actedThisTurn: false,
        disabledThisPhase: false,
        movedThisSegment: false,
        guardedById: null,
        transportId: null,
        activeModifiers: [],
      },
      op_heg_1: {
        id: "op_heg_1",
        role: "hegemony",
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
      op_heg_res: {
        id: "op_heg_res",
        role: "hegemony",
        environId: null,
        lane: "reserve",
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
    environs: {
      ...makeBoard().environs,
      env_02: {
        ...makeBoard().environs["env_01"]!,
        id: "env_02",
      },
    },
    planets: {
      ...makeBoard().planets,
      planet_01: {
        ...makeBoard().planets["planet_01"]!,
        environIds: ["env_01", "env_02"],
      },
    },
    transports: {
      tr_heg_deck: {
        id: "tr_heg_deck",
        role: "hegemony",
        zone: "deck",
        environId: null,
        ownerOperativeId: null,
        damaged: false,
        movedThisSegment: false,
      },
    },
    possessions: {
      secret_item: {
        id: "secret_item",
        zone: "owned",
        ownerOperativeId: "op_heg_1",
        confiscatedByRole: null,
        usedThisPhaseCount: {},
        declaredInContext: null,
      },
    },
  });

  const makeProjectedHistoryForEvent = (evt: DomainEvent): AuthoritativeSaveSnapshot["projectedHistory"] => ({
    projectionVersion: CURRENT_PROJECTION_POLICY_VERSION,
    eventsByRole: {
      insurgent: projectEventsForRole([evt], "insurgent", 0, {
        board: baseBoard,
        unitTemplatesById: templates,
        currentTurn: 1,
      }),
      hegemony: projectEventsForRole([evt], "hegemony", 0, {
        board: baseBoard,
        unitTemplatesById: templates,
        currentTurn: 1,
      }),
    },
    beatsByRole: {
      insurgent: materializeBeatsForRole([evt], "insurgent", 0, {
        board: baseBoard,
        unitTemplatesById: templates,
        currentTurn: 1,
      }),
      hegemony: materializeBeatsForRole([evt], "hegemony", 0, {
        board: baseBoard,
        unitTemplatesById: templates,
        currentTurn: 1,
      }),
    },
    projectedEventCount: 1,
  });

  // P1-1: nested subject / map / ownerOperativeId / sibling environ / mismatched patch must NOT authenticate op_ins_1
  const crossCases: {
    readonly label: string;
    readonly payload: Record<string, unknown>;
    readonly observedEnviron: string | null;
    readonly disclosedFacts: Record<string, unknown>;
  }[] = [
    {
      label: "nested victim.id",
      payload: { operativeId: "op_ins_1", victim: { id: "op_ins_2", wounds: 1 } },
      observedEnviron: null,
      disclosedFacts: { wounds: 1 },
    },
    {
      label: "byOperative map",
      payload: { operativeId: "op_ins_1", byOperative: { op_ins_2: { wounds: 1 } } },
      observedEnviron: null,
      disclosedFacts: { wounds: 1 },
    },
    {
      label: "nested ownerOperativeId",
      payload: { operativeId: "op_ins_1", nested: { ownerOperativeId: "op_ins_2", wounds: 1 } },
      observedEnviron: null,
      disclosedFacts: { wounds: 1 },
    },
    {
      label: "unrelated sibling environId",
      payload: { operativeId: "op_ins_1", environId: "env_01", sibling: { environId: "env_02" } },
      observedEnviron: "env_02",
      disclosedFacts: {},
    },
    {
      label: "patch entityIds mismatch",
      payload: {
        patches: [
          {
            kind: "operative_moved",
            entityIds: ["op_ins_1"],
            detail: { operativeId: "op_ins_2", environId: "env_02" },
          },
        ],
      },
      observedEnviron: "env_02",
      disclosedFacts: {},
    },
  ];
  for (const tc of crossCases) {
    const evt: DomainEvent = {
      id: "evt_p1_1",
      seq: 1,
      turn: 1,
      phase: "mission",
      kind: "operative.updated",
      actorRole: "hegemony",
      visibility: "public",
      payload: tc.payload,
    };
    const st = makeState({
      board: baseBoard,
      events: [evt],
      eventVisibilityBySeq: { 1: { insurgent: [], hegemony: [] } },
      lastKnownByRole: {
        insurgent: [
          {
            entityId: "op_ins_1",
            observedTurn: 1,
            observedSeq: 1,
            observedEnviron: tc.observedEnviron,
            disclosedFacts: tc.disclosedFacts,
          },
        ],
        hegemony: [],
      },
    });
    assert.throws(
      () =>
        deserializeSaveBlob(
          serializeSaveBlob(makeV3Snapshot(st, makeProjectedHistoryForEvent(evt))),
          { unitTemplatesById: templates },
        ),
      (err: unknown) => err instanceof ReplayValidationError && err.code === "INVALID_CONTINUATION",
      `Must reject ${tc.label}`,
    );
  }

  // P1-2: initial snapshots must reject enemy reserve operatives, off-map transports, and possessions
  const hiddenInitialCases: {
    readonly label: string;
    readonly entityId: string;
    readonly observedEnviron: string | null;
    readonly disclosedFacts: Record<string, unknown>;
  }[] = [
    {
      label: "enemy reserve operative",
      entityId: "op_heg_res",
      observedEnviron: null,
      disclosedFacts: { lane: "reserve", wounds: 0 },
    },
    {
      label: "enemy off-map transport",
      entityId: "tr_heg_deck",
      observedEnviron: null,
      disclosedFacts: { damaged: false },
    },
    {
      label: "enemy possession with fabricated role",
      entityId: "secret_item",
      observedEnviron: null,
      disclosedFacts: { role: "insurgent" },
    },
  ];
  for (const tc of hiddenInitialCases) {
    const st = makeState({
      board: baseBoard,
      lastKnownByRole: {
        insurgent: [
          {
            entityId: tc.entityId,
            observedTurn: 1,
            observedSeq: 0,
            observedEnviron: tc.observedEnviron,
            disclosedFacts: tc.disclosedFacts,
          },
        ],
        hegemony: [],
      },
    });
    assert.equal(checkStateInvariants(st, { unitTemplatesById: templates }).ok, false, tc.label);
    const blob = serializeSaveBlob(makeV3Snapshot(st));
    assert.throws(
      () => deserializeSaveBlob(blob, { unitTemplatesById: templates }),
      (err: unknown) =>
        err instanceof ReplayValidationError &&
        (err.code === "INVARIANT_VIOLATION" || err.code === "INVALID_CONTINUATION"),
      `standalone deserializeSaveBlob must reject ${tc.label}`,
    );
    const nonKernelHost = new LocalGameHost(makeState({ board: baseBoard }), {
      catalog: catalogWithUnits,
      replayHeader: {
        rulesFingerprint: st.rulesFingerprint ?? "mock-rules-fp",
        campaignFingerprint: st.campaignFingerprint ?? "mock-campaign-fp",
      },
    });
    assert.throws(
      () => nonKernelHost.importSave(blob),
      (err: unknown) =>
        err instanceof ReplayValidationError &&
        (err.code === "INVARIANT_VIOLATION" || err.code === "INVALID_CONTINUATION"),
      `non-kernel importSave must reject ${tc.label}`,
    );
    assert.equal(
      (projectStateForSide(st, "insurgent", { unitTemplatesById: templates }).lastKnown ?? []).some(
        (s) => s.entityId === tc.entityId,
      ),
      false,
      `projectStateForSide must drop ${tc.label}`,
    );
  }

  // P2-3: valid rev-0 operative snapshot allows first command via initialBoard; rev-1 without initialBoard rejects fabricated observedEnviron
  const rev0OpState = makeState({
    board: baseBoard,
    lastKnownByRole: {
      insurgent: [
        {
          entityId: "op_heg_1",
          observedTurn: 1,
          observedSeq: 0,
          observedEnviron: "env_01",
          disclosedFacts: { wounds: 0 },
        },
      ],
      hegemony: [],
    },
  });
  const modA = createMockDomainModuleA();
  const revKernel = composeRulesKernel(
    [
      {
        ...modA,
        phaseDriver: {
          advance(state) {
            const b = state.board!;
            const nextSeq = b.allocators.nextPromptSeq;
            return {
              state: {
                ...state,
                board: { ...b, allocators: { ...b.allocators, nextPromptSeq: nextSeq + 1 } },
              },
              step: {
                kind: "await",
                frame: {
                  kind: "stabilization",
                  frameId: `stab_p23_${nextSeq}`,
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
      createMockDomainModuleB(),
    ],
    createMockRuleContext(),
    createMockIntentKernel(),
  );
  const p23Host = new LocalGameHost(rev0OpState, {
    kernel: revKernel,
    catalog: catalogWithUnits,
    sessionMode: "solo",
    humanRole: "insurgent",
    replayHeader: { campaignFingerprint: "mock-campaign-fp" },
  });
  const p23Seat = p23Host.createSeatClient("insurgent");
  const p23View = await p23Seat.getView();
  const p23Submit = await p23Seat.submit({
    expectedView: p23View.view,
    promptId: p23View.observed.visiblePrompts![0]!.promptId,
    action: { kind: "ops.reorganize", payload: {} },
  });
  assert.equal(p23Submit.ok, true);
  assert.equal(p23Host.getStateSnapshot().revision, 1);

  const unrelatedEvt: DomainEvent = {
    id: "evt_unrel",
    seq: 1,
    turn: 1,
    phase: "movement",
    kind: "ops.reorganized",
    actorRole: "insurgent",
    visibility: "public",
    payload: { summary: "noop" },
  };
  const rev1ForgedEnv = makeState({
    revision: 1,
    actionLog: [
      {
        revision: 1,
        turn: 1,
        phase: "movement",
        role: "insurgent",
        action: { type: "ops.reorganize", data: {} },
      },
    ],
    board: baseBoard,
    events: [unrelatedEvt],
    eventVisibilityBySeq: { 1: { insurgent: [], hegemony: [] } },
    lastKnownByRole: {
      insurgent: [
        {
          entityId: "op_heg_1",
          observedTurn: 1,
          observedSeq: 0,
          observedEnviron: "env_01",
          disclosedFacts: {},
        },
      ],
      hegemony: [],
    },
  });
  assert.equal(
    (projectStateForSide(rev1ForgedEnv, "insurgent", { unitTemplatesById: templates }).lastKnown ?? []).some(
      (s) => s.entityId === "op_heg_1",
    ),
    false,
  );
  assert.throws(
    () =>
      deserializeSaveBlob(
        serializeSaveBlob(makeV3Snapshot(rev1ForgedEnv, makeProjectedHistoryForEvent(unrelatedEvt))),
        { unitTemplatesById: templates },
      ),
    (err: unknown) =>
      err instanceof ReplayValidationError &&
      (err.code === "INVARIANT_VIOLATION" || err.code === "INVALID_CONTINUATION"),
  );

  // P2-5: ownerOperativeId authenticates static role; nested invariants.unitTemplatesById matches top-level
  const posEvt: DomainEvent = {
    id: "evt_pos",
    seq: 1,
    turn: 1,
    phase: "mission",
    kind: "possession.acquired",
    actorRole: "insurgent",
    visibility: "public",
    payload: { possessionId: "secret_item", ownerOperativeId: "op_ins_1" },
  };
  const posState = makeState({
    board: baseBoard,
    events: [posEvt],
    eventVisibilityBySeq: { 1: { insurgent: [], hegemony: [] } },
    lastKnownByRole: {
      insurgent: [
        {
          entityId: "op_ins_1",
          observedTurn: 1,
          observedSeq: 1,
          observedEnviron: null,
          disclosedFacts: { role: "insurgent" },
        },
      ],
      hegemony: [],
    },
  });
  assert.doesNotThrow(() =>
    deserializeSaveBlob(serializeSaveBlob(makeV3Snapshot(posState, makeProjectedHistoryForEvent(posEvt))), {
      unitTemplatesById: templates,
    }),
  );

  const revealedPatrolBoard = makeBoard({
    units: {
      u_heg_1: { ...makeBoard().units["u_heg_1"]!, revealed: true },
    },
  });
  const nestedTplState = makeState({
    board: revealedPatrolBoard,
    lastKnownByRole: {
      insurgent: [
        {
          entityId: "u_heg_1",
          observedTurn: 1,
          observedSeq: 0,
          observedEnviron: "env_01",
          disclosedFacts: { category: "patrol", environCombat: 1 },
        },
      ],
      hegemony: [],
    },
  });
  assert.doesNotThrow(() =>
    deserializeSaveBlob(serializeSaveBlob(makeV3Snapshot(nestedTplState)), {
      invariants: { unitTemplatesById: templates },
    }),
  );

  // P3-6: disclosedFacts: null at observedSeq: 0 returns [] without throwing TypeError
  const nullFactsSnap = {
    entityId: "op_heg_1",
    observedTurn: 1,
    observedSeq: 0,
    observedEnviron: "env_01",
    disclosedFacts: null as unknown as Record<string, unknown>,
  };
  assert.deepEqual(
    projectLastKnownForRole([nullFactsSnap], "insurgent", 0, 1, baseBoard, undefined, templates, undefined, false, false, true),
    [],
  );
  assert.deepEqual(
    projectStateForSide(makeState({ board: baseBoard, lastKnownByRole: { insurgent: [nullFactsSnap], hegemony: [] } }), "insurgent", {
      unitTemplatesById: templates,
    }).lastKnown,
    [],
  );

  // P3-7: { toString: null } in unit role/status and operative lane returns structured INVARIANT_VIOLATION, never TypeError
  const badUnitRole = JSON.parse(
    JSON.stringify(
      makeState({
        board: makeBoard({
          units: { u_heg_1: { ...makeBoard().units["u_heg_1"]!, role: { toString: null } as unknown as "hegemony" } },
        }),
      }),
    ),
  ) as GameState;
  const badUnitStatus = JSON.parse(
    JSON.stringify(
      makeState({
        board: makeBoard({
          units: { u_heg_1: { ...makeBoard().units["u_heg_1"]!, status: { toString: null } as unknown as "on_map" } },
        }),
      }),
    ),
  ) as GameState;
  const badOpLane = JSON.parse(
    JSON.stringify(
      makeState({
        board: makeBoard({
          operatives: { op_ins_1: { ...baseBoard.operatives["op_ins_1"]!, lane: { toString: null } as unknown as "mission_stack" } },
        }),
      }),
    ),
  ) as GameState;
  for (const badState of [badUnitRole, badUnitStatus, badOpLane]) {
    const res = checkStateInvariants(badState, { unitTemplatesById: templates });
    assert.equal(res.ok, false);
    if (!res.ok) assert.ok(res.violations.length > 0);
  }

  // Pre-review 6228e51 P2-1: importing a different rev-0 game resets active genesis so advancing to rev-1 succeeds
  const altSeed = "000000000000000000000000000000aa";
  const altBoard = makeBoard({
    ...baseBoard,
    operatives: {
      ...baseBoard.operatives,
      op_heg_1: {
        ...baseBoard.operatives["op_heg_1"]!,
        environId: "env_02",
        wounds: 0,
      },
    },
  });
  const altRev0State = makeState({
    rng: createRng(altSeed),
    board: altBoard,
    lastKnownByRole: {
      insurgent: [
        {
          entityId: "op_heg_1",
          observedTurn: 1,
          observedSeq: 0,
          observedEnviron: "env_02",
          disclosedFacts: { wounds: 0 },
        },
      ],
      hegemony: [],
    },
  });
  const altHostSource = new LocalGameHost(altRev0State, {
    kernel: revKernel,
    catalog: catalogWithUnits,
    sessionMode: "solo",
    humanRole: "insurgent",
    replayHeader: { campaignFingerprint: "mock-campaign-fp" },
  });
  const altBlob = altHostSource.exportSave();
  const hostToReplace = new LocalGameHost(rev0OpState, {
    kernel: revKernel,
    catalog: catalogWithUnits,
    sessionMode: "solo",
    humanRole: "insurgent",
    replayHeader: { campaignFingerprint: "mock-campaign-fp" },
    createGenesisState: (seed) => (seed === altSeed ? altRev0State : rev0OpState),
  });
  hostToReplace.importSave(altBlob);
  const replacedSeat = hostToReplace.createSeatClient("insurgent");
  const replacedV0 = await replacedSeat.getView();
  assert.equal(replacedV0.observed.lastKnown?.[0]?.observedEnviron, "env_02");
  const replacedSubmit = await replacedSeat.submit({
    expectedView: replacedV0.view,
    promptId: replacedV0.observed.visiblePrompts![0]!.promptId,
    action: { kind: "ops.reorganize", payload: {} },
  });
  assert.equal(replacedSubmit.ok, true);
  assert.equal(hostToReplace.getStateSnapshot().revision, 1);
  if (replacedSubmit.ok) {
    assert.ok(!("awaitingPeer" in replacedSubmit));
    assert.equal(replacedSubmit.observed.lastKnown?.[0]?.observedEnviron, "env_02");
  }

  // Pre-review 6228e51 P2-2: nested multi-entity record with conflicting environId suppresses top-level fallback
  const conflictEnvEvt: DomainEvent = {
    id: "evt_env_conflict",
    seq: 1,
    turn: 1,
    phase: "mission",
    kind: "operative.updated",
    actorRole: "hegemony",
    visibility: "public",
    payload: {
      environId: "env_01",
      participants: [{ entityIds: ["op_ins_1", "op_ins_2"], environId: "env_02" }],
    },
  };
  const conflictEnvState = makeState({
    board: baseBoard,
    events: [conflictEnvEvt],
    eventVisibilityBySeq: { 1: { insurgent: [], hegemony: [] } },
    lastKnownByRole: {
      insurgent: [
        {
          entityId: "op_ins_1",
          observedTurn: 1,
          observedSeq: 1,
          observedEnviron: "env_01",
          disclosedFacts: {},
        },
      ],
      hegemony: [],
    },
  });
  assert.throws(
    () =>
      deserializeSaveBlob(
        serializeSaveBlob(makeV3Snapshot(conflictEnvState, makeProjectedHistoryForEvent(conflictEnvEvt))),
        { unitTemplatesById: templates },
      ),
    (err: unknown) => err instanceof ReplayValidationError && err.code === "INVALID_CONTINUATION",
  );
});
