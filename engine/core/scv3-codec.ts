import { ALIAS_KINDS, EphemeralHandleTable, encodeHandleTableSnapshotBytes, decodeHandleTableSnapshotBytes,
  serializeHandleTableState, restoreHandleTableState, type ResolvedAliasEntry } from "./ephemeral-handles.js";
import { canonicalStringify } from "./canonical.js";

export const PRIVATE_BLOCK_BYTES = 262_144;
export const PRIVATE_BLOCK_TRAILER_BYTES = 32;
export const PRIVATE_BLOCK_USABLE_BYTES = 262_108;
export const PROVINCE_CHECKPOINT_RAW_MAX_BYTES = 236 * 1024;
export const PUBLIC_HISTORY_ROLLOVER_EVENTS = 512;
export const PUBLIC_HISTORY_ROLLOVER_BYTES = 524_288;
export const RECENT_ACTION_SUFFIX_MAX_ACTIONS = 64;
export const RECENT_ACTION_SUFFIX_MAX_BYTES = 32_768;
export const HQ_IMMUTABLE_FACT_CAP = 256;
export const RESIDUAL_DICT_MAX_ENTRIES = 256;
export const RESIDUAL_DICT_MAX_BYTES = 12_288;
export const TIER1_MAX_UTF8_BYTES = 12 * 1024 * 1024;
export const MAX_PUBLIC_PAYLOAD_BINARY_BYTES = 786_432;
export const MAX_SCV3_BINARY_BYTES = 1_052_672;
export const MAX_SCV3_TEXT_BYTES = 1_468_006;
export const ORDINARY_ENVELOPE_BINDING_MAX_BYTES = 240;
export const QUICK_ENVELOPE_BINDING_MAX_BYTES = 351;
export const EVENT_CHAIN_GENESIS_SEED = "scv3:event-chain:v1";
export const PUBLICATION_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
export const ENVELOPE_BINDING_KEYS = [
  "slotId",
  "generation",
  "publicationId",
  "publicPayloadDigest",
] as const;
export const SCV3_TOP_KEYS = ["formatVersion", "header", "publicPayload", "privateBlock"] as const;

function check(ok: unknown, what = "record"): asserts ok {
  if (!ok) throw new RangeError("Invalid scv3 " + what);
}
function range(n: number, max: number, min = 0) {
  check(Number.isSafeInteger(n) && n >= min && n <= max, "integer");
  return n;
}
function concat(...parts: Uint8Array[]) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let pos = 0;
  for (const p of parts) {
    out.set(p, pos);
    pos += p.length;
  }
  return out;
}
function utf8(s: string) {
  const out = new Uint8Array(s.length * 3);
  let i = 0;
  for (const ch of s) {
    let c = ch.codePointAt(0)!;
    if (c >= 0xd800 && c <= 0xdfff) c = 0xfffd;
    if (c < 128) {
      out[i++] = c;
      continue;
    }
    if (c < 2048) out[i++] = 192 | (c >> 6);
    else {
      if (c < 65536) out[i++] = 224 | (c >> 12);
      else {
        out[i++] = 240 | (c >> 18);
        out[i++] = 128 | ((c >> 12) & 63);
      }
      out[i++] = 128 | ((c >> 6) & 63);
    }
    out[i++] = 128 | (c & 63);
  }
  return out.subarray(0, i);
}

const K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98,
  0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8,
  0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819,
  0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
  0xc67178f2,
];
function rot(x: number, n: number) {
  return (x >>> n) | (x << (32 - n));
}
export function sha256Bytes(data: Uint8Array): Uint8Array {
  const padded = new Uint8Array(Math.ceil((data.length + 9) / 64) * 64);
  padded.set(data);
  padded[data.length] = 128;
  const view = new DataView(padded.buffer);
  view.setBigUint64(padded.length - 8, BigInt(data.length) * 8n);
  const state = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ] as const;
  let h: number[] = [...state];
  const w = new Uint32Array(64);
  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4);
    for (let i = 16; i < 64; i++) {
      const x = w[i - 15]!,
        y = w[i - 2]!;
      w[i] =
        w[i - 16]! +
        (rot(x, 7) ^ rot(x, 18) ^ (x >>> 3)) +
        w[i - 7]! +
        (rot(y, 17) ^ rot(y, 19) ^ (y >>> 10));
    }
    let [a, b, c, d, e, f, g, t] = h as [number, number, number, number, number, number, number, number];
    for (let i = 0; i < 64; i++) {
      const s = t + (rot(e, 6) ^ rot(e, 11) ^ rot(e, 25)) + ((e & f) ^ (~e & g)) + K[i]! + w[i]!;
      const u = (rot(a, 2) ^ rot(a, 13) ^ rot(a, 22)) + ((a & b) ^ (b & c) ^ (a & c));
      t = g;
      g = f;
      f = e;
      e = (d + s) | 0;
      d = c;
      c = b;
      b = a;
      a = (s + u) | 0;
    }
    h = [a, b, c, d, e, f, g, t].map((v, i) => (v + h[i]!) | 0);
  }
  const result = new Uint8Array(32);
  const output = new DataView(result.buffer);
  h.forEach((v, i) => output.setUint32(i * 4, v));
  return result;
}
function hex(data: Uint8Array) {
  return Array.from(data, (b) => b.toString(16).padStart(2, "0")).join("");
}
export function sha256Hex(data: Uint8Array | string): string {
  return hex(sha256Bytes(typeof data === "string" ? utf8(data) : data));
}

// Canonical codes are transmitted most significant bit first, unlike extra bits.
const lengths = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195,
  227, 258,
];
const distances = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097,
  6145, 8193, 12289, 16385, 24577,
];
function lengthBits(i: number) {
  return i === 28 ? 0 : Math.max(0, (i >> 2) - 1);
}
function distanceBits(i: number) {
  return Math.max(0, (i >> 1) - 1);
}
function tree(widths: number[], kind: "literal" | "distance" | "code") {
  const max = Math.max(...widths);
  const byWidth: Map<number, number>[] = [];
  const codes: number[] = [];
  let next = 0;
  for (let n = 1; n <= max; n++) {
    next *= 2;
    const row = new Map<number, number>();
    byWidth[n] = row;
    widths.forEach((width, sym) => {
      if (width === n) {
        codes[sym] = next;
        row.set(next++, sym);
      }
    });
    check(next <= 2 ** n, "oversubscribed tree");
  }
  check(
    next === 2 ** max || (kind !== "code" && max === 1) || (kind === "distance" && !max),
    "incomplete tree",
  );
  if (kind === "literal") check(widths[256], "end code");
  return { max, byWidth, codes, widths };
}
const fixed = tree(
  Array.from({ length: 288 }, (_, i) => (i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8)),
  "literal",
);
const fixedDist = tree(Array(32).fill(5), "distance");
class BitReader {
  pos = 0;
  constructor(readonly bytes: Uint8Array) {}
  read(n: number) {
    check(this.pos + n <= this.bytes.length * 8, "truncated stream");
    let value = 0;
    for (let i = 0; i < n; i++, this.pos++)
      value |= ((this.bytes[Math.floor(this.pos / 8)]! >> (this.pos % 8)) & 1) << i;
    return value;
  }
  symbol(t: ReturnType<typeof tree>) {
    let code = 0;
    for (let n = 1; n <= t.max; n++) {
      code = code * 2 + this.read(1);
      const sym = t.byWidth[n]!.get(code);
      if (sym !== undefined) return sym;
    }
    throw new RangeError("Invalid Huffman code");
  }
  dynamic() {
    const nl = this.read(5) + 257,
      nd = this.read(5) + 1,
      nc = this.read(4) + 4;
    check(nl <= 286 && nd <= 30, "tree size");
    const order = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
    const widths = Array(19).fill(0);
    for (let i = 0; i < nc; i++) widths[order[i]!] = this.read(3);
    const codeTree = tree(widths, "code");
    const all: number[] = [];
    while (all.length < nl + nd) {
      const sym = this.symbol(codeTree);
      if (sym < 16) {
        all.push(sym);
        continue;
      }
      check(sym !== 16 || all.length > 0, "missing previous code");
      const count = sym === 16 ? 3 + this.read(2) : sym === 17 ? 3 + this.read(3) : 11 + this.read(7);
      check(all.length + count <= nl + nd, "repeat");
      for (let j = 0; j < count; j++) all.push(sym === 16 ? all.at(-1)! : 0);
    }
    return [tree(all.slice(0, nl), "literal"), tree(all.slice(nl), "distance")] as const;
  }
}
export function inflateRawExact(input: Uint8Array, maxOutputBytes = Number.MAX_SAFE_INTEGER): {
  readonly data: Uint8Array;
  readonly bytesRead: number;
} {
  const bits = new BitReader(input);
  range(maxOutputBytes, Number.MAX_SAFE_INTEGER);
  let out = new Uint8Array(Math.min(1024, maxOutputBytes));
  let size = 0;
  function reserve(added: number) {
    const needed = size + added;
    check(needed <= maxOutputBytes, "decoded size");
    if (needed > out.length) {
      const next = new Uint8Array(Math.min(maxOutputBytes, Math.max(needed, out.length * 2)));
      next.set(out);
      out = next;
    }
  }
  let last;
  do {
    last = bits.read(1);
    const type = bits.read(2);
    check(type !== 3, "block type");
    if (!type) {
      bits.pos = Math.ceil(bits.pos / 8) * 8;
      const len = bits.read(16);
      check((len ^ bits.read(16)) === 65535, "stored length");
      reserve(len);
      for (let i = 0; i < len; i++) out[size++] = bits.read(8);
      continue;
    }
    const [lit, dist] = type === 1 ? [fixed, fixedDist] : bits.dynamic();
    for (;;) {
      const sym = bits.symbol(lit);
      if (sym < 256) {
        reserve(1);
        out[size++] = sym;
        continue;
      }
      if (sym === 256) break;
      check(sym <= 285, "length");
      const index = sym - 257;
      const length = lengths[index]! + bits.read(lengthBits(index));
      const di = bits.symbol(dist);
      check(di < 30, "distance");
      const back = distances[di]! + bits.read(distanceBits(di));
      check(back <= size, "back reference");
      reserve(length);
      for (let j = 0; j < length; j++, size++) out[size] = out[size - back]!;
    }
  } while (!last);
  return { data: out.slice(0, size), bytesRead: Math.ceil(bits.pos / 8) };
}
// Use one recent candidate per three-byte hash in the 32 KiB window.
// Fall back to stored blocks when literal coding would expand the input.
export function deflateRaw(input: Uint8Array): Uint8Array {
  const buf = new Uint8Array(Math.ceil((input.length * 9) / 8) + 8);
  let pos = 0;
  function write(x: number, n: number) {
    for (let i = 0; i < n; i++, pos++) {
      const k = Math.floor(pos / 8);
      buf[k] = buf[k]! | (((x >> i) & 1) << (pos % 8));
    }
  }
  function symbol(sym: number, t = fixed) {
    const code = t.codes[sym]!;
    for (let i = t.widths[sym]! - 1; i >= 0; i--) write(code >> i, 1);
  }
  write(3, 3);
  const latest = new Int32Array(65536).fill(-1);
  function insert(i: number) {
    const key = ((input[i]! * 251 + input[i + 1]!) * 251 + input[i + 2]!) & 65535;
    const old = latest[key]!;
    latest[key] = i;
    return old;
  }
  for (let i = 0; i < input.length;) {
    const old = i + 2 < input.length ? insert(i) : -1;
    const back = i - old;
    let n = 0;
    if (old >= 0 && back <= 32768)
      while (n < 258 && i + n < input.length && input[old + n] === input[i + n]) n++;
    if (n < 3 || (n === 3 && back > 4096)) {
      symbol(input[i++]!);
      continue;
    }
    const li = lengths.findLastIndex((v) => v <= n),
      di = distances.findLastIndex((v) => v <= back);
    symbol(257 + li);
    write(n - lengths[li]!, lengthBits(li));
    symbol(di, fixedDist);
    write(back - distances[di]!, distanceBits(di));
    for (let j = 1; j < n && i + j + 2 < input.length; j++) insert(i + j);
    i += n;
  }
  symbol(256);
  const storedSize = input.length + 5 * Math.ceil(input.length / 65535);
  if (!input.length || Math.ceil(pos / 8) <= storedSize) return buf.slice(0, Math.ceil(pos / 8));
  const out = new Uint8Array(storedSize);
  let p = 0;
  for (let i = 0; i < input.length; i += 65535) {
    const n = Math.min(65535, input.length - i);
    out.set([Number(i + n === input.length), n, n >> 8, ~n, ~n >> 8], p);
    out.set(input.subarray(i, i + n), p + 5);
    p += n + 5;
  }
  return out;
}

const trailerOffset = PRIVATE_BLOCK_BYTES - PRIVATE_BLOCK_TRAILER_BYTES;
export function packPrivateBlock(innerBytes: Uint8Array) {
  const stream = deflateRaw(innerBytes);
  range(stream.length, PRIVATE_BLOCK_USABLE_BYTES);
  const block = new Uint8Array(PRIVATE_BLOCK_BYTES);
  new DataView(block.buffer).setUint32(0, stream.length);
  block.set(stream, 4);
  block.set(sha256Bytes(block.subarray(0, trailerOffset)), trailerOffset);
  return block;
}
export function unpackPrivateBlock(block: Uint8Array) {
  check(block.length === PRIVATE_BLOCK_BYTES, "block length");
  const prefix = block.subarray(0, trailerOffset);
  check(
    sha256Bytes(prefix).every((v, i) => block[trailerOffset + i] === v),
    "checksum",
  );
  const n = range(
    new DataView(block.buffer, block.byteOffset, 4).getUint32(0),
    PRIVATE_BLOCK_USABLE_BYTES,
    1,
  );
  check(
    prefix.subarray(4 + n).every((v) => v === 0),
    "padding",
  );
  const result = inflateRawExact(prefix.subarray(4, 4 + n), PROVINCE_CHECKPOINT_RAW_MAX_BYTES);
  check(result.bytesRead === n, "compressed span");
  return result.data;
}

// ZigZag maps the safe signed range onto 0 .. 2^54-2.
const maxBig = 2n * BigInt(Number.MAX_SAFE_INTEGER);
export function encodeLeb128BigInt(n: bigint) {
  check(typeof n === "bigint" && n >= 0n && n <= maxBig, "varint");
  const bytes: number[] = [];
  do {
    const b = Number(n & 127n);
    n >>= 7n;
    bytes.push(n ? b | 128 : b);
  } while (n);
  return Uint8Array.from(bytes);
}
function leb(bytes: Uint8Array, offset: number, limit: bigint) {
  range(offset, bytes.length);
  let value = 0n;
  for (let i = 0; i < (limit === maxBig ? 8 : 5); i++) {
    const b = bytes[offset + i];
    check(b !== undefined, "truncated varint");
    value |= BigInt(b & 127) << BigInt(7 * i);
    if (b < 128) {
      check((i === 0 || b !== 0) && value <= limit, "noncanonical varint");
      return { value, nextOffset: offset + i + 1 };
    }
  }
  throw new RangeError("Oversized varint");
}
export function decodeLeb128BigIntAt(bytes: Uint8Array, offset = 0) {
  return leb(bytes, offset, maxBig);
}
export function encodeLeb128U32(n: number) {
  return encodeLeb128BigInt(BigInt(range(n, 0xffffffff)));
}
export function decodeLeb128U32At(bytes: Uint8Array, offset = 0) {
  const { value, nextOffset } = leb(bytes, offset, 0xffffffffn);
  return { value: Number(value), nextOffset };
}
export function encodeZigZagSafeInt(n: number) {
  check(Number.isSafeInteger(n));
  const x = BigInt(n);
  return encodeLeb128BigInt(x < 0n ? -2n * x - 1n : 2n * x);
}
export function decodeZigZagSafeIntAt(bytes: Uint8Array, offset = 0) {
  const { value, nextOffset } = decodeLeb128BigIntAt(bytes, offset);
  return { value: Number(value & 1n ? -(value >> 1n) - 1n : value >> 1n), nextOffset };
}
class Reader {
  pos = 0;
  constructor(readonly bytes: Uint8Array) {}
  byte(max = 255) {
    return range(this.bytes[this.pos++]!, max);
  }
  word() {
    return this.byte() * 256 + this.byte();
  }
  variable(signed = false) {
    const r = (signed ? decodeZigZagSafeIntAt : decodeLeb128U32At)(this.bytes, this.pos);
    this.pos = r.nextOffset;
    return r.value;
  }
  end() {
    check(this.pos === this.bytes.length, "trailing bytes");
  }
}
function word(n: number) {
  return [range(n, 65535) >> 8, n & 255];
}
function entry<T>(values: readonly T[], i: number) {
  return values[range(i, values.length - 1)]!;
}
function ordinal<T>(values: readonly T[], v: T) {
  return range(values.indexOf(v), values.length - 1);
}

export interface AffinityEntry {
  readonly tplOrd: number;
  readonly mask: number;
  readonly counts: readonly number[];
}
function population(mask: number) {
  return range(mask, 63, 1).toString(2).replaceAll("0", "").length;
}
export function encodeAffinityCompanionMap(rows: readonly AffinityEntry[]) {
  const out = [range(rows.length, 64)];
  let last = -1;
  for (const { tplOrd, mask, counts } of rows) {
    out.push(range(tplOrd, 63, last + 1), mask);
    last = tplOrd;
    check(counts.length === population(mask));
    for (const n of counts) out.push(...encodeLeb128U32(range(n, 65535, 1)));
  }
  return Uint8Array.from(out);
}
export function decodeAffinityCompanionMap(bytes: Uint8Array) {
  const r = new Reader(bytes);
  let last = -1;
  const rows = Array.from({ length: r.byte(64) }, () => {
    const tplOrd = range(r.byte(), 63, last + 1),
      mask = r.byte();
    last = tplOrd;
    return {
      tplOrd,
      mask,
      counts: Array.from({ length: population(mask) }, () => range(r.variable(), 65535, 1)),
    };
  });
  r.end();
  return rows;
}
export interface FrozenParticipantBonus {
  readonly ord: number;
  readonly attackStatDelta: number;
  readonly enduranceDelta: number;
  readonly groupStatDelta: number;
}
function participant(seen: Set<number>, ord: number) {
  check(!seen.has(range(ord, 79)), "duplicate participant");
  seen.add(ord);
  return ord;
}
// The containing frame supplies the record span, so 80 records fit in 560 bytes.
export function encodeFrozenParticipantBonuses(rows: readonly FrozenParticipantBonus[]) {
  range(rows.length, 80);
  const seen = new Set<number>(),
    out: number[] = [];
  for (const row of rows) {
    out.push(participant(seen, row.ord));
    for (const n of [row.attackStatDelta, row.enduranceDelta, row.groupStatDelta])
      out.push(...encodeZigZagSafeInt(range(n, 1024, -1024)));
  }
  return Uint8Array.from(out);
}
export function decodeFrozenParticipantBonuses(bytes: Uint8Array, count?: number) {
  if (count !== undefined) range(count, 80);
  const r = new Reader(bytes),
    seen = new Set<number>(),
    out: FrozenParticipantBonus[] = [];
  const delta = () => range(r.variable(true), 1024, -1024);
  while (r.pos < bytes.length)
    out.push({
      ord: participant(seen, r.byte()),
      attackStatDelta: delta(),
      enduranceDelta: delta(),
      groupStatDelta: delta(),
    });
  check(count === undefined || count === out.length);
  return out;
}
export function encodeCombatItemBitmask(ords: readonly number[]) {
  const out = new Uint8Array(8),
    seen = new Set<number>();
  for (const ord of ords) {
    participant(seen, range(ord, 63));
    out[ord >> 3] = out[ord >> 3]! | (1 << (ord % 8));
  }
  return out;
}
export function decodeCombatItemBitmask(bytes: Uint8Array) {
  check(bytes.length === 8);
  const out: number[] = [];
  for (let i = 0; i < 64; i++) if (bytes[i >> 3]! & (1 << (i % 8))) out.push(i);
  return out;
}
const stats = [
  "combat",
  "endurance",
  "intelligence",
  "leadership",
  "diplomacy",
  "navigation",
  "hiding",
  "search",
  "evasion",
  "mission_bonus_draws",
  "military_combat_shift",
  "character_combat_shift",
  "wound_reduction",
] as const;
const durations = ["passive", "combat_round", "combat", "phase", "until_next_same_segment"] as const;
const sides = [undefined, "attacker", "defender", "any"] as const;
const modes = [undefined, "hand_to_hand", "firefight", "any"] as const;
const kinds = ["military", "operative"] as const;
const missions = ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "P", "Q", "R", "S", "T"] as const;
type Member<T extends readonly unknown[]> = T[number];
export interface ActiveStatModifierRecord {
  readonly idTag: number;
  readonly idSeq: number;
  readonly source:
    | { kind: "self" }
    | { kind: "catalog_owner"; ordinal: number }
    | { kind: "substitute_or_entity"; ordinal: number; seq: number };
  readonly stat: Member<typeof stats>;
  readonly delta: number;
  readonly duration: Member<typeof durations>;
  readonly appliesTo: "owner" | "owner_force";
  readonly combatSide?: Member<typeof sides>;
  readonly combatModeFilter?: Member<typeof modes>;
  readonly stage?: "before_firefight_multiplier";
  readonly missionCodeFilter?: readonly Member<typeof missions>[];
  readonly searcherKinds?: readonly Member<typeof kinds>[];
  readonly includeBoostableTraits?: boolean;
  readonly expiresAtTurn?: number;
  readonly expiresAtPhase?: number;
}
function maskOf<T>(values: readonly T[], selected: readonly T[]) {
  let mask = 0;
  for (const v of selected) {
    const bit = 1 << ordinal(values, v);
    check(!(mask & bit), "duplicate filter");
    mask |= bit;
  }
  return mask;
}
export function encodeActiveStatModifier(m: ActiveStatModifierRecord) {
  const source = m.source,
    sk = ordinal(["self", "catalog_owner", "substitute_or_entity"], source.kind);
  const f0 =
    range(m.idTag, 3) |
    (sk << 2) |
    (ordinal(durations, m.duration) << 4) |
    (ordinal(["owner", "owner_force"], m.appliesTo) << 7);
  const search = m.searcherKinds === undefined ? 0 : range(maskOf(kinds, m.searcherKinds), 3, 1);
  check(m.stage === undefined || m.stage === "before_firefight_multiplier");
  check(m.includeBoostableTraits === undefined || typeof m.includeBoostableTraits === "boolean");
  const f1 =
    ordinal(sides, m.combatSide) |
    (ordinal(modes, m.combatModeFilter) << 2) |
    (search << 4) |
    (m.stage ? 64 : 0) |
    (m.includeBoostableTraits ? 128 : 0);
  const f2 =
    Number(m.expiresAtTurn !== undefined) |
    (m.expiresAtPhase !== undefined ? 2 : 0) |
    (m.missionCodeFilter !== undefined ? 4 : 0) |
    (m.includeBoostableTraits !== undefined ? 8 : 0);
  const out = [f0, f1, f2, ...encodeLeb128U32(m.idSeq)];
  if (source.kind !== "self") out.push(...word(source.ordinal));
  if (source.kind === "substitute_or_entity") out.push(...encodeLeb128U32(source.seq));
  out.push(ordinal(stats, m.stat), ...encodeZigZagSafeInt(m.delta));
  if (m.expiresAtTurn !== undefined) out.push(range(m.expiresAtTurn, 255));
  if (m.expiresAtPhase !== undefined) out.push(range(m.expiresAtPhase, 36));
  if (m.missionCodeFilter !== undefined) out.push(...word(maskOf(missions, m.missionCodeFilter)));
  return Uint8Array.from(out);
}
export function decodeActiveStatModifier(bytes: Uint8Array): ActiveStatModifierRecord {
  const r = new Reader(bytes),
    f0 = r.byte(),
    f1 = r.byte(),
    f2 = r.byte(15);
  const sk = (f0 >> 2) & 3,
    idSeq = r.variable();
  check(sk !== 3 && (!(f1 & 128) || f2 & 8));
  const source: ActiveStatModifierRecord["source"] =
    sk === 0
      ? { kind: "self" }
      : sk === 1
        ? { kind: "catalog_owner", ordinal: r.word() }
        : { kind: "substitute_or_entity", ordinal: r.word(), seq: r.variable() };
  const stat = entry(stats, r.byte()),
    delta = r.variable(true);
  const combatSide = sides[f1 & 3],
    combatModeFilter = modes[(f1 >> 2) & 3],
    search = (f1 >> 4) & 3;
  const expiresAtTurn = f2 & 1 ? r.byte() : undefined,
    expiresAtPhase = f2 & 2 ? r.byte(36) : undefined,
    mask = f2 & 4 ? range(r.word(), 32767) : undefined;
  r.end();
  return {
    idTag: f0 & 3,
    idSeq,
    source,
    stat,
    delta,
    duration: entry(durations, (f0 >> 4) & 7),
    appliesTo: f0 & 128 ? "owner_force" : "owner",
    ...(combatSide && { combatSide }),
    ...(combatModeFilter && { combatModeFilter }),
    ...(search ? { searcherKinds: kinds.filter((_, i) => search & (1 << i)) } : {}),
    ...(f1 & 64 ? { stage: "before_firefight_multiplier" } : {}),
    ...(f2 & 8 ? { includeBoostableTraits: Boolean(f1 & 128) } : {}),
    ...(expiresAtTurn !== undefined && { expiresAtTurn }),
    ...(expiresAtPhase !== undefined && { expiresAtPhase }),
    ...(mask !== undefined && { missionCodeFilter: missions.filter((_, i) => mask & (1 << i)) }),
  };
}

const factKinds = [
  "hq_confirmed",
  "planet_excluded",
  "negative_hq_search",
  "detected_transport_departure",
  "detected_transport_arrival",
] as const;
export interface ArchivedHqFact {
  readonly seq: number;
  readonly kind: Member<typeof factKinds>;
  readonly turn: number;
  readonly playerTurnOrdinal: number;
  readonly planetOrdinal: number;
  readonly environOrdinal: number | null;
  readonly publicSearchStrength: number | null;
}
export function encodeArchivedHqFact(f: ArchivedHqFact) {
  const s = f.publicSearchStrength;
  return Uint8Array.from([
    ...encodeLeb128U32(range(f.seq, 16383)),
    ordinal(factKinds, f.kind) | (s === null ? 0 : 8),
    range(f.turn, 31),
    range(f.playerTurnOrdinal, 255),
    range(f.planetOrdinal, 47),
    f.environOrdinal === null ? 255 : range(f.environOrdinal, 95),
    ...(s === null ? [] : encodeZigZagSafeInt(s)),
  ]);
}
export function decodeArchivedHqFact(bytes: Uint8Array): ArchivedHqFact {
  const r = new Reader(bytes),
    seq = range(r.variable(), 16383),
    flags = r.byte(15),
    kind = entry(factKinds, flags & 7),
    turn = r.byte(31),
    playerTurnOrdinal = r.byte(),
    planetOrdinal = r.byte(47),
    env = r.byte();
  const publicSearchStrength = flags & 8 ? r.variable(true) : null;
  r.end();
  return {
    seq,
    kind,
    turn,
    playerTurnOrdinal,
    planetOrdinal,
    environOrdinal: env === 255 ? null : range(env, 95),
    publicSearchStrength,
  };
}
export function computeHqFactDigest(facts: readonly ArchivedHqFact[]) {
  let tip = sha256Bytes(utf8("scv3:hq-facts:v1"));
  for (const f of facts) tip = sha256Bytes(concat(tip, encodeArchivedHqFact(f)));
  return { archivedFactCount: facts.length, archivedChainHash: hex(tip) };
}

export interface SuspendedChooseOne {
  readonly ownerCatalogOrdinal: number;
  readonly choiceNodeIndex: number;
  readonly feasibleOptionBitmask: number;
}
export function encodeSuspendedChooseOne(v: SuspendedChooseOne) {
  return Uint8Array.from([
    ...word(v.ownerCatalogOrdinal),
    range(v.choiceNodeIndex, 255),
    ...word(v.feasibleOptionBitmask),
  ]);
}
export function decodeSuspendedChooseOne(bytes: Uint8Array) {
  const r = new Reader(bytes),
    ownerCatalogOrdinal = r.word(),
    choiceNodeIndex = r.byte(),
    feasibleOptionBitmask = r.word();
  r.end();
  return { ownerCatalogOrdinal, choiceNodeIndex, feasibleOptionBitmask };
}
const families = [
  "events",
  "expandedDiceRows",
  "possessions",
  "sovereigns",
  "missions",
  "creatures",
  "characterTraits",
  "planetarySecrets",
] as const;
export function buildCanonicalEffectOwnerIndex<T>(
  owners: Partial<Record<Member<typeof families>, readonly T[]>>,
) {
  const out: { family: Member<typeof families>; owner: T; ownerCatalogOrdinal: number }[] = [];
  for (const family of families)
    for (const owner of owners[family] ?? [])
      out.push({ family, owner, ownerCatalogOrdinal: range(out.length, 65535) });
  return out;
}

export interface ConcealedStackHandle {
  readonly locationKindCode: number;
  readonly locationOrActiveDriftOrdinal: number;
  readonly handleOrdinal: number;
  readonly firstObservedSeq: number;
}
function validateHandle(h: ConcealedStackHandle, seen: Set<number>) {
  const kind = h.locationKindCode,
    ord = range(h.locationOrActiveDriftOrdinal, entry([95, 47, 47, 249, 0], kind));
  const key = kind * 256 + ord;
  check(!seen.has(key), "duplicate location");
  seen.add(key);
  range(h.handleOrdinal, 99999999);
  range(h.firstObservedSeq, 999999999);
}
export function encodeConcealedStackHandles(rows: readonly ConcealedStackHandle[]) {
  const out: number[] = [],
    seen = new Set<number>();
  for (const h of rows) {
    validateHandle(h, seen);
    out.push(
      h.locationKindCode,
      h.locationOrActiveDriftOrdinal,
      ...encodeLeb128U32(h.handleOrdinal),
      ...encodeLeb128U32(h.firstObservedSeq),
    );
  }
  return Uint8Array.from(out);
}
export function decodeConcealedStackHandles(bytes: Uint8Array) {
  const r = new Reader(bytes),
    seen = new Set<number>(),
    rows: ConcealedStackHandle[] = [];
  while (r.pos < bytes.length) {
    const h = {
      locationKindCode: r.byte(),
      locationOrActiveDriftOrdinal: r.byte(),
      handleOrdinal: r.variable(),
      firstObservedSeq: r.variable(),
    };
    validateHandle(h, seen);
    rows.push(h);
  }
  return rows;
}

type Seat = "insurgent" | "hegemony";
export interface EventPrefixDigest {
  readonly prefixChainHash: string;
  readonly compactedEventCount: number;
  readonly lastCompactedSeq: number;
  readonly visibleCountByRole: Readonly<Record<Seat, number>>;
  readonly retainedCausalSeqsByRole: Readonly<Record<Seat, readonly number[]>>;
  readonly lastKnownEvidenceByRole: Readonly<Record<Seat, Readonly<Record<string, unknown>>>>;
}
export function createInitialEventPrefixDigest(): EventPrefixDigest {
  return {
    prefixChainHash: sha256Hex(EVENT_CHAIN_GENESIS_SEED),
    compactedEventCount: 0,
    lastCompactedSeq: 0,
    visibleCountByRole: { insurgent: 0, hegemony: 0 },
    retainedCausalSeqsByRole: { insurgent: [], hegemony: [] },
    lastKnownEvidenceByRole: { insurgent: {}, hegemony: {} },
  };
}
const hashPattern = /^[0-9a-f]{64}$/;
export function advanceEventPrefixDigest<
  E extends { readonly seq: number; readonly visibility: "public" | Seat },
>(prev: EventPrefixDigest, event: E, visibility: unknown): EventPrefixDigest {
  check(
    hashPattern.test(prev.prefixChainHash) &&
      range(event.seq, Number.MAX_SAFE_INTEGER) === prev.lastCompactedSeq + 1,
    "event chain",
  );
  check(["public", "insurgent", "hegemony"].includes(event.visibility));
  const tip = Uint8Array.from(prev.prefixChainHash.match(/../g)!, (pair) => parseInt(pair, 16));
  const visibleCountByRole = { ...prev.visibleCountByRole },
    retainedCausalSeqsByRole = { ...prev.retainedCausalSeqsByRole };
  for (const role of ["insurgent", "hegemony"] as const) {
    if (event.visibility === "public" || event.visibility === role) {
      visibleCountByRole[role]++;
      retainedCausalSeqsByRole[role] = [...retainedCausalSeqsByRole[role].slice(-127), event.seq];
    }
  }
  return {
    ...prev,
    prefixChainHash: sha256Hex(
      concat(tip, utf8(canonicalStringify(event)), utf8(canonicalStringify(visibility))),
    ),
    compactedEventCount: prev.compactedEventCount + 1,
    lastCompactedSeq: event.seq,
    visibleCountByRole,
    retainedCausalSeqsByRole,
  };
}
const checkpointKeys = [
  "checkpointBaseHash",
  "eventPrefixDigest",
  "checkpointBaseContinuation",
  "seatStreamBasesByRole",
  "agentContinuation",
  "recentActionSuffixHash",
  "terminalUndoStateHash",
  "terminalAuthoritativeStateHash",
  "publicPayloadDigest",
] as const;
export function computeCheckpointEnvelopeHash(
  fields: Readonly<Record<Member<typeof checkpointKeys>, unknown>>,
) {
  const entries = checkpointKeys.map((k) => {
    check(fields[k] !== undefined, "checkpoint field");
    return [k, fields[k]];
  });
  return sha256Hex(canonicalStringify(Object.fromEntries(entries)));
}

export function encodeFixedGen(n: number) {
  return range(n, Number.MAX_SAFE_INTEGER).toString().padStart(16, "0");
}
export function decodeFixedGen(s: string) {
  check(typeof s === "string" && /^[0-9]{16}$/.test(s), "generation");
  return range(Number(s), Number.MAX_SAFE_INTEGER);
}
export interface EnvelopeBinding {
  readonly slotId: string;
  readonly generation: string;
  readonly publicationId: string;
  readonly publicPayloadDigest: string;
}
function record(v: unknown): asserts v is Record<string, unknown> {
  check(v !== null && typeof v === "object" && !Array.isArray(v), "object");
}
function bindingFields(v: unknown): asserts v is EnvelopeBinding {
  record(v);
  check(typeof v["slotId"] === "string" && v["slotId"].length > 0, "slot");
  check(typeof v["publicationId"] === "string" && PUBLICATION_ID_RE.test(v["publicationId"]), "publication");
  check(typeof v["publicPayloadDigest"] === "string" && hashPattern.test(v["publicPayloadDigest"]), "digest");
  check(typeof v["generation"] === "string");
  decodeFixedGen(v["generation"]);
}

// Parse grammar first, then scan original tokens so overwritten keys and raw
// whitespace are visible. A quoted value cannot introduce structural tokens.
function scanJson(text: string) {
  const value: unknown = JSON.parse(text);
  record(value);
  const stack: Set<string>[] = [];
  let start = -1,
    end = -1,
    depth = -1;
  for (const token of text.matchAll(/"(?:\\.|[^"\\])*"|[{}\[\]]/g)) {
    const s = token[0],
      i = token.index!;
    if (s === "{" || s === "[") {
      stack.push(new Set());
      continue;
    }
    if (s === "}" || s === "]") {
      if (stack.length === depth) {
        end = i + 1;
        depth = -1;
      }
      stack.pop();
      continue;
    }
    let j = i + s.length;
    while (/\s/.test(text[j] ?? "")) j++;
    if (text[j] !== ":") continue;
    const key: string = JSON.parse(s),
      keys = stack.at(-1)!;
    check(!keys.has(key), "duplicate key");
    keys.add(key);
    if (key === "envelopeBinding") {
      check(start === -1 && stack.length === 1, "binding occurrence");
      j++;
      while (/\s/.test(text[j] ?? "")) j++;
      check(text[j] === "{", "binding type");
      start = j;
      depth = stack.length + 1;
    }
  }
  return { value, start, end };
}
export function inspectRawEnvelopeBindingSpan(rawJsonText: string) {
  const { value, start, end } = scanJson(rawJsonText);
  check(start >= 0 && end > start, "binding span");
  const binding = value["envelopeBinding"];
  bindingFields(binding);
  check(
    Object.keys(binding).length === ENVELOPE_BINDING_KEYS.length &&
      ENVELOPE_BINDING_KEYS.every((k) => Object.hasOwn(binding, k)),
    "binding keys",
  );
  const byteLength = utf8(rawJsonText.slice(start, end)).length;
  range(
    byteLength,
    binding.slotId.startsWith("quick:")
      ? QUICK_ENVELOPE_BINDING_MAX_BYTES
      : ORDINARY_ENVELOPE_BINDING_MAX_BYTES,
  );
  const startByte = utf8(rawJsonText.slice(0, start)).length;
  return { binding, start, end, startByte, endByte: startByte + byteLength, byteLength };
}

export interface Scv3Header extends Omit<EnvelopeBinding, "generation"> {
  readonly generation: number;
  readonly tierBodyKind: "province_checkpoint_suffix" | "star_system_full_genesis";
  readonly [key: string]: unknown;
}
function validateHeader(
  v: unknown,
): asserts v is EnvelopeBinding & { tierBodyKind: Scv3Header["tierBodyKind"] } {
  bindingFields(v);
  check(
    "tierBodyKind" in v &&
      (v.tierBodyKind === "province_checkpoint_suffix" || v.tierBodyKind === "star_system_full_genesis"),
    "tier",
  );
}
export function encodeScv3Header(header: Scv3Header) {
  const wire = { ...header, generation: encodeFixedGen(header.generation) };
  validateHeader(wire);
  const text = "scv3:" + canonicalStringify(wire);
  range(utf8(text).length, 4096);
  return text;
}
export function decodeScv3Header(text: string): Scv3Header {
  check(text.startsWith("scv3:") && utf8(text).length <= 4096, "header");
  const { value } = scanJson(text.slice(5));
  validateHeader(value);
  return { ...value, generation: decodeFixedGen(value.generation) };
}

// SC3B: binding span, four SHA-256 digests, residual dictionary, five section
// lengths and their payloads. Record shapes and entity ordinals persist across
// sections so actions, seats and rewind deltas can refer to the base catalog.
type Fields = Record<string, unknown>;

// Gameplay types and validation stay in replay. This layer handles only wire data.
interface BinaryCheckpoint {
  readonly envelopeBinding: EnvelopeBinding;
  readonly checkpointBaseHash: string;
  readonly checkpointEnvelopeHash: string;
  readonly terminalUndoStateHash: string;
  readonly terminalAuthoritativeStateHash: string;
  readonly checkpointBaseState: unknown;
  readonly checkpointBaseContinuation: unknown;
  readonly eventPrefixDigest: EventPrefixDigest;
  readonly recentActionSuffix: unknown;
  readonly seatStreamBasesByRole: unknown;
  readonly agentContinuation: unknown;
}
const objectValue = (v: unknown): v is Fields => v !== null && typeof v === "object" && !Array.isArray(v);
const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every(x => typeof x === "string");
const sameValue = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const escapes = Array.from({ length: 256 }, (_, i) => "%" + i.toString(16).padStart(2, "0"));
function readText(bytes: Uint8Array) {
  let text = "";
  for (const b of bytes) text += escapes[b];
  return decodeURIComponent(text);
}

enum Tag {
  Null, False, True, Integer, Float, String, Reference, List, Object, Shape, Bytes,
  Matrix, Pairs, Modifiers, Handles, Units, Delta, Combat, Facts, Bonuses, Digest, Dictionary,
  Affinity, Creatures, Disclosure, Clock, UnitId, Utf16, HexId,
  Small = 32,
}
class Packed {
  constructor(readonly tag: Tag, readonly value: unknown) {}
}

// Use a shared column universe. A row whose insertion order differs from
// ordinal order carries a permutation so loading never reorders game data.
function matrix(value: Fields, pairs = false) {
  const rows = Object.values(value);
  if (!rows.every(strings)) return;
  const cols = [...new Set(rows.flat())];
  const index = new Map(cols.map((id, i) => [id, i]));
  const width = cols.length;
  if (width * rows.length > 524288) return;
  const bits = new Uint8Array(Math.ceil(width * rows.length / 8));
  const orders: Fields = {};
  for (const [i, row] of rows.entries()) {
    let last = -1;
    for (const id of row) {
      const n = index.get(id)!;
      if (n <= last && !orders[i]) orders[i] = row.map(x => index.get(x)!);
      last = n;
      const bit = width * i + n;
      bits[bit >> 3] = bits[bit >> 3]! | (1 << (bit & 7));
    }
    if (orders[i] && row.every((id, j) => !j || index.get(id)! < index.get(row[j - 1]!)!)) orders[i] = -1;
  }
  return new Packed(pairs ? Tag.Pairs : Tag.Matrix, [Object.keys(value), cols, bits, orders]);
}
function pairMatrix(keys: string[]) {
  const rows = new Map<string, string[]>();
  let previous = "";
  for (const key of keys) {
    const split = key.indexOf(":");
    if (split < 1) return;
    const id = key.slice(0, split);
    if (id !== previous && rows.has(id)) return;
    if (!rows.has(id)) rows.set(id, []);
    rows.get(id)!.push(key.slice(split + 1));
    previous = id;
  }
  const table = Object.fromEntries(rows);
  if (!sameValue(Object.keys(table), [...rows.keys()])) return;
  return matrix(table, true);
}
function expandMatrix([ids, cols, bits, orders]: [string[], string[], Uint8Array, (number[] | -1)[]], pairs: boolean) {
  const width = cols.length;
  check(strings(ids) && strings(cols) && bits instanceof Uint8Array && bits.length === Math.ceil(width * ids.length / 8) &&
    ids.length * cols.length <= 524288);
  const rows = ids.map((id, i) => {
    const order = orders[i];
    const row = Array.isArray(order) ? order.map(n => entry(cols, n)) : cols.filter((_, n) => {
      const bit = i * width + n;
      return bits[bit >> 3]! & (1 << (bit & 7));
    });
    if (order === -1) row.reverse();
    return pairs ? row.map(x => id + ":" + x) : row;
  });
  return pairs ? rows.flat() : Object.fromEntries(ids.map((id, i) => [id, rows[i]]));
}

type Family = { kind: ResolvedAliasEntry["kind"]; next: number; entries: ResolvedAliasEntry[] };
function expandHandles([templates, bytes]: [string[], Uint8Array]) {
  const table = restoreHandleTableState(decodeHandleTableSnapshotBytes(bytes), templates);
  return ALIAS_KINDS.map(kind => ({ kind, next: table.getNextAliasOrdinal(kind), entries: table.entriesForKind(kind)
    .toSorted((a, b) => a.aliasOrdinal - b.aliasOrdinal) }));
}
function packHandles(families: Family[], role: string) {
  if (role !== "insurgent" && role !== "hegemony") return;
  const table = new EphemeralHandleTable(role);
  const templates = new Map<string, number>();
  for (const { kind, next, entries } of families) {
    table._setNextOrdinal(kind, next);
    for (const row of entries) {
      if (row.templateId && !templates.has(row.templateId)) templates.set(row.templateId, templates.size);
      table._restoreDirectEntry(row);
    }
  }
  const bytes = encodeHandleTableSnapshotBytes(serializeHandleTableState(table, templates));
  const data: [string[], Uint8Array] = [[...templates.keys()], bytes];
  if (canonicalStringify(expandHandles(data)) === canonicalStringify(families)) return new Packed(Tag.Handles, data);
}

// The source and expiry dictionaries are local to the operative. Two flag
// bits preserve reverse-order two-element filters without changing their masks.
type ModifierBlock = [string[], string[], Uint8Array];
function expandModifiers([sources, phases, bytes]: ModifierBlock) {
  const r = new Reader(bytes), rows = [];
  while (r.pos < bytes.length) {
    const flags = r.byte(), length = flags & 63;
    const { idSeq, idTag: _tag, source, expiresAtPhase, ...rest } =
      decodeActiveStatModifier(bytes.subarray(r.pos, r.pos + length));
    r.pos += length;
    const id = "mod_" + idSeq;
    rows.push({ ...rest, id, sourceId: source.kind === "self" ? id : entry(sources, source.ordinal),
      ...(expiresAtPhase !== undefined && { expiresAtPhase: entry(phases, expiresAtPhase) }),
      ...(flags & 64 && { missionCodeFilter: rest.missionCodeFilter!.toReversed() }),
      ...(flags & 128 && { searcherKinds: rest.searcherKinds!.toReversed() }) });
  }
  return rows;
}
function packModifiers(rows: Fields[]) {
  const sources = [...new Set(rows.map(x => String(x["sourceId"])))];
  const phases = [...new Set(rows.map(x => String(x["expiresAtPhase"])))];
  const bytes: number[] = [];
  for (const row of rows) {
    const id = String(row["id"]), source = row["sourceId"];
    const encoded = encodeActiveStatModifier({ ...row, idTag: 0, idSeq: Number(id.slice(4)),
      source: source === id ? { kind: "self" } : { kind: "catalog_owner", ordinal: sources.indexOf(String(source)) },
      ...(row["expiresAtPhase"] !== undefined && { expiresAtPhase: phases.indexOf(String(row["expiresAtPhase"])) }),
    } as ActiveStatModifierRecord);
    const decoded = decodeActiveStatModifier(encoded);
    bytes.push(encoded.length | (sameValue(decoded.missionCodeFilter, row["missionCodeFilter"]) ? 0 : 64) |
      (sameValue(decoded.searcherKinds, row["searcherKinds"]) ? 0 : 128), ...encoded);
  }
  const data: ModifierBlock = [sources, phases, Uint8Array.from(bytes)];
  if (canonicalStringify(expandModifiers(data)) === canonicalStringify(rows)) return new Packed(Tag.Modifiers, data);
}

// Rows carry allocator sequence, template/status ordinals and three flags.
// Additional location and scenario fields share the regular shape codec.
type UnitBlock = [string[], string[], Uint8Array, Fields[]];
function packUnits(units: Fields) {
  const templates = new Set<string>(), statuses = new Set<string>(), bytes: number[] = [], extra = [];
  for (const [key, row] of Object.entries(units)) {
    record(row);
    const { id, creationOrdinal, templateId, role, status, movedThisSegment, reactedThisSegment, revealed, ...rest } = row;
    if (key !== id || id !== "unit_" + role + "_" + creationOrdinal ||
      (role !== "insurgent" && role !== "hegemony") || typeof templateId !== "string" || typeof status !== "string" ||
      ![movedThisSegment, reactedThisSegment, revealed].every(x => typeof x === "boolean")) return;
    templates.add(templateId); statuses.add(status);
    bytes.push(...encodeLeb128U32(creationOrdinal as number), ordinal([...templates], templateId),
      range(ordinal([...statuses], status), 15) | (role === "insurgent" ? 16 : 0) |
      (movedThisSegment ? 32 : 0) | (reactedThisSegment ? 64 : 0) | (revealed ? 128 : 0));
    extra.push(rest);
  }
  if (templates.size <= 256) return new Packed(Tag.Units, [[...templates], [...statuses], Uint8Array.from(bytes), extra]);
}
function expandUnits([templates, statuses, bytes, extra]: UnitBlock) {
  const r = new Reader(bytes);
  const units = Object.fromEntries(extra.map(rest => {
    const creationOrdinal = r.variable(), templateId = entry(templates, r.byte()), flags = r.byte();
    const role = flags & 16 ? "insurgent" : "hegemony", id = "unit_" + role + "_" + creationOrdinal;
    return [id, { id, creationOrdinal, templateId, role, status: entry(statuses, flags & 15),
      movedThisSegment: !!(flags & 32), reactedThisSegment: !!(flags & 64), revealed: !!(flags & 128), ...rest }];
  }));
  r.end();
  return units;
}

type FactBlock = [string[], string[], string[], Uint8Array];
function expandFacts([planets, environs, texts, bytes]: FactBlock) {
  const r = new Reader(bytes), rows = [];
  while (r.pos < bytes.length) {
    const text = entry(texts, r.variable()), length = r.byte();
    const f = decodeArchivedHqFact(bytes.subarray(r.pos, r.pos + length));
    r.pos += length;
    rows.push({ id: "hq_fact_" + f.seq, text, kind: f.kind, turn: f.turn,
      playerTurnOrdinal: f.playerTurnOrdinal, planetId: entry(planets, f.planetOrdinal),
      ...(f.environOrdinal !== null && { environId: entry(environs, f.environOrdinal) }),
      ...(f.publicSearchStrength !== null && { publicSearchStrength: f.publicSearchStrength }) });
  }
  return rows;
}
function packFacts(rows: Fields[]) {
  const column = (key: string) => [...new Set(rows.map(row => String(row[key])))];
  const planets = column("planetId"), environs = column("environId"), texts = column("text"), bytes = [];
  for (const row of rows) {
    const b = encodeArchivedHqFact({ ...row, seq: Number(String(row["id"]).slice(8)),
      planetOrdinal: planets.indexOf(String(row["planetId"])),
      environOrdinal: row["environId"] === undefined ? null : environs.indexOf(String(row["environId"])),
      publicSearchStrength: row["publicSearchStrength"] ?? null } as ArchivedHqFact);
    bytes.push(...encodeLeb128U32(texts.indexOf(String(row["text"]))), b.length, ...b);
  }
  const data: FactBlock = [planets, environs, texts, Uint8Array.from(bytes)];
  if (canonicalStringify(expandFacts(data)) === canonicalStringify(rows)) return new Packed(Tag.Facts, data);
}

type Patch = [string[], unknown?];
function delta(base: unknown, next: unknown, path: string[] = [], out: Patch[] = []): Patch[] {
  if (sameValue(base, next)) return out;
  if (objectValue(base) && objectValue(next)) {
    for (const k of Object.keys(base)) if (!Object.hasOwn(next, k)) out.push([[...path, k]]);
    for (const [k, v] of Object.entries(next)) delta(Object.hasOwn(base, k) ? base[k] : undefined, v, [...path, k], out);
  } else out.push([path, next]);
  return out;
}
function applyDelta(base: unknown, changes: Patch[]) {
  // Copy only changed branches. Never mutate the base or walk inherited keys.
  const result = { ...base as Fields };
  const copied = new Set<Fields>([result]);
  for (const patch of changes) {
    const [path, value] = patch;
    check(strings(path) && path.length > 0 && path.length <= 128);
    let target = result;
    for (const key of path.slice(0, -1)) {
      const child = target[key];
      check(Object.hasOwn(target, key) && objectValue(child));
      if (!copied.has(child)) {
        target[key] = { ...child };
        copied.add(target[key] as Fields);
      }
      target = target[key] as Fields;
    }
    const last = path.at(-1)!;
    if (patch.length === 1) delete target[last];
    else Object.defineProperty(target, last, { value, writable: true, enumerable: true, configurable: true });
  }
  return result;
}

function specialize(key: string, parent: string, value: unknown, base: unknown): Packed | undefined {
  if (objectValue(value)) {
    if (base && (key === "state" || key === "snapshot") && Array.isArray(value["actionLog"])) {
      const changes = delta(base, value);
      if (sameValue(applyDelta(base, changes), value)) return new Packed(Tag.Delta, changes);
    }
    if (["startOfTurnMilitaryUnitIdsByActor", "visitedTransferTargetsByOperative", "itemRespondOptOutsByRole"].includes(key))
      return matrix(value);
    if (key === "units") return packUnits(value);
    if (parent === "publicEliminatedUnitCountsByAffinity" || parent === "publicScheduledReinforcementsDeliveredByAffinity")
      return packAffinity(value);
    if (key === "clock" && parent === "province") {
      const { gameTurn, playerTurnOrdinal, turnSlot, activeRole, ...rest } = value;
      const footer = Uint8Array.of(range(gameTurn as number, 255), range(playerTurnOrdinal as number, 255),
        range(turnSlot as number, 2, 1), ordinal(["insurgent", "hegemony"], String(activeRole)));
      if (typeof activeRole === "string") return new Packed(Tag.Clock, [rest, footer]);
    }
  }
  if (!Array.isArray(value) || !value.length) return;
  if ((key === "loadedPairKeys" || key === "unloadedPairKeysAtBoundary") && strings(value)) return pairMatrix(value);
  if (key === "oncePerGameCreaturesUsed" && strings(value) && value.length <= 64)
    return new Packed(Tag.Creatures, [value, encodeCombatItemBitmask(value.map((_, i) => i))]);
  if (key === "disclosedPossessions" && value.every(objectValue)) return packDisclosure(value);
  if (key === "aliases") return packHandles(value, parent);
  if (key === "activeModifiers") return packModifiers(value);
  if (key === "hegemonyImmutableFacts" || key === "archivedHqFacts") return packFacts(value);
  if (key === "activatedCombatItemIds" && value.length === 2) {
    const view = new DataView(new ArrayBuffer(8));
    value.forEach((v, i) => view.setUint32(i * 4, range(v, 0xffffffff), true));
    return new Packed(Tag.Combat, new Uint8Array(view.buffer));
  }
  if (key === "frozenParticipantBonuses" && value.every(objectValue)) {
    const extra = value.map(({ attackStatDelta, enduranceDelta, groupStatDelta, ...rest }) => rest);
    const rows = value.map((v, ord) => ({ ord, attackStatDelta: v["attackStatDelta"] as number,
      enduranceDelta: v["enduranceDelta"] as number, groupStatDelta: v["groupStatDelta"] as number }));
    return new Packed(Tag.Bonuses, [extra, encodeFrozenParticipantBonuses(rows)]);
  }
}

function digestBytes(hash: string) {
  check(hashPattern.test(hash));
  return Uint8Array.from(hash.match(/../g)!, b => parseInt(b, 16));
}

class CheckpointWriter {
  out: number[] = [];
  readonly symbols = new Map<string, number>();
  readonly shapes = new Map<string, number>();
  readonly dictionary = new Map<string, number>();
  dictionaryBytes = 0;
  base: unknown;
  specializeFields = true;
  variable(n: number) { this.out.push(...encodeLeb128U32(n)); }
  blob(bytes: Uint8Array) {
    this.variable(bytes.length);
    for (const b of bytes) this.out.push(b);
  }
  string(s: string, field = false) {
    const known = this.dictionary.get(s);
    if (known !== undefined) return void this.out.push(Tag.Dictionary, known);
    const ref = this.symbols.get(s);
    if (ref !== undefined) {
      this.out.push(Tag.Reference);
      return this.variable(ref);
    }
    if (hashPattern.test(s)) return void this.out.push(Tag.Digest, ...digestBytes(s));
    const bytes = utf8(s);
    if (field && s.length <= 32 && this.dictionary.size < RESIDUAL_DICT_MAX_ENTRIES &&
      this.dictionaryBytes + 1 + bytes.length <= RESIDUAL_DICT_MAX_BYTES && bytes.length <= 255 && readText(bytes) === s) {
      this.out.push(Tag.Dictionary, this.dictionary.size);
      this.dictionary.set(s, this.dictionary.size);
      this.dictionaryBytes += 1 + bytes.length;
      return;
    }
    this.symbols.set(s, this.symbols.size);
    const unit = /^unit_(insurgent|hegemony)_(0|[1-9][0-9]{0,8})$/.exec(s);
    if (unit) {
      this.out.push(Tag.UnitId);
      return this.variable(Number(unit[2]) * 2 + Number(unit[1] === "hegemony"));
    }
    // Long hexadecimal identifiers can be represented as a prefix and nibbles.
    const tail = /[0-9a-f]{16,128}$/.exec(s)?.[0];
    if (tail && readText(bytes) === s) {
      const digits = tail.slice(tail.length % 2);
      this.out.push(Tag.HexId);
      this.blob(utf8(s.slice(0, -digits.length)));
      return this.blob(Uint8Array.from(digits.match(/../g)!, pair => parseInt(pair, 16)));
    }
    if (/[\ud800-\udfff]/u.test(s)) {
      this.out.push(Tag.Utf16);
      this.variable(s.length);
      for (let i = 0; i < s.length; i++) this.out.push(...word(s.charCodeAt(i)));
      return;
    }
    this.out.push(Tag.String);
    this.blob(bytes);
  }
  write(value: unknown, key = "", parent = ""): void {
    if (value == null) return void this.out.push(Tag.Null);
    if (typeof value === "boolean") return void this.out.push(value ? Tag.True : Tag.False);
    if (typeof value === "string") return this.string(value);
    if (typeof value === "number") {
      if (Number.isInteger(value) && value >= 0 && value < 224) return void this.out.push(Tag.Small + value);
      if (Number.isSafeInteger(value)) return void this.out.push(Tag.Integer, ...encodeZigZagSafeInt(value));
      const view = new DataView(new ArrayBuffer(8));
      view.setFloat64(0, value);
      return void this.out.push(Tag.Float, ...new Uint8Array(view.buffer));
    }
    if (value instanceof Uint8Array) {
      this.out.push(Tag.Bytes);
      return this.blob(value);
    }
    let packed;
    // Extensible JSON may use a reserved field name with a different shape.
    // Only specialize records that match the lossless positional representation.
    try { if (this.specializeFields) packed = specialize(key, parent, value, this.base); }
    catch (error) { if (!(error instanceof TypeError || error instanceof RangeError)) throw error; }
    if (packed) {
      this.out.push(packed.tag);
      return this.write(packed.value);
    }
    if (Array.isArray(value)) {
      this.out.push(Tag.List);
      this.variable(value.length);
      for (const item of value) this.write(item);
      return;
    }
    record(value);
    const keys = Object.keys(value).filter(k => value[k] !== undefined);
    const shape = JSON.stringify(keys), ref = this.shapes.get(shape);
    if (ref === undefined) {
      this.shapes.set(shape, this.shapes.size);
      this.out.push(Tag.Object);
      this.variable(keys.length);
      for (const k of keys) this.string(k, true);
    } else {
      this.out.push(Tag.Shape);
      this.variable(ref);
    }
    for (const k of keys) this.write(value[k], k, key);
  }
  section(value: unknown, specializeFields = true) {
    this.specializeFields = specializeFields;
    this.out = [];
    this.write(value);
    return Uint8Array.from(this.out);
  }
}

class CheckpointReader extends Reader {
  readonly symbols: string[] = [];
  readonly shapes: string[][] = [];
  readonly dictionary: string[] = [];
  base: unknown;
  take(length: number) {
    range(length, this.bytes.length - this.pos);
    const start = this.pos;
    this.pos += length;
    return this.bytes.subarray(start, this.pos);
  }
  read(depth = 0): unknown {
    range(depth, 128);
    const tag = this.byte();
    if (tag >= Tag.Small) return tag - Tag.Small;
    const next = () => this.read(depth + 1);
    switch (tag) {
      case Tag.Null: return null;
      case Tag.False: return false;
      case Tag.True: return true;
      case Tag.Integer: return this.variable(true);
      case Tag.Float: return new DataView(this.take(8).slice().buffer).getFloat64(0);
      case Tag.UnitId:
      case Tag.Utf16:
      case Tag.HexId:
      case Tag.String: {
        let s = "";
        if (tag === Tag.UnitId) {
          const n = this.variable();
          s = (n & 1 ? "unit_hegemony_" : "unit_insurgent_") + (n >>> 1);
        } else if (tag === Tag.Utf16) {
          const count = this.variable();
          for (let i = 0; i < count; i++) s += String.fromCharCode(this.word());
        } else {
          s = readText(this.take(this.variable()));
          if (tag === Tag.HexId) s += hex(this.take(this.variable()));
        }
        this.symbols.push(s);
        return s;
      }
      case Tag.Reference: return entry(this.symbols, this.variable());
      case Tag.Dictionary: return entry(this.dictionary, this.byte());
      case Tag.Digest: return hex(this.take(32));
      case Tag.Bytes: return this.take(this.variable());
      case Tag.List: return Array.from({ length: range(this.variable(), this.bytes.length - this.pos) }, next);
      case Tag.Object:
      case Tag.Shape: {
        let keys;
        if (tag === Tag.Object) {
          keys = Array.from({ length: range(this.variable(), this.bytes.length - this.pos) }, next);
          check(strings(keys) && new Set(keys).size === keys.length);
          this.shapes.push(keys);
        } else keys = entry(this.shapes, this.variable());
        return Object.fromEntries(keys.map(k => [k, next()]));
      }
      case Tag.Matrix:
      case Tag.Pairs: return expandMatrix(next() as Parameters<typeof expandMatrix>[0], tag === Tag.Pairs);
      case Tag.Modifiers: return expandModifiers(next() as ModifierBlock);
      case Tag.Handles: return expandHandles(next() as [string[], Uint8Array]);
      case Tag.Units: return expandUnits(next() as UnitBlock);
      case Tag.Facts: return expandFacts(next() as FactBlock);
      case Tag.Delta: return applyDelta(this.base, next() as Patch[]);
      case Tag.Combat: {
        const bytes = next() as Uint8Array;
        const view = new DataView(bytes.buffer, bytes.byteOffset, 8);
        return [view.getUint32(0, true), view.getUint32(4, true)];
      }
      case Tag.Clock: {
        const [rest, footer] = next() as [Fields, Uint8Array];
        check(footer.length === 4);
        return { ...rest, gameTurn: footer[0], playerTurnOrdinal: footer[1], turnSlot: footer[2],
          activeRole: entry(["insurgent", "hegemony"], footer[3]!) };
      }
      case Tag.Creatures: {
        const [ids, mask] = next() as [string[], Uint8Array];
        return decodeCombatItemBitmask(mask).map(ord => entry(ids, ord));
      }
      case Tag.Affinity: return expandAffinity(next() as [string[], Uint8Array]);
      case Tag.Disclosure: return expandDisclosure(next() as DisclosureBlock);
      case Tag.Bonuses: {
        const [extra, bytes] = next() as [Fields[], Uint8Array];
        return decodeFrozenParticipantBonuses(bytes).map(({ ord, ...row }) => ({ ...extra[ord], ...row }));
      }
      default: throw new RangeError("Unknown checkpoint tag");
    }
  }
}

function bindingSpan(text: string) {
  const { binding } = inspectRawEnvelopeBindingSpan('{"envelopeBinding":' + text + '}');
  check(canonicalStringify(binding) === text);
  return binding;
}
export function encodeProvinceCheckpointBinary(cp: BinaryCheckpoint): Uint8Array {
  const binding = canonicalStringify(cp.envelopeBinding);
  bindingSpan(binding);
  const span = utf8(binding);
  const w = new CheckpointWriter();
  const state = w.section(cp.checkpointBaseState);
  w.base = cp.checkpointBaseState;
  const continuation = w.section([cp.checkpointBaseContinuation, cp.eventPrefixDigest]);
  w.base = undefined;
  const sections = [state, continuation, w.section(cp.recentActionSuffix, false),
    w.section(cp.seatStreamBasesByRole), w.section(cp.agentContinuation, false)];
  const header = [...utf8("SC3B"), ...word(span.length), ...span];
  for (const hash of [cp.checkpointBaseHash, cp.checkpointEnvelopeHash, cp.terminalUndoStateHash,
    cp.terminalAuthoritativeStateHash]) header.push(...digestBytes(hash));
  header.push(...word(w.dictionary.size));
  for (const key of w.dictionary.keys()) {
    const b = utf8(key);
    header.push(b.length, ...b);
  }
  for (const section of sections) header.push(...encodeLeb128U32(section.length));
  return concat(Uint8Array.from(header), ...sections);
}
function checkpointHeader(raw: Uint8Array) {
  range(raw.length, PROVINCE_CHECKPOINT_RAW_MAX_BYTES);
  const r = new CheckpointReader(raw);
  check(readText(r.take(4)) === "SC3B");
  const envelopeBinding = bindingSpan(readText(r.take(r.word())));
  const checkpointBaseHash = hex(r.take(32)), checkpointEnvelopeHash = hex(r.take(32));
  const terminalUndoStateHash = hex(r.take(32)), terminalAuthoritativeStateHash = hex(r.take(32));
  const count = range(r.word(), RESIDUAL_DICT_MAX_ENTRIES);
  let size = 0;
  for (let i = 0; i < count; i++) {
    const length = r.byte();
    size += 1 + length;
    range(size, RESIDUAL_DICT_MAX_BYTES);
    r.dictionary.push(readText(r.take(length)));
  }
  const state = r.variable(), continuation = r.variable(), suffix = r.variable(), seats = r.variable(), agent = r.variable();
  const framing = r.pos, total = raw.length;
  check(framing + state + continuation + suffix + seats + agent === total, "section lengths");
  return { r, fields: { envelopeBinding, checkpointBaseHash, checkpointEnvelopeHash, terminalUndoStateHash,
    terminalAuthoritativeStateHash }, sizes: { framing, state, continuation, suffix, seats, agent, total } };
}

export function measureProvinceCheckpointRawBytes(input: BinaryCheckpoint | Uint8Array) {
  return checkpointHeader(input instanceof Uint8Array ? input : encodeProvinceCheckpointBinary(input)).sizes;
}

export function decodeProvinceCheckpointBinary(raw: Uint8Array): BinaryCheckpoint {
  const { r, fields, sizes } = checkpointHeader(raw);
  function section(size: number) {
    const end = r.pos + size, value = r.read();
    check(r.pos === end, "section boundary");
    return value;
  }
  const checkpointBaseState = section(sizes.state);
  r.base = checkpointBaseState;
  const continuation = section(sizes.continuation);
  check(Array.isArray(continuation) && continuation.length === 2);
  r.base = undefined;
  const cp = { ...fields, checkpointBaseState, checkpointBaseContinuation: continuation[0],
    eventPrefixDigest: continuation[1], recentActionSuffix: section(sizes.suffix),
    seatStreamBasesByRole: section(sizes.seats), agentContinuation: section(sizes.agent) } as BinaryCheckpoint;
  r.end();
  return cp;
}

const affinityKinds = ["urban", "wild", "liquid", "subterranean", "fire", "air"];
function packAffinity(value: Fields) {
  const rows = Object.values(value).map((counts, tplOrd) => {
    record(counts);
    const keys = affinityKinds.filter(k => Object.hasOwn(counts, k));
    check(keys.length === Object.keys(counts).length);
    return { tplOrd, mask: maskOf(affinityKinds, keys), counts: keys.map(k => counts[k] as number) };
  });
  return new Packed(Tag.Affinity, [Object.keys(value), encodeAffinityCompanionMap(rows)]);
}
function expandAffinity([ids, bytes]: [string[], Uint8Array]) {
  return Object.fromEntries(decodeAffinityCompanionMap(bytes).map(({ tplOrd, mask, counts }) =>
    [entry(ids, tplOrd), Object.fromEntries(affinityKinds.filter((_, i) => mask & (1 << i)).map((k, i) => [k, counts[i]]))]));
}

type DisclosureBlock = [string[], (string | null)[], Uint8Array];
const dispositions = ["held", "removed", "confiscated"];
const captors = [undefined, "insurgent", "hegemony"];
function packDisclosure(rows: Fields[]) {
  const items = [...new Set(rows.map(row => row["possessionId"] as string))];
  const owners = [...new Set(rows.map(row => row["lastKnownOwnerOrCaptorId"] as string | null))];
  const bytes = Uint8Array.from(rows.flatMap(row => [
    range(items.indexOf(row["possessionId"] as string), 63),
    ordinal(dispositions, row["disposition"] as string) | (row["inoperative"] ? 4 : 0) |
      (ordinal(captors, row["captorRole"] as string) << 3),
    range(owners.indexOf(row["lastKnownOwnerOrCaptorId"] as string | null), 255),
  ]));
  const data: DisclosureBlock = [items, owners, bytes];
  if (canonicalStringify(expandDisclosure(data)) === canonicalStringify(rows)) return new Packed(Tag.Disclosure, data);
}
function expandDisclosure([items, owners, bytes]: DisclosureBlock) {
  const r = new Reader(bytes), rows = [];
  while (r.pos < bytes.length) {
    const possessionId = entry(items, r.byte()), flags = r.byte(), captorRole = entry(captors, flags >> 3);
    rows.push({ possessionId, disposition: entry(dispositions, flags & 3), inoperative: !!(flags & 4),
      lastKnownOwnerOrCaptorId: entry(owners, r.byte()), ...(captorRole && { captorRole }) });
  }
  return rows;
}

// The host keeps the immutable base once. Expand the continuation and the
// viewer-local alias tables only while constructing a save envelope.
interface RetainedCheckpoint {
  readonly checkpointBaseState: { readonly revision: number };
  readonly checkpointBaseContinuation: Readonly<Fields>;
  readonly seatStreamBasesByRole: Readonly<Record<"insurgent" | "hegemony", unknown>>;
  readonly eventPrefixDigest: EventPrefixDigest;
}
export function retainProvinceCheckpoint<S extends RetainedCheckpoint["checkpointBaseState"]>(
  input: RetainedCheckpoint & { readonly checkpointBaseState: S },
) {
  const { checkpointBaseState, eventPrefixDigest } = input;
  const writer = new CheckpointWriter();
  writer.base = checkpointBaseState;
  const bytes = writer.section([input.checkpointBaseContinuation, input.seatStreamBasesByRole]);
  const dictionary = [...writer.dictionary.keys()];
  return {
    revision: checkpointBaseState.revision,
    expand() {
      const reader = new CheckpointReader(bytes);
      reader.dictionary.push(...dictionary);
      reader.base = checkpointBaseState;
      const [checkpointBaseContinuation, seatStreamBasesByRole] = reader.read() as [
        RetainedCheckpoint["checkpointBaseContinuation"], RetainedCheckpoint["seatStreamBasesByRole"]];
      reader.end();
      return { checkpointBaseState, eventPrefixDigest, checkpointBaseContinuation, seatStreamBasesByRole };
    },
  };
}
