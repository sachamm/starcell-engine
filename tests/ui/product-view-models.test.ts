import assert from "node:assert/strict";
import test from "node:test";
import type { MissionDef } from "../../engine/core/campaign.js";
import { evaluateObservedMissionPrerequisites } from "../../engine/rules/legal/mission-prerequisites.js";
import type { UndoBarrierReason } from "../../engine/core/client.js";
import type { ObservedOperative } from "../../engine/core/projection/types.js";
import {
  AUTOSAVE_SLOT_ID,
  buildForceChipTooltip,
  buildLiveTutorialActionHint,
  buildOperativeTooltip,
  computeHexContrastRatio,
  createInitialTutorialState,
  deleteSaveSlot,
  formatUndoBlockedTooltip,
  GLOSSARY_SECTIONS,
  listSaveSlotMetadata,
  loadGameFromSlot,
  resolveSafeThemeTokens,
  saveGameToSlot,
  stepTutorialChapter,
  syncTutorialToPrompt,
  TUTORIAL_CHAPTERS,
  UNDO_BARRIER_TOOLTIPS,
} from "../../engine/ui/view-model/index.js";
import type { SoloLocalPersistenceClient, SoloStorageLike } from "../../engine/ui/view-model/solo-controller.js";
import { followTutorial, missedLessons } from "../../engine/ui/view-model/tutorial.js";
import { orderGuide, orderInstruction, orderOptionLabel, requiresLanding } from "../../engine/ui/view-model/order-guide.js";
import { DECISION_FIXTURES, createSyntheticPublicCatalog } from "../fixtures/observed/index.js";

class MemoryStorage implements SoloStorageLike {
  readonly map = new Map<string, string>();
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
}

function createFakePersistence(): SoloLocalPersistenceClient {
  return {
    async saveToLocalSlot(key, storage) {
      if (!storage) {
        return { ok: false, code: "STORAGE_UNAVAILABLE", message: "no storage", offerExport: true };
      }
      storage.setItem(key, "scv2:opaque-payload");
      return { ok: true };
    },
    async loadFromLocalSlot(key, storage) {
      if (!storage) {
        return { ok: false, code: "STORAGE_UNAVAILABLE", message: "no storage", offerExport: false };
      }
      const val = storage.getItem(key);
      if (val === null) {
        return { ok: false, code: "NOT_FOUND", message: "missing", offerExport: false };
      }
      if (!val.startsWith("scv2:")) {
        return { ok: false, code: "CORRUPT", message: "corrupt", offerExport: false };
      }
      return { ok: true };
    },
    async exportOpaqueDownloadPayload() {
      return { ok: true as const, payload: "scv2:opaque-payload" };
    },
    async importOpaqueDownloadPayload() {
      return { ok: true as const };
    },
  };
}

test("tutorial has 10 structured chapters and tracks progression safely", () => {
  assert.equal(TUTORIAL_CHAPTERS.length, 10);
  const init = createInitialTutorialState(true);
  assert.equal(init.chapterIndex, 0);
  assert.equal(init.enabled, true);
  assert.equal(init.minimized, false);

  const synced = syncTutorialToPrompt(init, "missions.bankOrContinue");
  assert.ok(synced.chapterIndex > 0);
  assert.ok(synced.visitedChapterIds.includes(TUTORIAL_CHAPTERS[synced.chapterIndex]!.id));

  const stepped = stepTutorialChapter(synced, 1);
  assert.equal(stepped.autoFollow, false);
  assert.equal(stepped.chapterIndex, Math.min(TUTORIAL_CHAPTERS.length - 1, synced.chapterIndex + 1));

  // Clamping at boundaries
  assert.equal(stepTutorialChapter(init, -5).chapterIndex, 0);
  assert.equal(stepTutorialChapter(init, 99).chapterIndex, TUTORIAL_CHAPTERS.length - 1);
  assert.equal(stepTutorialChapter(init, 99).completed, false);

  // Step 5 (Dual-Lane Stacks) must specify military units (not characters) are capped by environ size
  const step5 = TUTORIAL_CHAPTERS.find((c) => c.id === "dual_lanes");
  assert.ok(step5 !== undefined);
  assert.match(step5.bulletPoints.join(" "), /military units.*size cap/i);
  assert.match(step5.bulletPoints.join(" "), /no stacking limit/i);

  // Live action hint falls back cleanly without leaks when state/catalog are null
  assert.ok(buildLiveTutorialActionHint(null, null, null).length > 10);
});

test("guided play follows the next order and offers only missed practice after turn one", () => {
  const initial = createInitialTutorialState(true);
  const intro = followTutorial(initial, "setup.placeForces", 1, false, []);
  assert.equal(intro.chapterIndex, 0);
  const browse = stepTutorialChapter(intro, 2);
  const move = followTutorial(browse, "ops.move", 1, false, []);
  assert.equal(move.chapterIndex, 3);
  assert.equal(move.autoFollow, true);
  const draw = followTutorial(move, "missions.drawOrStop", 1, false, [{ kind: "detection.resolved" }]);
  const recap = followTutorial(draw, "ops.begin_movement", 2, false, [{ kind: "search.resolved" }]);
  assert.equal(recap.chapterIndex, 9);
  assert.equal(recap.completed, false);
  assert.deepEqual(missedLessons(recap).map(line => line.split(" · ")[0]), ["Bank or Continue"]);
  const bank = followTutorial(recap, "missions.bankOrContinue", 2, false, []);
  assert.equal(bank.chapterIndex, 8);
  assert.deepEqual(missedLessons(bank), []);
  assert.equal(followTutorial(bank, null, 6, true, []).chapterIndex, 9);
});

test("order review uses the viewer's local group order, letters and uprising state", () => {
  const catalog = createSyntheticPublicCatalog();
  const { observed, prompt } = DECISION_FIXTURES["missions.bonusOrder"];
  const planet = observed.planets![0]!;
  const env = planet.environs[0]!;
  const missionGroups = (["D", "R"] as const).map(code => ({
    id: "grp_" + code, missionCode: code, environId: env.id, role: "insurgent" as const,
    isCamp: false, memberIds: [], aborted: false, accumulatedLetters: 0,
  }));
  const view = { ...observed, planets: [{ ...planet, environs: [{ ...env, missionGroups }] }] };
  const context = { ...prompt.context, groupIds: ["grp_D", "grp_R"] };
  const order = { ...prompt, context };
  const reverse = { groupIds: ["grp_R", "grp_D"] };
  const label = orderOptionLabel(order, view, catalog, { id: "grp_R", data: reverse }, "grp_R");
  assert.match(label, /Start with R/);
  const recommended = orderGuide(order, view, catalog, {});
  assert.match(recommended[2]!, /1. D/);
  assert.match(recommended.at(-1)!, /locked/);
  assert.match(orderGuide(order, view, catalog, reverse)[2]!, /1. R/);
  const draw = { ...DECISION_FIXTURES["missions.drawOrStop"].prompt,
    context: { ...prompt.context, drawCount: 1, drawLimit: 2 } };
  const lines = orderGuide(draw, view, catalog, {});
  assert.match(lines.join(" "), /1 of 2/);
  assert.doesNotMatch(lines.join(" "), /grp_/);
});

test("negated and nested assignment requirements describe the actual blockers once", () => {
  const { observed } = DECISION_FIXTURES["missions.assign"];
  const mission: MissionDef = {
    id: "test_mission", code: "A", name: "Test", role: "insurgent", availableTiers: ["star_system"],
    minLetters: 1, maxLetters: 1, allowedForCamp: false, multiLetterBehavior: "immediate_single",
    bonusDrawFormula: { terms: [] }, outcomesByLetterCount: {},
    assignPrerequisites: [
      { kind: "not", condition: { kind: "has_coup_rating", expected: true } },
      { kind: "not", condition: { kind: "possession_deck_nonempty" } },
      { kind: "detected_enemy_operative_present", scope: "environ" },
      { kind: "all_of", conditions: [
        { kind: "planet_control_state", states: ["hegemony_controlled"] },
        { kind: "any_of", conditions: [
          { kind: "planet_loyalty_in", levels: [-2] },
          { kind: "co_assigned_mission_can_reach_loyalty", codes: ["D", "C"], level: -2 },
        ] },
      ] },
    ],
  };
  const result = evaluateObservedMissionPrerequisites(observed, { ...createSyntheticPublicCatalog(), missions: [mission] },
    { role: "insurgent", missionCode: "A", environId: "env_01", memberIds: [], isCamp: false, possessionDeckNonEmpty: true });
  const text = result.reasons.join(" ");
  assert.equal(result.eligible, false);
  assert.match(text, /Blocked by a Coup rating here/);
  assert.match(text, /Blocked by a nonempty possession deck/);
  assert.match(text, /Unrest.*Or .*D or C/);
  assert.equal(text.match(/detected enemy operative/gi)?.length, 1);
  assert.doesNotMatch(text, /all_of|any_of|planet status|is empty|no Coup rating/);
});

test("local purchases count available slots, skipping and overflow independently of enemy strength", () => {
  const { observed, prompt } = DECISION_FIXTURES["rebellion.purchase"];
  const catalog = createSyntheticPublicCatalog();
  const local = { ...prompt, context: { ...prompt.context, availableFp: 4 } };
  const lines = orderGuide(local, observed, catalog, { unitTemplateIds: ["a","a","a","a"] });
  assert.match(lines.join(" "), /Spire District.*4 FP.*3 deployed.*1 withheld/);
  assert.match(orderGuide(local, observed, catalog, { unitTemplateIds: [] }).join(" "), /No forces/);
  assert.equal(requiresLanding({ ...DECISION_FIXTURES["ops.move"].prompt, context: { hasInTransitOperatives: true } }), true);
  assert.equal(requiresLanding(DECISION_FIXTURES["ops.move"].prompt), false);
  for (const kind of ["reaction.move", "item.respond", "opcombat.allocateWounds", "combat.declare", "loss.allocate"] as const) {
    assert.doesNotMatch(orderInstruction(DECISION_FIXTURES[kind].prompt, "raw error")!, /raw error/);
  }
});

test("rules-glossary tooltips enforce fog-of-war safety and cover all UndoBarrierReasons", () => {
  const catalog = createSyntheticPublicCatalog();
  const concealedTip = buildForceChipTooltip({
    kind: "concealed_stack",
    count: 3,
    roleLabel: "HEG",
  });
  assert.match(concealedTip.body, /hidden by fog of war/i);
  assert.doesNotMatch(JSON.stringify(concealedTip), /militia|storm|corps|line_unit|3 SP/i);

  const enemyOp: ObservedOperative = {
    id: "op_enemy_hidden",
    role: "hegemony",
    environId: "env_alpha_1",
    lane: "mission_stack",
    wounds: 0,
    detected: false,
    actedThisTurn: false,
    disabledThisPhase: false,
    ownedPossessionIds: null,
    possessionCount: null,
    transportId: null,
    guardedById: null,
  };
  const tip = buildOperativeTooltip(enemyOp, undefined, catalog);
  assert.equal(tip.badge, "Hegemony");
  assert.doesNotMatch(JSON.stringify(tip), /Private|SecretCanary/i);

  const reasons: readonly UndoBarrierReason[] = [
    "no_reversible_checkpoint",
    "rng_consumed",
    "card_accessed",
    "opponent_disclosure",
    "opponent_or_ai_acted",
    "simultaneous_commitment",
    "terminal_outcome",
    "irreversible_effect",
    "remote_session",
  ];
  for (const r of reasons) {
    assert.ok(UNDO_BARRIER_TOOLTIPS[r].length > 10, `Missing tooltip copy for ${r}`);
    assert.equal(formatUndoBlockedTooltip(r), UNDO_BARRIER_TOOLTIPS[r]);
  }
  assert.ok(GLOSSARY_SECTIONS.length >= 5);
});

test("theme-runtime rejects non-allowlisted, invalid hex, and low-contrast overrides", () => {
  assert.ok(computeHexContrastRatio("#FFFFFF", "#000000") > 20);
  const res = resolveSafeThemeTokens({
    "--sc-unknown": "#FFFFFF",
    "--sc-surface-panel": "#18212A",
    "--sc-text-primary": "#1F262E", // far below 4.5:1 against #18212A
    "--sc-text-secondary": "not-a-hex",
    "--sc-insurgent-stroke": "#F0A43A", // strong contrast against #18212A and #10161B
  });
  assert.equal(res.cssVars["--sp-panel"], "#18212A");
  assert.equal(res.cssVars["--sp-text"], undefined);
  assert.equal(res.cssVars["--sp-text-muted"], undefined);
  assert.equal(res.cssVars["--sp-insurgent"], "#F0A43A");
  assert.equal(res.warnings.length, 3);

  // Rejects light surface override when effective text loses WCAG 4.5:1 contrast
  const lightSurface = resolveSafeThemeTokens({
    "--sc-surface-panel": "#F0F4F8",
    "--sc-surface-shell": "#FFFFFF",
  });
  assert.equal(lightSurface.cssVars["--sp-panel"], undefined);
  assert.equal(lightSurface.cssVars["--sp-canvas"], undefined);
  assert.ok(lightSurface.warnings.length >= 2);
});

test("save-slots manages autosave + manual slots and handles corrupt index safely", async () => {
  const storage = new MemoryStorage();
  const persistence = createFakePersistence();

  const meta = {
    slotId: AUTOSAVE_SLOT_ID,
    label: "Autosave",
    campaignId: "minimal-sandbox",
    scenarioId: "scn_spark",
    scenarioName: "Spark",
    role: "insurgent" as const,
    turn: 2,
    turnLimit: 6,
    difficulty: "veteran",
    aiPersonality: "iron_garrison",
    rulesetOverrides: { keepMobileRevealed: true },
    savedAtIso: "2026-12-28T00:00:00.000Z",
  };
  const saved = await saveGameToSlot({ persistence, storage, metadata: meta });
  assert.equal(saved.ok, true);
  const listed = listSaveSlotMetadata(storage);
  assert.equal(listed.length, 1);
  assert.equal(listed[0]?.difficulty, "veteran");
  assert.equal(listed[0]?.aiPersonality, "iron_garrison");
  assert.deepEqual(listed[0]?.rulesetOverrides, { keepMobileRevealed: true });

  // Prototype-polluting rulesetOverrides entry is filtered out by listSaveSlotMetadata
  storage.setItem(
    "starcell_save_slots_index_v1",
    JSON.stringify([{ ...meta, rulesetOverrides: JSON.parse('{"__proto__":{"polluted":true}}') }]),
  );
  assert.deepEqual(listSaveSlotMetadata(storage), []);

  const loaded = await loadGameFromSlot({ persistence, storage, slotId: AUTOSAVE_SLOT_ID });
  assert.equal(loaded.ok, true);

  const afterDelete = deleteSaveSlot(storage, AUTOSAVE_SLOT_ID);
  assert.equal(afterDelete.length, 0);
  const missingLoad = await loadGameFromSlot({ persistence, storage, slotId: AUTOSAVE_SLOT_ID });
  assert.equal(missingLoad.ok, false);

  storage.setItem("starcell_save_slots_index_v1", "{bad-json");
  assert.deepEqual(listSaveSlotMetadata(storage), []);

  // Rollback removes written slot payload if index write throws for a new slot
  const failingStorage = new MemoryStorage();
  const origSet = failingStorage.setItem.bind(failingStorage);
  failingStorage.setItem = (key, val) => {
    if (key === "starcell_save_slots_index_v1") {
      throw new Error("Quota exceeded");
    }
    origSet(key, val);
  };
  const rolledBack = await saveGameToSlot({ persistence, storage: failingStorage, metadata: meta });
  assert.equal(rolledBack.ok, false);
  assert.equal(failingStorage.map.size, 0);

  // Overwrite rollback restores prior valid save payload instead of deleting it
  const overwriteStorage = new MemoryStorage();
  const priorRes = await saveGameToSlot({ persistence, storage: overwriteStorage, metadata: meta });
  assert.equal(priorRes.ok, true);
  overwriteStorage.setItem("starcell_slot_v1:autosave", "scv2:prior-good-save");
  const origOverwriteSet = overwriteStorage.setItem.bind(overwriteStorage);
  overwriteStorage.setItem = (key, val) => {
    if (key === "starcell_save_slots_index_v1") {
      throw new Error("Quota exceeded");
    }
    origOverwriteSet(key, val);
  };
  const failedOverwrite = await saveGameToSlot({ persistence, storage: overwriteStorage, metadata: { ...meta, turn: 3 } });
  assert.equal(failedOverwrite.ok, false);
  assert.equal(overwriteStorage.getItem("starcell_slot_v1:autosave"), "scv2:prior-good-save");
});
