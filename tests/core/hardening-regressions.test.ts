import assert from "node:assert/strict";
import test from "node:test";
import type { UnitTemplateDef } from "../../engine/core/campaign.js";
import { DEFAULT_STAR_SYSTEM_RULESET_CONFIG } from "../../engine/core/config.js";
import type { DomainEvent, RevealGrant } from "../../engine/core/events.js";
import type { LossAllocationFrame } from "../../engine/core/frames.js";
import { LocalGameHost } from "../../engine/core/host.js";
import { checkStateInvariants } from "../../engine/core/invariants.js";
import {
  computeActualController,
  expireRevealGrants,
  materializeBeatsForRole,
  projectEventsForRole,
  projectPromptContext,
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
import { createRng } from "../../engine/core/rng.js";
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
      "heg_garrison",
      {
        id: "heg_garrison",
        name: "Garrison",
        role: "hegemony",
        category: "militia",
        environCombat: 2,
        spaceCombat: 0,
        mobile: false,
        hiddenStrength: true,
        forcePointCost: 2,
        availableTiers: ["star_system"],
      },
    ],
  ]);
}

function makeBoard(overrides?: {
  readonly hegUnitId?: string;
  readonly hegTemplateId?: string;
  readonly outcome?: StarSystemBoardState["outcome"];
}): StarSystemBoardState {
  const uid = overrides?.hegUnitId ?? "u_heg_1";
  const tid = overrides?.hegTemplateId ?? "heg_patrol";
  return {
    activeTurnPhase: overrides?.outcome ? "game_over" : "movement",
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
        reactionEligible: true,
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
      [uid]: {
        id: uid,
        templateId: tid,
        role: "hegemony",
        environId: "env_01",
        status: "on_map",
        originEnvironId: null,
        movedThisSegment: false,
        reactedThisSegment: false,
        revealed: false,
      },
      u_heg_gar: {
        id: "u_heg_gar",
        templateId: "heg_garrison",
        role: "hegemony",
        environId: "env_01",
        status: "on_map",
        originEnvironId: null,
        movedThisSegment: false,
        reactedThisSegment: false,
        revealed: false,
      },
    },
    operatives: {},
    possessions: {},
    transports: {},
    missionGroups: {},
    intelObjective: { insurgent: false, hegemony: false },
    startingOperativeCountByRole: { insurgent: 1, hegemony: 1 },
    queuedReinforcements: [],
    oncePerGameCreaturesUsed: [],
    itemRespondOptOutsByRole: { insurgent: [], hegemony: [] },
    outcome: overrides?.outcome ?? null,
    allocators: {
      nextPromptSeq: 10,
      nextEventSeq: 10,
      nextFrameSeq: 10,
      nextGrantSeq: 10,
      nextEntitySeq: 10,
    },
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
        context: { environId: "env_01", frameId: "internal_frame_7", secretNote: "leak" },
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

test("R1-P1-1: LocalSeatClient private #role cannot be tampered with at runtime to fetch or submit opponent prompts", async () => {
  const modA = createMockDomainModuleA();
  const modB = createMockDomainModuleB();
  const kernel = composeRulesKernel([modA, modB], createMockRuleContext(), createMockIntentKernel());

  const state = makeState({
    activeDecisionWindow: {
      mode: "single",
      prompt: {
        promptId: "prompt_heg_1",
        role: "hegemony",
        kind: "ops.reorganize",
        context: { environId: "env_01" },
      },
    },
    pendingDecisions: [{ role: "hegemony", kind: "ops.reorganize", promptId: "prompt_heg_1" }],
  });
  const host = new LocalGameHost(state, { kernel });
  const insClient = host.createSeatClient("insurgent");
  const hegClient = host.createSeatClient("hegemony");

  // Attempt runtime property mutation / shadowing on insClient.role
  assert.throws(() => {
    (insClient as unknown as { role: string }).role = "hegemony";
  });
  Object.defineProperty(insClient, "role", {
    value: "hegemony",
    configurable: true,
    writable: true,
  });

  // Even after shadowing own property `role`, private `#role` remains bound to "insurgent"!
  const tamperedView = await insClient.getView();
  assert.equal(tamperedView.view.role, "insurgent");
  assert.equal(tamperedView.observed.viewerRole, "insurgent");
  assert.equal(tamperedView.observed.visiblePrompts?.length, 0);

  const hegView = await hegClient.getView();
  const hegToken = hegView.observed.visiblePrompts![0]!.promptId;

  const submitAttempt = await insClient.submit({
    expectedView: hegView.view as never,
    promptId: hegToken,
    action: { kind: "ops.reorganize", payload: {} },
  });
  assert.equal(submitAttempt.ok, false);
  if (!submitAttempt.ok) {
    assert.equal(submitAttempt.code, "UNEXPECTED_ROLE");
  }
});

test("R1-P1-2: twin-world event/beat/summary/patch projection strips concealed enemy unitIds and templates across reinforcements, escorts, and reactions", () => {
  const templates = makeTemplates();
  const boardA = makeBoard({ hegUnitId: "u_heg_alpha", hegTemplateId: "heg_patrol" });
  const boardB = makeBoard({ hegUnitId: "u_heg_omega", hegTemplateId: "heg_line" });

  const makeEvents = (unitId: string, templateId: string): DomainEvent[] => [
    {
      id: "e1",
      seq: 1,
      turn: 1,
      phase: "movement",
      kind: "reinforcement.placed",
      actorRole: "hegemony",
      visibility: "public",
      payload: {
        unitId,
        unitTemplateId: templateId,
        environId: "env_01",
        count: 1,
        summary: `Hegemony placed ${unitId} (${templateId}) in env_01`,
        nested: { unitId, templateId, hiddenReason: "secret" },
        patches: [
          {
            kind: "unit_placed",
            entityIds: [unitId, "env_01"],
            detail: { unitId, unitTemplateId: templateId, environId: "env_01" },
          },
        ],
      },
    },
    {
      id: "e2",
      seq: 2,
      turn: 1,
      phase: "movement",
      kind: "movement.escort",
      actorRole: "hegemony",
      visibility: "public",
      payload: {
        escortUnitIds: [unitId],
        destinationEnvironId: "env_01",
        summary: `Escort moved with ${unitId}`,
      },
    },
    {
      id: "e3",
      seq: 3,
      turn: 1,
      phase: "reaction",
      kind: "reaction.move",
      actorRole: "hegemony",
      visibility: "public",
      payload: {
        moverId: unitId,
        unitTemplateId: templateId,
        destinationEnvironId: "env_01",
        summary: `Reaction move by ${unitId}`,
      },
    },
  ];

  const eventsA = makeEvents("u_heg_alpha", "heg_patrol");
  const eventsB = makeEvents("u_heg_omega", "heg_line");

  const projA = projectEventsForRole(eventsA, "insurgent", 0, {
    board: boardA,
    unitTemplatesById: templates,
  });
  const projB = projectEventsForRole(eventsB, "insurgent", 0, {
    board: boardB,
    unitTemplatesById: templates,
  });

  // Twin worlds must produce byte-identical projected logs and beats!
  assert.deepEqual(projA, projB);
  const serializedLogs = JSON.stringify(projA);
  assert.equal(serializedLogs.includes("u_heg_alpha"), false);
  assert.equal(serializedLogs.includes("heg_patrol"), false);
  assert.equal(serializedLogs.includes("hiddenReason"), false);

  const beatsA = materializeBeatsForRole(eventsA, "insurgent", 0, {
    board: boardA,
    unitTemplatesById: templates,
  });
  const beatsB = materializeBeatsForRole(eventsB, "insurgent", 0, {
    board: boardB,
    unitTemplatesById: templates,
  });
  assert.deepEqual(beatsA, beatsB);
  const serializedBeats = JSON.stringify(beatsA);
  assert.equal(serializedBeats.includes("u_heg_alpha"), false);
  assert.equal(serializedBeats.includes("heg_patrol"), false);
  assert.deepEqual(beatsA[0]?.patches[0]?.entityIds, ["env_01"]);
});

test("R1-P1-3: keepMobileRevealed never exposes unrevealed units or non-mobile units and only persists grants for previously revealed mobile units", () => {
  const templates = makeTemplates();
  const state = makeState();
  const rulesetKeepMobile = {
    ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
    variantFlags: {
      ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG.variantFlags,
      keepMobileRevealed: true,
    },
  };

  // Unrevealed mobile + non-mobile units must remain concealed even when keepMobileRevealed=true!
  const obsInitial = projectStateForSide(state, "insurgent", {
    ruleset: rulesetKeepMobile,
    unitTemplatesById: templates,
  });
  const milInitial = obsInitial.planets?.[0]?.environs[0]?.military ?? [];
  assert.deepEqual(milInitial, [
    { kind: "concealed_stack", environId: "env_01", role: "hegemony", count: 2 },
  ]);

  // Grants for both mobile (u_heg_1) and non-mobile (u_heg_gar) expire on end_of_combat:
  // with keepMobileRevealed=true, ONLY the previously revealed mobile unit's grant persists!
  const grants: RevealGrant[] = [
    {
      id: "g_mobile",
      targetEntityId: "u_heg_1",
      viewerRole: "insurgent",
      expiry: { kind: "end_of_combat", combatId: "cbt_1" },
    },
    {
      id: "g_garrison",
      targetEntityId: "u_heg_gar",
      viewerRole: "insurgent",
      expiry: { kind: "end_of_combat", combatId: "cbt_1" },
    },
  ];
  const remaining = expireRevealGrants(
    grants,
    { kind: "end_of_combat", combatId: "cbt_1" },
    {
      keepMobileRevealed: true,
      units: state.board!.units,
      unitTemplatesById: templates,
    },
  );
  assert.deepEqual(
    remaining.map((g) => g.targetEntityId),
    ["u_heg_1"],
  );
});

test("R1-P1-4: malformed save imports are rejected cleanly without mutating live host fields", async () => {
  const modA = createMockDomainModuleA();
  const modB = createMockDomainModuleB();
  const kernel = composeRulesKernel([modA, modB], createMockRuleContext(), createMockIntentKernel());

  const initial = makeState();
  const host = new LocalGameHost(initial, {
    kernel,
    replayHeader: { campaignFingerprint: "mock-campaign-fp" },
  });
  const liveBefore = host.getStateSnapshot();
  const hashBefore = host.getStateHash();
  const validBlob = host.exportSave();
  const validSnap = JSON.parse(validBlob.encoded) as AuthoritativeSaveSnapshot;

  const makeTamperedBlob = (mutate: (snap: Record<string, unknown>) => void) => {
    const clone = JSON.parse(JSON.stringify(validSnap)) as Record<string, unknown>;
    mutate(clone);
    const st = clone["state"] as GameState;
    const bar = (clone["barrierCommitments"] ?? null) as AuthoritativeSaveSnapshot["barrierCommitments"];
    clone["stateHash"] = computeStateHash(st, { barrierCommitments: bar });
    return serializeSaveBlob(clone as unknown as AuthoritativeSaveSnapshot);
  };

  // 1. Missing Phase 1 actionDeck
  assert.throws(
    () =>
      host.importSave(
        makeTamperedBlob((s) => {
          delete (s["state"] as Record<string, unknown>)["actionDeck"];
        }),
      ),
    (e: unknown) => e instanceof ReplayValidationError && e.code === "INVALID_PHASE1_STATE",
  );

  // 2. Unknown DecisionKind in activeDecisionWindow
  assert.throws(
    () =>
      host.importSave(
        makeTamperedBlob((s) => {
          const st = s["state"] as Record<string, unknown>;
          st["activeDecisionWindow"] = {
            mode: "single",
            prompt: { promptId: "p_bad", role: "insurgent", kind: "bogus.kind", context: {} },
          };
        }),
      ),
    (e: unknown) => e instanceof ReplayValidationError && e.code === "INVARIANT_VIOLATION",
  );

  // 3. Complete simultaneous barrier persisted unresolved
  assert.throws(
    () =>
      host.importSave(
        makeTamperedBlob((s) => {
          const st = s["state"] as Record<string, unknown>;
          st["activeDecisionWindow"] = {
            mode: "simultaneous",
            barrierId: "bar_full",
            prompts: [
              { promptId: "p_i", role: "insurgent", kind: "loss.allocate", context: {} },
              { promptId: "p_h", role: "hegemony", kind: "loss.allocate", context: {} },
            ],
          };
          st["pendingDecisions"] = [
            { promptId: "p_i", role: "insurgent", kind: "loss.allocate" },
            { promptId: "p_h", role: "hegemony", kind: "loss.allocate" },
          ];
          s["barrierCommitments"] = {
            barrierId: "bar_full",
            actions: {
              insurgent: { kind: "loss.allocate", payload: {} },
              hegemony: { kind: "loss.allocate", payload: {} },
            },
          };
        }),
      ),
    (e: unknown) =>
      e instanceof ReplayValidationError && e.code === "CONTINUATION_BARRIER_COMPLETE",
  );

  // 4. replayPosition mismatch
  assert.throws(
    () =>
      host.importSave(
        makeTamperedBlob((s) => {
          s["replayPosition"] = 99;
        }),
      ),
    (e: unknown) => e instanceof ReplayValidationError && e.code === "REPLAY_POSITION_MISMATCH",
  );

  // 5. Undo checkpoint lineage mismatch (revision >= current revision)
  assert.throws(
    () =>
      host.importSave(
        makeTamperedBlob((s) => {
          s["undoState"] = {
            checkpoint: {
              role: "insurgent",
              checkpointViewRevision: 0,
              checkpointAuthoritativeRevision: 0,
              state: s["state"],
            },
            blockedReason: null,
          };
        }),
      ),
    (e: unknown) => e instanceof ReplayValidationError && e.code === "UNDO_LINEAGE_MISMATCH",
  );

  // 6. Live host MUST remain 100% intact after all failed imports
  assert.deepEqual(host.getStateSnapshot(), liveBefore);
  assert.equal(host.getStateHash(), hashBefore);
});

test("R1-P2-6 & R1-P2-7: undo strips authoritative checkpoint revision from projected events and allocates strictly monotonic event sequences", async () => {
  const modA = createMockDomainModuleA();
  const modB = createMockDomainModuleB();

  const customModA = {
    ...modA,
    phaseDriver: {
      advance(state: GameState) {
        const nextSeq = state.board!.allocators.nextEventSeq;
        return {
          state: {
            ...state,
            board: {
              ...state.board!,
              allocators: {
                ...state.board!.allocators,
                nextEventSeq: nextSeq + 1,
              },
            },
            events: [
              ...(state.events ?? []),
              {
                id: `evt_${nextSeq}`,
                seq: nextSeq,
                turn: 1,
                phase: "movement",
                kind: "ops.reorganize_done",
                actorRole: "insurgent" as const,
                visibility: "insurgent" as const,
                payload: { summary: "Reorganized", ...(state.events?.length ? { causalParentGlobalSeq: state.events[0]!.seq } : {}) },
              },
            ],
          },
          step: {
            kind: "await" as const,
            frame: {
              kind: "stabilization" as const,
              frameId: "stab_1",
              pendingCustodyIds: [],
              pendingTransportReassignments: [],
              pendingStackOverflowEnvironIds: [],
              controlFixpointPending: false,
              instantVictoryCheckPending: false,
            },
            decision: {
              mode: "single" as const,
              prompt: {
                promptId: `prompt_${state.actionLog.length + 2}`,
                role: "insurgent" as const,
                kind: "ops.reorganize" as const,
                context: { environId: "env_01" },
              },
            },
          },
        };
      },
    },
  };

  const kernel = composeRulesKernel([customModA, modB], createMockRuleContext(), createMockIntentKernel());
  const host = new LocalGameHost(makeState(), { kernel, sessionMode: "solo", humanRole: "insurgent" });
  const ins = host.createSeatClient("insurgent");

  // Submit 1st reversible action -> event seq 10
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

  // A child emitted after reload must point at the same viewer-local parent.
  const savedParent = host.exportSave();
  const resumed = new LocalGameHost(makeState(), { kernel, sessionMode: "solo", humanRole: "insurgent" });
  resumed.importSave(savedParent);
  const resumedSeat = resumed.createSeatClient("insurgent");
  const resumedView = await resumedSeat.getView();
  assert.ok((await resumedSeat.submit({
    expectedView: resumedView.view,
    promptId: resumedView.observed.visiblePrompts![0]!.promptId,
    action: { kind: "ops.reorganize", payload: {} },
  })).ok);
  const linked = resumed.getObservationBatch("insurgent", 0).events.filter(e => e.kind === "ops.reorganize_done");
  assert.equal(linked.length, 2);
  assert.equal(linked[1]!.causeSeq, linked[0]!.seq);
  assert.ok(!resumed.getObservationBatch("hegemony", 0).events.some(e => e.kind === "ops.reorganize_done"));

  // Undo -> undo event seq 11, allocator nextEventSeq = 12
  const v1 = await ins.getView();
  assert.equal((await ins.undo(v1.view)).ok, true);

  // Submit another action -> event seq MUST be 12 (NOT duplicate 11!)
  const v2 = await ins.getView();
  assert.equal(
    (
      await ins.submit({
        expectedView: v2.view,
        promptId: v2.observed.visiblePrompts![0]!.promptId,
        action: { kind: "ops.reorganize", payload: {} },
      })
    ).ok,
    true,
  );

  const authEvents = host.getStateSnapshot().events ?? [];
  const seqs = authEvents.map((e) => e.seq);
  assert.deepEqual(seqs, [10, 11, 12]);
  assert.equal(checkStateInvariants(host.getStateSnapshot()).ok, true);

  // Verify projected system.undo event strips authoritative checkpoint revision
  const projected = await ins.getEvents(0);
  const undoEvt = projected.find((e) => e.kind === "system.undo");
  assert.ok(undoEvt !== undefined);
  assert.equal("restoredCheckpointRevision" in undoEvt.data, false);
  assert.equal("checkpointAuthoritativeRevision" in undoEvt.data, false);
  assert.equal(undoEvt.data["restoredCheckpointViewRevision"], 0);

  // Duplicate event sequences must fail checkStateInvariants
  const badState: GameState = {
    ...host.getStateSnapshot(),
    events: [authEvents[0]!, { ...authEvents[1]!, seq: 1 }],
  };
  const inv = checkStateInvariants(badState);
  assert.equal(inv.ok, false);
  if (!inv.ok) {
    assert.equal(inv.violations.some((v) => v.code === "EVENT_SEQ_NOT_MONOTONIC"), true);
  }
});

test("R1-P2-8: private AI action when human has no active checkpoint does not leak via undoStatus or bump human viewRevision", async () => {
  const modA = createMockDomainModuleA();
  const modB = createMockDomainModuleB();
  const customModA = {
    ...modA,
    phaseDriver: {
      advance(state: GameState) {
        return {
          state,
          step: {
            kind: "await" as const,
            frame: {
              kind: "stabilization" as const,
              frameId: "stab_ai",
              pendingCustodyIds: [],
              pendingTransportReassignments: [],
              pendingStackOverflowEnvironIds: [],
              controlFixpointPending: false,
              instantVictoryCheckPending: false,
            },
            decision: {
              mode: "single" as const,
              prompt: {
                promptId: `prompt_heg_${state.actionLog.length + 2}`,
                role: "hegemony" as const,
                kind: "ops.reorganize" as const,
                context: { environId: "env_01" },
              },
            },
          },
        };
      },
    },
  };
  const kernel = composeRulesKernel([customModA, modB], createMockRuleContext(), createMockIntentKernel());
  const startState = makeState({
    activeDecisionWindow: {
      mode: "single",
      prompt: {
        promptId: "prompt_heg_1",
        role: "hegemony",
        kind: "ops.reorganize",
        context: { environId: "env_01" },
      },
    },
    pendingDecisions: [{ role: "hegemony", kind: "ops.reorganize", promptId: "prompt_heg_1" }],
  });

  const host = new LocalGameHost(startState, { kernel, sessionMode: "solo", humanRole: "insurgent" });
  const ins = host.createSeatClient("insurgent");
  const heg = host.createSeatClient("hegemony");

  let insNotifications = 0;
  ins.subscribe(() => {
    insNotifications += 1;
  });

  const insBefore = await ins.getView();
  const hegView = await heg.getView();
  const res = await heg.submit({
    expectedView: hegView.view,
    promptId: hegView.observed.visiblePrompts![0]!.promptId,
    action: { kind: "ops.reorganize", payload: {} },
  });
  assert.equal(res.ok, true);

  const insAfter = await ins.getView();
  assert.deepEqual(insAfter.observed, insBefore.observed);
  assert.equal(insAfter.view.revision, insBefore.view.revision);
  assert.equal(insNotifications, 0);
  assert.equal(insAfter.observed.undoStatus?.blockedReason, "no_reversible_checkpoint");
});

test("R1-P2-9: seat-local opaque prompt tokens hide global prompt_N and context allowlist strips unauthorized fields", async () => {
  const modA = createMockDomainModuleA();
  const modB = createMockDomainModuleB();
  const kernel = composeRulesKernel([modA, modB], createMockRuleContext(), createMockIntentKernel());
  const host = new LocalGameHost(makeState(), { kernel });
  const ins = host.createSeatClient("insurgent");

  const view = await ins.getView();
  const prompt = view.observed.visiblePrompts![0]!;
  assert.equal(prompt.promptId, "seat_ins_1");
  assert.notEqual(prompt.promptId, "prompt_1");
  // Unauthorized keys stripped from prompt context
  assert.deepEqual(prompt.context, { environId: "env_01" });
  assert.equal("frameId" in prompt.context, false);
  assert.equal("secretNote" in prompt.context, false);

  // Raw internal promptId is rejected on submit
  const rawSubmit = await ins.submit({
    expectedView: view.view,
    promptId: "prompt_1",
    action: { kind: "ops.reorganize", payload: {} },
  });
  assert.equal(rawSubmit.ok, false);
  if (!rawSubmit.ok) {
    assert.equal(rawSubmit.code, "UNEXPECTED_PROMPT");
  }

  // Direct unit check on projectPromptContext
  const filtered = projectPromptContext("loss.allocate", {
    environId: "env_01",
    lossCeiling: 2,
    frameId: "internal_loss_frame",
    barrierId: "internal_barrier",
  });
  assert.deepEqual(filtered, { environId: "env_01", lossCeiling: 2 });
});

test("R1-P2-10 & R1-P2-11: replay binds header/seed, enforces contiguous coverage, hashes barrierCommitments, and preserves hash history across save/import", async () => {
  const lossHandler: FrameHandler<"loss_allocation"> = (state, frame) => ({
    state: { ...state, phase: "post_combat" },
    step: {
      kind: "complete",
      result: { frameId: frame.frameId, kind: "loss_allocation", status: "completed", payload: {} },
    },
  });
  const modA = createMockDomainModuleA();
  const modB = createMockDomainModuleB();
  const kernel = composeRulesKernel(
    [{ ...modA, handlers: { ...modA.handlers, loss_allocation: lossHandler } }, modB],
    createMockRuleContext(),
    createMockIntentKernel(),
  );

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
  const startState = makeState({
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

  // Two hosts with different mid-barrier choices must have different semantic state hashes!
  const hostA = new LocalGameHost(startState, { kernel, replayHeader: { campaignFingerprint: "mock-campaign-fp" } });
  const hostB = new LocalGameHost(startState, { kernel, replayHeader: { campaignFingerprint: "mock-campaign-fp" } });
  const insA = hostA.createSeatClient("insurgent");
  const insB = hostB.createSeatClient("insurgent");

  const vA = await insA.getView();
  const vB = await insB.getView();
  await insA.submit({
    expectedView: vA.view,
    promptId: vA.observed.visiblePrompts![0]!.promptId,
    action: { kind: "loss.allocate", payload: { remove: ["u1"] } },
  });
  await insB.submit({
    expectedView: vB.view,
    promptId: vB.observed.visiblePrompts![0]!.promptId,
    action: { kind: "loss.allocate", payload: { remove: [] } },
  });
  assert.notEqual(hostA.getStateHash(), hostB.getStateHash());

  // Save/import preserves full stateHashesByRevision history AND agentContinuation (Item 19)
  hostA.setAgentContinuation({ agentId: "heuristic_v1", memory: { turnSeen: 1 } });
  const saved = hostA.exportSave();
  const restored = new LocalGameHost(startState, { kernel, replayHeader: { campaignFingerprint: "mock-campaign-fp" } });
  restored.importSave(saved);
  assert.deepEqual(restored.getStateHashesByRevision(), hostA.getStateHashesByRevision());
  assert.deepEqual(restored.getAgentContinuation(), { agentId: "heuristic_v1", memory: { turnSeen: 1 } });

  // Replay header seed mismatch rejected
  const replay = hostA.getReplayRecord();
  const wrongSeedHost = new LocalGameHost({ ...startState, rng: createRng(9999) }, { kernel, replayHeader: { campaignFingerprint: "mock-campaign-fp" } });
  const seedFail = verifyReplay(replay, wrongSeedHost);
  assert.equal(seedFail.ok, false);
  if (!seedFail.ok) {
    assert.equal(seedFail.code, "RNG_SEED_MISMATCH");
  }

  // Truncated replay actions rejected when stateHashesByRevision expects higher revision
  const truncated = verifyReplay({ ...replay, actions: [] }, new LocalGameHost(startState, { kernel, replayHeader: { campaignFingerprint: "mock-campaign-fp" } }));
  assert.equal(truncated.ok, false);
  if (!truncated.ok) {
    assert.equal(truncated.code, "REPLAY_INCOMPLETE_COVERAGE");
  }

  // Incomplete Phase 1 command record rejected with no legacy fallback
  const badRecordHost = new LocalGameHost(startState, { kernel, replayHeader: { campaignFingerprint: "mock-campaign-fp" } });
  const stepRes = badRecordHost.replayRecordedAction({
    revision: 1,
    turn: 1,
    phase: "military_combat",
    role: "insurgent",
    action: { type: "loss.allocate", promptId: "p_i" },
  });
  assert.equal(stepRes.ok, false);
});

test("R1-P2-12: transaction-level cardAccessed flag blocks undo even when final actionDeck matches initial snapshot", async () => {
  const modA = createMockDomainModuleA();
  const modB = createMockDomainModuleB();

  // Step 1 touches deck (pops c1 into resolving), Step 2 restores deck back to exact initial state!
  // Pure state-driven (no closure counter) so deterministic sandbox undo/replay reproduces identical steps.
  const deckTouchHandler: FrameHandler<"stabilization"> = (state, frame) => {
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
      },
      step: {
        kind: "await",
        frame,
        decision: {
          mode: "single",
          prompt: {
            promptId: "prompt_2",
            role: "insurgent",
            kind: "ops.reorganize",
            context: { environId: "env_01" },
          },
        },
      },
    };
  };

  const kernel = composeRulesKernel(
    [
      {
        ...modA,
        handlers: { ...modA.handlers, stabilization: deckTouchHandler },
        phaseDriver: {
          advance(state) {
            return {
              state,
              step: {
                kind: "continue",
                frame: {
                  kind: "stabilization",
                  frameId: "stab_card_test",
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

  const host = new LocalGameHost(makeState(), { kernel, sessionMode: "solo", humanRole: "insurgent" });
  const ins = host.createSeatClient("insurgent");
  const v0 = await ins.getView();
  const res = await ins.submit({
    expectedView: v0.view,
    promptId: v0.observed.visiblePrompts![0]!.promptId,
    action: { kind: "ops.reorganize", payload: {} },
  });
  assert.equal(res.ok, true);
  const undoStatus = await ins.getUndoStatus();
  assert.equal(undoStatus.available, false);
  assert.equal(undoStatus.blockedReason, "card_accessed");
});

test("R1-P3-17 & Item 18: computeActualController honors RulesetConfig tableOverrides and ObservedState exposes terminalOutcome", () => {
  const board = makeBoard({
    outcome: {
      winner: "insurgent",
      reason: "instant_victory",
      insurgentVp: 14,
      vpThreshold: 12,
      turn: 3,
    },
  });
  const customRuleset = {
    ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
    tableOverrides: {
      planetControl: {
        "hegemony_controlled:up:hegemony_only": "neither",
      },
    },
  };

  assert.equal(
    computeActualController(board.planets["planet_01"]!, board.units, customRuleset),
    "neither",
  );

  const terminalState = makeState({
    phase: "game_over",
    board,
    activeDecisionWindow: null,
    pendingDecisions: [],
  });
  const obs = projectStateForSide(terminalState, "insurgent", { ruleset: customRuleset });
  assert.equal(obs.planets?.[0]?.actualController, "neither");
  assert.deepEqual(obs.terminalOutcome, {
    winner: "insurgent",
    reason: "instant_victory",
    finalVp: { insurgent: 14, hegemony: -14 },
  });
});

test("Pre-review regressions: keyed maps, shared-template twin-world, nested prompt sanitization, full replay with continuation, legacy mid-barrier hash, divergent undo checkpoint, malformed window, unsafe revision, and boardless save", async () => {
  const templates = makeTemplates();

  // 1. Keyed maps and malformed ID arrays in event projection
  const baseKeyedBoard = makeBoard({ hegUnitId: "u_heg_alpha", hegTemplateId: "heg_patrol" });
  const boardKeyed: StarSystemBoardState = {
    ...baseKeyedBoard,
    units: {
      ...baseKeyedBoard.units,
      u_public: {
        id: "u_public",
        templateId: "ins_militia",
        role: "insurgent",
        environId: "env_01",
        status: "on_map",
        originEnvironId: null,
        movedThisSegment: false,
        reactedThisSegment: false,
        revealed: true,
      },
    },
  };
  const keyedEvents: DomainEvent[] = [
    {
      id: "e_keyed",
      seq: 1,
      turn: 1,
      phase: "military_combat",
      kind: "combat.losses",
      actorRole: "hegemony",
      visibility: "public",
      payload: {
        lossesByUnit: { u_heg_alpha: 2, u_public: 1 },
        unitIds: [{ unitId: "u_heg_alpha", hiddenReason: "secret" }, "u_public"],
      },
    },
  ];
  const projKeyed = projectEventsForRole(keyedEvents, "insurgent", 0, {
    board: boardKeyed,
    unitTemplatesById: templates,
  });
  assert.deepEqual(projKeyed[0]?.data["lossesByUnit"], { u_public: 1 });
  assert.deepEqual(projKeyed[0]?.data["unitIds"], ["u_public"]);

  // 2. Shared template between a visible unit and a separate concealed unit does NOT leak composition
  const baseBoard = makeBoard({ hegUnitId: "u_heg_concealed", hegTemplateId: "heg_line" });
  const visibleUnit = {
    id: "u_heg_vis",
    templateId: "heg_patrol",
    role: "hegemony" as const,
    environId: "env_01",
    status: "on_map" as const,
    originEnvironId: null,
    movedThisSegment: false,
    reactedThisSegment: false,
    revealed: true,
  };
  const boardNoConcealedPatrol: StarSystemBoardState = {
    ...baseBoard,
    units: { ...baseBoard.units, u_heg_vis: visibleUnit },
  };
  const boardWithConcealedPatrol: StarSystemBoardState = {
    ...baseBoard,
    units: {
      ...baseBoard.units,
      u_heg_vis: visibleUnit,
      u_heg_hidden_patrol: { ...visibleUnit, id: "u_heg_hidden_patrol", revealed: false },
    },
  };
  const visEvent: DomainEvent[] = [
    {
      id: "e_vis",
      seq: 1,
      turn: 1,
      phase: "military_combat",
      kind: "combat.unit_revealed",
      actorRole: "hegemony",
      visibility: "public",
      payload: { unitId: "u_heg_vis", templateId: "heg_patrol" },
    },
  ];
  const projVisA = projectEventsForRole(visEvent, "insurgent", 0, {
    board: boardNoConcealedPatrol,
    unitTemplatesById: templates,
  });
  const projVisB = projectEventsForRole(visEvent, "insurgent", 0, {
    board: boardWithConcealedPatrol,
    unitTemplatesById: templates,
  });
  assert.deepEqual(projVisA, projVisB);
  assert.equal(projVisA[0]?.data["templateId"], "heg_patrol");

  // 3. Nested unauthorized fields stripped from structured prompt options
  const cleanOpts = projectPromptContext("event.chooseOption", {
    environId: "env_01",
    options: [
      { id: "opt_a", label: "Option A", frameId: "internal_7", secretNote: "hidden" },
      "opt_b",
    ],
  });
  assert.deepEqual(cleanOpts, {
    environId: "env_01",
    options: [{ id: "opt_a", label: "Option A" }, "opt_b"],
  });

  // 4. Full verifyReplay succeeds even after setAgentContinuation(...)
  const modA = createMockDomainModuleA();
  const modB = createMockDomainModuleB();
  const kernel = composeRulesKernel([modA, modB], createMockRuleContext(), createMockIntentKernel());
  const startState = makeState();
  const host = new LocalGameHost(startState, {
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
        action: { kind: "ops.reorganize", payload: {} },
      })
    ).ok,
    true,
  );
  host.setAgentContinuation({ agentId: "heuristic_v1", memory: { turn: 1 } });
  const fullReplay = verifyReplay(
    host.getReplayRecord(),
    new LocalGameHost(startState, {
      kernel,
      replayHeader: { campaignFingerprint: "mock-campaign-fp" },
    }),
  );
  assert.equal(fullReplay.ok, true);

  // 5. Legacy mid-barrier save (without stateHashVersion, hashing GameState only) still imports cleanly
  const lossFrame: LossAllocationFrame = {
    kind: "loss_allocation",
    frameId: "loss_legacy",
    context: "military_combat",
    environId: "env_01",
    eligibleUnitSnapshot: { insurgent: ["u1"], hegemony: ["u2"] },
    lossCeiling: { insurgent: 1, hegemony: 1 },
    maxFeasibleRemoval: { insurgent: 1, hegemony: 1 },
    simultaneousSelections: {},
    applied: false,
  };
  const simState = makeState({
    phase: "military_combat",
    frameStack: [lossFrame],
    activeDecisionWindow: {
      mode: "simultaneous",
      barrierId: "bar_legacy",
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
  const legacyHost = new LocalGameHost(simState, {
    kernel,
    replayHeader: { campaignFingerprint: "mock-campaign-fp" },
  });
  const legacySnap: AuthoritativeSaveSnapshot = {
    header: legacyHost.getReplayHeader(),
    state: simState,
    stateHash: computeStateHash(simState),
    barrierCommitments: {
      barrierId: "bar_legacy",
      actions: { insurgent: { kind: "loss.allocate", payload: { remove: ["u1"] } } },
    },
    undoState: null,
    replayPosition: 0,
  };
  const parsedLegacy = deserializeSaveBlob(serializeSaveBlob(legacySnap));
  assert.equal(parsedLegacy.barrierCommitments?.barrierId, "bar_legacy");

  // 5b. Legacy mid-barrier save WITH persisted history migrates history hash so a 2nd round-trip succeeds
  const legacyWithHist: AuthoritativeSaveSnapshot = {
    ...legacySnap,
    stateHashesByRevision: { 0: computeStateHash(simState) },
  };
  const migratedOnce = deserializeSaveBlob(serializeSaveBlob(legacyWithHist));
  const migratedTwice = deserializeSaveBlob(serializeSaveBlob(migratedOnce));
  assert.equal(migratedTwice.stateHashesByRevision?.[0], migratedTwice.stateHash);

  // 5c. Mixed visible + concealed references in same event do not leak concealed template via visible unit's templateId
  const mixedEvent: DomainEvent[] = [
    {
      id: "e_mixed",
      seq: 1,
      turn: 1,
      phase: "military_combat",
      kind: "combat.summary",
      actorRole: "hegemony",
      visibility: "public",
      payload: {
        visibleRecord: { unitId: "u_heg_vis", templateId: "heg_patrol" },
        lossesByUnit: { u_heg_hidden_patrol: 1 },
      },
    },
  ];
  const projMixedA = projectEventsForRole(mixedEvent, "insurgent", 0, {
    board: boardNoConcealedPatrol,
    unitTemplatesById: templates,
  });
  const projMixedB = projectEventsForRole(mixedEvent, "insurgent", 0, {
    board: boardWithConcealedPatrol,
    unitTemplatesById: templates,
  });
  assert.equal(
    (projMixedA[0]?.data["visibleRecord"] as Record<string, unknown>)["templateId"],
    "heg_patrol",
  );
  assert.equal(
    (projMixedB[0]?.data["visibleRecord"] as Record<string, unknown>)["templateId"],
    "heg_patrol",
  );

  // 5d. Concealed template embedded in free-text summary of enemy sensitive event is redacted
  const summaryOnlyEvent: DomainEvent[] = [
    {
      id: "e_sum_only",
      seq: 1,
      turn: 1,
      phase: "movement",
      kind: "reinforcement.placed",
      actorRole: "hegemony",
      visibility: "public",
      payload: {
        summary: "u_heg_alpha deployed heg_patrol",
      },
    },
  ];
  const projSumOnly = projectEventsForRole(summaryOnlyEvent, "insurgent", 0, {
    board: boardKeyed,
    unitTemplatesById: templates,
  });
  assert.equal(projSumOnly[0]?.summary.includes("u_heg_alpha"), false);
  assert.equal(projSumOnly[0]?.summary.includes("heg_patrol"), false);

  // 5e. verifyReplay rejects unsafe revision keys in stateHashesByRevision
  const validReplayRec = host.getReplayRecord();
  const unsafeKeyReplay = verifyReplay(
    {
      ...validReplayRec,
      stateHashesByRevision: {
        ...validReplayRec.stateHashesByRevision,
        ["9007199254740992" as unknown as number]: "0".repeat(64),
      },
    },
    new LocalGameHost(startState, {
      kernel,
      replayHeader: { campaignFingerprint: "mock-campaign-fp" },
    }),
  );
  assert.equal(unsafeKeyReplay.ok, false);
  if (!unsafeKeyReplay.ok) {
    assert.equal(unsafeKeyReplay.code, "INVALID_STATE_HASH_HISTORY");
  }

  // 6. Divergent-branch same-seed undo checkpoint rejected
  const savedAfterMove = host.exportSave();
  const snapAfterMove = JSON.parse(savedAfterMove.encoded) as Record<string, unknown>;
  const divergentCpState = makeState({
    secretBase: { locationId: "env_99_divergent", revealed: false },
  });
  snapAfterMove["undoState"] = {
    checkpoint: {
      role: "insurgent",
      checkpointViewRevision: 0,
      checkpointAuthoritativeRevision: 0,
      state: divergentCpState,
    },
    blockedReason: null,
  };
  assert.throws(
    () => deserializeSaveBlob(serializeSaveBlob(snapAfterMove as unknown as AuthoritativeSaveSnapshot)),
    (e: unknown) => e instanceof ReplayValidationError && e.code === "UNDO_LINEAGE_MISMATCH",
  );

  // 7. Malformed simultaneous window with persisted barrierCommitments throws ReplayValidationError (not TypeError)
  const malformedWinSnap = JSON.parse(JSON.stringify(legacySnap)) as Record<string, unknown>;
  (malformedWinSnap["state"] as Record<string, unknown>)["activeDecisionWindow"] = {
    mode: "simultaneous",
    barrierId: "bar_legacy",
    prompts: null,
  };
  assert.throws(
    () => deserializeSaveBlob(serializeSaveBlob(malformedWinSnap as unknown as AuthoritativeSaveSnapshot)),
    (e: unknown) => e instanceof ReplayValidationError && e.code === "INVARIANT_VIOLATION",
  );

  // 8. Unsafe integer revision rejected immediately without hanging
  const unsafeRevState = makeState({ revision: 9007199254740992 });
  const unsafeInv = checkStateInvariants(unsafeRevState);
  assert.equal(unsafeInv.ok, false);
  if (!unsafeInv.ok) {
    assert.equal(unsafeInv.violations.some((v) => v.code === "INVALID_REVISION"), true);
  }

  // 9. Boardless save rejected when importing into a board-backed Phase 1 host (leaving live host intact)
  const liveBefore = host.getStateSnapshot();
  const boardlessSnap = JSON.parse(savedAfterMove.encoded) as Record<string, unknown>;
  delete (boardlessSnap["state"] as Record<string, unknown>)["board"];
  boardlessSnap["stateHash"] = computeStateHash(boardlessSnap["state"] as GameState);
  delete boardlessSnap["stateHashesByRevision"];
  assert.throws(
    () => host.importSave(serializeSaveBlob(boardlessSnap as unknown as AuthoritativeSaveSnapshot)),
    (e: unknown) => e instanceof ReplayValidationError && e.code === "INVALID_PHASE1_STATE",
  );
  assert.deepEqual(host.getStateSnapshot(), liveBefore);
});
