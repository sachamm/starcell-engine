"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { createHash, randomUUID } = require("node:crypto");
const { inflateRawSync } = require("node:zlib");
const { types, isDeepStrictEqual } = require("node:util");
const { Worker, isMainThread, parentPort, workerData } = require("node:worker_threads");

const AUTOSAVES = ["autosave", "autosave_protected_alt"];
const ALL_SAVE_SLOT_IDS = Object.freeze([...AUTOSAVES, "slot_1", "slot_2", "slot_3", "slot_4", "slot_5", "slot_6"]);
const MAX_SLOT_GEN = 9_007_199_254_740_990;
const PUBLICATION_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
const MAX_SAVE_BYTES = 16 * 1024 * 1024;
const PRIVATE_BLOCK_BYTES = 262_144;
const LARGE_FILE_WORKER_THRESHOLD_BYTES = 1_572_864;
const TIER1_CLOUD_RESERVATION_BYTES = 12 * 1024 * 1024 + 65_536;
const LEGACY_OR_CORRUPT_SLOT_CLOUD_RESERVATION_BYTES = MAX_SAVE_BYTES;
const CLOUD_QUOTA_BYTES = 150_994_944;
const CLOUD_MAX_FILES = 64;
const SLOT_ENVELOPE_KEYS = ["schemaVersion", "kind", "slotId", "generation", "publicationId", "metadata", "payload"];
const TOMBSTONE_ENVELOPE_KEYS = ["schemaVersion", "kind", "slotId", "deletedThroughGen", "deletedAtIso"];
const SAVE_SLOT_METADATA_KEYS = [
  "slotId", "label", "campaignId", "scenarioId", "scenarioName", "role", "turn",
  "turnLimit", "difficulty", "aiPersonality", "rulesetOverrides", "savedAtIso",
];
const hash = data => createHash("sha256").update(data).digest("hex");
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const record = value => value !== null && typeof value === "object" && !Array.isArray(value);
const exact = (value, keys) => record(value) && Object.keys(value).length === keys.length &&
  keys.every(key => Object.hasOwn(value, key));
const fail = code => ({ ok: false, code });
const validGen = (n, min) => Number.isSafeInteger(n) && n >= min && n <= MAX_SLOT_GEN;

function isPlainSafeObject(value, depth = 64, seen = new Set()) {
  if (value === null || typeof value !== "object") {
    return value === null || ["string", "boolean"].includes(typeof value) || Number.isFinite(value);
  }
  if (depth < 1 || types.isProxy(value) || seen.has(value)) return false;
  seen.add(value);
  const array = Array.isArray(value);
  const proto = Object.getPrototypeOf(value);
  if (array ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) return false;
  const keys = Reflect.ownKeys(value);
  if (array && keys.length !== value.length + 1) return false;
  for (const key of keys) {
    if (array && key === "length") continue;
    if (typeof key !== "string" || ["__proto__", "prototype", "constructor"].includes(key)) return false;
    if (array && (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= value.length)) return false;
    const d = Object.getOwnPropertyDescriptor(value, key);
    if (!d.enumerable || !Object.hasOwn(d, "value") || !isPlainSafeObject(d.value, depth - 1, seen)) return false;
  }
  return true;
}

// JSON.parse checks grammar. Scan quoted tokens separately so escaped aliases cannot shadow keys.
function hasNoDuplicateJsonKeys(text, limit = 64) {
  const stack = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "{" || ch === "[") {
      if (stack.length >= limit) return false;
      stack.push(ch === "{" ? new Set() : null);
    } else if (ch === "}" || ch === "]") {
      stack.pop();
    } else if (ch === '"') {
      const start = i;
      while (++i < text.length && text[i] !== '"') if (text[i] === "\\") i++;
      const end = i + 1;
      while (/\s/.test(text[i + 1])) i++;
      if (text[i + 1] === ":") {
        const key = JSON.parse(text.slice(start, end));
        const keys = stack.at(-1);
        if (!keys || keys.has(key)) return false;
        keys.add(key);
      }
    }
  }
  return true;
}

function parse(text, limit = 64) {
  if (!hasNoDuplicateJsonKeys(text, limit)) throw new Error("Invalid JSON keys or depth");
  return JSON.parse(text);
}

function validTimestamp(value) {
  if (typeof value !== "string") return false;
  const m = /^(\d{4})-(\d\d)-(\d\d)T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value);
  if (!m) return false;
  const [year, month, day] = m.slice(1, 4).map(Number);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  return day > 0 && day <= [0,31,leap ? 29 : 28,31,30,31,30,31,31,30,31,30,31][month];
}

function validMetadata(meta, slotId, legacy = false) {
  return record(meta) && isPlainSafeObject(meta) && meta.slotId === slotId &&
    Object.keys(meta).every(k => SAVE_SLOT_METADATA_KEYS.includes(k)) &&
    ["label", "campaignId", "scenarioId", "scenarioName", "difficulty", "savedAtIso"].every(k => typeof meta[k] === "string") &&
    (["insurgent", "hegemony"].includes(meta.role) || (legacy && meta.role === "unresolved")) &&
    Number.isFinite(meta.turn) && Number.isFinite(meta.turnLimit) &&
    (meta.aiPersonality === undefined || typeof meta.aiPersonality === "string") &&
    (meta.rulesetOverrides === undefined || record(meta.rulesetOverrides)) &&
    Buffer.byteLength(JSON.stringify(meta)) <= 16_384;
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (!record(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical(value[k])]));
}

function publicMetaFingerprint(meta) {
  if (!meta) return "legacy_meta_absent";
  return hash(JSON.stringify(Object.fromEntries(SAVE_SLOT_METADATA_KEYS.map(k => [k, canonical(meta[k] ?? null)]))));
}

function base64(text) {
  const bytes = Buffer.from(text, "base64");
  if (!bytes.length || bytes.toString("base64") !== text) throw new Error("Invalid base64");
  return bytes;
}

function validateLegacyEnvelopeIntegrityMain(raw) {
  if (!/^scv[12]:/.test(raw)) return false;
  const bytes = base64(raw.slice(5));
  const key = Buffer.from("starcell-opaque-v1-storage-mask");
  for (let i = 0; i < bytes.length; i++) bytes[i] ^= key[i % key.length] ^ (31 * i & 255);
  const decoded = parse(utf8.decode(bytes));
  const wrapped = raw.startsWith("scv2:");
  const blob = wrapped ? decoded.hostBlob : decoded;
  const ai = wrapped ? decoded.aiContinuation : undefined;
  if (ai !== undefined && (!record(ai) || !["exportState", "snapshotMemory"].includes(ai.format) ||
      !["agentId", "policyVersion"].every(k => typeof ai[k] === "string" && ai[k]) ||
      (ai.agentSeed !== undefined && typeof ai.agentSeed !== "string") || !Object.hasOwn(ai, "state"))) return false;
  if (decoded.formatVersion !== 1 || blob?.formatVersion !== 1 ||
      typeof blob.encoded !== "string" || hash(blob.encoded) !== blob.checksum) return false;
  const h = parse(blob.encoded)?.header;
  return h?.formatVersion === 1 && Number.isInteger(h.stateSchemaVersion) && Number.isInteger(h.commandSchemaVersion);
}

function validateVersionedSlotPayloadStructural(env) {
  const { payload, slotId, generation, publicationId, metadata } = env;
  if (typeof payload !== "string" || !payload.startsWith("scv3:") || Buffer.byteLength(payload) > 12 * 1024 * 1024) return null;
  const body = parse(payload.slice(5));
  if (!exact(body, ["header", "publicPayload", "privateBlock"])) return null;
  const { header: h, publicPayload, privateBlock } = body;
  if (!record(h) || h.slotId !== slotId || h.generation !== String(generation).padStart(16, "0") ||
      h.publicationId !== publicationId || h.publicMetaFingerprint !== publicMetaFingerprint(metadata) ||
      typeof h.publicPayloadDigest !== "string" || !/^[a-f0-9]{64}$/.test(h.publicPayloadDigest) ||
      typeof publicPayload !== "string") return null;
  for (const key of ["projectionSchemaVersion", "stateSchemaVersion", "commandSchemaVersion"]) {
    if (Object.hasOwn(h, key) && !(Number.isSafeInteger(h[key]) && h[key] > 0)) return null;
  }
  for (const key of ["campaignId", "scenarioId", "campaignVersion", "campaignFingerprint", "rulesetVersion"]) {
    if (Object.hasOwn(h, key) && typeof h[key] !== "string") return null;
  }
  if (h.tierBodyKind === "star_system_full_genesis") {
    return privateBlock === "" && validateLegacyEnvelopeIntegrityMain(publicPayload) ? h : null;
  }
  if (h.tierBodyKind !== "province_checkpoint_suffix" || Buffer.byteLength(payload) > 1_468_006 ||
      hash(publicPayload) !== h.publicPayloadDigest || typeof privateBlock !== "string") return null;
  const block = base64(privateBlock);
  if (block.length !== PRIVATE_BLOCK_BYTES || hash(block.subarray(0, -32)) !== block.subarray(-32).toString("hex")) return null;
  const n = block.readUInt32BE();
  if (!n || n > PRIVATE_BLOCK_BYTES - 36 || block.subarray(4 + n, -32).some(b => b !== 0)) return null;
  const { buffer, engine } = inflateRawSync(block.subarray(4, 4 + n), { maxOutputLength: 8 * 1024 * 1024, info: true });
  if (engine.bytesWritten !== n) return null;
  const binding = parse(utf8.decode(buffer)).envelopeBinding;
  const keys = ["slotId", "generation", "publicationId", "publicPayloadDigest"];
  return exact(binding, keys) && keys.every(k => binding[k] === h[k]) ? h : null;
}

// Workers execute this same module without loading Electron or the simulation.
function empty(token = { kind: "absent" }) {
  return { token, payload: null, metadata: null, tombstone: null };
}

function inspectEnvelope(env, slotId) {
  if (!record(env) || env.schemaVersion !== 2 || env.slotId !== slotId) return null;
  if (env.kind === "tombstone") {
    const { deletedThroughGen, deletedAtIso } = env;
    if (!exact(env, TOMBSTONE_ENVELOPE_KEYS) || !validGen(deletedThroughGen, 0) || !validTimestamp(deletedAtIso)) return null;
    return { live: { ...empty({ kind: "tombstone", slotId, deletedThroughGen }),
      tombstone: { slotId, deletedThroughGen, deletedAtIso } } };
  }
  const { generation, publicationId, metadata, payload } = env;
  if (env.kind !== "slot" || !exact(env, SLOT_ENVELOPE_KEYS) || !validGen(generation, 1) ||
      typeof publicationId !== "string" || !PUBLICATION_ID_RE.test(publicationId) || !validMetadata(metadata, slotId)) return null;
  const header = validateVersionedSlotPayloadStructural(env);
  if (!header) return null;
  const { publicPayloadDigest, publicMetaFingerprint } = header;
  const token = { kind: "slot", slotId, generation, publicationId, publicPayloadDigest, publicMetaFingerprint };
  return { live: { token, metadata, payload, tombstone: null },
    province: header.tierBodyKind === "province_checkpoint_suffix", payloadHash: hash(payload) };
}

function inspectTask({ slotId, incoming, file, size }) {
  if (incoming) {
    const raw = JSON.stringify(incoming);
    const bytes = Buffer.byteLength(raw);
    if (bytes > MAX_SAVE_BYTES) return fail("SAVE_TOO_LARGE");
    try {
      const result = inspectEnvelope(incoming, slotId);
      if (!result) return fail("INVALID_ENVELOPE");
      if (incoming.kind === "slot" && !result.province && bytes > TIER1_CLOUD_RESERVATION_BYTES) return fail("SAVE_TOO_LARGE");
      return { raw, bytes, token: result.live.token, province: result.province };
    } catch { return fail("INVALID_ENVELOPE"); }
  }
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  const bytes = Buffer.alloc(size);
  try {
    if (fs.fstatSync(fd).size !== size || fs.readSync(fd, bytes) !== size) throw new Error("Save changed during read");
  } finally { fs.closeSync(fd); }
  try {
    const raw = utf8.decode(bytes);
    const parsed = /^scv[12]:/.test(raw) ? null : parse(raw, 65);
    if (slotId === "__index") {
      if (!Array.isArray(parsed)) return [];
      return ALL_SAVE_SLOT_IDS.map(id => parsed.find(m => m?.slotId === id))
        .filter(m => m && validMetadata(m, m.slotId, true));
    }
    if (!record(parsed) || !Object.hasOwn(parsed, "schemaVersion")) {
      return { live: { ...empty({ kind: "legacy", slotId, legacyRawSha256: hash(bytes) }), payload: raw } };
    }
    const result = inspectEnvelope(parsed, slotId);
    if (result) return result;
  } catch { /* Unreadable content gets a durable byte identity. */ }
  if (slotId === "__index") return [];
  return { live: empty({ kind: "corrupt", slotId, corruptRawSha256: hash(bytes) }) };
}

function offload(task) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(__filename, { workerData: task });
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", () => reject(new Error("Inspection worker exited without a result")));
  });
}

function directory(root, name) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Invalid save directory");
  return dir;
}

function statFile(dir, name) {
  const file = path.resolve(dir, name);
  if (path.relative(dir, file) !== name || path.isAbsolute(name) || name.includes("..")) throw new Error("Invalid path");
  const st = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!st) return null;
  if (!st.isFile() || st.isSymbolicLink()) throw new Error("Invalid save file");
  return { file, size: Number(st.size), mtimeMs: Number(st.mtimeMs),
    key: [name, st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join("|") };
}

function snapshot(dir) {
  return new Map(fs.readdirSync(dir).filter(name => /\.json$/i.test(name)).map(name => {
    const entry = statFile(dir, name);
    if (!entry) throw new Error("Directory changed");
    return [name, entry];
  }));
}

function reservation(size, token, province) {
  if (!token || token.kind === "tombstone" || province) return size;
  if (token.kind === "slot" && size <= TIER1_CLOUD_RESERVATION_BYTES) return TIER1_CLOUD_RESERVATION_BYTES;
  return Math.max(size, LEGACY_OR_CORRUPT_SLOT_CLOUD_RESERVATION_BYTES);
}

function checkCloudQuota(entries, inspections, name, next) {
  const existing = entries.get(name);
  const previous = inspections.get(name);
  const incoming = reservation(next.bytes, next.token, next.province);
  let projectedBytes = incoming;
  let projectedPhysicalBytes = next.bytes;
  for (const [key, entry] of entries) {
    if (key === name) continue;
    const result = inspections.get(key);
    projectedBytes += reservation(entry.size, result?.live.token, result?.province);
    projectedPhysicalBytes += entry.size;
  }
  const projectedFiles = entries.size + (existing ? 0 : 1);
  const tomb = next.token.kind === "tombstone";
  const prior = existing ? reservation(existing.size, previous.live.token, previous.province) : 0;
  const nonExpanding = !!existing && next.bytes <= existing.size && incoming <= prior &&
    (tomb || !!(previous.province && next.province));
  const tombstoneRemediation = !nonExpanding && !!existing && tomb && incoming <= 4096 &&
    (previous.live.token.kind === "tombstone" || incoming <= prior);
  const ok = nonExpanding || tombstoneRemediation ||
    (projectedFiles <= CLOUD_MAX_FILES && projectedBytes <= CLOUD_QUOTA_BYTES && projectedPhysicalBytes <= CLOUD_QUOTA_BYTES);
  return { ok, projectedFiles, projectedBytes, projectedPhysicalBytes, nonExpanding, tombstoneRemediation };
}

function fsyncDirectoryBestEffort(dir) {
  try {
    const fd = fs.openSync(dir, process.platform === "win32" ? "r+" : "r");
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  } catch (err) {
    return err.code === "EIO" || err.code === "ENOSPC";
  }
  return false;
}

function publish(dir, slotId, next) {
  const tmp = path.join(dir, "." + slotId + "." + process.pid + "." + randomUUID() + ".tmp");
  const fd = fs.openSync(tmp, "wx", 0o600);
  try {
    try {
      fs.writeFileSync(fd, next.raw);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, path.join(dir, slotId + ".json"));
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch { /* Retry on startup. */ }
    throw error;
  }
  const result = { ok: true, token: next.token };
  if (fsyncDirectoryBestEffort(dir)) result.durabilityWarning = true;
  return result;
}

function createDesktopSaveService(userData, runWorker = offload) {
  const saves = () => directory(userData, "saves");
  const cache = new Map();
  let tail = Promise.resolve();
  function enqueue(fn) {
    const result = tail.then(fn);
    tail = result.catch(() => {});
    return result;
  }

  async function inspect(slotId, entry, { bypassCache = false } = {}) {
    if (!entry) return { live: empty() };
    const { key, size, mtimeMs, file } = entry;
    if (size > MAX_SAVE_BYTES) {
      const sentinel = "oversized:" + size + ":" + mtimeMs;
      return { live: empty({ kind: "corrupt", slotId, corruptRawSha256: sentinel }) };
    }
    if (!bypassCache && cache.has(key)) return cache.get(key);
    const task = { slotId, size, file };
    const result = size > LARGE_FILE_WORKER_THRESHOLD_BYTES ? await runWorker(task) : inspectTask(task);
    if (!bypassCache) {
      if (cache.size >= 64) cache.delete(cache.keys().next().value);
      cache.set(key, result);
    }
    return result;
  }

  async function index(entry) {
    if (!entry || entry.size > MAX_SAVE_BYTES) return [];
    const task = { slotId: "__index", file: entry.file, size: entry.size };
    return entry.size > 262_144 ? runWorker(task) : inspectTask(task);
  }

  async function read(slotId, getIndex) {
    try {
      const { live } = await inspect(slotId, statFile(saves(), slotId + ".json"));
      const copy = structuredClone(live);
      if (copy.token.kind === "legacy") copy.metadata = (await getIndex()).find(m => m.slotId === slotId) ?? null;
      return copy;
    } catch (error) {
      cache.clear();
      return empty({ kind: "read_error", slotId, code: error.code ?? "IO_ERROR" });
    }
  }

  async function commit(slotId, incoming, expected, opts) {
    const task = { slotId, incoming };
    const size = incoming.payload?.length ?? 0;
    if (size > MAX_SAVE_BYTES) return fail("SAVE_TOO_LARGE");
    const next = size > LARGE_FILE_WORKER_THRESHOLD_BYTES || Buffer.byteLength(JSON.stringify(incoming)) > LARGE_FILE_WORKER_THRESHOLD_BYTES
      ? await runWorker(task) : inspectTask(task);
    if (!next.token) return next;
    const dir = saves();
    const name = slotId + ".json";
    const entries = snapshot(dir);
    const inspections = new Map();
    for (const id of ALL_SAVE_SLOT_IDS) {
      const key = id + ".json";
      if (id !== slotId && entries.has(key)) inspections.set(key, await inspect(id, entries.get(key)));
    }
    const target = entries.get(name);
    if (!target && statFile(dir, name)) throw new Error("Noncanonical save filename");
    const current = await inspect(slotId, target, { bypassCache: true });
    inspections.set(name, current);
    const { live } = current;
    const { token } = live;
    if (token.kind === "legacy") live.metadata = (await index(entries.get("__index.json"))).find(m => m.slotId === slotId) ?? null;

    // No asynchronous work between rechecking directory membership and publication.
    const conflict = { ...fail("CAS_CONFLICT"), currentSlot: live };
    if (!isDeepStrictEqual(entries, snapshot(saves()))) {
      return { ...conflict, currentSlot: await read(slotId, () => index(statFile(dir, "__index.json"))) };
    }
    if (!isDeepStrictEqual(token, expected)) return conflict;
    if (token.kind === "legacy" && opts.expectedLegacyMetaFingerprint !== publicMetaFingerprint(live.metadata)) return conflict;
    const deleting = incoming.kind === "tombstone";
    if (deleting && token.kind === "tombstone" && token.deletedThroughGen >= incoming.deletedThroughGen) return { ok: true, token };
    const floor = token.generation ?? token.deletedThroughGen ?? 0;
    if (deleting ? incoming.deletedThroughGen < floor : incoming.generation <= floor) return conflict;
    const backup = opts.backupExistingBeforeOverwrite === true;
    if (token.kind === "slot" && !backup && (typeof opts.expectedVerifiedPayloadSha256 !== "string" ||
        !/^[0-9a-f]{64}$/.test(opts.expectedVerifiedPayloadSha256) || opts.expectedVerifiedPayloadSha256 !== current.payloadHash)) {
      return { ...conflict, semanticRecheckRequired: true };
    }
    const quota = checkCloudQuota(entries, inspections, name, next);
    if (!quota.ok) return { ...fail("CLOUD_QUOTA_EXCEEDED"), quota };
    if (target && (backup || token.kind === "corrupt")) {
      const destination = path.join(directory(userData, "save-backups"), slotId + "." + randomUUID() + ".json");
      fs.copyFileSync(target.file, destination, fs.constants.COPYFILE_EXCL);
    }
    return publish(dir, slotId, next);
  }

  function mutate(slotId, origin, env, expected, options = {}, deleting = false) {
    if (!ALL_SAVE_SLOT_IDS.includes(slotId)) return enqueue(() => fail("INVALID_SLOT_ID"));
    if (!deleting && origin !== (AUTOSAVES.includes(slotId) ? "autosave" : "manual")) return enqueue(() => fail("INVALID_SLOT_ORIGIN"));
    if (!isPlainSafeObject(env, 65) || !record(env) || !isPlainSafeObject(expected) || !record(expected) ||
        !isPlainSafeObject(options) || !record(options)) return enqueue(() => fail("INVALID_ENVELOPE"));
    // Snapshot the caller's data before entering the asynchronous queue. Strings are immutable.
    const { payload, ...fields } = env;
    const args = structuredClone([fields, expected, options]);
    if (Object.hasOwn(env, "payload")) {
      if (typeof payload !== "string") return enqueue(() => fail("INVALID_ENVELOPE"));
      args[0].payload = payload;
    }
    return enqueue(async () => {
      const [incoming, token, opts] = args;
      if (incoming.kind !== (deleting ? "tombstone" : "slot")) return fail("INVALID_ENVELOPE");
      const generation = deleting ? incoming.deletedThroughGen : incoming.generation;
      if (typeof generation === "number" && generation > MAX_SLOT_GEN) return fail("SLOT_GEN_OVERFLOW");
      if (!validGen(generation, deleting ? 0 : 1)) return fail("INVALID_ENVELOPE");
      if (!["absent", "slot", "tombstone", "legacy", "corrupt"].includes(token.kind) ||
          (token.kind !== "absent" && token.slotId !== slotId)) return fail("INVALID_ENVELOPE");
      if (deleting && !validTimestamp(incoming.deletedAtIso)) return fail("INVALID_TOMBSTONE");
      if (!deleting && (typeof incoming.publicationId !== "string" || !PUBLICATION_ID_RE.test(incoming.publicationId))) return fail("INVALID_PUBLICATION_ID");
      try {
        return await commit(slotId, incoming, token, opts);
      } catch (error) {
        return { ...fail("IO_ERROR"), ioCode: error.code ?? "IO_ERROR" };
      } finally {
        for (const key of cache.keys()) if (key.startsWith(slotId + ".json|")) cache.delete(key);
      }
    });
  }

  return {
    listSaveSlots: () => enqueue(() => {
      const dir = saves();
      return fs.readdirSync(dir, { withFileTypes: true })
        .filter(e => e.isFile() && e.name.endsWith(".json") && ALL_SAVE_SLOT_IDS.includes(e.name.slice(0, -5)))
        .map(e => e.name.slice(0, -5)).sort();
    }),
    readDesktopSlot: id => enqueue(() => ALL_SAVE_SLOT_IDS.includes(id)
      ? read(id, () => index(statFile(saves(), "__index.json"))) : fail("INVALID_SLOT_ID")),
    readDesktopSlots: () => enqueue(async () => {
      const out = {};
      let shared;
      for (const id of ALL_SAVE_SLOT_IDS) out[id] = await read(id, () => shared ??= index(statFile(saves(), "__index.json")));
      return out;
    }),
    writeDesktopSlot: (id, origin, env, token, opts) => mutate(id, origin, env, token, opts),
    deleteDesktopSlot: (slotId, deletedThroughGen, deletedAtIso, token, opts) =>
      mutate(slotId, null, { schemaVersion: 2, kind: "tombstone", slotId, deletedThroughGen, deletedAtIso }, token, opts, true),
  };
}

function startDesktop() {
  const { app, BrowserWindow, ipcMain, session } = require("electron");
  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }
  app.on("second-instance", () => {
    if (mainWindow?.isMinimized()) mainWindow.restore();
    mainWindow?.show();
    mainWindow?.focus();
  });

  function installStrictCsp() {
    const csp = [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob:",
      "font-src 'self' data:",
      "connect-src 'self'",
      "media-src 'self' blob:",
      "worker-src 'self' blob:",
      "object-src 'none'",
      "base-uri 'self'",
      "frame-ancestors 'none'",
    ].join("; ");

    session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
      // Packaged pages already carry the meta policy. Avoid double enforcement.
      if (details.url.startsWith("file:")) return callback({});
      const responseHeaders = { ...details.responseHeaders };
      responseHeaders["Content-Security-Policy"] = [csp];
      callback({ responseHeaders });
    });
  }

  function registerIpcHandlers(getMainWindow) {
    ipcMain.handle("starcell:isFullscreen", () => {
      const win = getMainWindow();
      return win ? win.isFullScreen() : false;
    });

    ipcMain.handle("starcell:toggleFullscreen", () => {
      const win = getMainWindow();
      if (!win) return false;
      const next = !win.isFullScreen();
      win.setFullScreen(next);
      return next;
    });

    ipcMain.handle("starcell:quit", () => {
      app.quit();
    });

    const root = app.getPath("userData");
    const dir = directory(root, "saves");
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const match = /^\.([\w]+)\.\d+\.[\w-]+\.tmp$/.exec(entry.name);
      if (entry.isFile() && match && ALL_SAVE_SLOT_IDS.includes(match[1])) {
        try { fs.unlinkSync(path.join(dir, entry.name)); } catch { /* May still be in use. */ }
      }
    }
    for (const [method, handler] of Object.entries(createDesktopSaveService(root))) {
      ipcMain.handle("starcell:" + method, (_event, ...args) => handler(...args));
    }
  }

  let mainWindow = null;

  function createMainWindow() {
    const indexPath = path.join(__dirname, "web", "index.html");
    const allowedIndexUrl = pathToFileURL(indexPath).href;

    mainWindow = new BrowserWindow({
      // Preserve the inspector at the 1280px layout breakpoint on framed windows.
      useContentSize: true,
      width: 1280,
      height: 800,
      minWidth: 1024,
      minHeight: 640,
      backgroundColor: "#0B0F14",
      autoHideMenuBar: true,
      show: false,
      webPreferences: {
        preload: path.join(__dirname, "preload.cjs"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false,
      },
    });

    mainWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    mainWindow.webContents.on("will-navigate", (event, targetUrl) => {
      const baseTarget = targetUrl.split("?")[0].split("#")[0];
      if (baseTarget !== allowedIndexUrl) {
        event.preventDefault();
      }
    });
    mainWindow.webContents.on("before-input-event", (event, input) => {
      if (input.type === "keyDown" && input.key === "F11" && mainWindow) {
        event.preventDefault();
        mainWindow.setFullScreen(!mainWindow.isFullScreen());
      }
    });

    mainWindow.once("ready-to-show", () => {
      if (mainWindow) {
        mainWindow.show();
      }
    });

    mainWindow.on("closed", () => {
      mainWindow = null;
    });

    void mainWindow.loadFile(indexPath);
  }

  app.whenReady().then(() => {
    installStrictCsp();
    registerIpcHandlers(() => mainWindow);
    createMainWindow();

    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        createMainWindow();
      }
    });
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") {
      app.quit();
    }
  });
}

if (!isMainThread) {
  parentPort.postMessage(inspectTask(workerData));
} else if (process.versions.electron && process.type === "browser") {
  startDesktop();
} else {
  module.exports = { createDesktopSaveService, ALL_SAVE_SLOT_IDS, offload, publicMetaFingerprint, checkCloudQuota };
}
