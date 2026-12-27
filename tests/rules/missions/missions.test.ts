import assert from "node:assert/strict";
import test from "node:test";
import type { BonusDrawBatchFrame, MissionCardFrame, MissionCleanupFrame } from "../../../engine/core/frames.js";
import { composeRulesKernel } from "../../../engine/rules/compose.js";
import { createIntentKernel } from "../../../engine/rules/legal/index.js";
import {
  buildMissionProfile,
  handleBonusDrawBatchFrame,
  handleMissionCardFrame,
  handleMissionCleanupFrame,
  reserveBonusDrawBatch,
  resolveCampSweep,
  ws3bDomainModule,
} from "../../../engine/rules/missions/index.js";
import { createMockDomainModuleA } from "../../fixtures/mock-kernels/index.js";
import { createTestGameState, createTestRuleContext, createTestServices } from "../effects/test-helpers.js";

test("ws3bDomainModule composes cleanly with WS-3A mock into an exhaustive RulesKernel", () => {
  const ctx = createTestRuleContext();
  const kernel = composeRulesKernel([createMockDomainModuleA(), ws3bDomainModule], ctx, createIntentKernel());
  assert.equal(typeof kernel.handlers.search, "function");
  assert.equal(typeof kernel.handlers.operative_combat, "function");
  assert.equal(typeof kernel.handlers.mission_environ, "function");
  assert.equal(typeof kernel.handlers.mission_card, "function");
  assert.equal(typeof kernel.handlers.mission_group_resolution, "function");
  assert.equal(typeof kernel.handlers.bonus_draw_batch, "function");
  assert.equal(typeof kernel.handlers.mission_cleanup, "function");
});

test("Camp sweep removes insurgent_camp at >= size + 3 and camps have 0 bonus draws", () => {
  const ctx = createTestRuleContext();
  const base = createTestGameState();
  const campState = createTestGameState({
    environs: {
      ...base.board!.environs,
      env_urban: { ...base.board!.environs["env_urban"]!, hasInsurgentCamp: true, campUsableTurn: 1 },
    },
    units: {
      ...base.board!.units,
      u_h3: { id: "u_h3", templateId: "u_heg_line", role: "hegemony", environId: "env_urban", status: "on_map", originEnvironId: "env_urban", movedThisSegment: false, reactedThisSegment: false, revealed: false },
      u_h4: { id: "u_h4", templateId: "u_heg_line", role: "hegemony", environId: "env_urban", status: "on_map", originEnvironId: "env_urban", movedThisSegment: false, reactedThisSegment: false, revealed: false },
    },
  });

  // Camp bonus draws are ALWAYS 0
  const campProf = buildMissionProfile(
    campState,
    { environId: "env_urban", missionCode: "D", role: "insurgent", isCamp: true },
    ctx,
  );
  assert.equal(campProf.bonusDraws, 0);

  // env_urban size is 3 -> threshold is 3 + 3 = 6; revealing 2 line units (3 + 3 = 6) removes camp!
  const swept = resolveCampSweep(campState, "env_urban", ["u_h3", "u_h4"], ctx);
  assert.equal(swept.revealedStrength, 6);
  assert.equal(swept.campRemoved, true);
  assert.equal(swept.state.board!.environs["env_urban"]!.hasInsurgentCamp, false);
});

test("RUL-13 ignores R when loyalty is not unrest, and C2/C3 start_rebellion pushes RebellionSpawnFrame", () => {
  const ctx = createTestRuleContext();
  const services = createTestServices(ctx);
  const base = createTestGameState();

  const groupR = {
    id: "grp_r",
    role: "insurgent" as const,
    environId: "env_urban",
    missionCode: "R" as const,
    memberIds: ["op_ins_1"],
    isCamp: false,
    targetOperativeId: null,
    declaredPossessionIds: [],
    accumulatedLetters: 0,
    banked: false,
    aborted: false,
    searchedThisPhase: false,
    completed: false,
  };

  // Loyalty is +1 (NOT unrest) -> R on card_01 MUST be ignored (RUL-13)
  const nonUnrestState = createTestGameState({
    missionGroups: { grp_r: groupR },
  });
  const cardFrame: MissionCardFrame = {
    kind: "mission_card",
    frameId: "mc_1",
    environId: "env_urban",
    cardId: "card_01",
    eventCursor: 1,
    letterCursor: 0,
    processedTargetIds: [],
    pendingMultiGroupCompletionIds: [],
  };
  const ignoredStep = handleMissionCardFrame(nonUnrestState, cardFrame, services, { kind: "enter" });
  assert.equal(ignoredStep.step.kind, "continue");
  assert.equal(ignoredStep.state.board!.planets["planet_01"]!.controlState, "hegemony_controlled");

  // Loyalty is -2 (unrest) -> R on card_01 completes and pushes RebellionSpawnFrame!
  const unrestState = createTestGameState({
    planets: {
      planet_01: { ...base.board!.planets["planet_01"]!, loyalty: -2 },
    },
    missionGroups: { grp_r: groupR },
  });
  const spawnStep = handleMissionCardFrame(unrestState, cardFrame, services, { kind: "enter" });
  assert.equal(spawnStep.step.kind, "push");
  assert.equal(spawnStep.step.child.kind, "rebellion_spawn");
  assert.equal(spawnStep.step.parent.kind === "mission_card" && spawnStep.step.parent.letterCursor, 1);

  // C3 BonusDrawBatchFrame also pushes RebellionSpawnFrame when R completes in C3!
  const batchFrame: BonusDrawBatchFrame = {
    kind: "bonus_draw_batch",
    frameId: "bdb_1",
    environId: "env_urban",
    groupId: "grp_r",
    reservedCardIds: ["card_01"],
    resolvedLetters: 0,
    failureEffectStatus: "pending",
  };
  const c3Step = handleBonusDrawBatchFrame(unrestState, batchFrame, services, { kind: "enter" });
  assert.equal(c3Step.step.kind, "push");
  assert.equal(c3Step.step.child.kind, "rebellion_spawn");
});

test("RUL-03 deck reshuffle across C3 batches and MissionCleanupFrame conserves 100% of cards", () => {
  const ctx = createTestRuleContext();
  const services = createTestServices(ctx);
  const state = createTestGameState();
  const depletedState = {
    ...state,
    actionDeck: {
      drawPile: ["card_01"],
      discardPile: ["card_02"],
      resolving: [],
      reservedBonusBatches: {},
    },
  };

  // Requesting 5 bonus draws from a 2-card deck reshuffles discardPile and caps at 2 (RUL-03)
  const reserved = reserveBonusDrawBatch(depletedState, "batch_1", 5);
  assert.equal(reserved.reservedCardIds.length, 2);

  // MissionCleanupFrame restores all cards into drawPile cleanly
  const cleanupFrame: MissionCleanupFrame = {
    kind: "mission_cleanup",
    frameId: "clean_1",
    environId: "env_urban",
    deferredCompletionGroupIds: [],
    outstandingFailureRollGroupIds: [],
    cardsRestored: false,
    finalReshuffleDone: false,
  };
  const cleaned = handleMissionCleanupFrame(reserved.state, cleanupFrame, services, { kind: "enter" });
  assert.equal(cleaned.step.kind, "complete");
  assert.equal(cleaned.state.actionDeck!.drawPile.length, 2);
  assert.equal(cleaned.state.actionDeck!.discardPile.length, 0);
  assert.equal(Object.keys(cleaned.state.actionDeck!.reservedBonusBatches).length, 0);
});

test("Public-predicate item.respond opens on tagged abort_diplomacy event and honors explicit opt-out", () => {
  const ctx = createTestRuleContext();
  const services = createTestServices(ctx);
  const state = createTestGameState({
    missionGroups: {
      grp_d: {
        id: "grp_d",
        role: "insurgent",
        environId: "env_urban",
        missionCode: "D",
        memberIds: ["op_ins_1"],
        isCamp: false,
        targetOperativeId: null,
        declaredPossessionIds: [],
        accumulatedLetters: 0,
        banked: false,
        aborted: false,
        searchedThisPhase: false,
        completed: false,
      },
    },
  });

  const cardFrame: MissionCardFrame = {
    kind: "mission_card",
    frameId: "mc_evt",
    environId: "env_urban",
    cardId: "card_02",
    eventCursor: 0,
    letterCursor: 0,
    processedTargetIds: [],
    pendingMultiGroupCompletionIds: [],
  };

  // Opens item.respond without inspecting whether Insurgent owns diplomatic_droid
  const respStep = handleMissionCardFrame(state, cardFrame, services, { kind: "enter" });
  assert.equal(respStep.step.kind, "await");
  assert.equal(respStep.step.decision.mode, "single");
  assert.equal(respStep.step.decision.prompt.kind, "item.respond");

  // Submitting opt-out records explicit trigger key
  const optedOut = handleMissionCardFrame(respStep.state, cardFrame, services, {
    kind: "action",
    role: "insurgent",
    action: { kind: "item.respond", payload: { negate: false, optOutTriggerKey: "event:abort_diplomacy" } },
  });
  assert.equal(
    optedOut.state.board!.itemRespondOptOutsByRole["insurgent"]!.includes("event:abort_diplomacy"),
    true,
  );
});

test("MissionCleanupFrame marks failed mission groups without onFailureEffects as completed so phase driver advances", () => {
  const ctx = createTestRuleContext();
  const services = createTestServices(ctx);
  const state = createTestGameState({
    missionGroups: {
      grp_failed_r: {
        id: "grp_failed_r",
        role: "insurgent",
        environId: "env_urban",
        missionCode: "R",
        memberIds: ["op_ins_1"],
        isCamp: false,
        targetOperativeId: null,
        declaredPossessionIds: [],
        accumulatedLetters: 0,
        banked: false,
        aborted: false,
        searchedThisPhase: false,
        completed: false,
      },
    },
  });

  const cleanupFrame: MissionCleanupFrame = {
    kind: "mission_cleanup",
    frameId: "clean_failed",
    environId: "env_urban",
    deferredCompletionGroupIds: ["grp_failed_r"],
    outstandingFailureRollGroupIds: [],
    cardsRestored: false,
    finalReshuffleDone: false,
  };

  const cleaned = handleMissionCleanupFrame(state, cleanupFrame, services, { kind: "enter" });
  assert.equal(cleaned.step.kind, "complete");
  const grp = cleaned.state.board!.missionGroups["grp_failed_r"]!;
  assert.equal(grp.completed, true);
  assert.equal(grp.banked, false);
});

test("MissionCleanupFrame marks groups with missing mission definition or missing environ as completed", () => {
  const ctx = createTestRuleContext();
  const services = createTestServices(ctx);
  const state = createTestGameState({
    missionGroups: {
      grp_missing_def: {
        id: "grp_missing_def",
        role: "insurgent",
        environId: "env_urban",
        missionCode: "Z" as "D",
        memberIds: ["op_ins_1"],
        isCamp: false,
        targetOperativeId: null,
        declaredPossessionIds: [],
        accumulatedLetters: 0,
        banked: false,
        aborted: false,
        searchedThisPhase: false,
        completed: false,
      },
      grp_missing_env: {
        id: "grp_missing_env",
        role: "insurgent",
        environId: "env_missing",
        missionCode: "D",
        memberIds: ["op_ins_1"],
        isCamp: false,
        targetOperativeId: null,
        declaredPossessionIds: [],
        accumulatedLetters: 0,
        banked: false,
        aborted: false,
        searchedThisPhase: false,
        completed: false,
      },
    },
  });

  const cleanMissingDef = handleMissionCleanupFrame(
    state,
    {
      kind: "mission_cleanup",
      frameId: "clean_missing_def",
      environId: "env_urban",
      deferredCompletionGroupIds: ["grp_missing_def"],
      outstandingFailureRollGroupIds: [],
      cardsRestored: false,
      finalReshuffleDone: false,
    },
    services,
    { kind: "enter" },
  );
  assert.equal(cleanMissingDef.step.kind, "complete");
  assert.equal(cleanMissingDef.state.board!.missionGroups["grp_missing_def"]!.completed, true);
  assert.equal(cleanMissingDef.state.board!.missionGroups["grp_missing_def"]!.banked, false);

  const cleanMissingEnv = handleMissionCleanupFrame(
    cleanMissingDef.state,
    {
      kind: "mission_cleanup",
      frameId: "clean_missing_env",
      environId: "env_missing",
      deferredCompletionGroupIds: ["grp_missing_env"],
      outstandingFailureRollGroupIds: [],
      cardsRestored: false,
      finalReshuffleDone: false,
    },
    services,
    { kind: "enter" },
  );
  assert.equal(cleanMissingEnv.step.kind, "complete");
  assert.equal(cleanMissingEnv.state.board!.missionGroups["grp_missing_env"]!.completed, true);
  assert.equal(cleanMissingEnv.state.board!.missionGroups["grp_missing_env"]!.banked, false);
});
