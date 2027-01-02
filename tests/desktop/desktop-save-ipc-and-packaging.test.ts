import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { deflateRawSync } from "node:zlib";
import { checkLockfileLicenses, runLicenseCheck } from "../../scripts/check-licenses.js";
import { checkReleaseProvenance, configureAutoCloud, injectDesktopCsp } from "../../scripts/package-release.js";
import { validateDesktopHtml } from "../../scripts/smoke-desktop-csp.js";

const { createDesktopSaveService, offload } = createRequire(import.meta.url)(path.resolve("desktop/main.cjs"));
const id = "slot_1";
const absent = { kind: "absent" };
const iso = "0000-02-29T00:00:00Z";
const hash = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const MiB = 1024 * 1024;

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(tmpdir(), "save-host-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = (key = id) => path.join(root, "saves", key + ".json");
  fs.mkdirSync(path.join(root, "saves"));
  return { root, file, service: createDesktopSaveService(root) };
}

function legacy(pad = 0, version = 2) {
  const encoded = JSON.stringify({
    header: { formatVersion: 1, commandSchemaVersion: 1, stateSchemaVersion: 1 }, value: "a".repeat(pad),
  });
  const hostBlob = { formatVersion: 1, encoded, checksum: hash(encoded) };
  const bytes = Buffer.from(JSON.stringify(version === 1 ? hostBlob : { formatVersion: 1, hostBlob }));
  const key = Buffer.from("starcell-opaque-v1-storage-mask");
  for (let i = 0; i < bytes.length; i++) bytes[i] = bytes[i]! ^ key[i % key.length]! ^ (i * 31 & 255);
  return "scv" + version + ":" + bytes.toString("base64");
}

function envelope(generation = 1, slotId = id, wrapped?: string) {
  const publicationId = "publication_0001";
  const metadata = { slotId, label: "Save", campaignId: "sample", scenarioId: "opening", scenarioName: "Opening",
    role: "insurgent", turn: 1, turnLimit: 4, difficulty: "standard", savedAtIso: iso };
  const { savedAtIso, ...fields } = metadata;
  const publicMetaFingerprint = hash(JSON.stringify({ ...fields, aiPersonality: null, rulesetOverrides: null, savedAtIso }));
  const publicPayload = wrapped ?? "{}";
  const envelopeBinding = { slotId, generation: String(generation).padStart(16, "0"), publicationId, publicPayloadDigest: hash(publicPayload) };
  const header = { ...envelopeBinding, publicMetaFingerprint,
    tierBodyKind: wrapped ? "star_system_full_genesis" : "province_checkpoint_suffix" };
  const compressed = deflateRawSync(JSON.stringify({ envelopeBinding }));
  const block = Buffer.alloc(262_144);
  block.writeUInt32BE(compressed.length);
  compressed.copy(block, 4);
  Buffer.from(hash(block.subarray(0, -32)), "hex").copy(block, block.length - 32);
  const privateBlock = wrapped ? "" : block.toString("base64");
  const payload = "scv3:" + JSON.stringify({ header, publicPayload, privateBlock });
  return { schemaVersion: 2, kind: "slot", slotId, generation, publicationId, metadata, payload };
}

test("five serialized operations expose only logical slots and require fresh payload verification", async t => {
  const { service: s, file } = fixture(t);
  const ids = ["autosave", "autosave_protected_alt", ...Array.from({ length: 6 }, (_, i) => "slot_" + (i + 1))];
  assert.deepEqual(Object.keys(await s.readDesktopSlots()), ids);
  for (const key of ["__index", "__INDEX", "slot_1__g5", "SLOT_1", "../slot_1", "slot_7"]) {
    assert.equal((await s.readDesktopSlot(key)).code, "INVALID_SLOT_ID");
    assert.equal((await s.deleteDesktopSlot(key, 0, iso, absent)).code, "INVALID_SLOT_ID");
  }
  for (const [key, origin] of [[id, "autosave"], ["autosave", "manual"], ["autosave_protected_alt", "manual"], [id, "other"]]) {
    assert.equal((await s.writeDesktopSlot(key, origin, {}, absent)).code, "INVALID_SLOT_ORIGIN");
  }
  const env = envelope();
  const [first, stale] = await Promise.all([1, 2].map(() => s.writeDesktopSlot(id, "manual", env, absent)));
  assert(first.ok);
  assert.equal(stale.code, "CAS_CONFLICT");
  fs.writeFileSync(file("__index"), "[]");
  fs.writeFileSync(file("slot_1__g5"), "{}");
  assert.deepEqual(await s.listSaveSlots(), [id]);
  assert.equal((await s.readDesktopSlot(id)).payload, env.payload);
  const second = envelope(2);
  for (const result of [
    await s.writeDesktopSlot(id, "manual", second, first.token),
    await s.deleteDesktopSlot(id, 1, iso, first.token, { expectedVerifiedPayloadSha256: "a".repeat(64) }),
  ]) {
    assert.equal(result.code, "CAS_CONFLICT");
    assert.equal(result.semanticRecheckRequired, true);
  }
  const written = await s.writeDesktopSlot(id, "manual", second, first.token, { expectedVerifiedPayloadSha256: hash(env.payload) });
  assert(written.ok);
  const deleted = await s.deleteDesktopSlot(id, 2, iso, written.token, { expectedVerifiedPayloadSha256: hash(second.payload) });
  assert.deepEqual(deleted.token, { kind: "tombstone", slotId: id, deletedThroughGen: 2 });
  assert.equal((await s.readDesktopSlots())[id].tombstone.deletedAtIso, iso);
  assert.equal((await s.writeDesktopSlot(id, "manual", second, deleted.token)).code, "CAS_CONFLICT");
  assert.deepEqual(fs.readdirSync(path.dirname(file())).filter(name => name.endsWith(".tmp")), []);
});

test("closed envelopes, safe descriptors, generations, dates and escaped duplicate keys", async t => {
  const { service: s, file } = fixture(t);
  for (const date of ["0100-02-29", "2026-02-29", "2000-04-31"]) {
    assert.equal((await s.deleteDesktopSlot(id, 1, date + "T12:00:00Z", absent)).code, "INVALID_TOMBSTONE");
  }
  assert.equal((await s.deleteDesktopSlot(id, Number.MAX_SAFE_INTEGER, iso, absent)).code, "SLOT_GEN_OVERFLOW");
  const env = envelope();
  const write = (value: unknown) => s.writeDesktopSlot(id, "manual", value, absent);
  assert.equal((await write({ ...env, generation: Number.MAX_SAFE_INTEGER })).code, "SLOT_GEN_OVERFLOW");
  let accessed = false;
  for (const value of [
    { ...env, extra: true }, { ...env, metadata: { ...env.metadata, extra: 1 } },
    { ...env, [Symbol()]: 1 }, new Proxy(env, { get() { accessed = true; } }),
    { ...env, get payload() { accessed = true; return ""; } },
    { ...env, metadata: { ...env.metadata, rulesetOverrides: JSON.parse('{"__proto__":{}}') } },
    { ...env, payload: env.payload.replace('"publicPayload":"{}"', '"publicPayload":"[]"') },
    { ...env, payload: env.payload.replace('"privateBlock":"', '"privateBlock":"X') },
    envelope(1, id, "scv1:AAAA"),
  ]) assert.equal((await write(value)).ok, false);
  assert.equal(accessed, false);
  fs.writeFileSync(file(), '{"\\u006bind":"slot",' + JSON.stringify(env).slice(1));
  assert.equal((await s.readDesktopSlot(id)).token.kind, "corrupt");
});

test("legacy index fingerprint is rechecked and the index stays read-only", async t => {
  const { file, service: s } = fixture(t);
  const env = envelope();
  const index = JSON.stringify([env.metadata]);
  fs.writeFileSync(file(), legacy(0, 1));
  fs.writeFileSync(file("__index"), index);
  const live = await s.readDesktopSlot(id);
  assert.equal(live.token.kind, "legacy");
  assert.deepEqual(live.metadata, env.metadata);
  assert.equal((await s.deleteDesktopSlot(id, 1, iso, live.token)).code, "CAS_CONFLICT");
  const opts = { expectedLegacyMetaFingerprint: JSON.parse(env.payload.slice(5)).header.publicMetaFingerprint };
  assert((await s.writeDesktopSlot(id, "manual", env, live.token, opts)).ok);
  assert.equal(fs.readFileSync(file("__index"), "utf8"), index);
});

test("large Tier 1 envelopes use workers for writes, cache misses and commit rechecks", async t => {
  const { root } = fixture(t);
  let calls = 0;
  const s = createDesktopSaveService(root, (task: unknown) => { calls++; return offload(task); });
  const env = envelope(1, id, legacy(1_300_000));
  const result = await s.writeDesktopSlot(id, "manual", env, absent);
  assert(result.ok);
  assert.equal(calls, 1);
  await s.readDesktopSlot(id);
  await s.readDesktopSlot(id);
  assert.equal(calls, 2);
  assert((await s.deleteDesktopSlot(id, 1, iso, result.token, { expectedVerifiedPayloadSha256: hash(env.payload) })).ok);
  assert.equal(calls, 3);
});

test("oversized stat identities avoid worker reads and backup failure blocks overwrite", async t => {
  const { root, file } = fixture(t);
  const s = createDesktopSaveService(root, () => assert.fail("Unexpected worker read"));
  fs.writeFileSync(file(), "");
  fs.truncateSync(file(), 16 * MiB + 1);
  const live = await s.readDesktopSlot(id);
  assert.equal(live.token.corruptRawSha256, "oversized:16777217:" + Math.trunc(fs.statSync(file()).mtimeMs));
  const backup = path.join(root, "save-backups");
  fs.writeFileSync(backup, "blocked");
  const remove = () => s.deleteDesktopSlot(id, 1, iso, live.token, { backupExistingBeforeOverwrite: true });
  assert.equal((await remove()).code, "IO_ERROR");
  assert.equal(fs.statSync(file()).size, 16 * MiB + 1);
  fs.unlinkSync(backup);
  assert((await remove()).ok);
  assert.equal(fs.statSync(path.join(backup, fs.readdirSync(backup)[0]!)).size, 16 * MiB + 1);
});

test("quota counts overwrite deltas, reserves legacy and Tier 1 bytes, permits tiny tombstones", async t => {
  const { file, service: s } = fixture(t);
  const env = envelope(1, id, legacy(0, 1));
  fs.writeFileSync(file("slot_2"), "bad");
  fs.writeFileSync(file("occupied"), "");
  fs.truncateSync(file("occupied"), 116 * MiB);
  const write = () => s.writeDesktopSlot(id, "manual", env, absent);
  const over = await write();
  assert.equal(over.code, "CLOUD_QUOTA_EXCEEDED");
  assert.equal(over.quota.projectedBytes, 144 * MiB + 65536);
  fs.truncateSync(file("occupied"), 116 * MiB - 65536);
  const saved = await write();
  assert(saved.ok);
  for (let i = 0; i < 62; i++) fs.writeFileSync(file("extra_" + i), "");
  assert.equal((await s.deleteDesktopSlot("slot_3", 1, iso, absent)).code, "CLOUD_QUOTA_EXCEEDED");
  const corrupt = await s.readDesktopSlot("slot_2");
  assert((await s.deleteDesktopSlot("slot_2", 1, iso, corrupt.token)).ok);
  assert((await s.deleteDesktopSlot(id, 1, iso, saved.token, { expectedVerifiedPayloadSha256: hash(env.payload) })).ok);
});

test("build-only license exceptions stay in desktop lockfile", t => {
  const { root } = fixture(t);
  const lock = (license: string, dev = true) => ({ packages: { "node_modules/tool": { license, dev } } });
  for (const license of ["BlueOak-1.0.0", "Python-2.0", "WTFPL", "CC0-1.0", "Zlib", "Unlicense"]) {
    assert.equal(checkLockfileLicenses(lock(license)).violations.length, 1);
    assert.equal(checkLockfileLicenses(lock(license), "desktop").violations.length, 0);
    assert.equal(checkLockfileLicenses(lock(license, false), "desktop").violations.length, 1);
  }
  assert.equal(checkLockfileLicenses(lock("MIT OR GPL-3.0-only"), "desktop").violations.length, 1);
  fs.mkdirSync(path.join(root, "desktop"));
  fs.writeFileSync(path.join(root, "package-lock.json"), JSON.stringify(lock("MIT")));
  fs.writeFileSync(path.join(root, "desktop/package-lock.json"), JSON.stringify(lock("GPL-3.0-only")));
  assert.equal(runLicenseCheck(root).violations.length, 1);
});

test("packaged CSP precedes resources, product paths preserve settings, schema 0.2 rejects orphan assets", t => {
  const html = "<html><head><script src='app.js'></script></head></html>";
  const packaged = injectDesktopCsp(html);
  validateDesktopHtml(packaged);
  assert(!packaged.includes("frame-ancestors"));
  assert.throws(() => validateDesktopHtml(html));
  assert.throws(() => injectDesktopCsp("<script></script>" + html));
  const template = fs.readFileSync("desktop/steam/steam_cloud_config.json", "utf8");
  for (const name of ["", "a..b", "bad/", "a\\b", "a:", "bad.", "a ", "a\0", "COM1.txt", "nul", "LPT9.a", "a?"]) {
    assert.throws(() => configureAutoCloud(template, name));
  }
  const cloud = JSON.parse(configureAutoCloud(template, "Sample $&")).autoCloud;
  assert.equal(cloud.quotaBytes, 144 * MiB);
  assert.equal(cloud.maxFiles, 64);
  assert.equal(cloud.enabled, true);
  for (const entry of cloud.rootOverrides) {
    assert.equal(entry.path, "Sample $&/saves");
    assert.equal(entry.pattern, "*.json");
  }
  const { root } = fixture(t);
  fs.mkdirSync(path.join(root, "assets"));
  fs.writeFileSync(path.join(root, "assets/icon.svg"), "<svg/>");
  fs.writeFileSync(path.join(root, "assets/SOURCES.md"),
    "| File Path | Author / Tool | License | Notes / Provenance |\n|---|---|---|---|\n| assets/icon.svg | Team | MIT | Icon |\n");
  assert(checkReleaseProvenance(root, "0.1.0", true).ok);
  assert.throws(() => checkReleaseProvenance(root, "0.2.0", true), /Orphan asset/);
});


test("per-slot read failures are transient and never become durable CAS tokens", async t => {
  const { service: s, file } = fixture(t);
  fs.mkdirSync(file());
  const all = await s.readDesktopSlots();
  assert.equal(all[id].token.kind, "read_error");
  assert.deepEqual(all.slot_2.token, absent);
  fs.rmdirSync(file());
  assert.deepEqual((await s.readDesktopSlot(id)).token, absent);
  assert.equal((await s.deleteDesktopSlot(id, 1, iso, all[id].token)).ok, false);
  assert.equal(fs.existsSync(file()), false);
});

test("post-rename directory failures report successful publication with warning", async t => {
  const { service: s, file } = fixture(t);
  const original = fs.openSync;
  t.mock.method(fs, "openSync", (name: fs.PathLike, flags: string | number, mode?: fs.Mode) => {
    if (name === path.dirname(file())) throw Object.assign(new Error("sync failure"), { code: "EIO" });
    return original(name, flags, mode);
  });
  const result = await s.deleteDesktopSlot(id, 1, iso, absent);
  assert.equal(result.ok, true);
  assert.equal(result.durabilityWarning, true);
  assert.deepEqual((await s.readDesktopSlot(id)).token, result.token);
});

test("same public identity with changed private bytes requires fresh verification or a backup", async t => {
  const { root, service: s, file } = fixture(t);
  const env = envelope();
  const old = await s.writeDesktopSlot(id, "manual", env, absent);
  await s.readDesktopSlot(id);
  const body = JSON.parse(env.payload.slice(5));
  const h = body.header;
  const compressed = deflateRawSync(JSON.stringify({ extra: 1, envelopeBinding: {
    slotId: id, generation: h.generation, publicationId: h.publicationId, publicPayloadDigest: h.publicPayloadDigest,
  } }));
  const bytes = Buffer.alloc(262144);
  bytes.writeUInt32BE(compressed.length);
  compressed.copy(bytes, 4);
  Buffer.from(hash(bytes.subarray(0, -32)), "hex").copy(bytes, bytes.length - 32);
  body.privateBlock = bytes.toString("base64");
  const replacement = JSON.stringify({ ...env, payload: "scv3:" + JSON.stringify(body) });
  fs.writeFileSync(file(), replacement);
  const conflict = await s.deleteDesktopSlot(id, 1, iso, old.token, { expectedVerifiedPayloadSha256: hash(env.payload) });
  assert.equal(conflict.semanticRecheckRequired, true);
  const result = await s.deleteDesktopSlot(id, 1, iso, old.token, { backupExistingBeforeOverwrite: true });
  assert(result.ok);
  const dir = path.join(root, "save-backups");
  assert.equal(fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0]!), "utf8"), replacement);
});
