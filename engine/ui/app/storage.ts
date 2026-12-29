import {
  buildSaveSlotStorageKey,
  SAVE_SLOT_INDEX_KEY,
} from "../view-model/save-slots.js";
import type { SoloStorageLike } from "../view-model/solo-controller.js";

/**
 * Browser-safe storage and optional Electron desktop persistence bridge kept
 * outside `App.tsx` so `App.tsx` never touches `window.localStorage` directly (R3-P2-3).
 */
export type BrowserStorageLike = SoloStorageLike & {
  removeItem?(key: string): void;
};

const DESKTOP_INDEX_SLOT_ID = "__index";

export function getSafeLocalStorage(): BrowserStorageLike | null {
  try {
    if (typeof window === "undefined") {
      return null;
    }
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

export function getDesktopBridge(): NonNullable<Window["starcellDesktop"]> | null {
  if (typeof window === "undefined") {
    return null;
  }
  const candidate = window.starcellDesktop;
  return candidate !== undefined && typeof candidate === "object" ? candidate : null;
}

/**
 * Hydrates desktop filesystem save slots (`userData/saves/`) into browser
 * storage on startup so Steam Auto-Cloud saves appear in the Save Slots UI.
 */
export async function hydrateDesktopSavesIntoStorage(
  storage: BrowserStorageLike | null,
): Promise<boolean> {
  const bridge = getDesktopBridge();
  if (bridge === null || storage === null) {
    return false;
  }
  try {
    const slotIds = await bridge.listSaveSlots();
    const indexPayload = await bridge.readSaveSlot(DESKTOP_INDEX_SLOT_ID);
    if (indexPayload !== null) {
      storage.setItem(SAVE_SLOT_INDEX_KEY, indexPayload);
    }
    let hydrated = indexPayload !== null;
    for (const slotId of slotIds) {
      if (slotId === DESKTOP_INDEX_SLOT_ID) {
        continue;
      }
      const payload = await bridge.readSaveSlot(slotId);
      if (payload !== null) {
        storage.setItem(buildSaveSlotStorageKey(slotId), payload);
        hydrated = true;
      }
    }
    return hydrated;
  } catch {
    return false;
  }
}

/**
 * Mirrors a single save slot payload and the metadata index to `userData/saves/`
 * when running inside the Electron desktop shell.
 */
export async function syncDesktopSlotWrite(
  slotId: string,
  storage: BrowserStorageLike | null,
): Promise<void> {
  const bridge = getDesktopBridge();
  if (bridge === null || storage === null) {
    return;
  }
  try {
    const slotKey = buildSaveSlotStorageKey(slotId);
    const payload = storage.getItem(slotKey);
    if (payload !== null) {
      await bridge.writeSaveSlot(slotId, payload);
    }
    const indexPayload = storage.getItem(SAVE_SLOT_INDEX_KEY);
    if (indexPayload !== null) {
      await bridge.writeSaveSlot(DESKTOP_INDEX_SLOT_ID, indexPayload);
    }
  } catch {
    // Browser storage remains intact as fallback if desktop IPC write fails.
  }
}

/**
 * Deletes a slot file from `userData/saves/` and mirrors the updated index.
 */
export async function syncDesktopSlotDelete(
  slotId: string,
  storage: BrowserStorageLike | null,
): Promise<void> {
  const bridge = getDesktopBridge();
  if (bridge === null || storage === null) {
    return;
  }
  try {
    await bridge.deleteSaveSlot(slotId);
    const indexPayload = storage.getItem(SAVE_SLOT_INDEX_KEY);
    if (indexPayload !== null) {
      await bridge.writeSaveSlot(DESKTOP_INDEX_SLOT_ID, indexPayload);
    }
  } catch {
    // Ignore desktop IPC delete error when local slot is already removed.
  }
}

/**
 * Refreshes a single save slot from `userData/saves/` right before loading so
 * externally synced Steam Cloud updates take precedence over stale cache.
 */
export async function refreshDesktopSlotIntoStorage(
  slotId: string,
  storage: BrowserStorageLike | null,
): Promise<void> {
  const bridge = getDesktopBridge();
  if (bridge === null || storage === null) {
    return;
  }
  try {
    const payload = await bridge.readSaveSlot(slotId);
    if (payload !== null) {
      storage.setItem(buildSaveSlotStorageKey(slotId), payload);
    }
  } catch {
    // Fall back to existing browser storage copy if IPC read fails.
  }
}
