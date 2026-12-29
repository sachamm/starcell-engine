import type { Role } from "../../core/client.js";
import type { SoloLocalPersistenceClient, SoloPersistenceResult, SoloStorageLike } from "./solo-controller.js";

/**
 * Pure viewer-safe multi-slot save manager (Autosave + 6 named manual slots).
 * Stores ONLY public metadata alongside opaque masked save payloads (`scv2:...`).
 * Zero DOM, Preact, Node, or hidden-state leakage.
 */

export const AUTOSAVE_SLOT_ID = "autosave";
export const MANUAL_SLOT_IDS: readonly string[] = [
  "slot_1",
  "slot_2",
  "slot_3",
  "slot_4",
  "slot_5",
  "slot_6",
];
export const ALL_SAVE_SLOT_IDS: readonly string[] = [AUTOSAVE_SLOT_ID, ...MANUAL_SLOT_IDS];

export const SAVE_SLOT_INDEX_KEY = "starcell_save_slots_index_v1";

export interface SaveSlotMetadata {
  readonly slotId: string;
  readonly label: string;
  readonly campaignId: string;
  readonly scenarioId: string;
  readonly scenarioName: string;
  readonly role: Role;
  readonly turn: number;
  readonly turnLimit: number;
  readonly difficulty: string;
  readonly aiPersonality?: string;
  readonly rulesetOverrides?: Readonly<Record<string, unknown>>;
  readonly savedAtIso: string;
}

function isPlainSafeObject(val: unknown): val is Readonly<Record<string, unknown>> {
  if (val === null || typeof val !== "object" || Array.isArray(val)) {
    return false;
  }
  const proto = Object.getPrototypeOf(val);
  if (proto !== Object.prototype && proto !== null) {
    return false;
  }
  for (const key of Object.keys(val as Record<string, unknown>)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") {
      return false;
    }
  }
  return true;
}

export function buildSaveSlotStorageKey(slotId: string): string {
  return `starcell_slot_v1:${slotId}`;
}

export function listSaveSlotMetadata(storage: SoloStorageLike | null): readonly SaveSlotMetadata[] {
  if (storage === null) {
    return [];
  }
  try {
    const raw = storage.getItem(SAVE_SLOT_INDEX_KEY);
    if (raw === null) {
      return [];
    }
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter(
      (entry): entry is SaveSlotMetadata =>
        entry !== null &&
        typeof entry === "object" &&
        typeof (entry as SaveSlotMetadata).slotId === "string" &&
        typeof (entry as SaveSlotMetadata).label === "string" &&
        typeof (entry as SaveSlotMetadata).campaignId === "string" &&
        typeof (entry as SaveSlotMetadata).scenarioId === "string" &&
        typeof (entry as SaveSlotMetadata).scenarioName === "string" &&
        ((entry as SaveSlotMetadata).role === "insurgent" ||
          (entry as SaveSlotMetadata).role === "hegemony") &&
        typeof (entry as SaveSlotMetadata).turn === "number" &&
        Number.isFinite((entry as SaveSlotMetadata).turn) &&
        typeof (entry as SaveSlotMetadata).turnLimit === "number" &&
        Number.isFinite((entry as SaveSlotMetadata).turnLimit) &&
        typeof (entry as SaveSlotMetadata).difficulty === "string" &&
        ((entry as SaveSlotMetadata).aiPersonality === undefined ||
          typeof (entry as SaveSlotMetadata).aiPersonality === "string") &&
        ((entry as SaveSlotMetadata).rulesetOverrides === undefined ||
          isPlainSafeObject((entry as SaveSlotMetadata).rulesetOverrides)) &&
        typeof (entry as SaveSlotMetadata).savedAtIso === "string",
    );
  } catch {
    return [];
  }
}

function writeSaveSlotIndex(
  storage: SoloStorageLike,
  entries: readonly SaveSlotMetadata[],
): void {
  storage.setItem(SAVE_SLOT_INDEX_KEY, JSON.stringify(entries));
}

export async function saveGameToSlot(params: {
  readonly persistence: SoloLocalPersistenceClient;
  readonly storage: (SoloStorageLike & { removeItem?(key: string): void }) | null;
  readonly metadata: SaveSlotMetadata;
}): Promise<SoloPersistenceResult> {
  const { persistence, storage, metadata } = params;
  if (storage === null) {
    return {
      ok: false,
      code: "STORAGE_UNAVAILABLE",
      message: "Browser storage is unavailable. Use Export Save to download your snapshot.",
      offerExport: true,
    };
  }
  const slotKey = buildSaveSlotStorageKey(metadata.slotId);
  let previousPayload: string | null = null;
  try {
    previousPayload = storage.getItem(slotKey);
  } catch {
    previousPayload = null;
  }
  const saveRes = await persistence.saveToLocalSlot(slotKey, storage);
  if (!saveRes.ok) {
    return saveRes;
  }
  try {
    const existing = listSaveSlotMetadata(storage).filter((m) => m.slotId !== metadata.slotId);
    writeSaveSlotIndex(storage, [metadata, ...existing]);
    return { ok: true };
  } catch {
    try {
      if (previousPayload !== null) {
        storage.setItem(slotKey, previousPayload);
      } else {
        storage.removeItem?.(slotKey);
      }
    } catch {
      // Ignore rollback cleanup failure when storage quota is exhausted.
    }
    return {
      ok: false,
      code: "QUOTA_EXCEEDED",
      message: "Save slot index could not be updated (storage full). Try deleting an older slot or exporting.",
      offerExport: true,
    };
  }
}

export function deleteSaveSlot(
  storage: (SoloStorageLike & { removeItem?(key: string): void }) | null,
  slotId: string,
): readonly SaveSlotMetadata[] {
  if (storage === null) {
    return [];
  }
  try {
    storage.removeItem?.(buildSaveSlotStorageKey(slotId));
    const remaining = listSaveSlotMetadata(storage).filter((m) => m.slotId !== slotId);
    writeSaveSlotIndex(storage, remaining);
    return remaining;
  } catch {
    return listSaveSlotMetadata(storage);
  }
}

export async function loadGameFromSlot(params: {
  readonly persistence: SoloLocalPersistenceClient;
  readonly storage: SoloStorageLike | null;
  readonly slotId: string;
}): Promise<SoloPersistenceResult> {
  if (params.storage === null) {
    return {
      ok: false,
      code: "STORAGE_UNAVAILABLE",
      message: "Browser storage is unavailable.",
      offerExport: false,
    };
  }
  return params.persistence.loadFromLocalSlot(buildSaveSlotStorageKey(params.slotId), params.storage);
}
