import assert from "node:assert/strict";
import test from "node:test";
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
import { createSyntheticPublicCatalog } from "../fixtures/observed/index.js";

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
  assert.equal(stepTutorialChapter(init, 99).completed, true);

  // Step 5 (Dual-Lane Stacks) must specify military units (not characters) are capped by environ size
  const step5 = TUTORIAL_CHAPTERS.find((c) => c.id === "dual_lanes");
  assert.ok(step5 !== undefined);
  assert.match(step5.bulletPoints.join(" "), /military units.*size cap/i);
  assert.match(step5.bulletPoints.join(" "), /no stacking limit/i);

  // Live action hint falls back cleanly without leaks when state/catalog are null
  assert.ok(buildLiveTutorialActionHint(null, null, null).length > 10);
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
