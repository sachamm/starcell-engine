import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { LocalGameHost } from "../../engine/core/host.js";
import { decodeScv3SaveEnvelope } from "../../engine/core/replay.js";
import { sha256Hex } from "../../engine/core/scv3-codec.js";
import type { SeatClient, SessionStorageClient, GameAction, ViewUpdate } from "../../engine/core/client.js";
import type { PlayerSession } from "../../engine/core/session.js";
import { loadCampaignPackFromDir } from "../../engine/loader/node.js";
import { compileRuleset } from "../../engine/rules/compile.js";
import { composeProvinceKernel } from "../../engine/rules/province/kernel.js";
import { createProvinceInitialState } from "../../engine/rules/province/session.js";
import {
  AsyncSlotStorage,
  createMemorySlotBackend,
  openIndexedDbSlotBackend,
  desktopEnvelope,
  type SlotStorageOptions,
} from "../../engine/ui/app/storage.js";
import { encodeTrustedSoloSaveEnvelope } from "../../engine/ui/view-model/live-decision.js";
import {
  createHumanSeatPublicationAdapter,
  createSoloSessionStorageWrapper,
  createTrustedLocalPersistence,
  decideWithFallback,
  type SoloAiDecisionInput,
  type SoloTimerScheduler,
} from "../../engine/ui/view-model/solo-controller.js";
import {
  AUTOSAVE_PROTECTED_ALT_SLOT_ID,
  MAX_SLOT_GEN,
  canonicalPublicMetaFingerprint,
  isDurableDesktopSlotToken,
  validateIso8601ProlepticGregorian,
  type SaveSlotMetadata,
} from "../../engine/ui/view-model/save-slots.js";

const meta: SaveSlotMetadata = {
  slotId: "slot_1",
  label: "Slot 1",
  campaignId: "demo",
  scenarioId: "trial",
  scenarioName: "Trial",
  role: "insurgent",
  turn: 1,
  turnLimit: 5,
  difficulty: "standard",
  savedAtIso: "2026-01-01T00:00:00Z",
};
const encoded = JSON.stringify({
  header: { formatVersion: 1, stateSchemaVersion: 1, commandSchemaVersion: 1 },
});
const blob = { formatVersion: 1 as const, encoded, checksum: sha256Hex(encoded) };
const raw = encodeTrustedSoloSaveEnvelope(blob);
const id = meta.slotId;
function localStore() {
  const data = new Map<string, string>();
  return {
    data,
    get length() {
      return data.size;
    },
    key: (i: number) => [...data.keys()][i] ?? null,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => {
      data.set(k, v);
    },
    removeItem: (k: string) => {
      data.delete(k);
    },
  };
}
function desktop(t: TestContext): NonNullable<SlotStorageOptions["desktop"]> {
  const root = mkdtempSync(join(tmpdir(), "slot-v2-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return createRequire(import.meta.url)(resolve("desktop/main.cjs")).createDesktopSaveService(root);
}

test("desktop metadata, slot-scoped tokens and proleptic dates", () => {
  const a = { ...meta, rulesetOverrides: { b: [{ z: 1, a: 0 }], a: 1 } };
  const b = { ...meta, rulesetOverrides: { a: 1, b: [{ a: 0, z: 1 }] } };
  assert.equal(canonicalPublicMetaFingerprint(a), canonicalPublicMetaFingerprint(b));
  assert.notEqual(
    canonicalPublicMetaFingerprint(a),
    canonicalPublicMetaFingerprint({ ...a, aiPersonality: "balanced" }),
  );
  assert.ok(validateIso8601ProlepticGregorian("0000-02-29T00:00:00Z"));
  assert.ok(!validateIso8601ProlepticGregorian("1900-02-29T00:00:00Z"));
  assert.ok(!isDurableDesktopSlotToken({ kind: "read_error", slotId: id }, id));
  assert.ok(!isDurableDesktopSlotToken({ kind: "tombstone", slotId: id, deletedThroughGen: 1 }, "slot_2"));
});

test("atomic backend rollback, queue-front quick revisions, public pool and desktop-only stub", async (t) => {
  const backend = createMemorySlotBackend();
  const store = new AsyncSlotStorage({ backend });
  await store.startup();
  const writes = await Promise.allSettled([store.writeQuick("q", raw, 0), store.writeQuick("q", raw, 0)]);
  assert.deepEqual(
    writes.map((w) => w.status),
    ["fulfilled", "rejected"],
  );
  for (let i = 1; i < 32; i++) await store.writeQuick("q" + i, raw, 0);
  await assert.rejects(store.writeQuick("over", raw, 0), /QUOTA_EXCEEDED/);
  assert.equal(store.readQuick("over"), null);
  const service = desktop(t);
  const synced = new AsyncSlotStorage({ backend, desktop: service });
  await synced.startup();
  await synced.saveManual(meta, raw, synced.captureHandle(id));
  assert.equal(synced.listSlots()[0]?.desktopOnlyLocalQuotaDeferred, true);
  assert.equal(await synced.exportSlot(id), raw);
  assert.equal((await backend.transaction((s) => s.slot_payloads.has(id))).result, false);
});

test("outage keys return before desktop reads, stale confirmations cannot remove fallback, receipts are idempotent", async (t) => {
  const local = localStore(),
    backend = createMemorySlotBackend();
  const outage = new AsyncSlotStorage({ local, indexedDB: null });
  await outage.startup();
  await outage.saveManual(meta, raw, outage.captureHandle(id));
  await outage.writeQuick("live:trial:insurgent", raw, 0);
  const key = "starcell_fallback_slot_v2:" + id;
  const original = local.getItem(key)!;
  assert.ok(original);
  const service = desktop(t);
  const online = new AsyncSlotStorage({
    backend,
    local,
    desktop: {
      ...service,
      async readDesktopSlots() {
        assert.equal(local.getItem(key), null);
        assert.equal(local.getItem("starcell_conflict_v1:quick:live:trial:insurgent"), null);
        return service.readDesktopSlots();
      },
    },
  });
  await assert.rejects(online.resolveFallbackDeferred(id, "wrong", "keep_local"), /CAS_CONFLICT/);
  await online.startup();
  assert.equal(await online.exportSlot(id), raw);
  assert.equal(online.readQuick("live:trial:insurgent"), raw);
  assert.equal((await service.readDesktopSlot(id)).token.kind, "slot");
  local.setItem(key, original);
  await online.startup();
  assert.equal(online.listRecoveredSaves().length, 0);
});

test("real desktop CAS conflict refreshes the handle without rewriting the local snapshot", async (t) => {
  const service = desktop(t);
  const store = new AsyncSlotStorage({ backend: createMemorySlotBackend(), desktop: service });
  await store.startup();
  await store.saveManual(meta, raw, store.captureHandle(id));
  const handle = store.captureHandle(id);
  const first = await service.readDesktopSlot(id);
  assert.equal(first.token.kind, "slot");
  const changed = desktopEnvelope({ ...meta, turn: 2 }, raw, 2, "other_publication");
  assert.ok(
    (
      await service.writeDesktopSlot(id, "manual", changed, first.token, {
        backupExistingBeforeOverwrite: true,
      })
    ).ok,
  );
  await assert.rejects(store.deleteSlot(id, handle), /CAS_CONFLICT/);
  assert.equal(store.listSlots()[0]?.metadata?.turn, 1);
  assert.equal((await service.readDesktopSlot(id)).metadata?.turn, 2);
  assert.equal(await store.reconcileDesktopSlot(id), "adopted");
  assert.equal(store.listSlots()[0]?.metadata?.turn, 2);
  assert.equal(await store.reconcileDesktopSlot(id), "identical");
  await store.deleteSlot(id, store.captureHandle(id));
  assert.equal((await service.readDesktopSlot(id)).token.kind, "tombstone");
  assert.equal(await store.reconcileDesktopSlot(id, first), "suppressed");
  assert.equal(await store.exportSlot(id), null);
});

function remote(generation: number, publicationId: string): DesktopSlotReadResponse {
  const env = desktopEnvelope(meta, raw, generation, publicationId);
  return {
    metadata: meta,
    payload: env.payload,
    tombstone: null,
    token: {
      kind: "slot",
      slotId: id,
      generation,
      publicationId,
      publicPayloadDigest: sha256Hex(raw),
      publicMetaFingerprint: canonicalPublicMetaFingerprint(meta),
    },
  };
}
test("corrupt, pending, equal-generation, newer and tombstone reconciliation preserve recoverable bytes", async () => {
  const store = new AsyncSlotStorage({ backend: createMemorySlotBackend() });
  await store.startup();
  await store.saveManual(meta, raw, store.captureHandle(id));
  const corrupt: DesktopSlotReadResponse = {
    token: { kind: "corrupt", slotId: id, corruptRawSha256: sha256Hex("bad") },
    metadata: null,
    payload: null,
    tombstone: null,
  };
  assert.equal(await store.reconcileDesktopSlot(id, corrupt), "deferred");
  assert.equal(await store.exportSlot(id), raw);
  assert.equal(await store.reconcileDesktopSlot(id, remote(1, "different_slot_1")), "adopted");
  assert.equal(store.listRecoveredSaves()[0]?.reason, "pending_divergence");
  await store.setUnfinishedSessionMarker(id);
  for (let i = 2; i <= 4; i++)
    assert.equal(await store.reconcileDesktopSlot(id, remote(1, "different_slot_" + i)), "adopted");
  assert.equal(store.getUnfinishedSessionMarker(), null);
  assert.equal(await store.reconcileDesktopSlot(id, remote(1, "different_slot_5")), "deferred");
  assert.equal(store.listRecoveredSaves().length, 4);
  const conflict = store.listRecoveredSaves()[0]!;
  assert.equal(store.exportRecoveredSave(conflict.id), raw);
  assert.equal(await store.discardRecoveredSave(conflict.id, false), false);
  assert.ok(await store.discardRecoveredSave(conflict.id, true));
  assert.equal(await store.reconcileDesktopSlot(id, remote(2, "different_slot_6")), "adopted");
  assert.equal(
    await store.reconcileDesktopSlot(id, {
      ...corrupt,
      tombstone: { slotId: id, deletedThroughGen: 2, deletedAtIso: meta.savedAtIso },
      token: { kind: "tombstone", slotId: id, deletedThroughGen: 2 },
    }),
    "deleted",
  );
  assert.equal(await store.reconcileDesktopSlot(id, remote(MAX_SLOT_GEN, "different_slot_7")), "adopted");
  await assert.rejects(store.saveManual(meta, raw, store.captureHandle(id)), /SLOT_GEN_OVERFLOW/);
});

test("two incompatible autosaves suspend publication without destroying either generation", async () => {
  const backend = createMemorySlotBackend();
  const version = (campaignId: string) =>
    new AsyncSlotStorage({ backend, compatible: (m) => m?.campaignId === campaignId });
  const first = version("a");
  await first.startup();
  await first.autosave({ ...meta, campaignId: "a" }, raw);
  const second = version("b");
  await second.startup();
  assert.equal(await second.autosave({ ...meta, campaignId: "b" }, raw), AUTOSAVE_PROTECTED_ALT_SLOT_ID);
  assert.equal(second.newestCompatibleAutosave(), AUTOSAVE_PROTECTED_ALT_SLOT_ID);
  const third = version("c");
  await third.startup();
  await assert.rejects(third.autosave(meta, raw), /RECONCILIATION_DEFERRED/);
  assert.equal(third.newestCompatibleAutosave(), null);
  assert.deepEqual(
    third.listSlots().map((r) => r.metadata?.campaignId),
    ["a", "b"],
  );
});

test("Province canonical private continuation survives direct export, local restore and real desktop publication", async (t) => {
  const loaded = loadCampaignPackFromDir("examples/galactic-stress-sandbox");
  assert.ok(loaded.ok);
  const campaign = loaded.value;
  const scenario = campaign.scenarios.find((s) => s.ruleset.tier === "province")!;
  const kernel = composeProvinceKernel({ campaign, ruleset: compileRuleset(scenario.ruleset) });
  const host = new LocalGameHost(createProvinceInitialState({ campaign, scenarioId: scenario.id, seed: 57 }), {
    kernel,
  });
  assert.ok(host.bootstrap().ok);
  const hostStorage: SessionStorageClient = {
    async exportSave() {
      const encoded = host.exportScv3Save({
        slotId: "export",
        generation: 0,
        publicationId: "province_ui_test",
      });
      return { formatVersion: 1, encoded, checksum: sha256Hex(encoded) };
    },
    async importSave(blob) {
      host.importScv3Save(blob.encoded);
    },
  };
  let state = 17;
  const aiAgent = {
    id: "agent",
    role: "hegemony" as const,
    exportState: () => ({ state }),
    importState: (value: unknown) => {
      state = (value as { state: number }).state;
    },
    selectDecision: () => {
      throw new Error();
    },
  };
  const bridge = {
    get: () => host.getAgentContinuation(),
    set: (value: Readonly<Record<string, unknown>> | undefined) => host.setAgentContinuation(value),
  };
  const seed = "private_agent_seed";
  const storage = createSoloSessionStorageWrapper(hostStorage, aiAgent, undefined, bridge, seed);
  const local = createTrustedLocalPersistence({
    hostStorage,
    aiAgent,
    agentSeed: seed,
    agentContinuationBridge: bridge,
    getDefaultStorage: () => null,
  });
  const exported = (await storage.exportSave()).encoded;
  assert.ok(exported.startsWith("scv3:") && !exported.includes(seed));
  assert.equal(Buffer.from(JSON.parse(exported.slice(5)).privateBlock, "base64").length, 262144);
  assert.equal(decodeScv3SaveEnvelope(exported).tierBodyKind, "province_checkpoint_suffix");
  const download = await local.exportOpaqueDownloadPayload();
  assert.ok(download.ok && download.payload === exported);
  const service = desktop(t);
  const store = new AsyncSlotStorage({ backend: createMemorySlotBackend(), desktop: service });
  await store.startup();
  await store.saveManual(
    { ...meta, campaignId: campaign.manifest.id, scenarioId: scenario.id },
    exported,
    store.captureHandle(id),
  );
  const reloaded = new AsyncSlotStorage({ backend: createMemorySlotBackend(), desktop: service });
  await reloaded.startup();
  assert.equal(await reloaded.exportSlot(id), exported);
  state = 0;
  assert.ok((await local.importOpaqueDownloadPayload(exported)).ok);
  assert.equal(state, 17);
});

function clock() {
  let now = 0;
  const callbacks = new Map<unknown, { time: number; cb: () => void }>();
  const scheduler: SoloTimerScheduler = {
    schedule(cb, ms) {
      callbacks.set(cb, { time: now + ms, cb });
      return cb;
    },
    cancel(handle) {
      callbacks.delete(handle);
    },
  };
  return {
    scheduler,
    now: () => now,
    async advance(ms: number) {
      now += ms;
      for (const [key, entry] of callbacks)
        if (entry.time <= now) {
          callbacks.delete(key);
          entry.cb();
        }
      await new Promise<void>((resolve) => setImmediate(resolve));
    },
  };
}
const action: GameAction = { kind: "space.allocateLosses", payload: { losses: [] } };
function paired(early: boolean) {
  const timer = clock();
  const role = "insurgent";
  const prompt = { role, kind: action.kind, promptId: "human", context: { availableKinds: [action.kind] } };
  let revision = 1,
    calls = 0,
    concessions = 0;
  let notify!: (value: unknown) => void;
  let notifyBatch!: (value: unknown) => void;
  const view = () => ({
    view: { role, revision },
    observed: { phase: revision === 1 ? "space" : "game_over", visiblePrompts: [prompt] },
    catalog: {},
  });
  const batch = () => ({
    role,
    fromSeq: 0,
    toSeq: revision,
    events: [{ seq: revision }],
    snapshot: { obsSeq: revision },
  });
  const send = async () => {
    calls++;
    return { ok: false, code: "MATCH_TERMINATED" };
  };
  const client = {
    role,
    getView: async () => view(),
    getEvents: async () => [{ seq: revision }],
    getRetainedPlaybackWindow: async () => ({ latestObsSeq: revision }),
    getUndoStatus: async () => ({ revision }),
    subscribe(f: typeof notify) {
      notify = f;
      return () => {};
    },
    submit: send,
    undo: send,
    rewindPhase: send,
  } as unknown as SeatClient<"insurgent">;
  const session = {
    role,
    getSnapshot: async () => batch().snapshot,
    getObservationBatch: async () => batch(),
    getActiveDecision: async () =>
      revision === 1 ? { kind: action.kind, decisionToken: "human-token" } : null,
    getPostMatchDisclosure: async () =>
      revision === 1 ? null : { authorized: true, outcome: { reason: "finished" } },
    subscribe(f: typeof notify) {
      notifyBatch = f;
      return () => {};
    },
    submitDecision: send,
    async concede() {
      concessions++;
      revision = 2;
      return { ok: true, outcome: { reason: "conceded" }, batch: batch() };
    },
  } as unknown as PlayerSession<"insurgent">;
  const adapter = createHumanSeatPublicationAdapter({
    client,
    session,
    ...timer,
    validate: (_, p, a) => p.kind === a.kind,
  });
  const updates: ViewUpdate[] = [],
    statuses: (string | null)[] = [];
  let batches = 0;
  adapter.client.subscribe((u) => updates.push(u));
  adapter.playerSession.subscribe(() => batches++);
  adapter.onAiStatusChange((s) => statuses.push(s.message));
  adapter.barrier.begin(100);
  if (early) {
    revision = 2;
    notify({ ...view(), beats: [] });
    notifyBatch(batch());
    adapter.updateStatus({ state: "idle", message: "finished", failures: 0 });
  }
  return {
    ...adapter,
    ...timer,
    statuses,
    updates,
    batches: () => batches,
    calls: () => calls,
    concessions: () => concessions,
  };
}

for (const early of [false, true])
  for (const v2 of [false, true]) {
    test(
      "released state governs duplicate, stale and simultaneous commands, early=" + early + " v2=" + v2,
      async () => {
        const world = paired(early),
          { client, playerSession } = world;
        const expectedView = (await client.getView()).view;
        const submit = () =>
          v2
            ? playerSession.submitDecision({ decisionToken: "human-token", action })
            : client.submit({ expectedView, promptId: "human", action });
        for (const result of [
          await client.undo(expectedView),
          await client.rewindPhase!(expectedView),
          await client.submit({ expectedView: { ...expectedView, revision: 0 }, promptId: "human", action }),
        ])
          assert.ok(!result.ok && result.code === "STALE_REVISION");
        const stale = await playerSession.submitDecision({ decisionToken: "stale", action });
        assert.ok(!stale.ok && stale.code === "INVALID_DECISION_TOKEN");
        assert.equal(await client.focusHubTab!(action.kind), true);
        assert.deepEqual(await submit(), { ok: true, awaitingPeer: true });
        const duplicate = await submit();
        assert.ok(!duplicate.ok && duplicate.code === (v2 ? "INVALID_DECISION_TOKEN" : "STALE_REVISION"));
        await world.advance(99);
        assert.equal(world.calls(), 0);
        assert.equal((await client.getView()).view.revision, 1);
        assert.deepEqual(await client.getEvents(0), [{ seq: 1 }]);
        assert.deepEqual(await client.getUndoStatus(), { revision: 1 });
        assert.equal((await client.getRetainedPlaybackWindow!()).latestObsSeq, 1);
        assert.equal((await playerSession.getSnapshot()).obsSeq, 1);
        assert.equal((await playerSession.getObservationBatch()).toSeq, 1);
        assert.equal((await playerSession.getActiveDecision())?.decisionToken, "human-token");
        assert.equal(await playerSession.getPostMatchDisclosure(), null);
        assert.deepEqual(world.statuses, [null]);
        assert.equal(world.batches() + world.updates.length, 0);
        await world.advance(1);
        assert.equal(world.calls(), 1);
        assert.equal(world.batches(), early ? 1 : 0);
        assert.equal(world.updates.length, early ? 1 : 0);
        world.dispose();
      },
    );
  }
for (const early of [false, true])
  test("concession waits for release and respects terminal precedence, early=" + early, async () => {
    const world = paired(early);
    let done = false;
    const result = world.playerSession.concede().then((r) => {
      done = true;
      return r;
    });
    assert.equal(world.statuses.at(-1), "Conceding...");
    await world.advance(99);
    assert.equal(done, false);
    await world.advance(1);
    assert.ok((await result).ok);
    assert.equal(world.concessions(), early ? 0 : 1);
    world.dispose();
  });
test("all three save producers wait for the release, cancel on leave and allow recovery after failure", async () => {
  const world = paired(true),
    local = localStore();
  let exports = 0;
  const hostStorage: SessionStorageClient = {
    async exportSave() {
      exports++;
      return blob;
    },
    async importSave() {},
  };
  const ai = { id: "ai", role: "hegemony" as const, selectDecision: () => action };
  const persistence = createTrustedLocalPersistence({
    hostStorage,
    getDefaultStorage: () => local,
    publication: world.barrier,
  });
  const wrapper = createSoloSessionStorageWrapper(
    hostStorage,
    ai,
    undefined,
    undefined,
    undefined,
    world.barrier,
  );
  const saves = Promise.all([
    persistence.saveToLocalSlot("test"),
    persistence.exportOpaqueDownloadPayload(),
    wrapper.exportSave(),
  ]);
  await world.advance(99);
  assert.equal(exports, 0);
  assert.equal(world.statuses.at(-1), "Save queued");
  world.updateStatus({ state: "failed", failures: 1, message: "failed" });
  await world.advance(1);
  await saves;
  assert.equal(exports, 3);
  assert.equal(local.getItem("test"), raw);
  assert.ok((await persistence.exportOpaqueDownloadPayload()).ok);
  world.barrier.begin(100);
  const pending = wrapper.exportSave();
  world.dispose();
  await assert.rejects(pending, /cancelled/);
  assert.equal(exports, 4);
});
test("worker timeout reserves the last 20 ms for deterministic fallback", async () => {
  const time = clock();
  let calls = 0;
  const result = decideWithFallback(
    { decide: () => new Promise(() => {}) },
    {} as SoloAiDecisionInput,
    time.scheduler,
    100,
    20,
    () => {
      calls++;
      return action;
    },
  );
  await time.advance(79);
  assert.equal(calls, 0);
  await time.advance(1);
  assert.equal(await result, action);
  assert.equal(calls, 1);
});

// This request double closes a transaction as soon as the read callbacks
// return. A write deferred to a later task would miss this commit.
test("IndexedDB adapter commits all five stores and metadata in one transaction", async () => {
  const tables = new Map<string, Map<string, unknown>>();
  let commits = 0;
  const db = {
    objectStoreNames: { contains: (key: string) => tables.has(key) },
    createObjectStore: (key: string) => tables.set(key, new Map()),
    transaction(names: string[], mode: string) {
      assert.equal(mode, "readwrite");
      assert.deepEqual(names, ["slot_index", "slot_payloads", "quick_saves", "conflicts", "storage_meta"]);
      const pending = structuredClone(tables);
      const reads: (() => void)[] = [];
      const read = (result: unknown[]) => {
        const request = { result, onsuccess: () => {} };
        reads.push(() => request.onsuccess());
        return request;
      };
      let closed = false;
      const tx = {
        oncomplete: () => {},
        onabort: () => {},
        abort() {
          closed = true;
          tx.onabort();
        },
        objectStore(key: string) {
          const table = pending.get(key)!;
          return {
            getAllKeys: () => read([...table.keys()]),
            getAll: () => read([...table.values()]),
            put(v: unknown, k: string) {
              assert.ok(!closed);
              table.set(k, structuredClone(v));
            },
            delete(k: string) {
              assert.ok(!closed);
              table.delete(k);
            },
          };
        },
      };
      queueMicrotask(() => {
        for (const f of reads) f();
        if (closed) return;
        closed = true;
        for (const [k, v] of pending) tables.set(k, v);
        commits++;
        tx.oncomplete();
      });
      return tx;
    },
  };
  const factory = {
    open(name: string) {
      assert.equal(name, "starcell_saves_v1");
      const request = { result: db, onupgradeneeded: () => {}, onsuccess: () => {} };
      queueMicrotask(() => {
        request.onupgradeneeded();
        request.onsuccess();
      });
      return request;
    },
  } as unknown as IDBFactory;
  const backend = await openIndexedDbSlotBackend(factory);
  await backend.transaction((s) => {
    s.quick_saves.set("q", raw);
    s.storage_meta.quickSaveRevisionBySuffix.set("q", 1);
    s.slot_index.set(id, { slotId: id, metadata: meta, generation: 1, publicationId: "test_publication" });
    s.slot_payloads.set(id, raw);
    s.conflicts.set("backup", { id: "backup", reason: "test", groupKey: id, metadata: meta, payload: raw });
  });
  assert.equal(commits, 1);
  assert.equal(tables.get("slot_payloads")!.get(id), raw);
  assert.equal(tables.get("conflicts")!.size, 1);
  assert.equal(tables.get("storage_meta")!.size, 16);
  const second = await backend.transaction((s) => s.storage_meta.quickSaveRevisionBySuffix.get("q"));
  assert.equal(second.result, 1);
});

test("desktop cloud refusal and read failures preserve bytes, damaged local rows require a fresh restore", async (t) => {
  const service = desktop(t);
  const backend = createMemorySlotBackend();
  const store = new AsyncSlotStorage({ backend, desktop: service });
  await store.startup();
  await store.saveManual(meta, raw, store.captureHandle(id));
  const refused = new AsyncSlotStorage({
    backend,
    desktop: { ...service, writeDesktopSlot: async () => ({ ok: false, code: "CLOUD_QUOTA_EXCEEDED" }) },
  });
  await refused.startup();
  await assert.rejects(
    refused.saveManual({ ...meta, turn: 3 }, raw, refused.captureHandle(id)),
    /CLOUD_QUOTA_EXCEEDED/,
  );
  assert.equal(refused.listSlots()[0]?.metadata?.turn, 1);
  await store.reconcileDesktopSlot(id, {
    token: { kind: "read_error", code: "IO_ERROR", slotId: id },
    metadata: null,
    payload: null,
    tombstone: null,
  });
  assert.equal(await store.exportSlot(id), raw);
  await backend.transaction((s) => s.slot_payloads.set(id, "damaged"));
  await store.reconcileDesktopSlot(id);
  assert.equal(store.listSlots()[0]?.localCorruptBlocked, true);
  await store.restoreCorruptLocalFromDesktop(id, store.captureHandle(id));
  assert.equal(await store.exportSlot(id), raw);
  assert.equal(store.listSlots()[0]?.localCorruptBlocked, false);
});
