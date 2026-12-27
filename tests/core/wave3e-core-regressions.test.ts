import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { UnitTemplateDef } from "../../engine/core/campaign.js";
import { DEFAULT_STAR_SYSTEM_RULESET_CONFIG } from "../../engine/core/config.js";
import type { DomainEvent } from "../../engine/core/events.js";
import { LocalGameHost } from "../../engine/core/host.js";
import { checkStateInvariants } from "../../engine/core/invariants.js";
import {
  evaluatePlanetActualController,
  lookupPlanetControlCell,
} from "../../engine/core/planet-control.js";
import {
  materializeBeatsForRole,
  projectEventsForRole,
  projectPromptContext,
  projectPrompts,
} from "../../engine/core/projection/index.js";
import {
  computeStateHash,
  ReplayValidationError,
  serializeSaveBlob,
  verifyReplay,
  type AuthoritativeSaveSnapshot,
} from "../../engine/core/replay.js";
import { createRng } from "../../engine/core/rng.js";
import type { GameState, StarSystemBoardState } from "../../engine/core/state.js";
import { composeRulesKernel } from "../../engine/rules/compose.js";
import { createIntentKernel } from "../../engine/rules/legal/index.js";
import { computeActualController as queryActualController } from "../../engine/rules/queries/tables.js";
import { lookupPlanetControlCell as rulesLookupPlanetControlCell } from "../../engine/rules/tables/planet-control.js";
import { runCleanRoomCheck } from "../../scripts/check-clean-room.js";
import {
  createMockDomainModuleA,
  createMockDomainModuleB,
  createMockIntentKernel,
  createMockRuleContext,
} from "../fixtures/mock-kernels/index.js";
import { createSyntheticPublicCatalog, DECISION_FIXTURES } from "../fixtures/observed/index.js";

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
  ]);
}

function makeBoard(): StarSystemBoardState {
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
        searchedThisTurn: false,
        missionPhaseFlags: {
          blockCreatures: false,
          blockEnemySearch: false,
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
        transportId: null,
        guardedById: null,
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

test("RC1-P1-1: immutable per-role projected events never retroactively mutate on later reveals, and actorSummary + nested labels/keys/patches are redacted", async () => {
  const templates = makeTemplates();
  const board = makeBoard();

  // 1. Direct projection sanitizes actorSummary, nested labels, composite keys, and patch details
  const leakyEvents: DomainEvent[] = [
    {
      id: "e1",
      seq: 1,
      turn: 1,
      phase: "movement",
      kind: "movement.escort_landed",
      actorRole: "hegemony",
      visibility: "public",
      payload: {
        survivingUnitIds: ["u_heg_1"],
        publicSummary: "Escort u_heg_1 (heg_patrol) landed",
        nested: {
          label: "Detected u_heg_1 / heg_patrol in env_01",
          compositeMap: { "u_heg_1:heg_patrol": 1, safeKey: 2 },
        },
        patches: [
          {
            kind: "unit_landed",
            entityIds: ["u_heg_1", "env_01"],
            detail: { label: "u_heg_1 heg_patrol", "u_heg_1:detail": true, ok: 1 },
          },
        ],
      },
    },
    {
      id: "e2",
      seq: 2,
      turn: 1,
      phase: "movement",
      kind: "movement.encounter",
      actorRole: "insurgent",
      visibility: "public",
      payload: {
        actorSummary: "Spotted concealed u_heg_1 (heg_patrol)",
      },
    },
  ];

  const insEntries = projectEventsForRole(leakyEvents, "insurgent", 0, {
    board,
    unitTemplatesById: templates,
  });
  const insBeats = materializeBeatsForRole(leakyEvents, "insurgent", 0, {
    board,
    unitTemplatesById: templates,
  });

  const serializedEntries = JSON.stringify(insEntries);
  const serializedBeats = JSON.stringify(insBeats);
  assert.equal(serializedEntries.includes("u_heg_1"), false);
  assert.equal(serializedEntries.includes("heg_patrol"), false);
  assert.equal(serializedBeats.includes("u_heg_1"), false);
  assert.equal(serializedBeats.includes("heg_patrol"), false);
  assert.deepEqual((insEntries[0]?.data["nested"] as Record<string, unknown>)["compositeMap"], {
    safeKey: 2,
  });
  assert.deepEqual(insBeats[0]?.patches[0]?.entityIds, ["env_01"]);

  // 2. Host materializes per-role events at occurrence: later reveal NEVER retroactively mutates historical survivingUnitIds
  let step = 0;
  const modA = createMockDomainModuleA();
  const modB = createMockDomainModuleB();
  const kernel = composeRulesKernel(
    [
      {
        ...modA,
        phaseDriver: {
          advance(state) {
            step += 1;
            const b = state.board!;
            if (step === 1) {
              // Emit movement.escort_landed while u_heg_1 is CONCEALED
              const evt: DomainEvent = {
                id: "evt_escort_1",
                seq: 1,
                turn: 1,
                phase: "movement",
                kind: "movement.escort_landed",
                actorRole: "hegemony",
                visibility: "public",
                payload: {
                  survivingUnitIds: ["u_heg_1"],
                  summary: "Escort u_heg_1 landed",
                },
              };
              return {
                state: {
                  ...state,
                  events: [...(state.events ?? []), evt],
                },
                step: {
                  kind: "await",
                  frame: {
                    kind: "stabilization",
                    frameId: "f1",
                    pendingCustodyIds: [],
                    pendingTransportReassignments: [],
                    pendingStackOverflowEnvironIds: [],
                    controlFixpointPending: false,
                    instantVictoryCheckPending: false,
                  },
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
            }
            // Step 2: Reveal u_heg_1 later!
            return {
              state: {
                ...state,
                board: {
                  ...b,
                  units: {
                    ...b.units,
                    u_heg_1: { ...b.units["u_heg_1"]!, revealed: true },
                  },
                },
              },
              step: {
                kind: "await",
                frame: {
                  kind: "stabilization",
                  frameId: "f2",
                  pendingCustodyIds: [],
                  pendingTransportReassignments: [],
                  pendingStackOverflowEnvironIds: [],
                  controlFixpointPending: false,
                  instantVictoryCheckPending: false,
                },
                decision: {
                  mode: "single",
                  prompt: {
                    promptId: "prompt_3",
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

  const host = new LocalGameHost(makeState(), {
    kernel,
    replayHeader: { campaignFingerprint: "mock-campaign-fp" },
  });
  const insClient = host.createSeatClient("insurgent");

  const v1 = await insClient.getView();
  const r1 = await insClient.submit({
    expectedView: v1.view,
    promptId: v1.observed.visiblePrompts![0]!.promptId,
    action: { kind: "ops.reorganize", payload: {} },
  });
  assert.equal(r1.ok, true);
  const eventsBeforeReveal = host.getEventsForRole("insurgent", 0);
  assert.equal(JSON.stringify(eventsBeforeReveal).includes("u_heg_1"), false);

  const v2 = await insClient.getView();
  const r2 = await insClient.submit({
    expectedView: v2.view,
    promptId: v2.observed.visiblePrompts![0]!.promptId,
    action: { kind: "ops.reorganize", payload: {} },
  });
  assert.equal(r2.ok, true);

  // Even AFTER u_heg_1 is revealed, historical event seq 1 remains immutable and does NOT leak u_heg_1!
  const eventsAfterReveal = host.getEventsForRole("insurgent", 0);
  assert.deepEqual(eventsAfterReveal[0], eventsBeforeReveal[0]);
  assert.equal(JSON.stringify(eventsAfterReveal[0]).includes("u_heg_1"), false);

  // Save/load preserves immutable historical projection too
  const saved = host.exportSave();
  const host2 = new LocalGameHost(makeState(), {
    kernel,
    replayHeader: { campaignFingerprint: "mock-campaign-fp" },
  });
  host2.importSave(saved);
  assert.equal(JSON.stringify(host2.getEventsForRole("insurgent", 0)[0]).includes("u_heg_1"), false);
});

test("RC1-P1-2: strict Phase 1 save validation rejects missing allocators, bad reinforcement queues, unknown frame kinds, null event payloads, and missing decision windows", () => {
  const base = makeState();

  // Missing allocator key
  const missingAlloc = makeState({
    board: {
      ...base.board!,
      allocators: { nextPromptSeq: 1 } as unknown as StarSystemBoardState["allocators"],
    },
  });
  assert.equal(checkStateInvariants(missingAlloc).ok, false);

  // Malformed reinforcement queue
  const badQueue = makeState({
    board: {
      ...base.board!,
      queuedReinforcements: [{ id: "", role: "bogus" }] as unknown as StarSystemBoardState["queuedReinforcements"],
    },
  });
  assert.equal(checkStateInvariants(badQueue).ok, false);

  // Unknown frame kind
  const badFrame: GameState = {
    ...base,
    frameStack: [{ kind: "unknown_kind", frameId: "f_bad" }] as unknown as NonNullable<GameState["frameStack"]>,
  };
  assert.equal(checkStateInvariants(badFrame).ok, false);

  // Non-object event payload
  const badEvent = makeState({
    events: [
      {
        id: "e1",
        seq: 1,
        turn: 1,
        phase: "movement",
        kind: "test",
        actorRole: null,
        visibility: "public",
        payload: null as unknown as Record<string, unknown>,
      },
    ],
  });
  assert.equal(checkStateInvariants(badEvent).ok, false);

  // Missing activeDecisionWindow with pendingDecisions on Phase 1 state
  const missingWindow = makeState({
    activeDecisionWindow: null,
    pendingDecisions: [{ role: "insurgent", kind: "ops.reorganize", promptId: "prompt_1" }],
  });
  assert.equal(checkStateInvariants(missingWindow).ok, false);
  // And projectPrompts never exposes raw prompt_1 for Phase 1 states when window is missing
  const projected = projectPrompts(missingWindow, "insurgent");
  assert.deepEqual(projected.pendingDecisions, []);
  assert.deepEqual(projected.visiblePrompts, []);
});

test("RC1-P1-3 & RC1-P2-7: undo checkpoints require mandatory rev 0 and checkpoint historical hashes; v2 saves require complete contiguous hashes & actionLog", async () => {
  const modA = createMockDomainModuleA();
  const modB = createMockDomainModuleB();
  const kernel = composeRulesKernel([modA, modB], createMockRuleContext(), createMockIntentKernel());
  const host = new LocalGameHost(makeState(), {
    kernel,
    replayHeader: { campaignFingerprint: "mock-campaign-fp" },
  });
  const ins = host.createSeatClient("insurgent");
  const v0 = await ins.getView();
  const r1 = await ins.submit({
    expectedView: v0.view,
    promptId: v0.observed.visiblePrompts![0]!.promptId,
    action: { kind: "ops.reorganize", payload: {} },
  });
  assert.equal(r1.ok, true);

  const validBlob = host.exportSave();
  const validSnap = JSON.parse(validBlob.encoded) as AuthoritativeSaveSnapshot;

  const tamper = (mutate: (snap: Record<string, unknown>) => void) => {
    const clone = JSON.parse(JSON.stringify(validSnap)) as Record<string, unknown>;
    mutate(clone);
    const st = clone["state"] as GameState;
    clone["stateHash"] = computeStateHash(st, { barrierCommitments: null });
    return serializeSaveBlob(clone as unknown as AuthoritativeSaveSnapshot);
  };

  // Missing rev 0 historical hash rejected
  assert.throws(
    () =>
      host.importSave(
        tamper((s) => {
          const hashes = s["stateHashesByRevision"] as Record<string, string>;
          delete hashes["0"];
        }),
      ),
    (e: unknown) =>
      e instanceof ReplayValidationError &&
      (e.code === "INVALID_STATE_HASH_HISTORY" || e.code === "UNDO_LINEAGE_MISMATCH"),
  );

  // Truncated actionLog on v2 save rejected
  assert.throws(
    () =>
      host.importSave(
        tamper((s) => {
          (s["state"] as Record<string, unknown>)["actionLog"] = [];
          s["replayPosition"] = 0;
        }),
      ),
    (e: unknown) => e instanceof ReplayValidationError && e.code === "REPLAY_POSITION_MISMATCH",
  );
});

test("RC1-P1-4 & RC1-P2-5: bounded requiredWounds prevents hangs; opcombat.posture allows defenderIds/mode/objective and rejects nested objects in ID arrays", () => {
  // Huge requiredWounds stripped in projection and rejected in invariants & legalFor immediately
  const hugePromptState = makeState({
    activeDecisionWindow: {
      mode: "single",
      prompt: {
        promptId: "prompt_1",
        role: "insurgent",
        kind: "opcombat.allocateWounds",
        context: {
          environId: "env_01",
          targetOperativeIds: ["op_ins_1"],
          requiredWounds: 9007199254740994,
        },
      },
    },
    pendingDecisions: [{ role: "insurgent", kind: "opcombat.allocateWounds", promptId: "prompt_1" }],
  });
  assert.equal(checkStateInvariants(hugePromptState).ok, false);

  const projectedCtx = projectPromptContext("opcombat.allocateWounds", {
    environId: "env_01",
    requiredWounds: 9007199254740994,
    targetOperativeIds: ["op_ins_1", { nested: "evil" }],
  });
  assert.equal(projectedCtx["requiredWounds"], undefined);
  assert.deepEqual(projectedCtx["targetOperativeIds"], ["op_ins_1"]);

  // legalFor returns immediately without hanging on huge requiredWounds
  const intentKernel = createIntentKernel();
  const catalog = createSyntheticPublicCatalog();
  const obs = DECISION_FIXTURES["opcombat.allocateWounds"].observed;
  const legal = intentKernel.legalFor(
    obs,
    {
      promptId: "p_huge",
      role: obs.viewerRole,
      kind: "opcombat.allocateWounds",
      context: {
        environId: "env_01",
        targetOperativeIds: ["op_ins_01"],
        requiredWounds: 9007199254740994,
      },
    },
    catalog,
  );
  assert.equal(legal.mode, "composed");
  if (legal.mode === "composed") {
    assert.equal(legal.builder.describe({ allocations: { op_ins_01: 1 } }).canCommit, false);
  }

  // RC1-P2-5: opcombat.posture allowlists defenderIds, mode, objective and strips nested objects
  const postureCtx = projectPromptContext("opcombat.posture", {
    environId: "env_01",
    mode: "firefight",
    objective: "capture",
    defenderIds: ["op_ins_1", { secret: "bad" }],
  });
  assert.equal(postureCtx["mode"], "firefight");
  assert.equal(postureCtx["objective"], "capture");
  assert.deepEqual(postureCtx["defenderIds"], ["op_ins_1"]);
});

test("RC1-P2-6: verifyReplay checks action.type/turn/phase, binds fingerprints without getReplayHeader, and never throws uncaught on missing setup or null actions", () => {
  const host = new LocalGameHost(makeState());
  const replay = host.getReplayRecord();

  // Missing header.setup returns clean typed failure (no uncaught throw)
  const noSetup = {
    ...replay,
    header: { ...replay.header, setup: undefined as unknown as Record<string, unknown> },
  };
  const r1 = verifyReplay(noSetup, host);
  assert.equal(r1.ok, false);
  if (!r1.ok) assert.equal(r1.code, "INVALID_HEADER");

  // Null action entry returns clean typed failure (no uncaught throw)
  const nullAction = {
    ...replay,
    actions: [null as unknown as (typeof replay.actions)[number]],
  };
  const r2 = verifyReplay(nullAction, host);
  assert.equal(r2.ok, false);
  if (!r2.ok) assert.equal(r2.code, "INVALID_ACTION");

  // Driver without getReplayHeader() still enforces fingerprint binding
  const driverNoHeader = {
    getStateSnapshot: () => host.getStateSnapshot(),
    getViewRevision: (r: "insurgent" | "hegemony") => host.getViewRevision(r),
    replayRecordedAction: (rec: (typeof replay.actions)[number]) => host.replayRecordedAction(rec),
  };
  const wrongFp = {
    ...replay,
    header: { ...replay.header, rulesFingerprint: "tampered-fp" },
  };
  const r3 = verifyReplay(wrongFp, driverNoHeader);
  assert.equal(r3.ok, false);
  if (!r3.ok) assert.equal(r3.code, "RULES_FINGERPRINT_MISMATCH");

  // Mismatched turn/phase in recorded action rejected
  const wrongPhase = {
    ...replay,
    actions: [
      {
        revision: 1,
        turn: 99,
        phase: "wrong_phase",
        role: "insurgent" as const,
        promptId: "prompt_1",
        gameAction: { kind: "ops.reorganize" as const, payload: {} },
        action: { type: "ops.reorganize", promptId: "prompt_1", data: {} },
      },
    ],
  };
  const r4 = verifyReplay(wrongPhase, host);
  assert.equal(r4.ok, false);
  if (!r4.ok) assert.equal(r4.code, "REPLAY_METADATA_MISMATCH");
});

test("RC1-P3-8 & RC1-P3-9: clean-room scans untracked binaries repo-wide; shared planet-control evaluator supports tableOverrides consistently", () => {
  // RC1-P3-9: shared planet-control evaluator with tableOverrides["planetControl"]
  const overrideCfg = {
    ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
    tableOverrides: {
      planetControl: {
        "rebellion:up:insurgent_only": "insurgent",
      },
    },
  };
  assert.equal(
    evaluatePlanetActualController("rebellion", "up", false, true, overrideCfg),
    "insurgent",
  );
  assert.equal(
    lookupPlanetControlCell("rebellion", "up", "insurgent_only", overrideCfg).actualController,
    "insurgent",
  );
  assert.equal(
    rulesLookupPlanetControlCell("rebellion", "up", "insurgent_only", overrideCfg).actualController,
    "insurgent",
  );
  assert.equal(queryActualController("rebellion", "up", 0, 1, overrideCfg), "insurgent");

  // RC1-P3-8 / FS1-Test: untracked binary asset INSIDE a scanned temp repo is flagged by runCleanRoomCheck
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "starcell-cr-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: tmpDir });
    mkdirSync(path.join(tmpDir, "scripts"), { recursive: true });
    copyFileSync(
      path.join(process.cwd(), "scripts", "clean-room-denylist.json"),
      path.join(tmpDir, "scripts", "clean-room-denylist.json"),
    );
    writeFileSync(path.join(tmpDir, "rogue.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]));
    const tmpRes = runCleanRoomCheck(tmpDir);
    assert.equal(
      tmpRes.findings.some((f) => f.includes("rogue.png")),
      true,
      "runCleanRoomCheck must flag untracked media file inside scanned repo",
    );
    const repoRes = runCleanRoomCheck(process.cwd());
    assert.equal(repoRes.findings.length, 0);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("FS1 Wave 3F regressions: save projectedHistory strictness, template-only redaction, prompt types, stateHashVersion, replay header binding, invariants", () => {
  const templates = makeTemplates();
  const board = makeBoard();

  // FS1-P1-2: template-only concealed references (without matching unitId) sanitized across actorSummary, nested labels, composite keys, patches
  const tplOnlyEvents: DomainEvent[] = [
    {
      id: "e_tpl_1",
      seq: 1,
      turn: 1,
      phase: "movement",
      kind: "movement.probe",
      actorRole: "insurgent",
      visibility: "public",
      payload: {
        actorSummary: "Sensor ping detected heg_patrol signature",
        nested: {
          label: "Unknown heg_patrol spotted",
          compositeMap: { "env_01:heg_patrol": 3, safeKey: 1 },
        },
        patches: [
          {
            kind: "sensor_ping",
            entityIds: ["env_01", "heg_patrol"],
            detail: { label: "heg_patrol detected", "slot:heg_patrol": true, ok: 1 },
          },
        ],
      },
    },
  ];
  const tplEntries = projectEventsForRole(tplOnlyEvents, "insurgent", 0, {
    board,
    unitTemplatesById: templates,
  });
  const tplBeats = materializeBeatsForRole(tplOnlyEvents, "insurgent", 0, {
    board,
    unitTemplatesById: templates,
  });
  assert.equal(JSON.stringify(tplEntries).includes("heg_patrol"), false);
  assert.equal(JSON.stringify(tplBeats).includes("heg_patrol"), false);
  assert.deepEqual((tplEntries[0]?.data["nested"] as Record<string, unknown>)["compositeMap"], {
    safeKey: 1,
  });

  // Pre-review P1: unrelated visible unit anchor or nonexistent unitId MUST NOT bypass concealed-template redaction
  const boardWithUnrelatedVis = {
    ...board,
    units: {
      ...board.units,
      u_ins_vis: {
        id: "u_ins_vis",
        templateId: "ins_garrison",
        role: "insurgent" as const,
        environId: "env_01",
        status: "on_map" as const,
        originEnvironId: null,
        movedThisSegment: false,
        reactedThisSegment: false,
        revealed: true,
      },
    },
  };
  const anchorBypassEvents: DomainEvent[] = [
    {
      id: "e_anchor_bypass",
      seq: 2,
      turn: 1,
      phase: "movement",
      kind: "movement.probe",
      actorRole: "insurgent",
      visibility: "public",
      payload: {
        unrelatedAnchor: { unitId: "u_ins_vis", label: "Detected heg_patrol" },
        nonexistentAnchor: { unitId: "u_does_not_exist", label: "Detected heg_patrol" },
      },
    },
  ];
  const anchorProj = projectEventsForRole(anchorBypassEvents, "insurgent", 0, {
    board: boardWithUnrelatedVis,
    unitTemplatesById: templates,
  });
  assert.equal(JSON.stringify(anchorProj).includes("heg_patrol"), false);

  // Pre-review P1 (round 2): shared template on parent visible anchor MUST NOT leak concealed template into nested record or overlapping-ID summary
  const boardShared: StarSystemBoardState = {
    ...board,
    units: {
      ...board.units,
      u_heg_vis: {
        id: "u_heg_vis",
        templateId: "heg_patrol",
        role: "hegemony" as const,
        environId: "env_01",
        status: "on_map" as const,
        originEnvironId: null,
        movedThisSegment: false,
        reactedThisSegment: false,
        revealed: true,
      },
    },
  };
  const nestedLeakEvents: DomainEvent[] = [
    {
      id: "e_nested_shared",
      seq: 3,
      turn: 1,
      phase: "movement",
      kind: "movement.probe",
      actorRole: "insurgent",
      visibility: "public",
      payload: {
        unitId: "u_heg_vis",
        templateId: "heg_patrol",
        label: "Concealed reinforcement: heg_patrol",
        actorSummary: "u_heg_vis moved. Concealed reinforcement: heg_patrol",
        nestedConcealed: { unitId: "u_heg_1", label: "Concealed heg_patrol" },
      },
    },
  ];
  const nestedProj = projectEventsForRole(nestedLeakEvents, "insurgent", 0, {
    board: boardShared,
    unitTemplatesById: templates,
  });
  const nestedBeats = materializeBeatsForRole(nestedLeakEvents, "insurgent", 0, {
    board: boardShared,
    unitTemplatesById: templates,
  });
  assert.equal(nestedProj[0]?.data["templateId"], "heg_patrol");
  assert.equal(String(nestedProj[0]?.data["label"] ?? "").includes("heg_patrol"), false);
  assert.equal(nestedProj[0]?.summary.includes("heg_patrol"), false);
  assert.equal(nestedBeats[0]?.summary.includes("heg_patrol"), false);
  assert.equal(JSON.stringify(nestedProj[0]?.data["nestedConcealed"]).includes("heg_patrol"), false);

  // Pre-review P1 (paired-state observational equivalence): swapping a concealed unit's template produces BIT-IDENTICAL projections
  const boardSharedAlt = {
    ...boardShared,
    units: {
      ...boardShared.units,
      u_heg_1: { ...boardShared.units["u_heg_1"]!, templateId: "heg_line" },
    },
  };
  const altTemplates = new Map(templates);
  altTemplates.set("heg_line", {
    ...templates.get("heg_patrol")!,
    id: "heg_line",
    name: "Line",
  });
  const projWorldA = projectEventsForRole(nestedLeakEvents, "insurgent", 0, {
    board: boardShared,
    unitTemplatesById: altTemplates,
  });
  const projWorldB = projectEventsForRole(nestedLeakEvents, "insurgent", 0, {
    board: boardSharedAlt,
    unitTemplatesById: altTemplates,
  });
  const beatsWorldA = materializeBeatsForRole(nestedLeakEvents, "insurgent", 0, {
    board: boardShared,
    unitTemplatesById: altTemplates,
  });
  const beatsWorldB = materializeBeatsForRole(nestedLeakEvents, "insurgent", 0, {
    board: boardSharedAlt,
    unitTemplatesById: altTemplates,
  });
  assert.deepEqual(projWorldA, projWorldB);
  assert.deepEqual(beatsWorldA, beatsWorldB);

  // Pre-review P2: duplicate pendingDecision cannot satisfy a 2-prompt simultaneous barrier window
  const dupBarrierState = makeState({
    activeDecisionWindow: {
      mode: "simultaneous",
      barrierId: "bar_dup",
      prompts: [
        { promptId: "p_ins", role: "insurgent", kind: "loss.allocate", context: {} },
        { promptId: "p_heg", role: "hegemony", kind: "loss.allocate", context: {} },
      ],
    },
    pendingDecisions: [
      { promptId: "p_ins", role: "insurgent", kind: "loss.allocate" },
      { promptId: "p_ins", role: "insurgent", kind: "loss.allocate" },
    ],
  });
  const dupBarrierRes = checkStateInvariants(dupBarrierState);
  assert.equal(dupBarrierRes.ok, false);
  if (!dupBarrierRes.ok) {
    assert.equal(
      dupBarrierRes.violations.some((v) => v.code === "DECISION_WINDOW_PENDING_MISMATCH"),
      true,
    );
  }

  // FS1-P2-1: null/non-object pendingDecisions and empty pendingDecisions with active window return violations (never throw)
  const nullPdState = makeState({
    pendingDecisions: [null as unknown as GameState["pendingDecisions"][number]],
  });
  const nullPdRes = checkStateInvariants(nullPdState);
  assert.equal(nullPdRes.ok, false);
  if (!nullPdRes.ok) {
    assert.equal(
      nullPdRes.violations.some((v) => v.code === "DECISION_WINDOW_PENDING_MISMATCH"),
      true,
    );
  }
  const emptyPdState = makeState({ pendingDecisions: [] });
  const emptyPdRes = checkStateInvariants(emptyPdState);
  assert.equal(emptyPdRes.ok, false);
  if (!emptyPdRes.ok) {
    assert.equal(
      emptyPdRes.violations.some((v) => v.code === "DECISION_WINDOW_PENDING_MISMATCH"),
      true,
    );
  }

  // FS1-P2-2: prompt field runtime type validation before recursive processing
  const woundCtx = projectPromptContext("opcombat.allocateWounds", {
    requiredWounds: "1000",
    woundsToAllocate: "5",
    defenderIds: { label: "op_secret" },
    eligibleOperativeIds: ["op_ins_1", { bad: true }],
  });
  assert.equal(woundCtx["requiredWounds"], undefined);
  assert.equal(woundCtx["woundsToAllocate"], undefined);
  assert.equal(woundCtx["defenderIds"], undefined);
  assert.deepEqual(woundCtx["eligibleOperativeIds"], ["op_ins_1"]);

  // FS1-P1-1 & FS1-P2-4: v2 save requires valid 1:1 projectedHistory and rejects unsupported stateHashVersion
  const host = new LocalGameHost(makeState());
  const rawBlob = host.exportSave();
  const parsedSnap = JSON.parse(rawBlob.encoded) as Record<string, unknown>;

  // Unsupported stateHashVersion (99) rejected
  const badVerSnap = { ...parsedSnap, stateHashVersion: 99 };
  assert.throws(
    () => host.importSave(serializeSaveBlob(badVerSnap as unknown as AuthoritativeSaveSnapshot)),
    (err: unknown) =>
      err instanceof ReplayValidationError && err.code === "UNSUPPORTED_STATE_HASH_VERSION",
  );

  // Missing projectedHistory on v2 save rejected
  const { projectedHistory: _omitPh, ...noPhSnap } = parsedSnap;
  assert.throws(
    () => host.importSave(serializeSaveBlob(noPhSnap as unknown as AuthoritativeSaveSnapshot)),
    (err: unknown) => err instanceof ReplayValidationError && err.code === "INVALID_CONTINUATION",
  );

  // Pre-change projectedHistory with outdated/missing projectionVersion rejected
  const oldProjSnap = {
    ...parsedSnap,
    projectedHistory: {
      ...(parsedSnap["projectedHistory"] as Record<string, unknown>),
      projectionVersion: 1,
    },
  };
  assert.throws(
    () => host.importSave(serializeSaveBlob(oldProjSnap as unknown as AuthoritativeSaveSnapshot)),
    (err: unknown) => err instanceof ReplayValidationError && err.code === "INVALID_CONTINUATION",
  );

  // FS1-P2-3: replay driver omitting getReplayHeader() still rejects tampered rulesVersion or setup
  const replay = host.getReplayRecord();
  const driverNoHeader = {
    getStateSnapshot: () => host.getStateSnapshot(),
    getViewRevision: (r: "insurgent" | "hegemony") => host.getViewRevision(r),
    replayRecordedAction: (rec: (typeof replay.actions)[number]) => host.replayRecordedAction(rec),
  };
  const badRulesVer = verifyReplay(
    { ...replay, header: { ...replay.header, rulesVersion: "9.9.9" } },
    driverNoHeader,
  );
  assert.equal(badRulesVer.ok, false);
  if (!badRulesVer.ok) assert.equal(badRulesVer.code, "REPLAY_HEADER_DRIVER_MISMATCH");

  const badSetup = verifyReplay(
    { ...replay, header: { ...replay.header, setup: { tampered: true } } },
    driverNoHeader,
  );
  assert.equal(badSetup.ok, false);
  if (!badSetup.ok) assert.equal(badSetup.code, "REPLAY_HEADER_DRIVER_MISMATCH");
});
