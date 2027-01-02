import { sha256Hex } from "../../core/scv3-codec.js";
import type { Role } from "../../core/client.js";
import type { SoloLocalPersistenceClient, SoloPersistenceResult, SoloStorageLike } from "./solo-controller.js";

/**
 * Pure viewer-safe multi-slot save manager (Autosave + 6 named manual slots).
 * Stores ONLY public metadata alongside opaque masked save payloads (`scv2:...`).
 * Zero DOM, Preact, Node, or hidden-state leakage.
 */

export const AUTOSAVE_SLOT_ID = "autosave";
export const AUTOSAVE_PROTECTED_ALT_SLOT_ID = "autosave_protected_alt";
export const MANUAL_SLOT_IDS: readonly string[] = ["slot_1", "slot_2", "slot_3", "slot_4", "slot_5", "slot_6"];
export const ALL_SAVE_SLOT_IDS: readonly string[] = [
  AUTOSAVE_SLOT_ID,
  AUTOSAVE_PROTECTED_ALT_SLOT_ID,
  ...MANUAL_SLOT_IDS,
];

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
        ((entry as SaveSlotMetadata).role === "insurgent" || (entry as SaveSlotMetadata).role === "hegemony") &&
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

function writeSaveSlotIndex(storage: SoloStorageLike, entries: readonly SaveSlotMetadata[]): void {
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
  let released = metadata;
  let wrotePayload = false;
  try {
    if (persistence.captureSlotSnapshot) {
      const snapshot = await persistence.captureSlotSnapshot(metadata);
      released = snapshot.metadata;
      storage.setItem(slotKey, snapshot.payload);
      wrotePayload = true;
    } else {
      const saveRes = await persistence.saveToLocalSlot(slotKey, storage);
      if (!saveRes.ok) return saveRes;
      wrotePayload = true;
    }
    const existing = listSaveSlotMetadata(storage).filter((m) => m.slotId !== metadata.slotId);
    writeSaveSlotIndex(storage, [released, ...existing]);
    return { ok: true };
  } catch (e) {
    if (e instanceof Error && e.message === "Save cancelled")
      return { ok: false, code: "STORAGE_UNAVAILABLE", message: e.message, offerExport: false };
    if (wrotePayload) {
      try {
        if (previousPayload !== null) {
          storage.setItem(slotKey, previousPayload);
        } else {
          storage.removeItem?.(slotKey);
        }
      } catch {
        // Ignore rollback cleanup failure when storage quota is exhausted.
      }
    }
    const isQuota =
      e instanceof Error &&
      (e.name === "QuotaExceededError" ||
        e.name === "NS_ERROR_DOM_QUOTA_REACHED" ||
        /quota/i.test(e.message));
    if (isQuota) {
      return {
        ok: false,
        code: "QUOTA_EXCEEDED",
        message: "Save slot index could not be updated (storage full). Try deleting an older slot or exporting.",
        offerExport: true,
      };
    }
    return {
      ok: false,
      code: "STORAGE_UNAVAILABLE",
      message: "Save failed: unable to write to browser storage. Use Export Save to download your snapshot.",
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

export const PUBLIC_SAVE_POOL_BUDGET_BYTES = 32 * 1024 * 1024;
export const CONFLICT_RESERVE_BUDGET_BYTES = 4 * 1024 * 1024;
export const MAX_SLOT_GEN = 9_007_199_254_740_990;
export const PUBLICATION_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
export const isAutosaveSlotId = (id: string) =>
  id === AUTOSAVE_SLOT_ID || id === AUTOSAVE_PROTECTED_ALT_SLOT_ID;

export type LegacySlotMetadata = Omit<SaveSlotMetadata, "role"> & { readonly role: Role | "unresolved" };
export function classifyLegacyRole(value: unknown): Role | "unresolved" {
  return value === "insurgent" || value === "hegemony" ? value : "unresolved";
}
export function slotRoleLabel(value: unknown) {
  return value === "insurgent" ? "Insurgent" : value === "hegemony" ? "Hegemony" : "Side unknown";
}

export type DesktopSlotToken =
  | { readonly kind: "absent" }
  | {
      readonly kind: "slot";
      readonly slotId: string;
      readonly generation: number;
      readonly publicationId: string;
      readonly publicPayloadDigest: string | null;
      readonly publicMetaFingerprint: string;
    }
  | { readonly kind: "tombstone"; readonly slotId: string; readonly deletedThroughGen: number }
  | { readonly kind: "legacy"; readonly slotId: string; readonly legacyRawSha256: string }
  | { readonly kind: "corrupt"; readonly slotId: string; readonly corruptRawSha256: string };

const digest = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
export function isDurableDesktopSlotToken(value: unknown, slotId?: string): value is DesktopSlotToken {
  if (!isPlainSafeObject(value)) return false;
  const keys = Reflect.ownKeys(value);
  if (
    keys.some(
      (k) => typeof k !== "string" || !Object.hasOwn(Object.getOwnPropertyDescriptor(value, k)!, "value"),
    )
  )
    return false;
  const count = keys.length;
  const tok = value as DesktopSlotToken;
  if (slotId !== undefined && !ALL_SAVE_SLOT_IDS.includes(slotId)) return false;
  if (tok.kind === "absent") return count === 1;
  if (!ALL_SAVE_SLOT_IDS.includes(tok.slotId) || (slotId !== undefined && slotId !== tok.slotId)) return false;
  switch (tok.kind) {
    case "slot":
      return (
        count === 6 &&
        Number.isSafeInteger(tok.generation) &&
        tok.generation > 0 &&
        tok.generation <= MAX_SLOT_GEN &&
        typeof tok.publicationId === "string" &&
        PUBLICATION_ID_RE.test(tok.publicationId) &&
        (tok.publicPayloadDigest === null || digest(tok.publicPayloadDigest)) &&
        digest(tok.publicMetaFingerprint)
      );
    case "tombstone":
      return (
        count === 3 &&
        Number.isSafeInteger(tok.deletedThroughGen) &&
        tok.deletedThroughGen >= 0 &&
        tok.deletedThroughGen <= MAX_SLOT_GEN
      );
    case "legacy":
      return count === 3 && digest(tok.legacyRawSha256);
    case "corrupt":
      return (
        count === 3 &&
        (digest(tok.corruptRawSha256) ||
          (typeof tok.corruptRawSha256 === "string" &&
            /^oversized:\d+:\d+(?:\.\d+)?$/.test(tok.corruptRawSha256)))
      );
    default:
      return false;
  }
}

function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (value === null || typeof value !== "object") return value;
  if (!isPlainSafeObject(value)) throw new Error("Invalid metadata");
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((k) => [k, sorted(value[k])]),
  );
}

export function desktopSlotTokenEquals(a: unknown, b: unknown): boolean {
  return (
    isDurableDesktopSlotToken(a) &&
    isDurableDesktopSlotToken(b) &&
    JSON.stringify(sorted(a)) === JSON.stringify(sorted(b))
  );
}
const fields = [
  "slotId",
  "label",
  "campaignId",
  "scenarioId",
  "scenarioName",
  "role",
  "turn",
  "turnLimit",
  "difficulty",
  "aiPersonality",
  "rulesetOverrides",
  "savedAtIso",
] as const;
export function canonicalPublicMetaFingerprint(meta: LegacySlotMetadata | null): string {
  if (!meta) return "legacy_meta_absent";
  return sha256Hex(JSON.stringify(Object.fromEntries(fields.map((k) => [k, sorted(meta[k] ?? null)]))));
}

export function validateIso8601ProlepticGregorian(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match =
    /^(\d{4})-(0[1-9]|1[0-2])-(\d\d)T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(
      value,
    );
  if (!match) return false;
  const y = Number(match[1]),
    m = Number(match[2]),
    d = Number(match[3]);
  const leap = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
  return d >= 1 && d <= (m === 2 ? (leap ? 29 : 28) : [4, 6, 9, 11].includes(m) ? 30 : 31);
}
export function selectNewestCompatibleAutosave<T extends LegacySlotMetadata>(
  entries: readonly T[],
  compatible: (entry: T) => boolean = () => true,
): string | null {
  const candidates = entries.filter(
    (e) => isAutosaveSlotId(e.slotId) && validateIso8601ProlepticGregorian(e.savedAtIso) && compatible(e),
  );
  return candidates.sort((a, b) => Date.parse(b.savedAtIso) - Date.parse(a.savedAtIso))[0]?.slotId ?? null;
}
