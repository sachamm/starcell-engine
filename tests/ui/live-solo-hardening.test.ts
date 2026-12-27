import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { StarSystemHeuristicAgent } from "../../engine/ai/index.js";
import type { GameAction, Role, SeatClient } from "../../engine/core/client.js";
import type { CampaignPack } from "../../engine/core/campaign.js";
import { loadCampaignPackFromDir } from "../../engine/loader/node.js";
import { createStarSystemSession } from "../../engine/rules/star-system.js";
import {
  createSoloAiDriver,
  createSoloSessionStorageWrapper,
  createTrustedLocalPersistence,
  exportAiContinuationEnvelope,
  restoreAiContinuationEnvelope,
  type SoloAiAgentLike,
  type SoloAiTurnStatus,
  type SoloStorageLike,
} from "../../engine/ui/view-model/solo-controller.js";

const SANDBOX_DIR = path.resolve(process.cwd(), "examples", "minimal-sandbox");

async function waitForCondition(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 3000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for condition after ${timeoutMs}ms`);
}

function createMemoryStorage(): SoloStorageLike & { readonly map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
  };
}

function loadSandboxCampaign(): CampaignPack {
  const loaded = loadCampaignPackFromDir(SANDBOX_DIR);
  assert.equal(loaded.ok, true);
  if (!loaded.ok) {
    throw new Error("Failed to load minimal sandbox campaign");
  }
  return loaded.value;
}

test("R3-P2-4: Solo AI driver retries transient exceptions automatically and recovers; exhausted budget surfaces failed status and recovers via retryAiTurn()", async () => {
  const campaign = loadSandboxCampaign();
  const live = createStarSystemSession(campaign, "scn_spark", "solo-retry-seed-1", {
    sessionMode: "solo",
    humanRole: "insurgent",
  });

  // Hegemony AI acts during setup / Turn 1; first play human setup step so Hegemony AI gets a turn
  const realAgent = new StarSystemHeuristicAgent({
    id: "heuristic_hegemony",
    role: "hegemony",
    seed: "solo-retry-seed-1:ai:hegemony",
  });

  let remainingTransientThrows = 2;
  let permanentFailure = false;
  let committedActions = 0;

  const flakyAgent: SoloAiAgentLike = {
    id: realAgent.id,
    role: realAgent.role,
    policyVersion: realAgent.policyVersion,
    selectDecision(input) {
      if (permanentFailure) {
        throw new Error("Simulated persistent AI failure");
      }
      if (remainingTransientThrows > 0) {
        remainingTransientThrows -= 1;
        throw new Error("Simulated transient AI exception");
      }
      return realAgent.selectDecision(input);
    },
    snapshotMemory: () => realAgent.snapshotMemory(),
    restoreMemory: (s) => realAgent.restoreMemory(s as ReturnType<typeof realAgent.snapshotMemory>),
  };

  const statuses: SoloAiTurnStatus[] = [];
  const driver = createSoloAiDriver({
    aiRole: "hegemony",
    aiClient: live.hegemonyClient,
    aiAgent: flakyAgent,
    legalFor: (v, p, c) => live.kernel.intents.legalFor(v, p, c),
    queries: live.queries,
    scheduler: {
      schedule: (cb, ms) => setTimeout(cb, ms),
      cancel: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    },
    baseStepDelayMs: 5,
    onActionCommitted: () => {
      committedActions += 1;
    },
  });
  driver.onStatusChange((s) => statuses.push(s));

  try {
    driver.scheduleAiStep();

    // Advance human prompts until Hegemony AI gets its first prompt and recovers from 2 transient throws
    for (let i = 0; i < 6 && committedActions === 0; i += 1) {
      const hv = await live.insurgentClient.getView();
      const hp = hv.observed.visiblePrompts?.find((p) => p.role === "insurgent");
      if (hp !== undefined) {
        const legal = live.kernel.intents.legalFor(hv.observed, hp, hv.catalog);
        const humanAgent = new StarSystemHeuristicAgent({
          id: "human_helper",
          role: "insurgent",
          seed: "human-helper-1",
        });
        const act = humanAgent.selectDecision({
          observed: hv.observed,
          prompt: hp,
          legal,
          catalog: hv.catalog,
          queries: live.queries,
        });
        await live.insurgentClient.submit({
          expectedView: hv.view,
          promptId: hp.promptId,
          action: act,
        });
      }
      await new Promise((resolve) => setTimeout(resolve, 40));
    }

    await waitForCondition(() => remainingTransientThrows === 0 && committedActions > 0, 2000);
    assert.equal(driver.getStatus().state, "idle");
    assert.equal(remainingTransientThrows, 0);
    assert.ok(committedActions > 0);

    // Now simulate persistent failure -> retry budget exhausts -> status becomes "failed"
    permanentFailure = true;
    const beforeFailureCommits = committedActions;
    for (let i = 0; i < 12 && driver.getStatus().state !== "failed"; i += 1) {
      const hv = await live.insurgentClient.getView();
      const hp = hv.observed.visiblePrompts?.find((p) => p.role === "insurgent");
      if (hp !== undefined) {
        const legal = live.kernel.intents.legalFor(hv.observed, hp, hv.catalog);
        const humanAgent = new StarSystemHeuristicAgent({
          id: "human_helper",
          role: "insurgent",
          seed: `human-helper-${i + 2}`,
        });
        const act = humanAgent.selectDecision({
          observed: hv.observed,
          prompt: hp,
          legal,
          catalog: hv.catalog,
          queries: live.queries,
        });
        await live.insurgentClient.submit({
          expectedView: hv.view,
          promptId: hp.promptId,
          action: act,
        });
      }
      await new Promise((resolve) => setTimeout(resolve, 40));
    }

    await waitForCondition(() => driver.getStatus().state === "failed", 2000);
    assert.equal(driver.getStatus().state, "failed");
    assert.ok(driver.getStatus().failures >= 3);
    assert.ok(statuses.some((s) => s.state === "failed"));

    // Explicit Retry AI Turn resets retry budget and resumes cleanly once error clears
    permanentFailure = false;
    driver.retryAiTurn();
    await waitForCondition(
      () => driver.getStatus().state === "idle" && committedActions > beforeFailureCommits,
      2000,
    );
    assert.equal(driver.getStatus().state, "idle");
    assert.ok(committedActions > beforeFailureCommits);
  } finally {
    driver.dispose();
  }
});

test("R3-P2-5: Solo save/load preserves AI continuation envelope (including duck-typed exportState/importState) for bit-deterministic continuation", async () => {
  // 1. Duck-typed exportState/importState compatibility check (Thread 2 readiness)
  let importedPayload: unknown = null;
  const duckAgent: SoloAiAgentLike = {
    id: "duck_agent",
    role: "hegemony",
    policyVersion: "v2",
    selectDecision: () => ({ kind: "base.fire", payload: { fire: false } }),
    exportState: () => ({ rngStep: 42, memoryHash: "m1" }),
    importState: (state) => {
      importedPayload = state;
    },
  };
  const duckEnv = exportAiContinuationEnvelope(duckAgent);
  assert.equal(duckEnv?.format, "exportState");
  assert.equal(duckEnv?.agentId, "duck_agent");
  assert.equal(duckEnv?.policyVersion, "v2");
  restoreAiContinuationEnvelope(duckAgent, duckEnv);
  assert.deepEqual(importedPayload, { rngStep: 42, memoryHash: "m1" });

  // 2. End-to-end bit-deterministic continuation across save/load on real StarSystemSession
  const campaign = loadSandboxCampaign();
  const seed = "solo-determinism-seed-42";
  const storage = createMemoryStorage();
  const slotKey = "starcell_save_v1:live:scn_spark:insurgent";

  // Helper to run deterministic human actions against an AI-driven live session
  const runHumanScript = async (
    live: ReturnType<typeof createStarSystemSession>,
    humanRole: Role,
    aiRole: Role,
    aiAgent: StarSystemHeuristicAgent,
    steps: number,
  ): Promise<readonly GameAction[]> => {
    const humanClient: SeatClient<Role> =
      humanRole === "insurgent" ? live.insurgentClient : live.hegemonyClient;
    const aiClient: SeatClient<Role> =
      aiRole === "insurgent" ? live.insurgentClient : live.hegemonyClient;
    const humanScriptAgent = new StarSystemHeuristicAgent({
      id: "deterministic_human",
      role: humanRole,
      seed: "deterministic-human-script",
    });
    const aiActions: GameAction[] = [];

    for (let step = 0; step < steps; step += 1) {
      const hv = await humanClient.getView();
      if (hv.observed.phase === "game_over") break;
      const hp = hv.observed.visiblePrompts?.find((p) => p.role === humanRole);
      if (hp !== undefined) {
        const legal = live.kernel.intents.legalFor(hv.observed, hp, hv.catalog);
        const action = humanScriptAgent.selectDecision({
          observed: hv.observed,
          prompt: hp,
          legal,
          catalog: hv.catalog,
          queries: live.queries,
        });
        const res = await humanClient.submit({
          expectedView: hv.view,
          promptId: hp.promptId,
          action,
        });
        assert.equal(res.ok, true);
        continue;
      }

      const av = await aiClient.getView();
      if (av.observed.phase === "game_over") break;
      const ap = av.observed.visiblePrompts?.find((p) => p.role === aiRole);
      if (ap !== undefined) {
        const legal = live.kernel.intents.legalFor(av.observed, ap, av.catalog);
        const action = aiAgent.selectDecision({
          observed: av.observed,
          prompt: ap,
          legal,
          catalog: av.catalog,
          queries: live.queries,
        });
        const res = await aiClient.submit({
          expectedView: av.view,
          promptId: ap.promptId,
          action,
        });
        assert.equal(res.ok, true);
        aiActions.push(action);
      }
    }
    return aiActions;
  };

  // Session A: run 8 steps, save snapshot + AI continuation, then run 14 more steps
  const liveA = createStarSystemSession(campaign, "scn_spark", seed, {
    sessionMode: "solo",
    humanRole: "insurgent",
  });
  const aiA = new StarSystemHeuristicAgent({
    id: "heuristic_hegemony",
    role: "hegemony",
    seed: `${seed}:ai:hegemony`,
  });
  const persistA = createTrustedLocalPersistence({
    hostStorage: liveA.storageClient,
    aiAgent: aiA,
    getDefaultStorage: () => storage,
  });

  await runHumanScript(liveA, "insurgent", "hegemony", aiA, 8);
  const saveRes = await persistA.saveToLocalSlot(slotKey);
  assert.equal(saveRes.ok, true);

  const aiActionsAfterSaveA = await runHumanScript(liveA, "insurgent", "hegemony", aiA, 14);
  assert.ok(aiActionsAfterSaveA.length > 0, "Expected subsequent AI actions after save");

  // Session B: fresh session + fresh AI agent -> load from saved slot -> run identical 14 steps
  const liveB = createStarSystemSession(campaign, "scn_spark", seed, {
    sessionMode: "solo",
    humanRole: "insurgent",
  });
  const aiB = new StarSystemHeuristicAgent({
    id: "heuristic_hegemony",
    role: "hegemony",
    seed: "different-unused-seed-overwritten-by-load",
  });
  const persistB = createTrustedLocalPersistence({
    hostStorage: liveB.storageClient,
    aiAgent: aiB,
    getDefaultStorage: () => storage,
  });

  const loadRes = await persistB.loadFromLocalSlot(slotKey);
  assert.equal(loadRes.ok, true);

  const aiActionsAfterLoadB = await runHumanScript(liveB, "insurgent", "hegemony", aiB, 14);
  assert.deepEqual(aiActionsAfterLoadB, aiActionsAfterSaveA);
});

test("R3-P2-6: storage QuotaExceededError and read errors fail cleanly with export recovery and never report save success", async () => {
  const campaign = loadSandboxCampaign();
  const live = createStarSystemSession(campaign, "scn_spark", "quota-seed-1", {
    sessionMode: "solo",
    humanRole: "insurgent",
  });

  const quotaStorage: SoloStorageLike = {
    getItem: () => {
      throw new Error("SecurityError: storage blocked");
    },
    setItem: () => {
      const err = new Error("The quota has been exceeded.");
      err.name = "QuotaExceededError";
      throw err;
    },
  };

  const persistence = createTrustedLocalPersistence({
    hostStorage: live.storageClient,
    getDefaultStorage: () => quotaStorage,
  });

  const saveRes = await persistence.saveToLocalSlot("slot_quota");
  assert.equal(saveRes.ok, false);
  if (!saveRes.ok) {
    assert.equal(saveRes.code, "QUOTA_EXCEEDED");
    assert.equal(saveRes.offerExport, true);
    assert.match(saveRes.message, /quota exceeded/i);
    assert.match(saveRes.message, /Export Save/i);
  }

  // Export download payload still succeeds as fallback recovery
  const exported = await persistence.exportOpaqueDownloadPayload();
  assert.equal(exported.ok, true);
  if (exported.ok) {
    assert.ok(exported.payload.startsWith("scv2:"));
  }

  // Read error is caught cleanly without throwing
  const loadRes = await persistence.loadFromLocalSlot("slot_quota");
  assert.equal(loadRes.ok, false);
  if (!loadRes.ok) {
    assert.equal(loadRes.code, "STORAGE_UNAVAILABLE");
  }

  // Fresh session can restore from the exported payload (complete quota -> export -> import flow)
  const freshLive = createStarSystemSession(campaign, "scn_spark", "quota-seed-different", {
    sessionMode: "solo",
    humanRole: "insurgent",
  });
  const freshPersistence = createTrustedLocalPersistence({
    hostStorage: freshLive.storageClient,
    getDefaultStorage: () => null,
  });
  assert.equal(exported.ok, true);
  if (exported.ok) {
    const importRes = await freshPersistence.importOpaqueDownloadPayload(exported.payload);
    assert.equal(importRes.ok, true);
  }
});

test("Pre-review P2-1 & P3-4: failed import rolls back host & AI state cleanly and never leaks raw exception diagnostics", async () => {
  const campaign = loadSandboxCampaign();
  const live = createStarSystemSession(campaign, "scn_spark", "rollback-seed-1", {
    sessionMode: "solo",
    humanRole: "insurgent",
  });
  const aiAgent = new StarSystemHeuristicAgent({
    id: "heuristic_hegemony",
    role: "hegemony",
    seed: "rollback-seed-1:ai:hegemony",
  });

  // Advance one setup step on whichever role acts first so running match has revision > 1
  const hegV0 = await live.hegemonyClient.getView();
  const insV0 = await live.insurgentClient.getView();
  const activeClient: SeatClient<Role> =
    (hegV0.observed.visiblePrompts?.length ?? 0) > 0 ? live.hegemonyClient : live.insurgentClient;
  const v0 = (hegV0.observed.visiblePrompts?.length ?? 0) > 0 ? hegV0 : insV0;
  const p0 = v0.observed.visiblePrompts![0]!;
  const legal0 = live.kernel.intents.legalFor(v0.observed, p0, v0.catalog);
  const firstAction = new StarSystemHeuristicAgent({
    id: "setup_step",
    role: p0.role,
    seed: "setup-step-1",
  }).selectDecision({
    observed: v0.observed,
    prompt: p0,
    legal: legal0,
    catalog: v0.catalog,
    queries: live.queries,
  });
  const sub = await activeClient.submit({
    expectedView: v0.view,
    promptId: p0.promptId,
    action: firstAction,
  });
  assert.equal(sub.ok, true);
  const viewBeforeFailedImport = await activeClient.getView();

  // Stateful AI mock: mutates internal state and throws on the incoming snapshot,
  // then succeeds when rolled back to the previous snapshot.
  let currentAiTag = "original_ai_state";
  let restoreCalls = 0;
  const failingRestoreAgent: SoloAiAgentLike = {
    id: aiAgent.id,
    role: aiAgent.role,
    policyVersion: aiAgent.policyVersion,
    selectDecision: (i) => aiAgent.selectDecision(i),
    exportState: () => ({ tag: currentAiTag }),
    importState: (state) => {
      restoreCalls += 1;
      const incoming = state as { readonly tag?: string };
      if (incoming.tag !== "original_ai_state") {
        currentAiTag = "corrupted_mid_import";
        throw new Error("INTERNAL_CANARY_SECRET_DIAGNOSTIC");
      }
      currentAiTag = incoming.tag;
    },
  };

  // Export a valid snapshot from an earlier state (different revision & AI tag)
  const otherLive = createStarSystemSession(campaign, "scn_spark", "rollback-seed-other", {
    sessionMode: "solo",
    humanRole: "insurgent",
  });
  const otherAi: SoloAiAgentLike = {
    id: aiAgent.id,
    role: aiAgent.role,
    policyVersion: aiAgent.policyVersion,
    selectDecision: (i) => aiAgent.selectDecision(i),
    exportState: () => ({ tag: "incoming_failing_state" }),
  };
  const otherPersist = createTrustedLocalPersistence({
    hostStorage: otherLive.storageClient,
    aiAgent: otherAi,
    getDefaultStorage: () => null,
  });
  const exportedOther = await otherPersist.exportOpaqueDownloadPayload();
  assert.equal(exportedOther.ok, true);

  const runningPersist = createTrustedLocalPersistence({
    hostStorage: live.storageClient,
    aiAgent: failingRestoreAgent,
    getDefaultStorage: () => null,
  });

  if (exportedOther.ok) {
    const failedImport = await runningPersist.importOpaqueDownloadPayload(exportedOther.payload);
    assert.equal(failedImport.ok, false);
    if (!failedImport.ok) {
      assert.equal(failedImport.code, "IMPORT_FAILED");
      assert.equal(failedImport.message.includes("INTERNAL_CANARY_SECRET_DIAGNOSTIC"), false);
    }
  }

  // Verify BOTH host and AI state were rolled back to pre-import values
  const viewAfterFailedImport = await activeClient.getView();
  assert.equal(viewAfterFailedImport.view.revision, viewBeforeFailedImport.view.revision);
  assert.equal(viewAfterFailedImport.observed.turn, viewBeforeFailedImport.observed.turn);
  assert.equal(currentAiTag, "original_ai_state");
  assert.equal(restoreCalls, 2);

  // Also verify that if backup export fails before import, hostStorage.importSave is NEVER called
  let importSaveCalled = false;
  const unexportableHostStorage = {
    exportSave: async () => {
      throw new Error("Backup export failed");
    },
    importSave: async () => {
      importSaveCalled = true;
    },
  };
  const abortingPersist = createTrustedLocalPersistence({
    hostStorage: unexportableHostStorage,
    aiAgent: failingRestoreAgent,
    getDefaultStorage: () => null,
  });
  if (exportedOther.ok) {
    const aborted = await abortingPersist.importOpaqueDownloadPayload(exportedOther.payload);
    assert.equal(aborted.ok, false);
    assert.equal(importSaveCalled, false);
  }
});

test("Wave 3D Glue: LocalGameHost.getAgentContinuation/setAgentContinuation pairs with StarSystemHeuristicAgent.exportState/importState for deterministic continuation", async () => {
  const loaded = loadCampaignPackFromDir(SANDBOX_DIR);
  assert.equal(loaded.ok, true);
  if (!loaded.ok) return;
  const campaign = loaded.value;
  const seed = "wave3d-host-agent-cont";
  const liveA = createStarSystemSession(campaign, "scn_spark", seed, {
    sessionMode: "solo",
    humanRole: "insurgent",
  });
  const aiA = new StarSystemHeuristicAgent({
    id: "heuristic_hegemony",
    role: "hegemony",
    seed: `${seed}:ai:hegemony`,
  });

  // Step Hegemony AI once so its RNG & belief tracker advance
  const hegView = await liveA.hegemonyClient.getView();
  const hegPrompt = hegView.observed.visiblePrompts?.[0];
  assert.ok(hegPrompt !== undefined);
  const hegLegal = liveA.kernel.intents.legalFor(hegView.observed, hegPrompt, hegView.catalog);
  const hegAction = aiA.selectDecision({
    observed: hegView.observed,
    prompt: hegPrompt,
    legal: hegLegal,
    catalog: hegView.catalog,
    queries: liveA.queries,
  });
  const r1 = await liveA.hegemonyClient.submit({
    expectedView: hegView.view,
    promptId: hegPrompt.promptId,
    action: hegAction,
  });
  assert.equal(r1.ok, true);

  const bridgeA = {
    get: () => liveA.host.getAgentContinuation(),
    set: (c: Readonly<Record<string, unknown>> | undefined) => liveA.host.setAgentContinuation(c),
  };
  const storageA = createSoloSessionStorageWrapper(liveA.storageClient, aiA, undefined, bridgeA);
  await storageA.exportSave();

  // Host itself now stores the exported StarSystemHeuristicAgent continuation inside its OpaqueSaveBlob
  const hostCont = liveA.host.getAgentContinuation();
  assert.ok(hostCont !== undefined);
  assert.equal(hostCont["format"], "exportState");
  assert.equal(hostCont["agentId"], "heuristic_hegemony");

  // Export raw host OpaqueSaveBlob and restore into a brand-new session via solo wrapper + bridge
  const rawHostBlob = await liveA.storageClient.exportSave();
  const liveB = createStarSystemSession(campaign, "scn_spark", seed, {
    sessionMode: "solo",
    humanRole: "insurgent",
  });
  const aiB = new StarSystemHeuristicAgent({
    id: "heuristic_hegemony",
    role: "hegemony",
    seed: "different-initial-seed-must-be-overwritten",
  });
  const bridgeB = {
    get: () => liveB.host.getAgentContinuation(),
    set: (c: Readonly<Record<string, unknown>> | undefined) => liveB.host.setAgentContinuation(c),
  };
  const storageB = createSoloSessionStorageWrapper(liveB.storageClient, aiB, undefined, bridgeB);
  await storageB.importSave(rawHostBlob);

  // Verify bit-identical host state hash AND AI exported continuation state!
  assert.equal(liveB.host.getStateHash(), liveA.host.getStateHash());
  assert.deepEqual(aiB.exportState(), aiA.exportState());
  assert.deepEqual(liveB.host.getAgentContinuation(), liveA.host.getAgentContinuation());

  // 1. Incompatible embedded continuation in raw host save must reject and preserve prior host, bridge, and AI state
  const liveIncompatible = createStarSystemSession(campaign, "scn_spark", "incompatible-cont-seed", {
    sessionMode: "solo",
    humanRole: "insurgent",
  });
  liveIncompatible.host.setAgentContinuation({
    format: "exportState",
    agentId: "wrong_agent_id",
    policyVersion: "v1",
    state: { broken: true },
  });
  const incompatibleBlob = await liveIncompatible.storageClient.exportSave();
  const hashBeforeReject = liveB.host.getStateHash();
  const aiStateBeforeReject = aiB.exportState();
  const bridgeBeforeReject = liveB.host.getAgentContinuation();
  await assert.rejects(() => storageB.importSave(incompatibleBlob));
  assert.equal(liveB.host.getStateHash(), hashBeforeReject);
  assert.deepEqual(aiB.exportState(), aiStateBeforeReject);
  assert.deepEqual(liveB.host.getAgentContinuation(), bridgeBeforeReject);

  // 2. Malformed embedded continuation in raw host save must reject transactionally (never silently ignored)
  const liveMalformed = createStarSystemSession(campaign, "scn_spark", "malformed-cont-seed", {
    sessionMode: "solo",
    humanRole: "insurgent",
  });
  liveMalformed.host.setAgentContinuation({ corrupted: 123 });
  const malformedBlob = await liveMalformed.storageClient.exportSave();
  await assert.rejects(() => storageB.importSave(malformedBlob));
  assert.equal(liveB.host.getStateHash(), hashBeforeReject);
  assert.deepEqual(aiB.exportState(), aiStateBeforeReject);
  assert.deepEqual(liveB.host.getAgentContinuation(), bridgeBeforeReject);

  // 3. Raw host import with embedded continuation must reject and roll back host if AI cannot export rollback backup
  const liveNoBackup = createStarSystemSession(campaign, "scn_spark", "no-backup-seed", {
    sessionMode: "solo",
    humanRole: "insurgent",
  });
  const initialNoBackupHash = liveNoBackup.host.getStateHash();
  let mutatedBeforeThrow = false;
  const nonExportableAgent: SoloAiAgentLike = {
    id: "heuristic_hegemony",
    role: "hegemony",
    selectDecision: (i) => aiA.selectDecision(i),
    importState: () => {
      mutatedBeforeThrow = true;
      throw new Error("should not be reached without backup");
    },
  };
  const storageNoBackup = createSoloSessionStorageWrapper(
    liveNoBackup.storageClient,
    nonExportableAgent,
    undefined,
    {
      get: () => liveNoBackup.host.getAgentContinuation(),
      set: (c) => liveNoBackup.host.setAgentContinuation(c),
    },
  );
  await assert.rejects(() => storageNoBackup.importSave(rawHostBlob));
  assert.equal(mutatedBeforeThrow, false);
  assert.equal(liveNoBackup.host.getStateHash(), initialNoBackupHash);
  assert.equal(liveNoBackup.host.getAgentContinuation(), undefined);

  // 4. Host-only persistence with agentContinuationBridge (and no aiAgent) rolls back host & bridge on malformed embedded continuation
  const liveHostOnly = createStarSystemSession(campaign, "scn_spark", "host-only-bridge-seed", {
    sessionMode: "solo",
    humanRole: "insurgent",
  });
  const initialHostOnlyHash = liveHostOnly.host.getStateHash();
  const initialHostOnlyCont = { format: "exportState", agentId: "heuristic_hegemony", policyVersion: "v1", state: { ok: 1 } };
  liveHostOnly.host.setAgentContinuation(initialHostOnlyCont);
  const hostOnlyPersist = createTrustedLocalPersistence({
    hostStorage: liveHostOnly.storageClient,
    agentContinuationBridge: {
      get: () => liveHostOnly.host.getAgentContinuation(),
      set: (c) => liveHostOnly.host.setAgentContinuation(c),
    },
    getDefaultStorage: () => null,
  });
  const malformedPayload = await createTrustedLocalPersistence({
    hostStorage: liveMalformed.storageClient,
    getDefaultStorage: () => null,
  }).exportOpaqueDownloadPayload();
  assert.equal(malformedPayload.ok, true);
  if (malformedPayload.ok) {
    const hostOnlyRes = await hostOnlyPersist.importOpaqueDownloadPayload(malformedPayload.payload);
    assert.equal(hostOnlyRes.ok, false);
    assert.equal(liveHostOnly.host.getStateHash(), initialHostOnlyHash);
    assert.deepEqual(liveHostOnly.host.getAgentContinuation(), initialHostOnlyCont);
  }
});
