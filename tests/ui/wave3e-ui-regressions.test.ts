import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import type { GameAction, OpaqueSaveBlob, RoleView, SeatClient, SessionStorageClient } from "../../engine/core/client.js";
import { LocalGameHost } from "../../engine/core/host.js";
import { loadCampaignPackFromDir } from "../../engine/loader/node.js";
import { createRulesQuerySet } from "../../engine/rules/queries/index.js";
import { createStarSystemKernel, createStarSystemSession } from "../../engine/rules/star-system.js";
import {
  attachDeclaredItemsToAction,
  buildLiveOddsCard,
  createEmptyComposedDraftState,
  formatLegalActionLabel,
  isPassLikeAction,
  resolveCommitButtonLabel,
  resolveComposedBuilder,
  selectComposedOption,
  encodeTrustedSoloSaveEnvelope,
  isTriggerSuppressedForTurn,
  listEligibleDrawerItemIds,
  resolveItemRespondTriggerKey,
  setTriggerSuppressedForTurn,
} from "../../engine/ui/view-model/live-decision.js";
import {
  createSoloAiDriver,
  createSoloSessionStorageWrapper,
  createTrustedLocalPersistence,
  validateAiContinuationCompatibility,
  type SoloAiAgentLike,
} from "../../engine/ui/view-model/solo-controller.js";

function makeLiveHarness(seed = "rc3-ui-1") {
  const packDir = path.resolve(process.cwd(), "examples", "minimal-sandbox");
  const loaded = loadCampaignPackFromDir(packDir);
  assert.equal(loaded.ok, true);
  if (!loaded.ok) throw new Error("Failed to load sandbox");
  const campaign = loaded.value;
  const scenario = campaign.scenarios.find((s) => s.id === "scn_flashpoint")!;
  const kernel = createStarSystemKernel(campaign, scenario.ruleset);
  const ruleContext = kernel.context;
  const intentKernel = kernel.intents;
  const queries = createRulesQuerySet();
  const state = createStarSystemSession(campaign, "scn_flashpoint", seed).host.getStateSnapshot();
  return { campaign, ruleContext, intentKernel, kernel, queries, state };
}

test("RC3-P1-1: listEligibleDrawerItemIds restricts inline checkboxes to eligible items and validateIntent accepts them", () => {
  const { kernel, state, intentKernel } = makeLiveHarness("rc3-p1-1");
  const b = state.board!;
  const customState = {
    ...state,
    phase: "search",
    board: {
      ...b,
      operatives: {
        ...b.operatives,
        op_ins_01: { ...b.operatives["op_ins_01"]!, environId: "env_01", lane: "mission_stack" as const },
      },
      possessions: {
        ...b.possessions,
        personal_shield: { ...b.possessions["personal_shield"]!, zone: "owned" as const, ownerOperativeId: "op_ins_01" },
        sensor_scanner: { ...b.possessions["sensor_scanner"]!, zone: "owned" as const, ownerOperativeId: "op_ins_01" },
      },
    },
  };
  const host = new LocalGameHost(customState, { kernel });
  const view = host.getRoleView("insurgent");

  // On opcombat.engage, personal_shield (on_character_combat) IS eligible, sensor_scanner is NOT!
  const engagePrompt = {
    promptId: "p_eng",
    role: "insurgent" as const,
    kind: "opcombat.engage" as const,
    context: { environId: "env_01", allowedModes: ["hand_to_hand", "firefight"], attackerIds: ["op_ins_01"] },
  };
  const drawerItems = listEligibleDrawerItemIds(view.observed, view.catalog, engagePrompt, {});
  assert.equal(drawerItems.includes("personal_shield"), true);
  assert.equal(drawerItems.includes("sensor_scanner"), false);

  assert.equal(
    intentKernel.validateIntent(
      view.observed,
      engagePrompt,
      { kind: "opcombat.engage", payload: { mode: "firefight", objective: "kill", declaredItemIds: ["personal_shield"] } },
      view.catalog,
    ).valid,
    true,
  );
  assert.equal(
    intentKernel.validateIntent(
      view.observed,
      engagePrompt,
      { kind: "opcombat.engage", payload: { mode: "firefight", objective: "kill", declaredItemIds: ["sensor_scanner"] } },
      view.catalog,
    ).valid,
    false,
  );
});

test("RC3-P1-2: canonical triggerKey isolates suppression so suppressing trigger A never suppresses trigger B", () => {
  const promptA = {
    promptId: "p1",
    role: "insurgent" as const,
    kind: "item.respond" as const,
    context: { triggerKey: "combat:round_gt_1" },
  };
  const promptB = {
    promptId: "p2",
    role: "insurgent" as const,
    kind: "item.respond" as const,
    context: { triggerKey: "mission:hegemony_I" },
  };

  const keyA = resolveItemRespondTriggerKey(promptA);
  const keyB = resolveItemRespondTriggerKey(promptB);
  assert.equal(keyA, "combat:round_gt_1");
  assert.equal(keyB, "mission:hegemony_I");

  const map = setTriggerSuppressedForTurn({}, keyA, 1, true);
  assert.equal(isTriggerSuppressedForTurn(map, keyA, 1), true);
  assert.equal(isTriggerSuppressedForTurn(map, keyB, 1), false);
});

test("RC3-P2-1 & RC3-P2-2: previewSearchOdds includes military leader leadership and returns unknown when operative searchers are missing; opcombat.posture & missions.assign render exact previews", () => {
  const { kernel, state, queries } = makeLiveHarness("rc3-p2-1");
  const b = state.board!;
  const hegUnit = Object.values(b.units).find((u) => u.role === "hegemony")!;
  const customState = {
    ...state,
    phase: "search",
    activeTurnRole: "insurgent" as const,
    board: {
      ...b,
      units: {
        ...b.units,
        [hegUnit.id]: { ...hegUnit, status: "on_map" as const, environId: "env_01", revealed: true },
      },
      operatives: {
        ...b.operatives,
        op_heg_01: { ...b.operatives["op_heg_01"]!, environId: "env_01", lane: "military_stack" as const, disabledThisPhase: false },
        op_ins_01: { ...b.operatives["op_ins_01"]!, environId: "env_01", lane: "mission_stack" as const, detected: true },
      },
    },
  };
  const host = new LocalGameHost(customState, { kernel });
  const hegView = host.getRoleView("hegemony");

  // Military search with leader includes leadership rating
  const withoutLeader = queries.previewSearchOdds(hegView.observed, hegView.catalog, {
    environId: "env_01",
    searchType: "military",
    searcherIds: [],
    leaderId: null,
  });
  const withLeader = queries.previewSearchOdds(hegView.observed, hegView.catalog, {
    environId: "env_01",
    searchType: "military",
    searcherIds: [],
    leaderId: "op_heg_01",
  });
  assert.equal(withoutLeader.kind, "exact");
  assert.equal(withLeader.kind, "exact");
  if (withoutLeader.kind === "exact" && withLeader.kind === "exact") {
    assert.notEqual(withLeader.value.breakdown.baseLabel, withoutLeader.value.breakdown.baseLabel);
    assert.ok(withLeader.value.breakdown.terms.some((t) => t.label.includes("Leader:")));
  }

  // Operative search with missing searcherIds returns unknown (never fake exact 0%)
  const missingSearchers = queries.previewSearchOdds(hegView.observed, hegView.catalog, {
    environId: "env_01",
    searchType: "operative",
    searcherIds: [],
  });
  assert.equal(missingSearchers.kind, "unknown");

  // RC3-P2-2: opcombat.posture renders real preview when mode/objective/defenderIds are projected
  const insView = host.getRoleView("insurgent");
  const postureCard = buildLiveOddsCard(
    {
      promptId: "p_pos",
      role: "insurgent",
      kind: "opcombat.posture",
      context: {
        environId: "env_01",
        mode: "firefight",
        objective: "kill",
        defenderIds: ["op_ins_01"],
      },
    },
    insView.observed,
    insView.catalog,
    queries,
    { breakOff: "none" },
    { kind: "opcombat.posture", payload: { breakOff: "none" } },
    "Confirm Posture",
    true,
    null,
  );
  assert.notEqual(postureCard.knowledge.tier, "unknown");
});

test("RC3-P2-3 & RC3-P2-4: transactional import validates BOTH outer & embedded continuations; export without aiAgent preserves bridge continuation", async () => {
  const { kernel, state } = makeLiveHarness("rc3-p2-3");
  const host = new LocalGameHost(state, { kernel });
  const storage = host.createSessionStorageClient();

  const existingContinuation = {
    format: "exportState" as const,
    version: 1 as const,
    agentId: "ai_heg_1",
    role: "hegemony" as const,
    policyVersion: "heuristic-v1",
    state: { step: 7 },
  };
  host.setAgentContinuation(existingContinuation);

  const bridge = {
    get: () => host.getAgentContinuation(),
    set: (c: Readonly<Record<string, unknown>> | undefined) => host.setAgentContinuation(c),
  };

  // RC3-P2-4: persistence without aiAgent preserves existing bridge continuation on export!
  const mem = new Map<string, string>();
  const persistence = createTrustedLocalPersistence({
    hostStorage: storage,
    agentContinuationBridge: bridge,
    getDefaultStorage: () => ({
      getItem: (k) => mem.get(k) ?? null,
      setItem: (k, v) => {
        mem.set(k, v);
      },
    }),
  });
  const exported = await persistence.exportOpaqueDownloadPayload();
  assert.equal(exported.ok, true);
  assert.deepEqual(host.getAgentContinuation(), existingContinuation);

  // RC3-P2-3: inconsistent outer + embedded continuations rejected transactionally via persistence import!
  const hostBlobWithEmbedded = host.exportSave();
  const fakeAgent: SoloAiAgentLike = {
    id: "ai_heg_1",
    role: "hegemony",
    policyVersion: "heuristic-v1",
    selectDecision: () => ({ kind: "ops.move", payload: { done: true } }),
    exportState: () => ({ step: 7 }),
    importState: () => {},
  };
  const persistenceWithAgent = createTrustedLocalPersistence({
    hostStorage: storage as SessionStorageClient,
    aiAgent: fakeAgent,
    agentContinuationBridge: bridge,
    getDefaultStorage: () => ({
      getItem: (k) => mem.get(k) ?? null,
      setItem: (k, v) => {
        mem.set(k, v);
      },
    }),
  });
  const mismatchedOuter = {
    format: "exportState" as const,
    version: 1 as const,
    agentId: "ai_heg_1",
    role: "hegemony" as const,
    policyVersion: "heuristic-v1",
    state: { step: 999 },
  };
  const badPayload = encodeTrustedSoloSaveEnvelope(
    hostBlobWithEmbedded as OpaqueSaveBlob,
    mismatchedOuter,
  );
  const importRes = await persistenceWithAgent.importOpaqueDownloadPayload(badPayload);
  assert.equal(importRes.ok, false);
  // Pre-import state preserved
  assert.deepEqual(host.getAgentContinuation(), existingContinuation);
});

test("RC3-P3-1: Solo AI driver carries consecutive STALE_REVISION count across bursts with maxStepsPerBurst=1 and halts cleanly", async () => {
  const { kernel, state, queries } = makeLiveHarness("rc3-p3-1");
  const host = new LocalGameHost(state, { kernel });
  const view = host.getRoleView("hegemony");
  const promptView: RoleView<"hegemony"> = {
    ...view,
    observed: {
      ...view.observed,
      visiblePrompts: [
        { promptId: "p_stale", role: "hegemony", kind: "ops.move", context: {} },
      ],
    },
  };

  const alwaysStaleClient: SeatClient<"hegemony"> = {
    role: "hegemony",
    getView: async () => promptView,
    submit: async () => ({ ok: false, code: "STALE_REVISION", message: "Stale" }),
    undo: async () => ({ ok: false, code: "INVALID_ACTION", message: "No undo" }),
    rewindPhase: async () => ({ ok: false, code: "INVALID_ACTION", message: "No phase rewind" }),
    getUndoStatus: async () => ({
      available: false,
      checkpointRevision: null,
      blockedReason: "no_reversible_checkpoint",
      phaseRewindAvailable: false,
      phaseRewindTargetPhase: null,
      phaseRewindBlockedReason: "no_reversible_checkpoint",
    }),
    getEvents: async () => [],
    subscribe: () => () => {},
  };

  const statuses: string[] = [];
  let timerId = 0;
  const queue: (() => void)[] = [];
  const driver = createSoloAiDriver({
    aiRole: "hegemony",
    aiClient: alwaysStaleClient,
    aiAgent: {
      id: "ai_heg_stale",
      role: "hegemony",
      policyVersion: "test",
      selectDecision: (): GameAction => ({ kind: "ops.move", payload: { done: true } }),
    },
    legalFor: () => ({ mode: "enumerated", actions: [{ kind: "ops.move", payload: { done: true } }] }),
    queries,
    maxStepsPerBurst: 1,
    maxStaleRevisionsPerBurst: 2,
    maxConsecutiveFailures: 2,
    scheduler: {
      schedule: (fn) => {
        queue.push(fn);
        timerId += 1;
        return timerId;
      },
      cancel: () => {},
    },
  });
  driver.onStatusChange((s) => statuses.push(s.state));
  driver.scheduleAiStep();

  // Drain scheduled bursts — MUST reach "failed" within <= 10 ticks (never infinite loop!)
  for (let i = 0; i < 10 && queue.length > 0; i += 1) {
    const fn = queue.shift()!;
    fn();
    await new Promise((r) => setTimeout(r, 0));
  }
  assert.equal(driver.getStatus().state, "failed");
  assert.ok(statuses.includes("failed"));
});

test("FS3 Wave 3F regressions: search.respond item alignment, search/opcombat preview parity, and strict solo_v1 wrapper validation", async () => {
  const { kernel, queries, state: base } = makeLiveHarness("fs3-ui-1");
  const b = base.board!;

  // FS3-P1-1: military_stack operative with ecm_scrambler must NOT be eligible for search.respond in Drawer OR validateIntent
  const state = {
    ...base,
    phase: "search",
    activeTurnRole: "insurgent" as const,
    board: {
      ...b,
      operatives: {
        ...b.operatives,
        op_ins_01: { ...b.operatives["op_ins_01"]!, environId: "env_01", lane: "military_stack" as const },
        op_ins_02: { ...b.operatives["op_ins_02"]!, environId: "env_01", lane: "mission_stack" as const },
        op_heg_01: { ...b.operatives["op_heg_01"]!, environId: "env_01", lane: "military_stack" as const },
      },
      possessions: {
        ...b.possessions,
        ecm_scrambler: {
          ...b.possessions["ecm_scrambler"]!,
          zone: "owned" as const,
          ownerOperativeId: "op_ins_01", // in military_stack (NOT hiding!)
        },
        sensor_scanner: {
          ...b.possessions["sensor_scanner"]!,
          zone: "owned" as const,
          ownerOperativeId: "op_heg_01", // searching leader's item!
        },
      },
    },
  };
  const host = new LocalGameHost(state, { kernel });
  const insObs = host.getObservedState("insurgent");
  const insCatalog = host.getRoleView("insurgent").catalog;
  const respondPrompt = {
    promptId: "p_sr",
    role: "insurgent" as const,
    kind: "search.respond" as const,
    context: { environId: "env_01", searchType: "military" },
  };
  assert.deepEqual(listEligibleDrawerItemIds(insObs, insCatalog, respondPrompt, {}), []);
  assert.equal(
    kernel.intents.validateIntent(
      insObs,
      respondPrompt,
      { kind: "search.respond", payload: { declaredItemIds: ["ecm_scrambler"] } },
      insCatalog,
    ).valid,
    false,
  );

  // FS3-P2-1: previewSearchOdds does NOT add searching leader's sensor_scanner to hiding side
  const hegObs = host.getObservedState("hegemony");
  const hegCatalog = host.getRoleView("hegemony").catalog;
  const prevWithout = queries.previewSearchOdds(hegObs, hegCatalog, {
    environId: "env_01",
    searchType: "military",
    searcherIds: [],
    leaderId: "op_heg_01",
  });
  const prevWithScanner = queries.previewSearchOdds(hegObs, hegCatalog, {
    environId: "env_01",
    searchType: "military",
    searcherIds: [],
    leaderId: "op_heg_01",
    declaredItemIds: ["sensor_scanner"],
  });
  assert.equal(prevWithout.kind, "exact");
  assert.equal(prevWithScanner.kind, "exact");
  if (prevWithout.kind === "exact" && prevWithScanner.kind === "exact") {
    assert.equal(prevWithout.value.breakdown.baseLabel, prevWithScanner.value.breakdown.baseLabel);
  }

  // Pre-review P2: hiding viewer whose hiding operative owns NO items must NOT get bonus from unrelated military_stack ecm_scrambler
  const hidingPrevNone = queries.previewSearchOdds(insObs, insCatalog, {
    environId: "env_01",
    searchType: "military",
    searcherIds: [],
    leaderId: "op_heg_01",
  });
  const hidingPrevUnrelated = queries.previewSearchOdds(insObs, insCatalog, {
    environId: "env_01",
    searchType: "military",
    searcherIds: [],
    leaderId: "op_heg_01",
    declaredItemIds: ["ecm_scrambler"],
  });
  assert.equal(hidingPrevNone.kind, "exact");
  assert.equal(hidingPrevUnrelated.kind, "exact");
  if (hidingPrevNone.kind === "exact" && hidingPrevUnrelated.kind === "exact") {
    assert.equal(
      hidingPrevNone.value.breakdown.baseLabel,
      hidingPrevUnrelated.value.breakdown.baseLabel,
    );
  }

  // FS3-P2-2 & Pre-review P2/P3: previewOperativeCombatRound computes exact squad vs operative differentials and ignores wrong-role/ineligible attackerIds
  const squadPreview = queries.previewOperativeCombatRound(hegObs, hegCatalog, {
    environId: "env_01",
    mode: "firefight",
    objective: "capture",
    activeDefenderIds: ["op_ins_02"],
    source: "squad",
  });
  const opPreview = queries.previewOperativeCombatRound(hegObs, hegCatalog, {
    environId: "env_01",
    mode: "firefight",
    objective: "capture",
    activeDefenderIds: ["op_ins_02"],
    source: "operatives",
    attackerIds: ["op_heg_01"],
  });
  const mixedRolePreview = queries.previewOperativeCombatRound(hegObs, hegCatalog, {
    environId: "env_01",
    mode: "firefight",
    objective: "capture",
    activeDefenderIds: ["op_ins_02"],
    source: "operatives",
    attackerIds: ["op_heg_01", "op_ins_01"], // op_ins_01 is defender's role -> MUST be ignored!
  });
  assert.equal(squadPreview.kind, "exact");
  assert.equal(opPreview.kind, "exact");
  assert.equal(mixedRolePreview.kind, "exact");
  if (
    squadPreview.kind === "exact" &&
    opPreview.kind === "exact" &&
    mixedRolePreview.kind === "exact"
  ) {
    // Mixed-role attackerIds must produce the exact same differential as op_heg_01 alone
    assert.equal(
      mixedRolePreview.value.breakdown.baseLabel,
      opPreview.value.breakdown.baseLabel,
    );
    assert.equal(
      mixedRolePreview.value.breakdown.finalColumnOrTarget,
      opPreview.value.breakdown.finalColumnOrTarget,
    );
    // Squad (military units + leader) vs single operative op_heg_01 must differ in baseLabel
    assert.notEqual(
      squadPreview.value.breakdown.baseLabel,
      opPreview.value.breakdown.baseLabel,
    );
  }
  // Pre-review P2: non-operative encounter sources without profile return unknown (never unrelated operatives)
  const creaturePreview = queries.previewOperativeCombatRound(hegObs, hegCatalog, {
    environId: "env_01",
    mode: "firefight",
    objective: "capture",
    activeDefenderIds: ["op_ins_02"],
    source: "creature",
  });
  assert.deepEqual(creaturePreview, { kind: "unknown", reason: "unrevealed_target_state" });

  // Pre-review P2: explicitly empty attackerIds returns incomplete_draft (never falls back to all attackers)
  const emptyAttackersPreview = queries.previewOperativeCombatRound(hegObs, hegCatalog, {
    environId: "env_01",
    mode: "firefight",
    objective: "capture",
    activeDefenderIds: ["op_ins_02"],
    source: "operatives",
    attackerIds: [],
  });
  assert.deepEqual(emptyAttackersPreview, { kind: "unknown", reason: "incomplete_draft" });

  // Pre-review P2: targeted search with unavailable targetGroupId returns unrevealed_target_state AND offers zero items in drawer/validator
  const unknownTargetSearch = queries.previewSearchOdds(hegObs, hegCatalog, {
    environId: "env_01",
    searchType: "military",
    searcherIds: [],
    leaderId: "op_heg_01",
    targetGroupId: "grp_missing_or_hidden",
  });
  assert.deepEqual(unknownTargetSearch, { kind: "unknown", reason: "unrevealed_target_state" });
  const missingTargetRespondPrompt = {
    promptId: "p_sr_missing",
    role: "insurgent" as const,
    kind: "search.respond" as const,
    context: { environId: "env_01", searchType: "military", targetGroupId: "grp_missing_or_hidden" },
  };
  assert.deepEqual(
    listEligibleDrawerItemIds(insObs, insCatalog, missingTargetRespondPrompt, {}),
    [],
  );
  assert.equal(
    kernel.intents.validateIntent(
      insObs,
      missingTargetRespondPrompt,
      { kind: "search.respond", payload: { declaredItemIds: ["ecm_scrambler"] } },
      insCatalog,
    ).valid,
    false,
  );

  // FS3-P2-3: solo_v1: continuation wrapper without `state` is rejected BEFORE importState is called
  let importStateCalled = false;
  const fakeAgent: SoloAiAgentLike = {
    id: "ai_1",
    role: "hegemony",
    policyVersion: "1.0",
    selectDecision: () => ({ kind: "ops.reorganize", payload: {} }),
    importState: () => {
      importStateCalled = true;
    },
  };
  assert.notEqual(
    validateAiContinuationCompatibility(fakeAgent, {
      format: "exportState",
      agentId: "ai_1",
      policyVersion: "1.0",
    } as never),
    null,
  );
  const soloStorage = createSoloSessionStorageWrapper(
    {
      exportSave: async () => ({ formatVersion: 1, encoded: "{}", checksum: "a".repeat(64) }),
      importSave: async () => {},
    },
    fakeAgent,
  );
  await assert.rejects(
    () =>
      soloStorage.importSave({
        formatVersion: 1,
        encoded: `solo_v1:${JSON.stringify({
          hostBlob: { formatVersion: 1, encoded: "{}", checksum: "a".repeat(64) },
          aiContinuation: { format: "exportState", agentId: "ai_1", policyVersion: "1.0" },
        })}`,
        checksum: "a".repeat(64),
      }),
    /malformed aiContinuation/i,
  );
  assert.equal(importStateCalled, false);
});

test("optional detection decline shows the actual choice and no roll", () => {
  const { kernel, state, queries } = makeLiveHarness();
  const { observed, catalog } = new LocalGameHost(state, { kernel }).getRoleView("hegemony");
  const prompt = { promptId: "detect", role: "hegemony", kind: "base.detect", context: {} } as const;
  for (const payload of [{ attempt: false }, { conduct: false }]) {
    const action: GameAction = { kind: prompt.kind, payload };
    assert.equal(isPassLikeAction(action), true);
    assert.equal(formatLegalActionLabel(action, catalog), "Decline Detection Check");
    const label = resolveCommitButtonLabel(prompt.kind, "Confirm", action);
    assert.equal(label, "Decline Detection");
    const odds = buildLiveOddsCard(prompt, observed, catalog, queries, {}, action, label, true, null);
    assert.equal(odds.outcomeBar.percentage, null);
    assert.match(odds.consequences.join(" "), /departure clears detection/);
    assert.deepEqual(odds.commitAction, { label, enabled: true, disabledReason: null });
  }
  const attempt = { kind: prompt.kind, payload: { attempt: true } };
  assert.equal(resolveCommitButtonLabel(prompt.kind, "Confirm", attempt), "Run Detection Check");
  assert.equal(isPassLikeAction(attempt), false);
});

test("clearing a hiding declaration never submits a previously selected item", () => {
  const { kernel, state, intentKernel } = makeLiveHarness();
  const b = state.board!;
  const host = new LocalGameHost({
    ...state, phase: "search", board: {
      ...b,
      operatives: {
        ...b.operatives,
        op_ins_01: { ...b.operatives["op_ins_01"]!, environId: "env_01", lane: "mission_stack" },
      },
      possessions: {
        ...b.possessions,
        ecm_scrambler: { ...b.possessions["ecm_scrambler"]!, zone: "owned", ownerOperativeId: "op_ins_01" },
      },
    },
  }, { kernel });
  const { observed, catalog } = host.getRoleView("insurgent");
  const prompt = {
    promptId: "hide", role: "insurgent", kind: "search.respond", context: { environId: "env_01" },
  } as const;
  const legal = intentKernel.legalFor(observed, prompt, catalog);
  assert.equal(legal.mode, "composed");
  const state0 = createEmptyComposedDraftState();
  const selected = ["ecm_scrambler"];
  const withItem = resolveComposedBuilder(legal.builder, state0, selected, true);
  assert.deepEqual(withItem.action?.payload["declaredItemIds"], selected);
  const cleared = attachDeclaredItemsToAction(withItem.action!, [], true);
  assert.deepEqual(cleared.payload["declaredItemIds"], []);
  const none = resolveComposedBuilder(legal.builder, {
    ...state0, draft: { declare_hiding_items: "none", declaredItemIds: selected },
  }, selected, true);
  assert.equal(none.canCommit, true);
  assert.deepEqual(none.draft["declaredItemIds"], []);
  const submitted = attachDeclaredItemsToAction(none.action!, selected, true);
  assert.deepEqual(submitted.payload["declaredItemIds"], []);
  assert.equal(intentKernel.validateIntent(observed, prompt, submitted, catalog).valid, true);
});

test("combat checkboxes can clear or replace a posture shortcut's item before commit", () => {
  const { kernel, state, intentKernel } = makeLiveHarness();
  const b = state.board!;
  const host = new LocalGameHost({
    ...state, phase: "search", board: {
      ...b,
      operatives: {
        ...b.operatives,
        op_ins_01: { ...b.operatives["op_ins_01"]!, environId: "env_01", lane: "mission_stack" },
      },
      possessions: {
        ...b.possessions,
        personal_shield: { ...b.possessions["personal_shield"]!, zone: "owned", ownerOperativeId: "op_ins_01" },
        bodyguard_bot: { ...b.possessions["bodyguard_bot"]!, zone: "owned", ownerOperativeId: "op_ins_01" },
      },
    },
  }, { kernel });
  const { observed, catalog } = host.getRoleView("insurgent");
  const prompt = {
    promptId: "posture", role: "insurgent", kind: "opcombat.posture",
    context: { environId: "env_01", defenderIds: ["op_ins_01"] },
  } as const;
  const legal = intentKernel.legalFor(observed, prompt, catalog);
  assert.equal(legal.mode, "composed");
  const { step, options } = legal.builder.describe({});
  const shortcut = options.find((o) => o.id === "stand_with_personal_shield")!;
  const draft = selectComposedOption(
    createEmptyComposedDraftState(), step, shortcut.id, shortcut.label, shortcut.data,
  );
  for (const checked of [[], ["bodyguard_bot"]]) {
    const resolved = resolveComposedBuilder(legal.builder, draft, checked, true);
    assert.deepEqual(resolved.draft["declaredItemIds"], checked);
    assert.deepEqual(resolved.action?.payload["declaredItemIds"], checked);
    const submitted = attachDeclaredItemsToAction(resolved.action!, checked, true);
    assert.deepEqual(submitted.payload["declaredItemIds"], checked);
    assert.equal(intentKernel.validateIntent(observed, prompt, submitted, catalog).valid, true);
  }
});

test("a movement start without orders does not forecast an unrelated planet", () => {
  const { kernel, state, queries } = makeLiveHarness();
  const { observed, catalog } = new LocalGameHost(state, { kernel }).getRoleView("insurgent");
  const prompt = { promptId: "start", role: "insurgent", kind: "ops.begin_movement", context: {} } as const;
  const action = { kind: prompt.kind, payload: {} };
  const label = resolveCommitButtonLabel(prompt.kind, "Commit", action);
  const odds = buildLiveOddsCard(prompt, observed, catalog, queries, {}, action, label, true, null);
  assert.equal(odds.commitAction.label, "Begin movement without changes");
  assert.equal(odds.outcomeBar.percentage, null);
  assert.doesNotMatch(odds.working.title, /Planetary Control/);
  assert.equal(resolveCommitButtonLabel(prompt.kind, "Commit", {
    ...action, payload: { placements: [{ reinforcementId: "unit1", environId: "env_02" }] },
  }), "Commit");
});
