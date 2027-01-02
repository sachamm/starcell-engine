import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { constants, deflateRawSync, inflateRawSync } from "node:zlib";
import * as c from "../../engine/core/scv3-codec.js";
import { canonicalStringify } from "../../engine/core/canonical.js";

const bytes = (...values: number[]) => Uint8Array.from(values);
const hash = (v: Uint8Array | string) => createHash("sha256").update(v).digest("hex");
function noise(n: number) {
  let x = 1234;
  return Uint8Array.from({ length: n }, () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return x & 255;
  });
}
test("wire constants", () => {
  assert.deepEqual(
    [
      c.PRIVATE_BLOCK_BYTES,
      c.PRIVATE_BLOCK_TRAILER_BYTES,
      c.PRIVATE_BLOCK_USABLE_BYTES,
      c.PUBLIC_HISTORY_ROLLOVER_EVENTS,
      c.PUBLIC_HISTORY_ROLLOVER_BYTES,
      c.RECENT_ACTION_SUFFIX_MAX_ACTIONS,
      c.RECENT_ACTION_SUFFIX_MAX_BYTES,
      c.HQ_IMMUTABLE_FACT_CAP,
      c.RESIDUAL_DICT_MAX_ENTRIES,
      c.RESIDUAL_DICT_MAX_BYTES,
      c.TIER1_MAX_UTF8_BYTES,
      c.MAX_PUBLIC_PAYLOAD_BINARY_BYTES,
      c.MAX_SCV3_BINARY_BYTES,
      c.MAX_SCV3_TEXT_BYTES,
      c.ORDINARY_ENVELOPE_BINDING_MAX_BYTES,
      c.QUICK_ENVELOPE_BINDING_MAX_BYTES,
    ],
    [
      262144, 32, 262108, 512, 524288, 64, 32768, 256, 256, 12288, 12582912, 786432, 1052672, 1468006, 240,
      351,
    ],
  );
  assert.equal(c.EVENT_CHAIN_GENESIS_SEED, "scv3:event-chain:v1");
  assert.deepEqual(c.PUBLICATION_ID_RE, /^[A-Za-z0-9_-]{16,64}$/);
  assert.deepEqual(c.ENVELOPE_BINDING_KEYS, ["slotId", "generation", "publicationId", "publicPayloadDigest"]);
  assert.deepEqual(c.SCV3_TOP_KEYS, ["formatVersion", "header", "publicPayload", "privateBlock"]);
});
test("SHA-256 matches reference across padding boundaries and UTF-8 widths", () => {
  for (const n of [0, 1, 55, 56, 63, 64, 65, 120, 100000]) {
    const data = noise(n);
    assert.equal(c.sha256Hex(data), hash(data));
    assert.equal(Buffer.from(c.sha256Bytes(data)).toString("hex"), hash(data));
  }
  for (const s of ["", "abc", "a\u00e9\u2603\u{1f680}\ud800"]) assert.equal(c.sha256Hex(s), hash(s));
});
test("stored, fixed and dynamic blocks interoperate and stop at the stream boundary", () => {
  const data = Uint8Array.from(Buffer.from("repetitive state:0123456789".repeat(5000)));
  for (const [type, options] of [
    [0, { level: 0 }],
    [1, { strategy: constants.Z_FIXED }],
    [2, { level: 9 }],
  ] as const) {
    const stream = deflateRawSync(data, options);
    assert.equal((stream[0]! >> 1) & 3, type);
    const result = c.inflateRawExact(Buffer.concat([stream, bytes(1, 2)]));
    assert.equal(result.bytesRead, stream.length);
    assert.deepEqual(result.data, data);
    assert.throws(() => c.inflateRawExact(stream.subarray(0, -1)));
  }
  assert.ok(c.deflateRaw(data).length < data.length / 30);
  for (const raw of [
    bytes(),
    bytes(255),
    noise(65535),
    noise(160000),
    data,
    new Uint8Array(100000),
    Uint8Array.from({ length: 40000 }, (_, i) => i % 239),
  ]) {
    const packed = c.deflateRaw(raw);
    assert.deepEqual(Uint8Array.from(inflateRawSync(packed)), raw);
    assert.deepEqual(c.inflateRawExact(packed), { data: raw, bytesRead: packed.length });
    for (const level of [1, 6, 9]) {
      const ref = deflateRawSync(raw, { level });
      assert.deepEqual(c.inflateRawExact(ref), { data: raw, bytesRead: ref.length });
    }
  }
  for (const bad of [bytes(), bytes(7), bytes(1, 1, 0, 1, 0, 1), bytes(5, 0, 0, 0, 0), bytes(3, 2, 0)])
    assert.throws(() => c.inflateRawExact(bad));
});
test("private block enforces BE framing, exact stream consumption, padding and checksum independently", () => {
  const raw = noise(241664),
    block = c.packPrivateBlock(raw);
  assert.equal(block.length, 262144);
  assert.deepEqual(c.unpackPrivateBlock(block), raw);
  const small = c.packPrivateBlock(bytes(1, 2, 3));
  assert.deepEqual(c.packPrivateBlock(bytes(1, 2, 3)), small);
  const n = Buffer.from(small).readUInt32BE();
  assert.equal(n, c.deflateRaw(bytes(1, 2, 3)).length);
  assert.equal(hash(small.subarray(0, -32)), Buffer.from(small.subarray(-32)).toString("hex"));
  assert.throws(() => c.unpackPrivateBlock(block.slice(1)));
  assert.throws(() => c.packPrivateBlock(noise(270000)));
  for (const i of [4, 262143]) {
    const broken = small.slice();
    broken[i] = broken[i]! ^ 1;
    assert.throws(() => c.unpackPrivateBlock(broken), /checksum/);
  }
  for (const len of [0, n - 1, n, n + 1, 262109]) {
    const broken = Buffer.from(small);
    broken.writeUInt32BE(len);
    if (len === n) broken[100] = 1;
    broken.set(createHash("sha256").update(broken.subarray(0, -32)).digest(), 262112);
    assert.throws(() => c.unpackPrivateBlock(broken));
  }
});
test("minimal unsigned and signed varints, offsets, overflow and truncation", () => {
  for (const value of [0, 1, 127, 128, 16384, 268435456, 4294967295]) {
    const b = c.encodeLeb128U32(value);
    assert.deepEqual(c.decodeLeb128U32At(bytes(4, ...b), 1), { value, nextOffset: b.length + 1 });
  }
  for (const n of [-1, 1.5, 4294967296, NaN]) assert.throws(() => c.encodeLeb128U32(n));
  for (const b of [
    bytes(128),
    bytes(129, 0),
    bytes(255, 255, 255, 255, 16),
    bytes(128, 128, 128, 128, 128, 1),
  ])
    assert.throws(() => c.decodeLeb128U32At(b));
  for (const n of [0, 1, 127, 128, 255, 256, 301, 8191, 8192, 1048576, Number.MAX_SAFE_INTEGER]) {
    for (const value of [n, -n || 0]) {
      const b = c.encodeZigZagSafeInt(value);
      assert.ok(b.length <= 8);
      assert.deepEqual(c.decodeZigZagSafeIntAt(b), { value, nextOffset: b.length });
      assert.throws(() => c.decodeZigZagSafeIntAt(b.slice(0, -1)));
      const unsigned = c.decodeLeb128BigIntAt(b);
      assert.deepEqual(c.encodeLeb128BigInt(unsigned.value), b);
    }
  }
  for (const b of [
    bytes(129, 0),
    bytes(128),
    new Uint8Array(8).fill(255),
    bytes(255, 255, 255, 255, 255, 255, 255, 31),
  ])
    assert.throws(() => c.decodeLeb128BigIntAt(b));
  for (const n of [1.5, 2 ** 53, -(2 ** 53), Infinity]) assert.throws(() => c.encodeZigZagSafeInt(n));
  for (const n of [-1n, 1n << 54n]) assert.throws(() => c.encodeLeb128BigInt(n));
});
test("affinity maps are sorted and counted by terrain bits", () => {
  const rows = Array.from({ length: 64 }, (_, tplOrd) => ({
    tplOrd,
    mask: 63,
    counts: [1, 2, 3, 128, 129, 65535],
  }));
  assert.deepEqual(c.decodeAffinityCompanionMap(c.encodeAffinityCompanionMap(rows)), rows);
  const row = rows[0]!;
  for (const bad of [
    [row, row],
    [rows[1]!, row],
    [{ ...row, mask: 0 }],
    [{ ...row, mask: 64 }],
    [{ ...row, counts: [] }],
    [...rows, row],
    [{ tplOrd: 0, mask: 1, counts: [65536] }],
  ])
    assert.throws(() => c.encodeAffinityCompanionMap(bad));
  for (const bad of [
    [65],
    [1, 64, 1, 1],
    [1, 0, 0],
    [1, 0, 1, 0],
    [1, 0, 1, 129, 0],
    [1, 0, 1, 128, 128, 4],
    [2, 1, 1, 1, 0, 1, 1],
    [2, 1, 1, 1, 1, 1, 1],
    [0, 1],
  ])
    assert.throws(() => c.decodeAffinityCompanionMap(bytes(...bad)));
});
test("participant spans and dense item masks reject bad ordinals and truncation", () => {
  const rows = Array.from({ length: 80 }, (_, ord) => ({
    ord,
    attackStatDelta: 1024,
    enduranceDelta: -1024,
    groupStatDelta: 1024,
  }));
  const data = c.encodeFrozenParticipantBonuses(rows);
  assert.equal(data.length, 560);
  assert.deepEqual(c.decodeFrozenParticipantBonuses(data, 80), rows);
  for (const count of [-1, 79, 81]) assert.throws(() => c.decodeFrozenParticipantBonuses(data, count));
  for (const b of [
    data.slice(0, -1),
    bytes(80, 0, 0, 0),
    bytes(1, 0, 0, 0, 1, 0, 0, 0),
    bytes(0, 130, 16, 0, 0),
  ])
    assert.throws(() => c.decodeFrozenParticipantBonuses(b));
  for (const ords of [[0, 0], [80], [-1], [2.5], [NaN]]) {
    assert.throws(() => c.encodeFrozenParticipantBonuses(ords.map((ord) => ({ ...rows[0]!, ord }))));
    assert.throws(() => c.encodeCombatItemBitmask(ords));
  }
  assert.throws(() => c.encodeFrozenParticipantBonuses([{ ...rows[0]!, attackStatDelta: -1025 }]));
  assert.deepEqual(c.decodeCombatItemBitmask(c.encodeCombatItemBitmask([0, 9, 63])), [0, 9, 63]);
  assert.throws(() => c.encodeCombatItemBitmask([64]));
  assert.equal(c.encodeCombatItemBitmask([63]).length, 8);
  for (const n of [7, 9, 10]) assert.throws(() => c.decodeCombatItemBitmask(new Uint8Array(n)));
});

test("all modifier flags, canonical filters, tri-state and 1,024-record budget", () => {
  const full: c.ActiveStatModifierRecord = {
    idTag: 3,
    idSeq: 999999999,
    source: { kind: "substitute_or_entity", ordinal: 65535, seq: 999999999 },
    stat: "wound_reduction",
    duration: "until_next_same_segment",
    appliesTo: "owner_force",
    combatSide: "any",
    combatModeFilter: "firefight",
    searcherKinds: ["military", "operative"],
    missionCodeFilter: ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "P", "Q", "R", "S", "T"],
    stage: "before_firefight_multiplier",
    expiresAtTurn: 30,
    expiresAtPhase: 36,
    delta: -127,
  };
  let total = 0;
  for (let i = 0; i < 1024; i++) {
    const row = i % 3 ? { ...full, includeBoostableTraits: i % 3 === 1 } : full;
    const b = c.encodeActiveStatModifier(row);
    total += b.length;
    assert.deepEqual(c.decodeActiveStatModifier(b), row);
  }
  assert.equal(total, 22528);
  for (const source of [{ kind: "self" }, { kind: "catalog_owner", ordinal: 33 }] as const) {
    const row = {
      idTag: 0,
      idSeq: 0,
      source,
      delta: 0,
      stat: "combat",
      appliesTo: "owner",
      duration: "passive",
    } as const;
    assert.deepEqual(c.decodeActiveStatModifier(c.encodeActiveStatModifier(row)), row);
  }
  const b = c.encodeActiveStatModifier({ ...full, missionCodeFilter: ["T", "P", "A"] });
  assert.deepEqual(b.slice(-2), bytes(68, 1));
  assert.deepEqual(c.decodeActiveStatModifier(b).missionCodeFilter, ["A", "P", "T"]);
  for (let i = 0; i < b.length; i++) assert.throws(() => c.decodeActiveStatModifier(b.slice(0, i)));
  for (const [i, v] of [
    [0, 255],
    [1, 255],
    [2, 16],
    [19, 37],
    [20, 128],
  ] as const) {
    const m = b.slice();
    m[i] = v;
    assert.throws(() => c.decodeActiveStatModifier(m));
  }
});
test("lossless HQ archive and independent rolling digest over all 5,200 facts", () => {
  const base = {
    seq: 1,
    kind: "negative_hq_search",
    planetOrdinal: 47,
    environOrdinal: 95,
    turn: 30,
    playerTurnOrdinal: 60,
    publicSearchStrength: null,
  } as const;
  const facts = Array.from({ length: 5200 }, (_, i) => ({
    ...base,
    seq: i + 1,
    publicSearchStrength: i % 2 ? Number.MAX_SAFE_INTEGER : Number.MIN_SAFE_INTEGER,
  }));
  let total = 0,
    tip = createHash("sha256").update("scv3:hq-facts:v1").digest();
  for (const f of facts) {
    const b = c.encodeArchivedHqFact(f);
    total += b.length;
    assert.deepEqual(c.decodeArchivedHqFact(b), f);
    tip = createHash("sha256").update(tip).update(b).digest();
  }
  assert.ok(total <= 78000);
  assert.deepEqual(c.computeHqFactDigest(facts), {
    archivedFactCount: 5200,
    archivedChainHash: tip.toString("hex"),
  });
  for (const publicSearchStrength of [null, -8191, 0, 8191]) {
    const f = { ...base, environOrdinal: null, publicSearchStrength };
    const b = c.encodeArchivedHqFact(f);
    assert.ok(b.length >= 6 && b.length <= 9);
    assert.deepEqual(c.decodeArchivedHqFact(b), f);
  }
  for (const b of [
    bytes(1, 16, 0, 0, 0, 0),
    bytes(1, 0, 32, 0, 0, 0),
    bytes(1, 8, 1, 0, 0, 0),
    bytes(1, 0, 1, 0, 0, 96),
  ])
    assert.throws(() => c.decodeArchivedHqFact(b));
});
test("choice owners follow family and declaration order and choices occupy five bytes", () => {
  const families = [
    "events",
    "expandedDiceRows",
    "possessions",
    "sovereigns",
    "missions",
    "creatures",
    "characterTraits",
    "planetarySecrets",
  ];
  const index = c.buildCanonicalEffectOwnerIndex(
    Object.fromEntries(families.toReversed().map((k) => [k, ["z", "a"]])),
  );
  assert.deepEqual(
    index,
    families.flatMap((family, i) =>
      ["z", "a"].map((owner, j) => ({ family, owner, ownerCatalogOrdinal: i * 2 + j })),
    ),
  );
  const choice = { ownerCatalogOrdinal: 65535, choiceNodeIndex: 255, feasibleOptionBitmask: 65535 };
  const b = c.encodeSuspendedChooseOne(choice);
  assert.equal(b.length, 5);
  assert.deepEqual(c.decodeSuspendedChooseOne(b), choice);
  assert.throws(() => c.decodeSuspendedChooseOne(b.slice(1)));
  assert.throws(() => c.encodeSuspendedChooseOne({ ...choice, choiceNodeIndex: 256 }));
});
test("concealed handles validate every location kind and both varints", () => {
  const rows = [95, 47, 47, 249, 0].map((locationOrActiveDriftOrdinal, locationKindCode) => ({
    locationKindCode,
    locationOrActiveDriftOrdinal,
    handleOrdinal: 99999999,
    firstObservedSeq: 999999999,
  }));
  const b = c.encodeConcealedStackHandles(rows);
  assert.equal(b.length, 55);
  assert.deepEqual(c.decodeConcealedStackHandles(b), rows);
  for (const h of rows) {
    const bad = { ...h, locationOrActiveDriftOrdinal: h.locationOrActiveDriftOrdinal + 1 };
    assert.throws(() => c.encodeConcealedStackHandles([bad]));
    assert.throws(() =>
      c.decodeConcealedStackHandles(bytes(h.locationKindCode, bad.locationOrActiveDriftOrdinal, 0, 0)),
    );
  }
  for (const bad of [
    bytes(5, 0, 1, 1),
    bytes(4, 255, 1, 1),
    bytes(4, 0, 129, 0, 1),
    bytes(0, 0, 1, 129, 0),
    bytes(0, 0, ...c.encodeLeb128U32(100000000), 1),
    bytes(0, 0, 0, ...c.encodeLeb128U32(1000000000)),
    b.slice(0, -1),
    bytes(...b, ...b),
  ])
    assert.throws(() => c.decodeConcealedStackHandles(bad));
});
test("binary hash chaining preserves per-seat FIFO and binds every checkpoint field", () => {
  const initial = c.createInitialEventPrefixDigest();
  let digest = initial,
    tip = createHash("sha256").update("scv3:event-chain:v1").digest();
  assert.equal(initial.prefixChainHash, tip.toString("hex"));
  for (let seq = 1; seq <= 140; seq++) {
    const event = { visibility: seq % 2 ? ("public" as const) : ("insurgent" as const), seq },
      visibility = { hegemony: [], insurgent: ["u1"] };
    digest = c.advanceEventPrefixDigest(digest, event, visibility);
    tip = createHash("sha256")
      .update(tip)
      .update(canonicalStringify(event))
      .update(canonicalStringify(visibility))
      .digest();
  }
  assert.equal(digest.prefixChainHash, tip.toString("hex"));
  assert.equal(initial.compactedEventCount, 0);
  assert.deepEqual(digest.visibleCountByRole, { insurgent: 140, hegemony: 70 });
  assert.equal(digest.retainedCausalSeqsByRole.insurgent.length, 128);
  assert.equal(digest.retainedCausalSeqsByRole.insurgent[0], 13);
  assert.throws(() => c.advanceEventPrefixDigest(digest, { seq: 142, visibility: "public" }, {}));
  const fields = {
    checkpointBaseHash: "a",
    eventPrefixDigest: digest,
    checkpointBaseContinuation: { a: 1 },
    seatStreamBasesByRole: {},
    agentContinuation: null,
    recentActionSuffixHash: "b",
    terminalUndoStateHash: "c",
    terminalAuthoritativeStateHash: "d",
    publicPayloadDigest: "e",
  };
  const expected = hash(canonicalStringify(fields));
  assert.equal(c.computeCheckpointEnvelopeHash(fields), expected);
  for (const k of Object.keys(fields))
    assert.notEqual(c.computeCheckpointEnvelopeHash({ ...fields, [k]: "changed" }), expected);
});
const binding = {
  slotId: "autosave_protected_alt",
  generation: "0000000000000009",
  publicationId: "a".repeat(64),
  publicPayloadDigest: "f".repeat(64),
};
test("binding span measures original UTF-8 and rejects repeated decoded names, malformed values and over-budget whitespace", () => {
  const json = JSON.stringify(binding),
    prefix = '{"note":"\u2603 \\"envelopeBinding\\" }","envelopeBinding": ';
  const raw = prefix + json + "}",
    span = c.inspectRawEnvelopeBindingSpan(raw);
  assert.deepEqual(span.binding, binding);
  assert.equal(span.byteLength, 239);
  assert.equal(span.startByte, Buffer.byteLength(prefix));
  assert.equal(Buffer.from(raw).subarray(span.startByte, span.endByte).toString(), json);
  const wrap = (value: string) => '{"envelopeBinding":' + value + "}";
  for (const bad of [
    "{}",
    wrap("null"),
    wrap("{}"),
    wrap(json.replace("{", "{  ")),
    wrap(json.replace("{", '{"slotId":"x",')),
    wrap(json.replace("{", '{"slot\\u0049d":"x",')),
    wrap(json.replace("{", '{"other":1,')),
    wrap(json).replace("{", '{"envelope\\u0042inding":{},'),
    raw.slice(0, -1) + ',"nested":{"envelopeBinding":{}}}',
    wrap(json.replace('"slotId"', '"alias"')),
  ])
    assert.throws(() => c.inspectRawEnvelopeBindingSpan(bad));
  for (const bad of [
    { slotId: 4 },
    { generation: 9 },
    { generation: "9" },
    { publicationId: "short" },
    { publicPayloadDigest: null },
    { publicPayloadDigest: "z".repeat(64) },
  ])
    assert.throws(() => c.inspectRawEnvelopeBindingSpan(wrap(JSON.stringify({ ...binding, ...bad }))));
  const quick = (n: number) => wrap(JSON.stringify({ ...binding, slotId: "quick:" + "q".repeat(n) }));
  assert.equal(c.inspectRawEnvelopeBindingSpan(quick(128)).byteLength, 351);
  assert.throws(() => c.inspectRawEnvelopeBindingSpan(quick(129)));
});
test("fixed-width generation promotion never grows either tier header", () => {
  for (const tierBodyKind of ["province_checkpoint_suffix", "star_system_full_genesis"] as const) {
    const header = (generation: number) => ({ ...binding, generation, tierBodyKind, role: "insurgent" });
    for (const n of [0, 9, 10, 99, 100, Number.MAX_SAFE_INTEGER]) {
      const text = c.encodeScv3Header(header(n));
      assert.ok(text.startsWith("scv3:"));
      assert.deepEqual(c.decodeScv3Header(text), header(n));
      assert.equal(Buffer.byteLength(text), Buffer.byteLength(c.encodeScv3Header(header(0))));
      assert.throws(() => c.decodeScv3Header(text.replace(tierBodyKind, "unknown")));
    }
  }
  for (const n of [-1, NaN, 1.5, 2 ** 53]) assert.throws(() => c.encodeFixedGen(n));
  for (const s of ["9", "9999999999999999", "000000000000000x"]) assert.throws(() => c.decodeFixedGen(s));
});
