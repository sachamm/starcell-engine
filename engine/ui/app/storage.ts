import { canonicalStringify } from "../../core/canonical.js";
import { packPrivateBlock, unpackPrivateBlock, sha256Hex } from "../../core/scv3-codec.js";
import { decodeTrustedSoloSaveEnvelope } from "../view-model/live-decision.js";
import type { SoloStorageLike } from "../view-model/solo-controller.js";
import {
  ALL_SAVE_SLOT_IDS,
  AUTOSAVE_SLOT_ID,
  AUTOSAVE_PROTECTED_ALT_SLOT_ID,
  MAX_SLOT_GEN,
  SAVE_SLOT_INDEX_KEY,
  PUBLIC_SAVE_POOL_BUDGET_BYTES,
  CONFLICT_RESERVE_BUDGET_BYTES,
  buildSaveSlotStorageKey,
  listSaveSlotMetadata,
  isAutosaveSlotId,
  desktopSlotTokenEquals,
  canonicalPublicMetaFingerprint,
  isDurableDesktopSlotToken,
  PUBLICATION_ID_RE,
  selectNewestCompatibleAutosave,
  validateIso8601ProlepticGregorian,
  type LegacySlotMetadata,
  type SaveSlotMetadata,
} from "../view-model/save-slots.js";

export type BrowserStorageLike = SoloStorageLike & {
  readonly length?: number;
  key?(index: number): string | null;
  removeItem?(key: string): void;
};

export type SyncStorageLike = BrowserStorageLike;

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

interface CampaignIdentity {
  id: string;
  version: string;
  fingerprint: string;
}
let currentCampaign: CampaignIdentity | undefined;
export function configureSaveCampaign(identity: CampaignIdentity) {
  currentCampaign = identity;
}
export function inspectSaveCompatibility(raw: string, campaign = currentCampaign) {
  try {
    const decoded = decodeTrustedSoloSaveEnvelope(raw);
    if (!decoded) return "CORRUPT";
    const province = decoded.provinceEnvelope;
    const { header } = JSON.parse(province ? province.slice(5) : decoded.hostBlob.encoded);
    if (!province && sha256Hex(decoded.hostBlob.encoded) !== decoded.hostBlob.checksum) return "CORRUPT";
    if (header?.setup?.variantFlags?.rebellionControlIgnoresPdb === true) return "INCOMPATIBLE_RULESET_VERSION";
    if (campaign && header?.campaignId && header.campaignId !== campaign.id) return "CAMPAIGN_ID_MISMATCH";
    if (campaign && header?.campaignVersion && header.campaignVersion !== campaign.version)
      return "CAMPAIGN_VERSION_MISMATCH";
    if (campaign && header?.campaignFingerprint && header.campaignFingerprint !== campaign.fingerprint)
      return "CAMPAIGN_FINGERPRINT_MISMATCH";
    return null;
  } catch {
    return "CORRUPT";
  }
}

function unknownSide(id: string, raw: string): LegacySlotMetadata {
  const decoded = decodeTrustedSoloSaveEnvelope(raw);
  let header: { campaignId?: string; scenarioId?: string } = {};
  try {
    if (decoded)
      header = JSON.parse(decoded.provinceEnvelope?.slice(5) ?? decoded.hostBlob.encoded).header ?? {};
  } catch {
    /* Keep damaged legacy rows visible for recovery. */
  }
  return {
    slotId: id,
    role: "unresolved",
    label: "Side unknown",
    turn: 0,
    turnLimit: 0,
    difficulty: "Unknown",
    campaignId: typeof header.campaignId === "string" ? header.campaignId : "",
    scenarioId: typeof header.scenarioId === "string" ? header.scenarioId : "",
    scenarioName: "Legacy save",
    savedAtIso: "",
  };
}

const stores = ["slot_index", "slot_payloads", "quick_saves", "conflicts", "storage_meta"] as const;
const fallbackPrefix = "starcell_fallback_slot_v2:";
const quickPrefix = "starcell_save_v1:";
const fallbackQuick = "starcell_conflict_v1:quick:";
const absent = { kind: "absent" } as const;
const bytes = (text: string) => new TextEncoder().encode(text).length;
const nonce = () => crypto.randomUUID().replaceAll("-", "");
const gen = (t: DesktopSlotToken) =>
  t.kind === "slot" ? t.generation : t.kind === "tombstone" ? t.deletedThroughGen : 0;
function cost(text: string) {
  if (typeof text === "string" && text.startsWith("scv3:")) {
    try {
      if (JSON.parse(text.slice(5)).header?.tierBodyKind === "province_checkpoint_suffix") return bytes(text);
    } catch {
      /* Reserve a fixed amount for unknown formats. */
    }
  }
  return 1024 * 1024;
}
const error = (code: string) => Object.assign(new Error(code), { code });
const checkSlot = (id: string) => {
  if (!ALL_SAVE_SLOT_IDS.includes(id)) throw error("INVALID_SLOT_ID");
};
const emptyRead = (): DesktopSlotReadResponse => ({
  token: absent,
  metadata: null,
  payload: null,
  tombstone: null,
});
type Deferred = { source: "desktop_reconcile" | "fallback_return"; reason: string };
export type RecoveredSaveGroupKey = string;
export interface RecoveredSave {
  id: string;
  groupKey: RecoveredSaveGroupKey;
  reason: string;
  payload: string;
  metadata: LegacySlotMetadata | null;
}
export interface SlotRow {
  slotId: string;
  generation: number;
  publicationId: string;
  metadata: LegacySlotMetadata | null;
  desktopSyncPending?: boolean;
  pendingBaseDesktopToken?: DesktopSlotToken;
  desktopOnlyLocalQuotaDeferred?: boolean;
  localCorruptBlocked?: boolean;
  reconciliationDeferred?: boolean;
  versionRejected?: boolean;
  deleted?: boolean;
  payloadHash?: string;
}
type Marker = { slotId: string; slotRevision: number; publicationId: string };
function freshMeta() {
  return {
    unfinishedSessionMarker: null as Marker | null,
    browserLegacyMigratedV1: false,
    quickSaveRevisionBySuffix: new Map<string, number>(),
    lastBackedUpDesktopTokenBySlot: new Map<string, DesktopSlotToken>(),
    reconciliationDeferredBySlot: new Map<string, Deferred>(),
    reconciliationDeferredQuickByKey: new Map<string, Deferred>(),
    appliedFallbackMigrationIds: { bySlot: new Map<string, string>(), quickIds: new Set<string>() },
    localHighWaterGenBySlot: new Map<string, number>(),
    localDeletedThroughGenBySlot: new Map<string, number>(),
    lastDeletedDesktopTokenBySlot: new Map<string, DesktopSlotToken>(),
    lastSyncedDesktopTokenBySlot: new Map<string, DesktopSlotToken>(),
    lastSyncedLegacyMetaFingerprintBySlot: new Map<string, string>(),
    lastSyncedLegacyObsDigestBySlot: new Map<string, string>(),
    lastDeletedLegacyObsDigestBySlot: new Map<string, string>(),
    lastBackedUpLegacyObsDigestBySlot: new Map<string, string>(),
    localSlotRevisionBySlot: new Map<string, number>(),
  };
}
function fresh() {
  return {
    slot_index: new Map<string, SlotRow>(),
    slot_payloads: new Map<string, string>(),
    quick_saves: new Map<string, string>(),
    conflicts: new Map<string, RecoveredSave>(),
    storage_meta: freshMeta(),
  };
}
type State = ReturnType<typeof fresh>;
type Meta = State["storage_meta"];
export interface SlotBackend {
  transaction<T>(edit: (state: State) => T): Promise<{ state: State; result: T }>;
}
export function createMemorySlotBackend(): SlotBackend {
  let committed = fresh();
  return {
    async transaction(edit) {
      const state = structuredClone(committed);
      const result = edit(state);
      committed = structuredClone(state);
      return { state, result };
    },
  };
}

// No promises or IPC between the last IDB read and its writes. All five stores
// participate in one commit, including receipts, revision fences and conflicts.
export async function openIndexedDbSlotBackend(factory: IDBFactory): Promise<SlotBackend> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open("starcell_saves_v1", 1);
    request.onupgradeneeded = () => {
      for (const name of stores)
        if (!request.result.objectStoreNames.contains(name)) request.result.createObjectStore(name);
    };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
  db.onversionchange = () => db.close();
  return {
    transaction<T>(edit: (state: State) => T) {
      return new Promise<{ state: State; result: T }>((resolve, reject) => {
        const tx = db.transaction([...stores], "readwrite");
        const state = fresh();
        let result: T;
        tx.oncomplete = () => resolve({ state, result });
        tx.onabort = () => reject(tx.error ?? error("STORAGE_UNAVAILABLE"));
        let waiting = stores.length;
        const old = new Map<string, Map<string, unknown>>();
        for (const name of stores) {
          const store = tx.objectStore(name);
          const keys = store.getAllKeys();
          const values = store.getAll();
          values.onsuccess = () => {
            const entries = new Map(keys.result.map((key, i) => [String(key), values.result[i]]));
            old.set(name, entries);
            if (name === "storage_meta") Object.assign(state.storage_meta, Object.fromEntries(entries));
            else for (const [k, v] of entries) state[name].set(k, v as never);
            if (--waiting) return;
            try {
              result = edit(state);
              for (const table of stores) {
                const store = tx.objectStore(table);
                const original = old.get(table)!;
                const next =
                  table === "storage_meta" ? new Map(Object.entries(state.storage_meta)) : state[table];
                for (const key of original.keys()) if (!next.has(key)) store.delete(key);
                for (const [k, v] of next)
                  if (table === "storage_meta" || v !== original.get(k)) store.put(v, k);
              }
            } catch (e) {
              tx.abort();
              reject(e);
            }
          };
        }
      });
    },
  };
}

function base64(data: Uint8Array) {
  let value = "";
  for (let i = 0; i < data.length; i += 8192) value += String.fromCharCode(...data.subarray(i, i + 8192));
  return btoa(value);
}
const binary = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const codec = { pack: packPrivateBlock, unpack: unpackPrivateBlock };
type Codec = typeof codec;

// Desktop files have a separate slot binding and hash the transport text.
// Preserve the host's binary checkpoint and original header for exact export.
export function desktopEnvelope(
  metadata: SaveSlotMetadata,
  raw: string,
  generation: number,
  publicationId: string,
  compression: Codec = codec,
): DesktopSlotEnvelope {
  const { slotId } = metadata;
  const host = raw.startsWith("scv3:") ? JSON.parse(raw.slice(5)) : null;
  const publicPayload: string = host?.publicPayload ?? raw;
  const tierBodyKind = host?.header.tierBodyKind ?? "star_system_full_genesis";
  const envelopeBinding = {
    slotId,
    generation: String(generation).padStart(16, "0"),
    publicationId,
    publicPayloadDigest: sha256Hex(publicPayload),
  };
  const header = {
    ...envelopeBinding,
    tierBodyKind,
    publicMetaFingerprint: canonicalPublicMetaFingerprint(metadata),
    campaignId: metadata.campaignId,
    scenarioId: metadata.scenarioId,
    ...(host && { hostHeader: host.header }),
  };
  let privateBlock = "";
  if (tierBodyKind === "province_checkpoint_suffix") {
    const checkpoint = base64(compression.unpack(binary(host.privateBlock)));
    privateBlock = base64(
      compression.pack(new TextEncoder().encode(JSON.stringify({ envelopeBinding, checkpoint }))),
    );
  }
  const payload = "scv3:" + canonicalStringify({ header, publicPayload, privateBlock });
  return { schemaVersion: 2, kind: "slot", slotId, generation, publicationId, metadata, payload };
}
function unwrap(raw: string, compression: Codec): string {
  if (!raw.startsWith("scv3:")) return raw;
  const wire = JSON.parse(raw.slice(5));
  if (wire.formatVersion === 3) return raw;
  const { header, publicPayload } = wire;
  if (header.publicPayloadDigest !== sha256Hex(publicPayload)) throw error("CORRUPT");
  if (!header.hostHeader) {
    if (header.tierBodyKind === "star_system_full_genesis") return publicPayload;
    throw error("CORRUPT");
  }
  let privateBlock = null;
  if (wire.privateBlock) {
    const inner = JSON.parse(new TextDecoder().decode(compression.unpack(binary(wire.privateBlock))));
    for (const k of ["slotId", "generation", "publicationId", "publicPayloadDigest"])
      if (inner.envelopeBinding[k] !== header[k]) throw error("CORRUPT");
    privateBlock = base64(compression.pack(binary(inner.checkpoint)));
  }
  return (
    "scv3:" + canonicalStringify({ formatVersion: 3, header: header.hostHeader, publicPayload, privateBlock })
  );
}

function pool(s: State) {
  let n = 0;
  for (const value of s.slot_payloads.values()) n += cost(value);
  for (const value of s.quick_saves.values()) n += cost(value);
  return n;
}
function recover(s: State, item: RecoveredSave) {
  if (s.conflicts.has(item.id)) return true;
  const used = Array.from(s.conflicts.values()).reduce((n, c) => n + cost(c.payload), 0);
  if (used + cost(item.payload) > CONFLICT_RESERVE_BUDGET_BYTES) return false;
  s.conflicts.set(item.id, item);
  return true;
}
function replace(s: State, row: SlotRow, payload?: string, keepMarker = false) {
  const id = row.slotId,
    m = s.storage_meta;
  const revision = (m.localSlotRevisionBySlot.get(id) ?? 0) + 1;
  m.localSlotRevisionBySlot.set(id, revision);
  m.localHighWaterGenBySlot.set(id, Math.max(row.generation, m.localHighWaterGenBySlot.get(id) ?? 0));
  if (row.deleted)
    m.localDeletedThroughGenBySlot.set(
      id,
      Math.max(row.generation, m.localDeletedThroughGenBySlot.get(id) ?? -1),
    );
  if (m.unfinishedSessionMarker?.slotId === id)
    m.unfinishedSessionMarker = keepMarker
      ? { slotId: id, slotRevision: revision, publicationId: row.publicationId }
      : null;
  m.reconciliationDeferredBySlot.delete(id);
  s.slot_payloads.delete(id);
  if (payload !== undefined) {
    if (pool(s) + cost(payload) > PUBLIC_SAVE_POOL_BUDGET_BYTES) {
      if (row.desktopSyncPending) throw error("QUOTA_EXCEEDED");
      row = { ...row, desktopOnlyLocalQuotaDeferred: true };
    } else {
      s.slot_payloads.set(id, payload);
      row = { ...row, payloadHash: sha256Hex(payload) };
    }
  }
  s.slot_index.set(id, row);
}
function defer(s: State, id: string, reason: string, source: Deferred["source"] = "desktop_reconcile") {
  s.storage_meta.reconciliationDeferredBySlot.set(id, { source, reason });
  return "deferred" as const;
}
export function classifyLocalSlotRow(row: SlotRow | undefined, payload: string | undefined, deferred = false) {
  if (deferred || row?.reconciliationDeferred) return "reconciliationDeferred";
  if (
    row?.localCorruptBlocked ||
    (!row && payload !== undefined) ||
    (row &&
      (typeof row !== "object" ||
        Array.isArray(row) ||
        (row.metadata && row.metadata.slotId !== row.slotId) ||
        (!row.deleted && row.generation > 0 && !PUBLICATION_ID_RE.test(row.publicationId)) ||
        (row.desktopOnlyLocalQuotaDeferred && (row.deleted || row.desktopSyncPending || !row.metadata)) ||
        (row.desktopSyncPending && !isDurableDesktopSlotToken(row.pendingBaseDesktopToken, row.slotId)))) ||
    (row &&
      (!ALL_SAVE_SLOT_IDS.includes(row.slotId) ||
        !Number.isSafeInteger(row.generation) ||
        row.generation < 0 ||
        row.generation > MAX_SLOT_GEN ||
        (row.deleted || row.desktopOnlyLocalQuotaDeferred
          ? payload !== undefined
          : typeof payload !== "string" ||
            !payload ||
            (row.payloadHash && sha256Hex(payload) !== row.payloadHash))))
  )
    return "localCorruptBlocked";
  if (row?.versionRejected || row?.metadata?.rulesetOverrides?.["rebellionControlIgnoresPdb"] === true)
    return "versionRejected";
  return row && !row.deleted ? "compatible" : "empty";
}
interface FallbackEntry {
  fallbackMigrationId: string;
  baseSlotGen: number;
  baseSlotRevision: number;
  basePublicationId: string;
  baseDesktopToken: DesktopSlotToken;
  lastConfirmedDesktopToken: DesktopSlotToken;
  row?: SlotRow;
  payload?: string;
  suffix?: string;
}
export function validateQuickFallbackEntryShape(
  entry: unknown,
): entry is FallbackEntry & { payload: string; suffix: string } {
  if (!entry || typeof entry !== "object") return false;
  const e = entry as FallbackEntry;
  return (
    typeof e.suffix === "string" &&
    /^[A-Za-z0-9_.:-]{1,256}$/.test(e.suffix) &&
    typeof e.fallbackMigrationId === "string" &&
    PUBLICATION_ID_RE.test(e.fallbackMigrationId) &&
    Number.isSafeInteger(e.baseSlotRevision) &&
    e.baseSlotRevision >= 0 &&
    typeof e.payload === "string" &&
    !!decodeTrustedSoloSaveEnvelope(e.payload)
  );
}
type Bridge = Pick<
  StarcellDesktopBridge,
  "readDesktopSlot" | "readDesktopSlots" | "writeDesktopSlot" | "deleteDesktopSlot"
>;
export interface SlotStorageOptions {
  backend?: SlotBackend;
  local?: BrowserStorageLike | null;
  desktop?: Bridge | null;
  indexedDB?: IDBFactory | null;
  compatible?: (meta: LegacySlotMetadata | null, payload: string) => boolean;
  compression?: Codec;
}
let queue: Promise<unknown> = Promise.resolve();
function serialized<T>(work: () => Promise<T>): Promise<T> {
  const run = async (): Promise<T> =>
    globalThis.navigator?.locks ? await navigator.locks.request("starcell_save_slots_v1", work) : work();
  const result = queue.then(run, run);
  queue = result.catch(() => undefined);
  return result;
}
function keys(local: BrowserStorageLike | null) {
  return Array.from({ length: local?.length ?? 0 }, (_, i) => local?.key?.(i) ?? "");
}
function legacyDigest(live: DesktopSlotReadResponse) {
  return sha256Hex(
    canonicalPublicMetaFingerprint(live.metadata) +
      ":" +
      (live.token.kind === "legacy" ? live.token.legacyRawSha256 : ""),
  );
}
function mutationOptions(live: DesktopSlotReadResponse, backup: boolean): DesktopSlotMutationOptions {
  return {
    ...(live.token.kind === "legacy" && {
      expectedLegacyMetaFingerprint: canonicalPublicMetaFingerprint(live.metadata),
    }),
    ...(live.payload && { expectedVerifiedPayloadSha256: sha256Hex(live.payload) }),
    backupExistingBeforeOverwrite: backup || live.token.kind === "corrupt",
  };
}
function remember(m: Meta, id: string, live: DesktopSlotReadResponse) {
  const t = live.token;
  if (t.kind === "read_error") return;
  m.lastSyncedDesktopTokenBySlot.set(id, t);
  if (t.kind === "legacy") {
    m.lastSyncedLegacyMetaFingerprintBySlot.set(id, canonicalPublicMetaFingerprint(live.metadata));
    m.lastSyncedLegacyObsDigestBySlot.set(id, legacyDigest(live));
  }
}

export class AsyncSlotStorage {
  private state = fresh();
  private backend: SlotBackend;
  private outage = false;
  private autosaveSuspended = false;
  private releaseSession: (() => void) | undefined;
  private readonly local: BrowserStorageLike | null;
  private readonly desktop: Bridge | null;
  private readonly compression: Codec;
  private readonly observations = new Map<string, DesktopSlotReadResponse>();
  private readonly handles = new Map<string, { id: string; revision: number; live: DesktopSlotReadResponse }>();
  private readonly fallbackKeys = new Set<string>();
  constructor(private readonly options: SlotStorageOptions = {}) {
    this.backend = options.backend ?? createMemorySlotBackend();
    this.local = options.local === undefined ? getSafeLocalStorage() : options.local;
    this.desktop = options.desktop === undefined ? getDesktopBridge() : options.desktop;
    this.compression = options.compression ?? codec;
  }
  private async tx<T>(edit: (s: State) => T) {
    try {
      const { state, result } = await this.backend.transaction(edit);
      this.state = state;
      return result;
    } catch (e) {
      if (e instanceof Error && e.name === "QuotaExceededError") throw error("QUOTA_EXCEEDED");
      throw e;
    }
  }
  private cache() {
    try {
      this.local?.setItem(
        SAVE_SLOT_INDEX_KEY,
        JSON.stringify(this.listSlots().flatMap((r) => r.metadata ?? [])),
      );
    } catch {
      /* The committed read model remains authoritative. */
    }
  }
  private rev(id: string) {
    return this.state.storage_meta.localSlotRevisionBySlot.get(id) ?? 0;
  }
  private rejected(meta: LegacySlotMetadata | null, raw: string) {
    const issue = inspectSaveCompatibility(raw);
    return (
      meta?.rulesetOverrides?.["rebellionControlIgnoresPdb"] === true ||
      (issue !== null && issue !== "CORRUPT") ||
      this.options.compatible?.(meta, raw) === false
    );
  }
  private classification(id: string) {
    const s = this.state;
    if (s.slot_index.has(id) && s.slot_index.get(id)?.slotId !== id) return "localCorruptBlocked";
    return classifyLocalSlotRow(
      s.slot_index.get(id),
      s.slot_payloads.get(id),
      s.storage_meta.reconciliationDeferredBySlot.has(id),
    );
  }
  listSlots() {
    return ALL_SAVE_SLOT_IDS.flatMap((id) => {
      const row = this.state.slot_index.get(id);
      const status = this.classification(id);
      if (status === "empty") return [];
      return [
        {
          slotId: id,
          metadata: null,
          generation: 0,
          publicationId: "",
          ...structuredClone(row),
          localCorruptBlocked: status === "localCorruptBlocked" || !!row?.localCorruptBlocked,
          reconciliationDeferred: status === "reconciliationDeferred",
          versionRejected: status === "versionRejected",
        },
      ];
    });
  }
  newestCompatibleAutosave() {
    return selectNewestCompatibleAutosave(
      this.listSlots().flatMap((r) => r.metadata ?? []),
      (m) => this.classification(m.slotId) === "compatible" && m.role !== "unresolved",
    );
  }
  captureHandle(id: string) {
    checkSlot(id);
    const live = this.observations.get(id) ?? emptyRead();
    this.observations.set(id, live);
    const revision = this.rev(id);
    for (const [key, h] of this.handles)
      if (h.id === id && h.revision === revision && h.live === live) return key;
    const key = nonce();
    this.handles.set(key, { id, revision, live });
    return key;
  }
  private observe(id: string, live: DesktopSlotReadResponse) {
    this.observations.set(id, live);
    for (const [key, h] of this.handles) if (h.id === id) this.handles.delete(key);
  }
  private checked(id: string, handle: string) {
    const h = this.handles.get(handle);
    if (!h || h.id !== id || h.revision !== this.rev(id)) throw error("CAS_CONFLICT");
    return h.live;
  }
  private persistFallback(id: string, entry: FallbackEntry) {
    if (!this.local) throw error("STORAGE_UNAVAILABLE");
    try {
      this.local.setItem(id, JSON.stringify(entry));
      this.fallbackKeys.add(id);
    } catch {
      throw error("QUOTA_EXCEEDED");
    }
  }
  private readFallback(key: string): FallbackEntry | null {
    const text = this.local?.getItem(key);
    if (!text) return null;
    try {
      return JSON.parse(text) as FallbackEntry;
    } catch {
      return null;
    }
  }
  private async migrate(key: string, expected?: string, choice?: "keep_local" | "use_fallback") {
    const quick = key.startsWith(fallbackQuick);
    const id = key.slice((quick ? fallbackQuick : fallbackPrefix).length);
    const e = this.readFallback(key);
    if (choice && choice !== "keep_local" && choice !== "use_fallback") throw error("INVALID_CHOICE");
    if (choice && (!expected || !e || expected !== e.fallbackMigrationId)) throw error("CAS_CONFLICT");
    const applied = await this.tx((s) => {
      const m = s.storage_meta,
        receipts = m.appliedFallbackMigrationIds;
      const deferred = quick ? m.reconciliationDeferredQuickByKey : m.reconciliationDeferredBySlot;
      const block = (reason: string) => {
        deferred.set(id, { source: "fallback_return", reason });
        return false;
      };
      if (!e || typeof e.fallbackMigrationId !== "string" || !PUBLICATION_ID_RE.test(e.fallbackMigrationId))
        return block("invalid_fallback");
      const receipt = e.fallbackMigrationId;
      if (quick ? receipts.quickIds.has(receipt) : receipts.bySlot.get(id) === receipt) return true;
      if (quick) {
        if (!validateQuickFallbackEntryShape(e) || e.suffix !== id) return block("invalid_fallback");
        if (receipts.quickIds.size >= 64) return block("receipt_ring_full");
      } else if (
        !e.row ||
        e.row.slotId !== id ||
        !ALL_SAVE_SLOT_IDS.includes(id) ||
        !isDurableDesktopSlotToken(e.baseDesktopToken, id) ||
        !isDurableDesktopSlotToken(e.lastConfirmedDesktopToken, id) ||
        classifyLocalSlotRow(e.row, e.payload) === "localCorruptBlocked"
      )
        return block("invalid_fallback");
      const current = s.slot_index.get(id);
      const previous = quick ? s.quick_saves.get(id) : s.slot_payloads.get(id);
      const occupied = (quick ? s.quick_saves : s.slot_index).has(id) || (!quick && s.slot_payloads.has(id));
      const diverged =
        !this.outage &&
        ((occupied && !e.baseSlotRevision) ||
          ((quick ? m.quickSaveRevisionBySuffix : m.localSlotRevisionBySlot).get(id) ?? 0) !==
            e.baseSlotRevision);
      const changed =
        !this.outage &&
        !quick &&
        ((current?.generation ?? 0) !== e.baseSlotGen ||
          (current?.publicationId ?? "") !== e.basePublicationId ||
          !desktopSlotTokenEquals(m.lastSyncedDesktopTokenBySlot.get(id) ?? absent, e.baseDesktopToken));
      if (!choice && (diverged || changed) && !quick && e.row?.deleted) return block("divergent_delete");
      const keep = choice === "keep_local" || (!choice && (diverged || changed));
      const displaced = keep ? e.payload : previous;
      if (
        (keep || choice === "use_fallback") &&
        displaced !== undefined &&
        !recover(s, {
          id: receipt,
          groupKey: id,
          reason: "fallback_return",
          payload: displaced,
          metadata: (keep ? e.row : current)?.metadata ?? null,
        })
      )
        return block("conflict_reserve_full");
      if (!keep) {
        if (
          e.payload &&
          pool(s) - (previous ? cost(previous) : 0) + cost(e.payload) > PUBLIC_SAVE_POOL_BUDGET_BYTES
        )
          return block("local_quota");
        if (quick) {
          s.quick_saves.set(id, e.payload!);
          m.quickSaveRevisionBySuffix.set(id, (m.quickSaveRevisionBySuffix.get(id) ?? 0) + 1);
        } else {
          replace(s, e.row!, e.payload);
          if (!e.row!.desktopSyncPending) m.lastSyncedDesktopTokenBySlot.set(id, e.lastConfirmedDesktopToken);
        }
      }
      if (!this.outage) {
        if (quick) receipts.quickIds.add(receipt);
        else receipts.bySlot.set(id, receipt);
      }
      deferred.delete(id);
      return true;
    }).catch(async (err) => {
      if (err.code !== "QUOTA_EXCEEDED") throw err;
      await this.tx((s) =>
        (quick
          ? s.storage_meta.reconciliationDeferredQuickByKey
          : s.storage_meta.reconciliationDeferredBySlot
        ).set(id, { source: "fallback_return", reason: "local_quota" }),
      );
      return false;
    });
    if (applied && !this.outage && this.readFallback(key)?.fallbackMigrationId === e?.fallbackMigrationId) {
      try {
        this.local?.removeItem?.(key);
      } catch {
        /* The receipt pins the applied write. */
      }
    }
  }
  startup() {
    return serialized(async () => {
      if (!this.options.backend) {
        const factory = this.options.indexedDB === undefined ? globalThis.indexedDB : this.options.indexedDB;
        try {
          if (!factory) throw error("STORAGE_UNAVAILABLE");
          this.backend = await openIndexedDbSlotBackend(factory);
          this.outage = false;
        } catch {
          this.outage = true;
        }
      }
      const allKeys = new Set([...keys(this.local), ...this.fallbackKeys]);
      for (const id of ALL_SAVE_SLOT_IDS)
        if (this.local?.getItem(fallbackPrefix + id)) allKeys.add(fallbackPrefix + id);
      const pending = [...allKeys].filter(
        (k) => (k.startsWith(fallbackPrefix) || k.startsWith(fallbackQuick)) && this.local?.getItem(k),
      );
      const pinned = new Set(pending.map((k) => this.readFallback(k)?.fallbackMigrationId));
      await this.tx((s) => {
        const m = s.storage_meta;
        const receipts = m.appliedFallbackMigrationIds;
        for (const id of receipts.quickIds) if (!pinned.has(id)) receipts.quickIds.delete(id);
        for (const [id, r] of receipts.bySlot) if (!pinned.has(r)) receipts.bySlot.delete(id);
        for (const [id, d] of m.reconciliationDeferredBySlot)
          if (d.source === "fallback_return" && !pending.includes(fallbackPrefix + id))
            m.reconciliationDeferredBySlot.delete(id);
        for (const id of m.reconciliationDeferredQuickByKey.keys())
          if (!pending.includes(fallbackQuick + id)) m.reconciliationDeferredQuickByKey.delete(id);
        if (!m.browserLegacyMigratedV1) {
          const index = listSaveSlotMetadata(this.local);
          for (const id of ALL_SAVE_SLOT_IDS) {
            const payload = this.local?.getItem(buildSaveSlotStorageKey(id));
            if (!payload || s.slot_index.has(id)) continue;
            const metadata = index.find((x) => x.slotId === id) ?? unknownSide(id, payload);
            replace(
              s,
              {
                slotId: id,
                metadata,
                generation: 0,
                publicationId: "",
                versionRejected: this.rejected(metadata, payload),
                localCorruptBlocked: !decodeTrustedSoloSaveEnvelope(payload),
              },
              payload,
            );
          }
          for (const key of allKeys)
            if (key.startsWith(quickPrefix)) {
              const suffix = key.slice(quickPrefix.length),
                payload = this.local?.getItem(key);
              if (
                payload &&
                !s.quick_saves.has(suffix) &&
                pool(s) + cost(payload) <= PUBLIC_SAVE_POOL_BUDGET_BYTES
              ) {
                s.quick_saves.set(suffix, payload);
                m.quickSaveRevisionBySuffix.set(suffix, 1);
              }
            }
          m.browserLegacyMigratedV1 = true;
        }
      });
      for (const key of pending) await this.migrate(key);
      await this.tx((s) => {
        for (const [id, row] of s.slot_index) {
          const payload = s.slot_payloads.get(id);
          if (payload && row)
            s.slot_index.set(id, {
              ...row,
              localCorruptBlocked: !!row.localCorruptBlocked || inspectSaveCompatibility(payload) === "CORRUPT",
              versionRejected: this.rejected(row.metadata, payload),
            });
        }
      });
      if (this.desktop) {
        const live = await this.desktop.readDesktopSlots();
        for (const id of ALL_SAVE_SLOT_IDS) await this.reconcile(id, live[id] ?? emptyRead());
      }
      this.cache();
      return this.listSlots();
    });
  }
  listDeferred() {
    const m = this.state.storage_meta;
    return [
      ...Array.from(m.reconciliationDeferredBySlot, ([id, d]) => ({
        ...d,
        id,
        quick: false,
        fallbackMigrationId: this.readFallback(fallbackPrefix + id)?.fallbackMigrationId,
      })),
      ...Array.from(m.reconciliationDeferredQuickByKey, ([id, d]) => ({
        ...d,
        id,
        quick: true,
        fallbackMigrationId: this.readFallback(fallbackQuick + id)?.fallbackMigrationId,
      })),
    ];
  }
  resolveFallbackDeferred(
    id: string,
    expectedFallbackMigrationId: string,
    choice: "keep_local" | "use_fallback",
  ) {
    checkSlot(id);
    return serialized(async () => {
      await this.migrate(fallbackPrefix + id, expectedFallbackMigrationId, choice);
      if (this.desktop && !this.state.storage_meta.reconciliationDeferredBySlot.has(id))
        await this.reconcile(id, await this.desktop.readDesktopSlot(id));
      this.cache();
    });
  }
  resolveQuickFallbackDeferred(
    suffix: string,
    expectedFallbackMigrationId: string,
    choice: "keep_local" | "use_fallback",
  ) {
    return serialized(() => this.migrate(fallbackQuick + suffix, expectedFallbackMigrationId, choice));
  }
  quickSaveRevision(suffix: string) {
    return this.state.storage_meta.quickSaveRevisionBySuffix.get(suffix) ?? 0;
  }
  readQuick(suffix: string) {
    return this.state.quick_saves.get(suffix) ?? null;
  }
  writeQuick(suffix: string, payload: string, expectedRevision: number) {
    return serialized(() =>
      this.tx((s) => {
        const m = s.storage_meta;
        if ((m.quickSaveRevisionBySuffix.get(suffix) ?? 0) !== expectedRevision) throw error("CAS_CONFLICT");
        if (m.reconciliationDeferredQuickByKey.has(suffix)) throw error("RECONCILIATION_DEFERRED");
        s.quick_saves.set(suffix, payload);
        if (pool(s) > PUBLIC_SAVE_POOL_BUDGET_BYTES) throw error("QUOTA_EXCEEDED");
        if (this.outage) {
          const key = fallbackQuick + suffix;
          const entry = {
            suffix,
            payload,
            fallbackMigrationId: nonce(),
            baseSlotGen: 0,
            basePublicationId: "",
            baseSlotRevision: this.readFallback(key)?.baseSlotRevision ?? expectedRevision,
            baseDesktopToken: absent,
            lastConfirmedDesktopToken: absent,
          };
          if (!validateQuickFallbackEntryShape(entry)) throw error("CORRUPT");
          let used = cost(payload);
          for (const k of new Set([...keys(this.local), ...this.fallbackKeys]))
            if (k !== key && k.startsWith(fallbackQuick)) used += cost(this.readFallback(k)?.payload ?? "");
          if (used > CONFLICT_RESERVE_BUDGET_BYTES) throw error("QUOTA_EXCEEDED");
          this.persistFallback(key, entry);
        }
        m.quickSaveRevisionBySuffix.set(suffix, expectedRevision + 1);
      }),
    );
  }
  private async publish(
    row: SlotRow,
    payload: string | undefined,
    live: DesktopSlotReadResponse,
    backup: boolean,
  ) {
    const id = row.slotId,
      t = live.token;
    if (!this.desktop) return live;
    if (t.kind === "read_error") throw error("RECONCILIATION_DEFERRED");
    const opts = mutationOptions(live, backup);
    const env = row.deleted
      ? null
      : desktopEnvelope(
          row.metadata as SaveSlotMetadata,
          payload!,
          row.generation,
          row.publicationId,
          this.compression,
        );
    const result = env
      ? await this.desktop.writeDesktopSlot(id, isAutosaveSlotId(id) ? "autosave" : "manual", env, t, opts)
      : await this.desktop.deleteDesktopSlot(id, row.generation, new Date().toISOString(), t, opts);
    if (!result.ok) {
      if (result.code === "CAS_CONFLICT")
        this.observe(id, result.currentSlot ?? (await this.desktop.readDesktopSlot(id)));
      throw error(result.code ?? "IO_ERROR");
    }
    return result.token
      ? { token: result.token, metadata: row.metadata, payload: env?.payload ?? null, tombstone: null }
      : this.desktop.readDesktopSlot(id);
  }
  private async commit(
    id: string,
    live: DesktopSlotReadResponse,
    metadata: SaveSlotMetadata | null,
    payload?: string,
    keepMarker = false,
    backup = false,
  ) {
    checkSlot(id);
    const old = this.state.slot_index.get(id),
      m = this.state.storage_meta;
    if (!isDurableDesktopSlotToken(live.token, id)) throw error("RECONCILIATION_DEFERRED");
    const generation =
      Math.max(gen(live.token), m.localHighWaterGenBySlot.get(id) ?? 0, old?.generation ?? 0) +
      (metadata ? 1 : 0);
    if (!Number.isSafeInteger(generation) || generation > MAX_SLOT_GEN) throw error("SLOT_GEN_OVERFLOW");
    const row: SlotRow = {
      slotId: id,
      generation,
      metadata,
      publicationId: nonce(),
      deleted: !metadata,
      ...(payload && {
        versionRejected: this.rejected(metadata, payload),
        localCorruptBlocked: inspectSaveCompatibility(payload) === "CORRUPT",
      }),
      ...(!this.desktop && {
        desktopSyncPending: true,
        pendingBaseDesktopToken: m.lastSyncedDesktopTokenBySlot.get(id) ?? absent,
      }),
    };
    const updated = await this.publish(row, payload, live, backup);
    const save = (stub: boolean) =>
      this.tx((s) => {
        replace(
          s,
          stub ? { ...row, desktopOnlyLocalQuotaDeferred: true } : row,
          stub ? undefined : payload,
          keepMarker,
        );
        if (this.outage) {
          const key = fallbackPrefix + id,
            prior = this.readFallback(key);
          this.persistFallback(key, {
            row,
            ...(payload !== undefined && { payload }),
            fallbackMigrationId: nonce(),
            baseSlotGen: prior?.baseSlotGen ?? old?.generation ?? 0,
            baseSlotRevision: prior?.baseSlotRevision ?? this.rev(id),
            basePublicationId: prior?.basePublicationId ?? old?.publicationId ?? "",
            baseDesktopToken: prior?.baseDesktopToken ?? m.lastSyncedDesktopTokenBySlot.get(id) ?? absent,
            lastConfirmedDesktopToken: updated.token.kind === "read_error" ? absent : updated.token,
          });
        }
        if (this.desktop) remember(s.storage_meta, id, updated);
        if (!metadata) {
          s.storage_meta.lastDeletedDesktopTokenBySlot.set(id, live.token as DesktopSlotToken);
          if (live.token.kind === "legacy")
            s.storage_meta.lastDeletedLegacyObsDigestBySlot.set(id, legacyDigest(live));
        }
      });
    try {
      await save(false);
    } catch (e) {
      if (!this.desktop || !metadata || !(e instanceof Error) || e.message !== "QUOTA_EXCEEDED") throw e;
      await save(true);
    }
    this.observe(id, updated);
    this.cache();
    return id;
  }
  saveManual(metadata: SaveSlotMetadata, payload: string, observationHandleId: string) {
    return serialized(async () => {
      await this.tx(() => undefined);
      const id = metadata.slotId;
      if (isAutosaveSlotId(id)) throw error("INVALID_SLOT_ORIGIN");
      if (!["empty", "compatible"].includes(this.classification(id))) throw error("RECONCILIATION_DEFERRED");
      return this.commit(
        id,
        this.checked(id, observationHandleId),
        metadata,
        payload,
        false,
        this.classification(id) !== "compatible",
      );
    });
  }
  deleteSlot(id: string, observationHandleId: string) {
    return serialized(async () => {
      await this.tx(() => undefined);
      if (this.state.storage_meta.reconciliationDeferredBySlot.has(id)) throw error("RECONCILIATION_DEFERRED");
      return this.commit(id, this.checked(id, observationHandleId), null, undefined, false, true);
    });
  }
  /** A deep-linked tab can inspect or export saves while another tab owns the match. */
  acquireActiveSession(deepLink = false): Promise<boolean> {
    if (this.releaseSession) return Promise.resolve(!this.autosaveSuspended);
    this.autosaveSuspended = deepLink;
    if (!globalThis.navigator?.locks) return Promise.resolve(!deepLink);
    return new Promise<boolean>((resolve, reject) => {
      void navigator.locks
        .request("starcell_active_session_v1", { ifAvailable: true }, async (lock) => {
          this.autosaveSuspended = !lock || deepLink;
          if (!lock) {
            resolve(false);
            return;
          }
          await new Promise<void>((release) => {
            this.releaseSession = release;
            resolve(!this.autosaveSuspended);
          });
        })
        .catch(reject);
    });
  }
  releaseActiveSession() {
    this.releaseSession?.();
    this.releaseSession = undefined;
    this.autosaveSuspended = true;
  }
  autosave(metadata: SaveSlotMetadata, payload: string) {
    return serialized(async () => {
      await this.tx(() => undefined);
      if (this.autosaveSuspended) throw error("RECONCILIATION_DEFERRED");
      for (const id of [AUTOSAVE_SLOT_ID, AUTOSAVE_PROTECTED_ALT_SLOT_ID]) {
        if (!["empty", "compatible"].includes(this.classification(id))) continue;
        const live = (await this.desktop?.readDesktopSlot(id)) ?? emptyRead();
        const m = this.state.storage_meta;
        if (
          this.desktop &&
          (!desktopSlotTokenEquals(live.token, m.lastSyncedDesktopTokenBySlot.get(id) ?? absent) ||
            (live.token.kind === "legacy" && m.lastSyncedLegacyObsDigestBySlot.get(id) !== legacyDigest(live)))
        )
          continue;
        return this.commit(
          id,
          live,
          { ...metadata, slotId: id, label: id === AUTOSAVE_SLOT_ID ? "Autosave" : "Autosave (New Match)" },
          payload,
        );
      }
      throw error("RECONCILIATION_DEFERRED");
    });
  }

  private async reconcile(id: string, live: DesktopSlotReadResponse, force = false) {
    checkSlot(id);
    this.observe(id, live);
    const s = this.state,
      m = s.storage_meta,
      t = live.token;
    if (m.reconciliationDeferredBySlot.get(id)?.source === "fallback_return") return "deferred";
    const block = (reason: string) => this.tx((draft) => defer(draft, id, reason));
    if (t.kind === "read_error") return block("deferred_desktop_read_error");
    if (
      t.kind === "tombstone" &&
      (!live.tombstone ||
        live.tombstone.slotId !== id ||
        live.tombstone.deletedThroughGen !== t.deletedThroughGen ||
        !validateIso8601ProlepticGregorian(live.tombstone.deletedAtIso))
    )
      return block("desktop_corrupt");
    if (!isDurableDesktopSlotToken(t, id) || t.kind === "corrupt") return block("desktop_corrupt");
    const row = s.slot_index.get(id),
      local = s.slot_payloads.get(id);
    const classification =
      s.slot_index.has(id) && row?.slotId !== id ? "localCorruptBlocked" : classifyLocalSlotRow(row, local);
    if (!force && classification === "localCorruptBlocked") {
      return this.tx((draft) => {
        draft.slot_index.set(id, {
          generation: 0,
          publicationId: "",
          metadata: null,
          ...row,
          slotId: id,
          localCorruptBlocked: true,
        });
        return defer(draft, id, "local_corrupt");
      });
    }
    let raw: string | undefined;
    if (t.kind === "slot" || t.kind === "legacy") {
      if (
        !live.payload ||
        (t.kind === "slot" &&
          (!live.metadata ||
            live.metadata.slotId !== id ||
            t.publicMetaFingerprint !== canonicalPublicMetaFingerprint(live.metadata)))
      )
        return block("desktop_corrupt");
      try {
        if (t.kind === "slot") {
          const { header } = JSON.parse(live.payload.slice(5));
          if (
            header.slotId !== id ||
            header.generation !== String(t.generation).padStart(16, "0") ||
            header.publicationId !== t.publicationId ||
            header.publicMetaFingerprint !== t.publicMetaFingerprint ||
            header.publicPayloadDigest !== t.publicPayloadDigest
          )
            return block("desktop_corrupt");
        }
        raw = unwrap(live.payload, this.compression);
      } catch {
        return block("desktop_corrupt");
      }
      if (inspectSaveCompatibility(raw) === "CORRUPT") return block("desktop_corrupt");
    }
    const floor = m.localDeletedThroughGenBySlot.get(id) ?? -1;
    const same =
      t.kind === "slot"
        ? row?.publicationId === t.publicationId &&
          row.generation === t.generation &&
          canonicalPublicMetaFingerprint(row.metadata) === t.publicMetaFingerprint &&
          desktopSlotTokenEquals(m.lastSyncedDesktopTokenBySlot.get(id), t)
        : t.kind === "legacy"
          ? m.lastSyncedLegacyObsDigestBySlot.get(id) === legacyDigest(live)
          : t.kind === "tombstone" && row?.deleted && row.generation === t.deletedThroughGen;
    const push = async (backup: boolean) => {
      if (
        !row ||
        row.desktopOnlyLocalQuotaDeferred ||
        classification === "versionRejected" ||
        (!row.deleted && (!row.metadata || row.metadata.role === "unresolved" || !local))
      )
        return block("local_protected");
      if (!this.desktop) return "local";
      if (backup && live.payload) {
        const saved = await this.tx((draft) => {
          if (
            !recover(draft, {
              id: sha256Hex(JSON.stringify(t)),
              groupKey: id,
              reason: "desktop_rollback",
              payload: raw!,
              metadata: live.metadata,
            })
          )
            return false;
          draft.storage_meta.lastBackedUpDesktopTokenBySlot.set(id, t);
          if (t.kind === "legacy")
            draft.storage_meta.lastBackedUpLegacyObsDigestBySlot.set(id, legacyDigest(live));
          return true;
        });
        if (!saved) return block("conflict_reserve_full");
      }
      try {
        const updated = await this.publish(row, local, live, backup);
        this.observe(id, updated);
        await this.tx((draft) => {
          const { pendingBaseDesktopToken, desktopSyncPending, ...settled } = row;
          replace(draft, settled, local, true);
          remember(draft.storage_meta, id, updated);
        });
        return "repushed";
      } catch (e) {
        return block(e instanceof Error ? e.message : "IO_ERROR");
      }
    };
    // Pending writes may retry only on their observed base. A divergent peer
    // displaces a pending draft only after its recovery copy commits.
    const pending = row?.desktopSyncPending && !same;
    const covered = (t.kind === "slot" || t.kind === "legacy") && gen(t) <= floor;
    const base =
      desktopSlotTokenEquals(row?.pendingBaseDesktopToken, t) &&
      (t.kind !== "legacy" || m.lastSyncedLegacyObsDigestBySlot.get(id) === legacyDigest(live));
    if (
      !force &&
      pending &&
      (t.kind === "absent" || base) &&
      (row.generation > gen(t) || (row.deleted && row.generation >= gen(t)))
    )
      return push(false);
    if (!force && covered) {
      if (row && row.generation > floor) return push(true);
      return this.tx((draft) => {
        if (row && !row.deleted)
          replace(draft, { slotId: id, generation: floor, publicationId: "", metadata: null, deleted: true });
        remember(draft.storage_meta, id, live);
        return "suppressed";
      });
    }
    if (t.kind === "absent") {
      if (force) throw error("INVALID_CHOICE");
      if (row && (row.deleted || row.generation > 0)) return push(false);
      await this.tx((draft) => {
        remember(draft.storage_meta, id, live);
        draft.storage_meta.reconciliationDeferredBySlot.delete(id);
      });
      return "absent";
    }
    if (!force && row && !pending && row.generation > gen(t)) return push(t.kind !== "tombstone");
    const reason = pending
      ? "pending_divergence"
      : row?.generation === gen(t)
        ? "divergent_equal_gen"
        : "replaced";
    const preserve =
      !same &&
      local !== undefined &&
      (force ||
        pending ||
        row?.generation === gen(t) ||
        classification === "versionRejected" ||
        !m.lastSyncedDesktopTokenBySlot.has(id));
    const adopt = (stub: boolean) =>
      this.tx((draft) => {
        if (
          !force &&
          preserve &&
          !recover(draft, {
            id: sha256Hex(id + ":" + row?.publicationId + ":" + local),
            groupKey: id,
            reason,
            payload: local,
            metadata: row?.metadata ?? null,
          })
        )
          return defer(draft, id, "conflict_reserve_full");
        const versionRejected = !!raw && this.rejected(live.metadata, raw);
        replace(
          draft,
          {
            slotId: id,
            metadata: live.metadata ?? (raw ? unknownSide(id, raw) : null),
            generation: gen(t),
            publicationId: t.kind === "slot" ? t.publicationId : "",
            deleted: t.kind === "tombstone",
            versionRejected,
            desktopOnlyLocalQuotaDeferred: stub,
          },
          stub ? undefined : raw,
          !!same && !versionRejected,
        );
        remember(draft.storage_meta, id, live);
        return same ? "identical" : t.kind === "tombstone" ? "deleted" : "adopted";
      });
    try {
      return await adopt(false);
    } catch (e) {
      if (!(e instanceof Error) || e.message !== "QUOTA_EXCEEDED") throw e;
      if (!force && preserve) return block("local_quota");
      return adopt(true);
    }
  }
  reconcileDesktopSlot(id: string, live?: DesktopSlotReadResponse) {
    return serialized(async () => {
      await this.tx(() => undefined);
      const result = await this.reconcile(id, live ?? (await this.desktop?.readDesktopSlot(id)) ?? emptyRead());
      this.cache();
      return result;
    });
  }
  resolveDeferred(id: string, choice: "keep_local" | "use_desktop", observationHandleId: string) {
    return serialized(async () => {
      await this.tx(() => undefined);
      const live = this.checked(id, observationHandleId);
      if (this.state.storage_meta.reconciliationDeferredBySlot.get(id)?.source !== "desktop_reconcile")
        throw error("INVALID_CHOICE");
      if (choice === "use_desktop") {
        const latest = (await this.desktop?.readDesktopSlot(id)) ?? live;
        if (
          !desktopSlotTokenEquals(latest.token, live.token) ||
          (live.token.kind === "legacy" && legacyDigest(live) !== legacyDigest(latest))
        )
          throw error("CAS_CONFLICT");
        const result = await this.reconcile(id, latest, true);
        this.cache();
        return result;
      }
      const row = this.state.slot_index.get(id),
        payload = this.state.slot_payloads.get(id);
      if (
        choice !== "keep_local" ||
        !row?.metadata ||
        row.metadata.role === "unresolved" ||
        classifyLocalSlotRow(row, payload) !== "compatible"
      )
        throw error("INVALID_CHOICE");
      return this.commit(id, live, row.metadata as SaveSlotMetadata, payload, true, true);
    });
  }
  retryRecoveredSave(conflictId: string, targetId: string, handle: string) {
    return serialized(async () => {
      await this.tx(() => undefined);
      const item = this.state.conflicts.get(conflictId);
      if (
        !item?.metadata ||
        item.metadata.role === "unresolved" ||
        isAutosaveSlotId(targetId) ||
        this.classification(targetId) !== "empty"
      )
        throw error("INVALID_CHOICE");
      const live = this.checked(targetId, handle);
      await this.commit(
        targetId,
        live,
        { ...item.metadata, role: item.metadata.role, slotId: targetId },
        item.payload,
      );
      await this.tx((s) => s.conflicts.delete(conflictId));
    });
  }
  restoreCorruptLocalFromDesktop(id: string, handle: string) {
    return this.resolveDeferred(id, "use_desktop", handle);
  }
  async exportSlot(id: string) {
    checkSlot(id);
    const row = this.state.slot_index.get(id);
    if (!row?.desktopOnlyLocalQuotaDeferred) return this.state.slot_payloads.get(id) ?? null;
    const current = await this.desktop?.readDesktopSlot(id);
    if (
      !current?.payload ||
      !desktopSlotTokenEquals(current.token, this.state.storage_meta.lastSyncedDesktopTokenBySlot.get(id))
    )
      throw error("CAS_CONFLICT");
    return unwrap(current.payload, this.compression);
  }
  listRecoveredSaves() {
    return structuredClone([...this.state.conflicts.values()]);
  }
  exportRecoveredSave(id: string) {
    return this.state.conflicts.get(id)?.payload ?? null;
  }
  discardRecoveredSave(id: string, confirmed: boolean) {
    return serialized(() => this.tx((s) => confirmed && s.conflicts.delete(id)));
  }
  setUnfinishedSessionMarker(id: string | null) {
    return serialized(() =>
      this.tx((s) => {
        const row = id && s.slot_index.get(id);
        s.storage_meta.unfinishedSessionMarker =
          row && !row.deleted
            ? {
                slotId: row.slotId,
                slotRevision: s.storage_meta.localSlotRevisionBySlot.get(row.slotId) ?? 0,
                publicationId: row.publicationId,
              }
            : null;
      }),
    );
  }
  async revalidateResume() {
    const marker = this.getUnfinishedSessionMarker();
    if (!marker) return null;
    if (this.desktop) await this.reconcileDesktopSlot(marker.slotId);
    const validated = this.getUnfinishedSessionMarker();
    return validated?.slotId === marker.slotId && validated.publicationId === marker.publicationId
      ? validated
      : null;
  }
  getUnfinishedSessionMarker() {
    const marker = this.state.storage_meta.unfinishedSessionMarker;
    return marker &&
      this.rev(marker.slotId) === marker.slotRevision &&
      this.classification(marker.slotId) === "compatible" &&
      this.state.slot_index.get(marker.slotId)?.publicationId === marker.publicationId
      ? { ...marker }
      : null;
  }
}

export const createAsyncSlotStorage = (options?: SlotStorageOptions) => new AsyncSlotStorage(options);
const adapters = new WeakMap<BrowserStorageLike, AsyncSlotStorage>();
export function getSlotStorage(storage: BrowserStorageLike) {
  let adapter = adapters.get(storage);
  if (!adapter) {
    adapter = new AsyncSlotStorage({ local: storage });
    adapters.set(storage, adapter);
  }
  return adapter;
}
async function cachePayload(storage: BrowserStorageLike, adapter: AsyncSlotStorage, id: string) {
  const raw = await adapter.exportSlot(id);
  if (raw !== null) storage.setItem(buildSaveSlotStorageKey(id), raw);
  else storage.removeItem?.(buildSaveSlotStorageKey(id));
}
export async function hydrateDesktopSavesIntoStorage(storage: BrowserStorageLike | null): Promise<boolean> {
  if (!storage) return false;
  const adapter = getSlotStorage(storage);
  const rows = await adapter.startup();
  for (const row of rows) {
    try {
      await cachePayload(storage, adapter, row.slotId);
    } catch {
      /* Derived cache only. */
    }
  }
  return rows.length > 0;
}
export async function syncDesktopSlotWrite(id: string, storage: BrowserStorageLike | null): Promise<void> {
  if (!storage) return;
  const adapter = getSlotStorage(storage);
  const meta = listSaveSlotMetadata(storage).find((m) => m.slotId === id);
  const raw = storage.getItem(buildSaveSlotStorageKey(id));
  if (!meta || !raw) return;
  if (isAutosaveSlotId(id)) {
    const target = await adapter.autosave(meta, raw);
    if (target !== id) {
      await cachePayload(storage, adapter, id);
      await cachePayload(storage, adapter, target);
    }
  } else await adapter.saveManual(meta, raw, adapter.captureHandle(id));
}
export async function syncDesktopSlotDelete(id: string, storage: BrowserStorageLike | null): Promise<void> {
  if (!storage) return;
  const adapter = getSlotStorage(storage);
  await adapter.deleteSlot(id, adapter.captureHandle(id));
}
export async function refreshDesktopSlotIntoStorage(
  id: string,
  storage: BrowserStorageLike | null,
): Promise<void> {
  if (!storage) return;
  const adapter = getSlotStorage(storage);
  if (getDesktopBridge()) await adapter.reconcileDesktopSlot(id);
  if (adapter.listSlots().some((r) => r.slotId === id)) await cachePayload(storage, adapter, id);
}
