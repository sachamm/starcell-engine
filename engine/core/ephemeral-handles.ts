/**
 * Viewer-local EphemeralHandleTable, all 10 runtime alias kinds, substitute pre-minting,
 * concealed cargo carrier lifecycle, two-phase action alias resolution, and compact
 * LEB128 persistence snapshots (`<= 11,264 B/seat`).
 *
 * Strictly pure ES2023 browser-safe module: zero Node.js, DOM, rules, or host imports.
 */

import type { Role } from "./ids.js";

// ---------------------------------------------------------------------------
// Constants & Limits
// ---------------------------------------------------------------------------

/** Maximum viewer-local alias ordinal (8 decimal digits; fits in <= 4 B LEB128). */
export const MAX_ALIAS_ORDINAL = 99_999_999;

/** Maximum authoritative raw sequence / observation sequence (fits in <= 5 B LEB128). */
export const MAX_RAW_SEQ = 999_999_999;

/** Per-seat worst-case persistence byte budget (11 KiB/seat). */
export const MAX_HANDLE_TABLE_BYTES_PER_SEAT = 11_264;

/** Maximum length of a substitute alias `vh_sub_<templateId>_<k>`. */
export const MAX_SUBSTITUTE_ALIAS_LENGTH = 64;

/** Maximum length of a substitute templateId (`vh_sub_` [7] + 48 + `_` [1] + 8 digits = 64). */
export const MAX_SUBSTITUTE_TEMPLATE_ID_LENGTH = 48;

/** Maximum planet catalog ordinal for Province (0..47). */
export const MAX_PLANET_CATALOG_ORDINAL = 47;

/** Maximum surface environ catalog ordinal for Province (0..95). */
export const MAX_SURFACE_ENVIRON_ORDINAL = 95;

/** Maximum active drift / stack / carrier ordinal (0..249). */
export const MAX_ACTIVE_UNIT_ORDINAL = 249;

/** Binary snapshot format version tag. */
const SNAPSHOT_BINARY_VERSION = 1;

// ---------------------------------------------------------------------------
// 10 Viewer-Local Alias Kinds
// ---------------------------------------------------------------------------

export const ALIAS_KINDS = [
  "unit",
  "group",
  "reinf",
  "substitute",
  "drift",
  "batch",
  "domino",
  "scope",
  "concealedStack",
  "concealedCargoCarrier",
] as const;

export type AliasKind = (typeof ALIAS_KINDS)[number];

export const CONCEALED_STACK_LOCATION_KINDS = [
  "surface_environ",
  "orbit_unintercepted",
  "orbit_interception",
  "drift_entry",
  "transit",
] as const;

export type ConcealedStackLocationKind = (typeof CONCEALED_STACK_LOCATION_KINDS)[number];

export const CONCEALED_STACK_LOCATION_KIND_CODE: Readonly<Record<ConcealedStackLocationKind, number>> = {
  surface_environ: 0,
  orbit_unintercepted: 1,
  orbit_interception: 2,
  drift_entry: 3,
  transit: 4,
};

export const CONCEALED_STACK_LOCATION_MAX_ORDINAL: Readonly<Record<ConcealedStackLocationKind, number>> = {
  surface_environ: MAX_SURFACE_ENVIRON_ORDINAL, // 0..95
  orbit_unintercepted: MAX_PLANET_CATALOG_ORDINAL, // 0..47
  orbit_interception: MAX_PLANET_CATALOG_ORDINAL, // 0..47
  drift_entry: MAX_ACTIVE_UNIT_ORDINAL, // 0..249
  transit: 0, // 0 only
};

export interface ConcealedStackLocationKey {
  readonly locationKind: ConcealedStackLocationKind;
  readonly locationOrdinal: number;
}

export interface CargoCarrierRawKey {
  readonly stackOrdinal: number;
  readonly carrierOrdinal: number;
}

export interface SubstitutePreMintEntry {
  readonly rawId: string;
  readonly templateId: string;
  readonly creationOrdinal: number;
}

export interface AliasEntryMeta {
  readonly templateId?: string;
  readonly firstObservedSeq?: number;
  readonly locationKind?: ConcealedStackLocationKind;
  readonly locationOrdinal?: number;
  readonly stackOrdinal?: number;
  readonly carrierOrdinal?: number;
}

export interface ResolvedAliasEntry {
  readonly kind: AliasKind;
  readonly rawKey: string;
  readonly alias: string;
  readonly aliasOrdinal: number;
  readonly templateId?: string;
  readonly firstObservedSeq?: number;
  readonly locationKind?: ConcealedStackLocationKind;
  readonly locationOrdinal?: number;
  readonly stackOrdinal?: number;
  readonly carrierOrdinal?: number;
}

// ---------------------------------------------------------------------------
// Stationary Intercept Canonical Scope Raw Key (0..191)
// ---------------------------------------------------------------------------

/**
 * Encodes the canonical raw key for `space.interceptStationary` scopes:
 * `planetCatalogOrdinal * 4 + roleBit * 2 + orbitalStackKindOrdinal` in `0..191`.
 */
export function encodeStationaryInterceptScopeRawKey(
  planetCatalogOrdinal: number,
  roleBit: 0 | 1,
  orbitalStackKindOrdinal: 0 | 1,
): number {
  if (
    !Number.isInteger(planetCatalogOrdinal) ||
    planetCatalogOrdinal < 0 ||
    planetCatalogOrdinal > MAX_PLANET_CATALOG_ORDINAL
  ) {
    throw new RangeError(
      `planetCatalogOrdinal must be an integer in 0..${MAX_PLANET_CATALOG_ORDINAL}, got ${String(planetCatalogOrdinal)}.`,
    );
  }
  if (roleBit !== 0 && roleBit !== 1) {
    throw new RangeError(`roleBit must be 0 or 1, got ${String(roleBit)}.`);
  }
  if (orbitalStackKindOrdinal !== 0 && orbitalStackKindOrdinal !== 1) {
    throw new RangeError(
      `orbitalStackKindOrdinal must be 0 or 1, got ${String(orbitalStackKindOrdinal)}.`,
    );
  }
  return planetCatalogOrdinal * 4 + roleBit * 2 + orbitalStackKindOrdinal;
}

export function decodeStationaryInterceptScopeRawKey(rawKey: number): {
  readonly planetCatalogOrdinal: number;
  readonly roleBit: 0 | 1;
  readonly orbitalStackKindOrdinal: 0 | 1;
} {
  if (!Number.isInteger(rawKey) || rawKey < 0 || rawKey > 191) {
    throw new RangeError(`Stationary intercept scope rawKey must be in 0..191, got ${String(rawKey)}.`);
  }
  const orbitalStackKindOrdinal = (rawKey & 1) as 0 | 1;
  const roleBit = ((rawKey >> 1) & 1) as 0 | 1;
  const planetCatalogOrdinal = rawKey >> 2;
  return { planetCatalogOrdinal, roleBit, orbitalStackKindOrdinal };
}

export function formatStationaryInterceptScopeRawId(
  planetCatalogOrdinal: number,
  roleBit: 0 | 1,
  orbitalStackKindOrdinal: 0 | 1,
): string {
  const key = encodeStationaryInterceptScopeRawKey(
    planetCatalogOrdinal,
    roleBit,
    orbitalStackKindOrdinal,
  );
  return `stationary_intercept_${key}`;
}

// ---------------------------------------------------------------------------
// Concealed Stack & Cargo Carrier Key Helpers
// ---------------------------------------------------------------------------

export function validateConcealedStackLocation(
  locationKind: ConcealedStackLocationKind,
  locationOrdinal: number,
): void {
  const maxOrd = CONCEALED_STACK_LOCATION_MAX_ORDINAL[locationKind];
  if (maxOrd === undefined) {
    throw new RangeError(`Unknown concealed stack locationKind: ${String(locationKind)}.`);
  }
  if (!Number.isInteger(locationOrdinal) || locationOrdinal < 0 || locationOrdinal > maxOrd) {
    throw new RangeError(
      `Invalid locationOrdinal ${String(locationOrdinal)} for ${locationKind} (expected 0..${maxOrd}).`,
    );
  }
}

export function formatConcealedStackRawKey(loc: ConcealedStackLocationKey): string {
  validateConcealedStackLocation(loc.locationKind, loc.locationOrdinal);
  return `${loc.locationKind}:${loc.locationOrdinal}`;
}

export function parseConcealedStackRawKey(rawKey: string): ConcealedStackLocationKey | null {
  const idx = rawKey.indexOf(":");
  if (idx <= 0 || idx === rawKey.length - 1) {
    return null;
  }
  const kindStr = rawKey.slice(0, idx);
  const ordStr = rawKey.slice(idx + 1);
  if (!/^(?:0|[1-9][0-9]*)$/.test(ordStr)) {
    return null;
  }
  if (
    kindStr !== "surface_environ" &&
    kindStr !== "orbit_unintercepted" &&
    kindStr !== "orbit_interception" &&
    kindStr !== "drift_entry" &&
    kindStr !== "transit"
  ) {
    return null;
  }
  const locationOrdinal = Number(ordStr);
  const maxOrd = CONCEALED_STACK_LOCATION_MAX_ORDINAL[kindStr];
  if (!Number.isInteger(locationOrdinal) || locationOrdinal < 0 || locationOrdinal > maxOrd) {
    return null;
  }
  return { locationKind: kindStr, locationOrdinal };
}

export function formatCargoCarrierRawKey(stackOrdinal: number, carrierOrdinal: number): string {
  if (!Number.isInteger(stackOrdinal) || stackOrdinal < 0 || stackOrdinal > MAX_ACTIVE_UNIT_ORDINAL) {
    throw new RangeError(
      `stackOrdinal must be in 0..${MAX_ACTIVE_UNIT_ORDINAL}, got ${String(stackOrdinal)}.`,
    );
  }
  if (
    !Number.isInteger(carrierOrdinal) ||
    carrierOrdinal < 0 ||
    carrierOrdinal > MAX_ACTIVE_UNIT_ORDINAL
  ) {
    throw new RangeError(
      `carrierOrdinal must be in 0..${MAX_ACTIVE_UNIT_ORDINAL}, got ${String(carrierOrdinal)}.`,
    );
  }
  return `${stackOrdinal}:${carrierOrdinal}`;
}

export function parseCargoCarrierRawKey(rawKey: string): CargoCarrierRawKey | null {
  const m = /^(0|[1-9][0-9]*):(0|[1-9][0-9]*)$/.exec(rawKey);
  if (m === null) {
    return null;
  }
  const stackOrdinal = Number(m[1]);
  const carrierOrdinal = Number(m[2]);
  if (
    !Number.isInteger(stackOrdinal) ||
    stackOrdinal < 0 ||
    stackOrdinal > MAX_ACTIVE_UNIT_ORDINAL ||
    !Number.isInteger(carrierOrdinal) ||
    carrierOrdinal < 0 ||
    carrierOrdinal > MAX_ACTIVE_UNIT_ORDINAL
  ) {
    return null;
  }
  return { stackOrdinal, carrierOrdinal };
}

// ---------------------------------------------------------------------------
// Raw Generated ID & Alias Format Parsing
// ---------------------------------------------------------------------------

/**
 * Matches ANY authoritative raw generated ID that must never be accepted on public
 * Province action submission (all public and private runtime generated prefixes).
 */
export const RAW_GENERATED_ID_RE =
  /^(?:unit(?:_(?:insurgent|hegemony))?|u_subvert|grp(?:_(?:insurgent|hegemony))?|mg|reinf|sub_[a-zA-Z0-9_-]+|drift|batch|domino|prv_(?:insurgent|hegemony)_(?:hq|mod|reveal|reinf)|prv_frame_(?:insurgent|hegemony)|battle|crossing|entering_stack|target_stack|transit|search|combat|stationary_intercept|opcombat|mil_combat|mod|reveal_(?:target|subvert)|grant|evt(?:_(?:undo|rewind))?|frame|prompt(?:_undo)?|prm_[a-zA-Z0-9_]+)_(0|[1-9][0-9]*)$/;

export function isRawGeneratedId(value: string): boolean {
  return RAW_GENERATED_ID_RE.test(value);
}

const VALID_ALIAS_PATTERNS: Readonly<Record<AliasKind, RegExp>> = {
  unit: /^vh_u_([1-9][0-9]{0,7})$/,
  group: /^vh_g_([1-9][0-9]{0,7})$/,
  reinf: /^vh_r_([1-9][0-9]{0,7})$/,
  substitute: /^vh_sub_([a-zA-Z0-9_-]{1,48})_([1-9][0-9]{0,7})$/,
  drift: /^vh_d_([1-9][0-9]{0,7})$/,
  batch: /^vh_b_([1-9][0-9]{0,7})$/,
  domino: /^vh_dm_([1-9][0-9]{0,7})$/,
  scope: /^vh_t_([1-9][0-9]{0,7})$/,
  concealedStack: /^vh_s_([1-9][0-9]{0,7})$/,
  concealedCargoCarrier: /^vh_c_([1-9][0-9]{0,7})$/,
};

export interface ParsedAliasToken {
  readonly kind: AliasKind;
  readonly aliasOrdinal: number;
  readonly templateId?: string;
}

/**
 * Parses and validates the syntactic format of a viewer-local alias token.
 * Returns `null` if the string is not a syntactically valid alias for any of the 10 kinds.
 */
export function parseAliasToken(alias: string): ParsedAliasToken | null {
  if (!alias.startsWith("vh_")) {
    return null;
  }
  for (const kind of ALIAS_KINDS) {
    const m = VALID_ALIAS_PATTERNS[kind].exec(alias);
    if (m === null) {
      continue;
    }
    if (kind === "substitute") {
      if (alias.length > MAX_SUBSTITUTE_ALIAS_LENGTH) {
        return null;
      }
      const templateId = m[1]!;
      const ord = Number(m[2]);
      if (!Number.isInteger(ord) || ord < 1 || ord > MAX_ALIAS_ORDINAL) {
        return null;
      }
      return { kind, aliasOrdinal: ord, templateId };
    }
    const ord = Number(m[1]);
    if (!Number.isInteger(ord) || ord < 1 || ord > MAX_ALIAS_ORDINAL) {
      return null;
    }
    return { kind, aliasOrdinal: ord };
  }
  return null;
}

function formatAliasForKind(kind: AliasKind, ordinal: number, templateId?: string): string {
  switch (kind) {
    case "unit":
      return `vh_u_${ordinal}`;
    case "group":
      return `vh_g_${ordinal}`;
    case "reinf":
      return `vh_r_${ordinal}`;
    case "substitute": {
      if (templateId === undefined || templateId.length === 0) {
        throw new RangeError("Substitute alias requires a non-empty templateId.");
      }
      if (templateId.length > MAX_SUBSTITUTE_TEMPLATE_ID_LENGTH) {
        throw new RangeError(
          `Substitute templateId "${templateId}" exceeds ${MAX_SUBSTITUTE_TEMPLATE_ID_LENGTH} characters.`,
        );
      }
      if (!/^[a-zA-Z0-9_-]+$/.test(templateId)) {
        throw new RangeError(`Substitute templateId "${templateId}" contains invalid characters.`);
      }
      const alias = `vh_sub_${templateId}_${ordinal}`;
      if (alias.length > MAX_SUBSTITUTE_ALIAS_LENGTH) {
        throw new RangeError(
          `Substitute alias "${alias}" exceeds ${MAX_SUBSTITUTE_ALIAS_LENGTH} characters.`,
        );
      }
      return alias;
    }
    case "drift":
      return `vh_d_${ordinal}`;
    case "batch":
      return `vh_b_${ordinal}`;
    case "domino":
      return `vh_dm_${ordinal}`;
    case "scope":
      return `vh_t_${ordinal}`;
    case "concealedStack":
      return `vh_s_${ordinal}`;
    case "concealedCargoCarrier":
      return `vh_c_${ordinal}`;
  }
}

function parseSubstituteRawId(rawId: string): { readonly templateId: string; readonly rawSeq: number } | null {
  const m = /^sub_([a-zA-Z0-9_-]{1,48})_(0|[1-9][0-9]*)$/.exec(rawId);
  if (m === null) {
    return null;
  }
  const seq = Number(m[2]);
  if (!Number.isInteger(seq) || seq < 0 || seq > MAX_RAW_SEQ) {
    return null;
  }
  return { templateId: m[1]!, rawSeq: seq };
}

// ---------------------------------------------------------------------------
// Prefix Tables for Compact Persistence
// ---------------------------------------------------------------------------

interface PrefixSpec {
  readonly code: number;
  readonly prefix: string;
  readonly kind: AliasKind;
  readonly maxSeq?: number;
}

const ENTITY_PREFIX_SPECS: readonly PrefixSpec[] = [
  { code: 0, prefix: "unit_", kind: "unit" },
  { code: 1, prefix: "unit_insurgent_", kind: "unit" },
  { code: 2, prefix: "unit_hegemony_", kind: "unit" },
  { code: 3, prefix: "u_subvert_", kind: "unit" },
  { code: 4, prefix: "grp_insurgent_", kind: "group" },
  { code: 5, prefix: "grp_hegemony_", kind: "group" },
  { code: 6, prefix: "mg_", kind: "group" },
  { code: 7, prefix: "reinf_", kind: "reinf" },
  { code: 8, prefix: "prv_insurgent_reinf_", kind: "reinf" },
  { code: 9, prefix: "prv_hegemony_reinf_", kind: "reinf" },
  { code: 10, prefix: "grp_", kind: "group" },
];

const TYPED_SCOPE_PREFIX_SPECS: readonly PrefixSpec[] = [
  { code: 0, prefix: "batch_", kind: "batch" },
  { code: 1, prefix: "domino_", kind: "domino" },
  { code: 2, prefix: "battle_", kind: "scope" },
  { code: 3, prefix: "crossing_", kind: "scope" },
  { code: 4, prefix: "entering_stack_", kind: "scope" },
  { code: 5, prefix: "target_stack_", kind: "scope" },
  { code: 6, prefix: "transit_", kind: "scope" },
  { code: 7, prefix: "search_", kind: "scope" },
  { code: 8, prefix: "combat_", kind: "scope" },
  { code: 9, prefix: "stationary_intercept_", kind: "scope", maxSeq: 191 },
  { code: 10, prefix: "prv_frame_insurgent_", kind: "scope" },
  { code: 11, prefix: "prv_frame_hegemony_", kind: "scope" },
  { code: 12, prefix: "prv_insurgent_hq_", kind: "scope" },
  { code: 13, prefix: "prv_hegemony_hq_", kind: "scope" },
  { code: 14, prefix: "prv_insurgent_mod_", kind: "scope" },
  { code: 15, prefix: "prv_hegemony_mod_", kind: "scope" },
  { code: 16, prefix: "prv_insurgent_reveal_", kind: "scope" },
  { code: 17, prefix: "prv_hegemony_reveal_", kind: "scope" },
  { code: 18, prefix: "frame_", kind: "scope" },
  { code: 19, prefix: "opcombat_", kind: "scope" },
  { code: 20, prefix: "mil_combat_", kind: "scope" },
];

function matchPrefixSpec(
  rawKey: string,
  expectedKind: AliasKind,
  specs: readonly PrefixSpec[],
): { readonly code: number; readonly rawSeq: number } | null {
  // Prefer longest matching prefix first (e.g. `unit_insurgent_` before `unit_`).
  let best: PrefixSpec | null = null;
  let bestSeq = -1;
  for (const spec of specs) {
    if (spec.kind !== expectedKind) {
      continue;
    }
    if (!rawKey.startsWith(spec.prefix)) {
      continue;
    }
    const suffix = rawKey.slice(spec.prefix.length);
    if (!/^(?:0|[1-9][0-9]*)$/.test(suffix)) {
      continue;
    }
    const seq = Number(suffix);
    const maxSeq = spec.maxSeq ?? MAX_RAW_SEQ;
    if (!Number.isInteger(seq) || seq < 0 || seq > maxSeq) {
      continue;
    }
    if (best === null || spec.prefix.length > best.prefix.length) {
      best = spec;
      bestSeq = seq;
    }
  }
  if (best === null) {
    return null;
  }
  return { code: best.code, rawSeq: bestSeq };
}

function findPrefixSpecByCode(code: number, specs: readonly PrefixSpec[]): PrefixSpec | null {
  for (const spec of specs) {
    if (spec.code === code) {
      return spec;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Minimal Local Strict Canonical LEB128 Helpers (Unsigned 32-bit)
// ---------------------------------------------------------------------------

/**
 * Returns the canonical minimal-length LEB128 byte length of an unsigned 32-bit integer.
 */
export function leb128U32ByteLength(value: number): number {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff_ffff) {
    throw new RangeError(`LEB128 u32 value out of range: ${String(value)}.`);
  }
  if (value < 0x80) return 1;
  if (value < 0x4000) return 2;
  if (value < 0x20_0000) return 3;
  if (value < 0x1000_0000) return 4;
  return 5;
}

/**
 * Appends the canonical minimal-length LEB128 encoding of an unsigned 32-bit integer.
 */
export function encodeLeb128U32(value: number, out: number[]): void {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff_ffff) {
    throw new RangeError(`LEB128 u32 value out of range: ${String(value)}.`);
  }
  let v = value >>> 0;
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v = v >>> 7;
  }
  out.push(v);
}

/**
 * Decodes a strict canonical minimal-length unsigned 32-bit LEB128 integer at `offset`.
 * Rejects truncated streams, non-canonical overlong encodings (e.g. `0x81 0x00`),
 * and 32-bit overflows (5th byte >= `0x10`).
 */
export function decodeLeb128U32At(
  bytes: Uint8Array,
  offset: number,
): { readonly value: number; readonly nextOffset: number } {
  let result = 0;
  let shift = 0;
  let pos = offset;

  for (let i = 0; i < 5; i += 1) {
    if (pos >= bytes.length) {
      throw new RangeError(`Truncated LEB128 u32 at offset ${offset}.`);
    }
    const byte = bytes[pos]!;
    pos += 1;

    if (i === 4 && (byte & 0xf0) !== 0) {
      throw new RangeError(`LEB128 u32 overflow at offset ${offset}.`);
    }
    const isFinal = (byte & 0x80) === 0;
    if (isFinal && i > 0 && byte === 0) {
      throw new RangeError(`Non-canonical overlong LEB128 u32 at offset ${offset}.`);
    }

    result += (byte & 0x7f) * 2 ** shift;
    if (isFinal) {
      return { value: result, nextOffset: pos };
    }
    shift += 7;
  }

  throw new RangeError(`LEB128 u32 exceeded 5 bytes at offset ${offset}.`);
}

// ---------------------------------------------------------------------------
// EphemeralHandleTable
// ---------------------------------------------------------------------------

/**
 * Per-viewer bidirectional runtime entity & scope alias table.
 *
 * Guarantees:
 * - Strict monotonic per-viewer ordinal allocation on first visibility.
 * - Independent of raw authoritative allocator gaps across paired worlds.
 * - Substitute pre-minting sorted by ascending `creationOrdinal`.
 * - Concealed stack & cargo carrier rotation on reconcealment / cargo emptiness.
 * - Pruning of inactive/eliminated entries without ever reusing retired ordinals.
 */
export class EphemeralHandleTable {
  readonly viewerRole: Role;
  readonly #nextOrdinalByKind: Record<AliasKind, number>;
  readonly #rawToEntryByKind: Record<AliasKind, Map<string, ResolvedAliasEntry>>;
  readonly #aliasToEntry = new Map<string, ResolvedAliasEntry>();

  constructor(viewerRole: Role) {
    if (viewerRole !== "insurgent" && viewerRole !== "hegemony") {
      throw new RangeError(`Invalid viewerRole: ${String(viewerRole)}.`);
    }
    this.viewerRole = viewerRole;
    this.#nextOrdinalByKind = {
      unit: 1,
      group: 1,
      reinf: 1,
      substitute: 1,
      drift: 1,
      batch: 1,
      domino: 1,
      scope: 1,
      concealedStack: 1,
      concealedCargoCarrier: 1,
    };
    this.#rawToEntryByKind = {
      unit: new Map(),
      group: new Map(),
      reinf: new Map(),
      substitute: new Map(),
      drift: new Map(),
      batch: new Map(),
      domino: new Map(),
      scope: new Map(),
      concealedStack: new Map(),
      concealedCargoCarrier: new Map(),
    };
  }

  getNextAliasOrdinal(kind: AliasKind): number {
    return this.#nextOrdinalByKind[kind];
  }

  /**
   * Read-only lookup of an existing active alias without allocating.
   */
  getAlias(kind: AliasKind, rawKey: string): string | null {
    return this.#rawToEntryByKind[kind].get(rawKey)?.alias ?? null;
  }

  /**
   * Returns true iff `alias` is currently active in this viewer's table.
   */
  hasAlias(alias: string): boolean {
    return this.#aliasToEntry.has(alias);
  }

  /**
   * Reverse-resolves an active viewer alias back to its authoritative entry, or `null`
   * if unknown, pruned, rotated, or belonging to another viewer.
   */
  fromAlias(alias: string): ResolvedAliasEntry | null {
    return this.#aliasToEntry.get(alias) ?? null;
  }

  /**
   * Returns all currently active entries for `kind`.
   */
  entriesForKind(kind: AliasKind): readonly ResolvedAliasEntry[] {
    return [...this.#rawToEntryByKind[kind].values()];
  }

  /**
   * Allocates (or returns existing) viewer-local alias for `(kind, rawKey)`.
   */
  toAlias(kind: AliasKind, rawKey: string, meta?: AliasEntryMeta): string {
    const byRaw = this.#rawToEntryByKind[kind];
    const existing = byRaw.get(rawKey);
    if (existing !== undefined) {
      return existing.alias;
    }

    const ordinal = this.#nextOrdinalByKind[kind];
    if (ordinal > MAX_ALIAS_ORDINAL) {
      throw new RangeError(
        `Alias ordinal overflow for kind "${kind}" (max ${MAX_ALIAS_ORDINAL}).`,
      );
    }

    const entry = this.#buildEntry(kind, rawKey, ordinal, meta);

    // Enforce <= 1 active transit concealedStack record per seat.
    if (kind === "concealedStack" && entry.locationKind === "transit") {
      for (const active of byRaw.values()) {
        if (active.locationKind === "transit" && active.rawKey !== rawKey) {
          throw new RangeError("At most one active transit concealedStack handle is allowed per seat.");
        }
      }
    }

    this.#nextOrdinalByKind[kind] = ordinal + 1;
    byRaw.set(rawKey, entry);
    this.#aliasToEntry.set(entry.alias, entry);
    return entry.alias;
  }

  /**
   * Pre-mints substitute aliases strictly sorted by ascending `creationOrdinal` before
   * traversing locations/events, ensuring `viewerAliasOrdinal` stays strictly monotonic
   * with `creationOrdinal` even when multiple substitutes spawn in one commit.
   */
  preMintSubstitutes(
    entries: readonly SubstitutePreMintEntry[],
  ): ReadonlyMap<string, string> {
    const sorted = [...entries].sort((a, b) => {
      if (a.creationOrdinal !== b.creationOrdinal) {
        return a.creationOrdinal - b.creationOrdinal;
      }
      return a.rawId < b.rawId ? -1 : a.rawId > b.rawId ? 1 : 0;
    });

    const result = new Map<string, string>();
    for (const item of sorted) {
      if (!Number.isInteger(item.creationOrdinal) || item.creationOrdinal < 0) {
        throw new RangeError(
          `Invalid creationOrdinal for substitute "${item.rawId}": ${String(item.creationOrdinal)}.`,
        );
      }
      const alias = this.toAlias("substitute", item.rawId, { templateId: item.templateId });
      result.set(item.rawId, alias);
    }
    return result;
  }

  /**
   * Rotates the concealed stack handle for `locKey` (marking any prior handle stale)
   * and allocates a fresh monotonic `vh_s_<k>` handle.
   */
  rotateConcealedStackHandle(
    locKey: string | ConcealedStackLocationKey,
    firstObservedSeq = 0,
  ): string {
    const normalizedLoc =
      typeof locKey === "string" ? parseConcealedStackRawKey(locKey) : locKey;
    if (normalizedLoc === null) {
      throw new RangeError(`Invalid concealed stack locKey: ${String(locKey)}.`);
    }
    const canonicalKey = formatConcealedStackRawKey(normalizedLoc);
    this.#deleteEntry("concealedStack", canonicalKey);
    return this.toAlias("concealedStack", canonicalKey, {
      locationKind: normalizedLoc.locationKind,
      locationOrdinal: normalizedLoc.locationOrdinal,
      firstObservedSeq,
    });
  }

  /**
   * Removes an active concealed stack handle (e.g., on reveal or count dropping to 0)
   * so any future reconcealment allocates a rotated handle.
   */
  clearConcealedStackHandle(locKey: string | ConcealedStackLocationKey): boolean {
    const normalizedLoc =
      typeof locKey === "string" ? parseConcealedStackRawKey(locKey) : locKey;
    if (normalizedLoc === null) {
      return false;
    }
    return this.#deleteEntry("concealedStack", formatConcealedStackRawKey(normalizedLoc));
  }

  /**
   * Rotates the concealed cargo carrier handle for `(stackOrd, carrierOrd)` and
   * allocates a fresh monotonic `vh_c_<k>` handle.
   */
  rotateCargoCarrierHandle(stackOrd: number, carrierOrd: number): string {
    const rawKey = formatCargoCarrierRawKey(stackOrd, carrierOrd);
    this.#deleteEntry("concealedCargoCarrier", rawKey);
    return this.toAlias("concealedCargoCarrier", rawKey, {
      stackOrdinal: stackOrd,
      carrierOrdinal: carrierOrd,
    });
  }

  /**
   * Clears an active concealed cargo carrier handle (e.g., on 0 cargo / reveal / reconcealment).
   */
  clearCargoCarrierHandle(stackOrd: number, carrierOrd: number): boolean {
    const rawKey = formatCargoCarrierRawKey(stackOrd, carrierOrd);
    return this.#deleteEntry("concealedCargoCarrier", rawKey);
  }

  /**
   * Applies the concealed cargo carrier lifecycle for `(stackOrd, carrierOrd)`:
   * - `cargoCount <= 0`: prunes any active handle and returns `null`.
   * - `cargoCount >= 1`: allocates on `0 -> >= 1` (or rotates if `forceRotate`),
   *   otherwise preserves the active `vh_c_<k>` handle.
   */
  syncCargoCarrierLifecycle(
    stackOrd: number,
    carrierOrd: number,
    cargoCount: number,
    forceRotate = false,
  ): string | null {
    if (!Number.isInteger(cargoCount) || cargoCount < 0) {
      throw new RangeError(`cargoCount must be a non-negative integer, got ${String(cargoCount)}.`);
    }
    if (cargoCount === 0) {
      this.clearCargoCarrierHandle(stackOrd, carrierOrd);
      return null;
    }
    if (forceRotate) {
      return this.rotateCargoCarrierHandle(stackOrd, carrierOrd);
    }
    const rawKey = formatCargoCarrierRawKey(stackOrd, carrierOrd);
    return this.toAlias("concealedCargoCarrier", rawKey, {
      stackOrdinal: stackOrd,
      carrierOrdinal: carrierOrd,
    });
  }

  /**
   * Prunes inactive entries for each specified kind without decrementing any monotonic
   * `nextAliasOrdinalByKind` counter. Returns the count of pruned entries.
   */
  pruneInactiveEntries(
    activeRawKeysByKind: Partial<Readonly<Record<AliasKind, ReadonlySet<string>>>>,
  ): number {
    let pruned = 0;
    for (const kind of ALIAS_KINDS) {
      const activeSet = activeRawKeysByKind[kind];
      if (activeSet === undefined) {
        continue;
      }
      const byRaw = this.#rawToEntryByKind[kind];
      for (const [rawKey, entry] of [...byRaw.entries()]) {
        if (!activeSet.has(rawKey)) {
          byRaw.delete(rawKey);
          this.#aliasToEntry.delete(entry.alias);
          pruned += 1;
        }
      }
    }
    return pruned;
  }

  clone(): EphemeralHandleTable {
    const copy = new EphemeralHandleTable(this.viewerRole);
    for (const kind of ALIAS_KINDS) {
      copy.#nextOrdinalByKind[kind] = this.#nextOrdinalByKind[kind];
      for (const [rawKey, entry] of this.#rawToEntryByKind[kind].entries()) {
        const clonedEntry: ResolvedAliasEntry = { ...entry };
        copy.#rawToEntryByKind[kind].set(rawKey, clonedEntry);
        copy.#aliasToEntry.set(clonedEntry.alias, clonedEntry);
      }
    }
    return copy;
  }

  /**
   * Internal restoration helper used by `restoreHandleTableState`.
   * @internal
   */
  _restoreDirectEntry(entry: ResolvedAliasEntry): void {
    const byRaw = this.#rawToEntryByKind[entry.kind];
    if (byRaw.has(entry.rawKey)) {
      throw new RangeError(
        `Duplicate rawKey "${entry.rawKey}" for kind "${entry.kind}" during restore.`,
      );
    }
    if (this.#aliasToEntry.has(entry.alias)) {
      throw new RangeError(`Duplicate alias "${entry.alias}" during restore.`);
    }
    byRaw.set(entry.rawKey, entry);
    this.#aliasToEntry.set(entry.alias, entry);
  }

  /**
   * Internal restoration helper used by `restoreHandleTableState`.
   * @internal
   */
  _setNextOrdinal(kind: AliasKind, nextOrdinal: number): void {
    if (!Number.isInteger(nextOrdinal) || nextOrdinal < 1 || nextOrdinal > MAX_ALIAS_ORDINAL + 1) {
      throw new RangeError(
        `Invalid nextAliasOrdinal for kind "${kind}": ${String(nextOrdinal)}.`,
      );
    }
    this.#nextOrdinalByKind[kind] = nextOrdinal;
  }

  #deleteEntry(kind: AliasKind, rawKey: string): boolean {
    const byRaw = this.#rawToEntryByKind[kind];
    const existing = byRaw.get(rawKey);
    if (existing === undefined) {
      return false;
    }
    byRaw.delete(rawKey);
    this.#aliasToEntry.delete(existing.alias);
    return true;
  }

  #buildEntry(
    kind: AliasKind,
    rawKey: string,
    ordinal: number,
    meta?: AliasEntryMeta,
  ): ResolvedAliasEntry {
    if (rawKey.length === 0) {
      throw new RangeError(`rawKey for kind "${kind}" must be non-empty.`);
    }

    if (kind === "substitute") {
      const parsed = parseSubstituteRawId(rawKey);
      const templateId = meta?.templateId ?? parsed?.templateId;
      if (templateId === undefined) {
        throw new RangeError(
          `Substitute rawKey "${rawKey}" must match sub_<templateId>_<seq> or supply meta.templateId.`,
        );
      }
      if (parsed !== null && meta?.templateId !== undefined && meta.templateId !== parsed.templateId) {
        throw new RangeError(
          `Substitute meta.templateId "${meta.templateId}" does not match rawKey "${rawKey}".`,
        );
      }
      const alias = formatAliasForKind("substitute", ordinal, templateId);
      return { kind, rawKey, alias, aliasOrdinal: ordinal, templateId };
    }

    if (kind === "concealedStack") {
      const parsed = parseConcealedStackRawKey(rawKey);
      const locationKind = meta?.locationKind ?? parsed?.locationKind;
      const locationOrdinal = meta?.locationOrdinal ?? parsed?.locationOrdinal;
      if (locationKind === undefined || locationOrdinal === undefined) {
        throw new RangeError(
          `Concealed stack rawKey "${rawKey}" must be "<locationKind>:<ordinal>" or supply meta.`,
        );
      }
      validateConcealedStackLocation(locationKind, locationOrdinal);
      const firstObservedSeq = meta?.firstObservedSeq ?? 0;
      if (
        !Number.isInteger(firstObservedSeq) ||
        firstObservedSeq < 0 ||
        firstObservedSeq > MAX_RAW_SEQ
      ) {
        throw new RangeError(
          `Invalid firstObservedSeq for concealedStack: ${String(firstObservedSeq)}.`,
        );
      }
      const alias = formatAliasForKind("concealedStack", ordinal);
      return {
        kind,
        rawKey,
        alias,
        aliasOrdinal: ordinal,
        locationKind,
        locationOrdinal,
        firstObservedSeq,
      };
    }

    if (kind === "concealedCargoCarrier") {
      const parsed = parseCargoCarrierRawKey(rawKey);
      const stackOrdinal = meta?.stackOrdinal ?? parsed?.stackOrdinal;
      const carrierOrdinal = meta?.carrierOrdinal ?? parsed?.carrierOrdinal;
      if (stackOrdinal === undefined || carrierOrdinal === undefined) {
        throw new RangeError(
          `Cargo carrier rawKey "${rawKey}" must be "<stackOrd>:<carrierOrd>" or supply meta.`,
        );
      }
      // Validate bounds via formatter
      formatCargoCarrierRawKey(stackOrdinal, carrierOrdinal);
      const alias = formatAliasForKind("concealedCargoCarrier", ordinal);
      return {
        kind,
        rawKey,
        alias,
        aliasOrdinal: ordinal,
        stackOrdinal,
        carrierOrdinal,
      };
    }

    const alias = formatAliasForKind(kind, ordinal);
    return { kind, rawKey, alias, aliasOrdinal: ordinal };
  }
}

// ---------------------------------------------------------------------------
// Global Concealed Cargo Carrier Uniqueness Assertion Helper
// ---------------------------------------------------------------------------

export interface CargoGroupProjectionLike {
  readonly carrierHandle: string;
  readonly cargoUnitIds: readonly string[];
}

export interface CargoStackProjectionLike {
  readonly locationLabel: string;
  readonly cargoGroups?: readonly CargoGroupProjectionLike[];
}

/**
 * Asserts global uniqueness across all board concealed stacks and transit:
 * 1. Every `cargoGroup` is non-empty (`cargoUnitIds.length >= 1`).
 * 2. Every `carrierHandle` is a syntactically valid `vh_c_<k>` and globally unique.
 * 3. Every `cargoUnitId` is globally unique across all cargo groups.
 * 4. When `loadedUnitRegistry` is provided, asserts exact bijection
 *    (`claimedCargoUnitIds.size === loadedUnitRegistry.size` and every ID matches).
 */
export function assertConcealedCargoGlobalUniqueness(
  stacks: readonly CargoStackProjectionLike[],
  loadedUnitRegistry?: ReadonlySet<string>,
): void {
  const seenCarrierHandles = new Set<string>();
  const claimedCargoUnitIds = new Set<string>();

  for (const stack of stacks) {
    const groups = stack.cargoGroups;
    if (groups === undefined) {
      continue;
    }
    for (const group of groups) {
      const parsed = parseAliasToken(group.carrierHandle);
      if (parsed === null || parsed.kind !== "concealedCargoCarrier") {
        throw new Error(
          `Invalid concealed cargo carrierHandle "${group.carrierHandle}" at ${stack.locationLabel}.`,
        );
      }
      if (seenCarrierHandles.has(group.carrierHandle)) {
        throw new Error(
          `Duplicate concealed cargo carrierHandle "${group.carrierHandle}" across board/transit (at ${stack.locationLabel}).`,
        );
      }
      seenCarrierHandles.add(group.carrierHandle);

      if (group.cargoUnitIds.length === 0) {
        throw new Error(
          `Empty concealed cargo group for carrierHandle "${group.carrierHandle}" at ${stack.locationLabel}.`,
        );
      }

      for (const unitId of group.cargoUnitIds) {
        if (claimedCargoUnitIds.has(unitId)) {
          throw new Error(
            `Duplicate cargo unitId "${unitId}" across concealed cargo groups (at ${stack.locationLabel}).`,
          );
        }
        if (loadedUnitRegistry !== undefined && !loadedUnitRegistry.has(unitId)) {
          throw new Error(
            `Cargo unitId "${unitId}" at ${stack.locationLabel} is missing from loadedUnitRegistry.`,
          );
        }
        claimedCargoUnitIds.add(unitId);
      }
    }
  }

  if (loadedUnitRegistry !== undefined && claimedCargoUnitIds.size !== loadedUnitRegistry.size) {
    throw new Error(
      `Cargo unit bijection mismatch: claimed ${claimedCargoUnitIds.size} units, registry has ${loadedUnitRegistry.size}.`,
    );
  }
}

// ---------------------------------------------------------------------------
// Two-Phase Action Alias Resolution
// ---------------------------------------------------------------------------

export type AliasResolutionErrorCode =
  | "REJECT_RAW_GENERATED_ID"
  | "STALE_OR_WRONG_ROLE_ALIAS"
  | "INVALID_ALIAS_FORMAT";

export interface AliasFieldRule {
  /**
   * Dot-separated field path inside the action object.
   * Use `[]` segments to traverse arrays of objects (e.g. `"placements[].unitIds"` or
   * `"cargoAssignments[].carrierUnitId"`).
   */
  readonly path: string;
  readonly expectedKinds: AliasKind | readonly AliasKind[];
  /** True if the leaf value at `path` is an array of IDs (`string[]`). */
  readonly isArray?: boolean;
  /** True if the leaf value at `path` is a record whose keys are alias IDs. */
  readonly mapKeys?: boolean;
  /** True if the leaf value at `path` is a record whose values are alias IDs (or `string[]` when `isArray` is also true). */
  readonly mapValues?: boolean;
  /**
   * When true, non-generated static catalog IDs (e.g. authored operative IDs) pass through
   * untouched, while raw generated IDs are still rejected and `vh_*` tokens are strictly resolved.
   */
  readonly allowStaticCatalogId?: boolean;
}

export type ResolveAliasedActionResult<T> =
  | {
      readonly ok: true;
      readonly aliasedAction: T;
      readonly canonicalAction: T;
    }
  | {
      readonly ok: false;
      readonly code: AliasResolutionErrorCode;
      readonly field: string;
      readonly value: string;
    };

function resolveSingleToken(
  table: EphemeralHandleTable,
  value: unknown,
  expectedKinds: readonly AliasKind[],
  allowStaticCatalogId: boolean,
  fieldLabel: string,
):
  | { readonly ok: true; readonly canonical: string }
  | { readonly ok: false; readonly code: AliasResolutionErrorCode; readonly field: string; readonly value: string } {
  if (typeof value !== "string" || value.length === 0) {
    return {
      ok: false,
      code: "INVALID_ALIAS_FORMAT",
      field: fieldLabel,
      value: String(value),
    };
  }

  // Always reject raw generated IDs on public submission.
  if (isRawGeneratedId(value)) {
    return {
      ok: false,
      code: "REJECT_RAW_GENERATED_ID",
      field: fieldLabel,
      value,
    };
  }

  if (allowStaticCatalogId && !value.startsWith("vh_")) {
    return { ok: true, canonical: value };
  }

  const parsed = parseAliasToken(value);
  if (parsed === null) {
    return {
      ok: false,
      code: "INVALID_ALIAS_FORMAT",
      field: fieldLabel,
      value,
    };
  }

  const entry = table.fromAlias(value);
  if (entry === null || !expectedKinds.includes(entry.kind)) {
    return {
      ok: false,
      code: "STALE_OR_WRONG_ROLE_ALIAS",
      field: fieldLabel,
      value,
    };
  }

  return { ok: true, canonical: entry.rawKey };
}

function deepClonePlain<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => deepClonePlain(item)) as unknown as T;
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = deepClonePlain(v);
    }
    return out as T;
  }
  return value;
}

type FieldFailure = {
  readonly ok: false;
  readonly code: AliasResolutionErrorCode;
  readonly field: string;
  readonly value: string;
};

function applyRuleAtSegments(
  table: EphemeralHandleTable,
  target: unknown,
  segments: readonly string[],
  segIdx: number,
  expectedKinds: readonly AliasKind[],
  rule: AliasFieldRule,
  currentPath: string,
): FieldFailure | null {
  if (target === null || target === undefined || typeof target !== "object") {
    return null;
  }

  const seg = segments[segIdx]!;
  const isLast = segIdx === segments.length - 1;
  const isArrayTraversal = seg.endsWith("[]");
  const propName = isArrayTraversal ? seg.slice(0, -2) : seg;
  const nextPath = currentPath.length === 0 ? propName : `${currentPath}.${propName}`;

  const obj = target as Record<string, unknown>;
  if (!(propName in obj)) {
    return null;
  }
  const propVal = obj[propName];
  if (propVal === undefined || propVal === null) {
    return null;
  }

  if (isArrayTraversal) {
    if (!Array.isArray(propVal)) {
      return null;
    }
    for (let i = 0; i < propVal.length; i += 1) {
      const elemPath = `${nextPath}[${i}]`;
      if (isLast) {
        const res = resolveSingleToken(
          table,
          propVal[i],
          expectedKinds,
          rule.allowStaticCatalogId === true,
          elemPath,
        );
        if (!res.ok) return res;
        propVal[i] = res.canonical;
      } else {
        const err = applyRuleAtSegments(
          table,
          propVal[i],
          segments,
          segIdx + 1,
          expectedKinds,
          rule,
          elemPath,
        );
        if (err !== null) return err;
      }
    }
    return null;
  }

  if (!isLast) {
    return applyRuleAtSegments(
      table,
      propVal,
      segments,
      segIdx + 1,
      expectedKinds,
      rule,
      nextPath,
    );
  }

  // Leaf handling
  const allowStatic = rule.allowStaticCatalogId === true;

  if (rule.mapKeys === true || rule.mapValues === true) {
    if (typeof propVal !== "object" || Array.isArray(propVal)) {
      return null;
    }
    const record = propVal as Record<string, unknown>;
    const rebuilt: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(record)) {
      let canonicalKey = k;
      if (rule.mapKeys === true) {
        const keyRes = resolveSingleToken(table, k, expectedKinds, allowStatic, `${nextPath}.${k}`);
        if (!keyRes.ok) return keyRes;
        canonicalKey = keyRes.canonical;
      }
      let canonicalVal = v;
      if (rule.mapValues === true && v !== undefined && v !== null) {
        if (rule.isArray === true && Array.isArray(v)) {
          const outArr: string[] = [];
          for (let i = 0; i < v.length; i += 1) {
            const valRes = resolveSingleToken(
              table,
              v[i],
              expectedKinds,
              allowStatic,
              `${nextPath}.${k}[${i}]`,
            );
            if (!valRes.ok) return valRes;
            outArr.push(valRes.canonical);
          }
          canonicalVal = outArr;
        } else {
          const valRes = resolveSingleToken(
            table,
            v,
            expectedKinds,
            allowStatic,
            `${nextPath}.${k}`,
          );
          if (!valRes.ok) return valRes;
          canonicalVal = valRes.canonical;
        }
      }
      rebuilt[canonicalKey] = canonicalVal;
    }
    obj[propName] = rebuilt;
    return null;
  }

  if (rule.isArray === true) {
    if (!Array.isArray(propVal)) {
      return null;
    }
    const outArr: string[] = [];
    for (let i = 0; i < propVal.length; i += 1) {
      const res = resolveSingleToken(
        table,
        propVal[i],
        expectedKinds,
        allowStatic,
        `${nextPath}[${i}]`,
      );
      if (!res.ok) return res;
      outArr.push(res.canonical);
    }
    obj[propName] = outArr;
    return null;
  }

  const res = resolveSingleToken(table, propVal, expectedKinds, allowStatic, nextPath);
  if (!res.ok) return res;
  obj[propName] = res.canonical;
  return null;
}

/**
 * Two-phase action alias authentication and reverse-resolution:
 * - Phase 1: validates every configured runtime-entity reference field against `table`,
 *   rejecting raw generated IDs, malformed alias tokens, and stale/pruned/wrong-role/wrong-kind aliases.
 * - Phase 2: returns both the untouched `aliasedAction` (for validating against the aliased
 *   observation/prompt) and the resolved `canonicalAction` (for authoritative execution & recording).
 */
export function resolveAliasedActionFields<T extends Record<string, unknown>>(
  table: EphemeralHandleTable,
  aliasedAction: T,
  fieldSpec: readonly AliasFieldRule[],
): ResolveAliasedActionResult<T> {
  const canonicalAction = deepClonePlain(aliasedAction);

  for (const rule of fieldSpec) {
    const expectedKinds = Array.isArray(rule.expectedKinds)
      ? rule.expectedKinds
      : [rule.expectedKinds];
    const segments = rule.path.split(".").filter((s) => s.length > 0);
    if (segments.length === 0) {
      continue;
    }
    const failure = applyRuleAtSegments(
      table,
      canonicalAction,
      segments,
      0,
      expectedKinds,
      rule,
      "",
    );
    if (failure !== null) {
      return failure;
    }
  }

  return {
    ok: true,
    aliasedAction,
    canonicalAction,
  };
}

// ---------------------------------------------------------------------------
// Compact Persistence Snapshot (`seatStreamBasesByRole[role].handleTable`)
// ---------------------------------------------------------------------------

export interface SerializedHandleTableState {
  readonly viewerRole: Role;
  readonly nextAliasOrdinalByKind: Readonly<Record<AliasKind, number>>;
  /** `[entityPrefixCode, rawSeq, aliasOrdinal]` */
  readonly entityAliases: readonly (readonly [number, number, number])[];
  /** `[catalogTemplateOrdinal, rawSeq, aliasOrdinal]` */
  readonly substituteAliases: readonly (readonly [number, number, number])[];
  /** `[rawSeq, aliasOrdinal]` */
  readonly driftAliases: readonly (readonly [number, number])[];
  /** `[scopeKindCode, rawSeq, aliasOrdinal]` */
  readonly typedScopeAliases: readonly (readonly [number, number, number])[];
  /** `[locationKindCode, locationOrActiveDriftOrdinal, handleOrdinal, firstObservedSeq]` */
  readonly concealedStackHandles: readonly (readonly [number, number, number, number])[];
  /** `[concealedStackOrdinal, carrierActiveUnitOrdinal, aliasOrdinal]` */
  readonly concealedCargoCarrierHandles: readonly (readonly [number, number, number])[];
}

export type TemplateOrdinalLookup =
  | ReadonlyMap<string, number>
  | Readonly<Record<string, number>>;

export type TemplateIdLookup =
  | ReadonlyMap<number, string>
  | readonly string[]
  | Readonly<Record<number, string>>;

function lookupTemplateOrdinal(
  templateId: string,
  lookup: TemplateOrdinalLookup | undefined,
): number {
  if (lookup === undefined) {
    throw new RangeError(
      `Cannot serialize substitute "${templateId}" without templateOrdinalById mapping.`,
    );
  }
  const ord = lookup instanceof Map ? lookup.get(templateId) : (lookup as Readonly<Record<string, number>>)[templateId];
  if (ord === undefined || !Number.isInteger(ord) || ord < 0 || ord > 0xffff_ffff) {
    throw new RangeError(`Missing or invalid catalogTemplateOrdinal for substitute "${templateId}".`);
  }
  return ord;
}

function lookupTemplateId(
  ordinal: number,
  lookup: TemplateIdLookup | undefined,
): string {
  if (lookup === undefined) {
    throw new RangeError(
      `Cannot restore substitute ordinal ${ordinal} without templateIdByOrdinal mapping.`,
    );
  }
  let id: string | undefined;
  if (lookup instanceof Map) {
    id = lookup.get(ordinal);
  } else if (Array.isArray(lookup)) {
    id = lookup[ordinal];
  } else {
    id = (lookup as Readonly<Record<number, string>>)[ordinal];
  }
  if (typeof id !== "string" || id.length === 0) {
    throw new RangeError(`Missing templateId for catalogTemplateOrdinal ${ordinal}.`);
  }
  return id;
}

/**
 * Serializes `EphemeralHandleTable` into the compact `seatStreamBasesByRole[role].handleTable`
 * tuple representation.
 */
export function serializeHandleTableState(
  table: EphemeralHandleTable,
  templateOrdinalById?: TemplateOrdinalLookup,
): SerializedHandleTableState {
  const nextAliasOrdinalByKind = {
    unit: table.getNextAliasOrdinal("unit"),
    group: table.getNextAliasOrdinal("group"),
    reinf: table.getNextAliasOrdinal("reinf"),
    substitute: table.getNextAliasOrdinal("substitute"),
    drift: table.getNextAliasOrdinal("drift"),
    batch: table.getNextAliasOrdinal("batch"),
    domino: table.getNextAliasOrdinal("domino"),
    scope: table.getNextAliasOrdinal("scope"),
    concealedStack: table.getNextAliasOrdinal("concealedStack"),
    concealedCargoCarrier: table.getNextAliasOrdinal("concealedCargoCarrier"),
  } satisfies Record<AliasKind, number>;

  const entityAliases: [number, number, number][] = [];
  for (const kind of ["unit", "group", "reinf"] as const) {
    for (const entry of table.entriesForKind(kind)) {
      const matched = matchPrefixSpec(entry.rawKey, kind, ENTITY_PREFIX_SPECS);
      if (matched === null) {
        throw new RangeError(
          `Cannot serialize ${kind} rawKey "${entry.rawKey}": unsupported prefix or sequence.`,
        );
      }
      entityAliases.push([matched.code, matched.rawSeq, entry.aliasOrdinal]);
    }
  }
  entityAliases.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);

  const substituteAliases: [number, number, number][] = [];
  for (const entry of table.entriesForKind("substitute")) {
    const parsed = parseSubstituteRawId(entry.rawKey);
    if (parsed === null) {
      throw new RangeError(
        `Cannot serialize substitute rawKey "${entry.rawKey}": expected sub_<templateId>_<seq>.`,
      );
    }
    const tplOrd = lookupTemplateOrdinal(parsed.templateId, templateOrdinalById);
    substituteAliases.push([tplOrd, parsed.rawSeq, entry.aliasOrdinal]);
  }
  substituteAliases.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);

  const driftAliases: [number, number][] = [];
  for (const entry of table.entriesForKind("drift")) {
    const m = /^drift_(0|[1-9][0-9]*)$/.exec(entry.rawKey);
    if (m === null) {
      throw new RangeError(`Cannot serialize drift rawKey "${entry.rawKey}": expected drift_<seq>.`);
    }
    const rawSeq = Number(m[1]);
    if (!Number.isInteger(rawSeq) || rawSeq < 0 || rawSeq > MAX_RAW_SEQ) {
      throw new RangeError(`Drift sequence out of range: ${entry.rawKey}.`);
    }
    driftAliases.push([rawSeq, entry.aliasOrdinal]);
  }
  driftAliases.sort((a, b) => a[0] - b[0] || a[1] - b[1]);

  const typedScopeAliases: [number, number, number][] = [];
  for (const kind of ["batch", "domino", "scope"] as const) {
    for (const entry of table.entriesForKind(kind)) {
      const matched = matchPrefixSpec(entry.rawKey, kind, TYPED_SCOPE_PREFIX_SPECS);
      if (matched === null) {
        throw new RangeError(
          `Cannot serialize ${kind} rawKey "${entry.rawKey}": unsupported scope prefix or sequence.`,
        );
      }
      typedScopeAliases.push([matched.code, matched.rawSeq, entry.aliasOrdinal]);
    }
  }
  typedScopeAliases.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);

  const concealedStackHandles: [number, number, number, number][] = [];
  for (const entry of table.entriesForKind("concealedStack")) {
    if (entry.locationKind === undefined || entry.locationOrdinal === undefined) {
      throw new RangeError(`Concealed stack entry "${entry.rawKey}" is missing location metadata.`);
    }
    const kindCode = CONCEALED_STACK_LOCATION_KIND_CODE[entry.locationKind];
    concealedStackHandles.push([
      kindCode,
      entry.locationOrdinal,
      entry.aliasOrdinal,
      entry.firstObservedSeq ?? 0,
    ]);
  }
  concealedStackHandles.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);

  const concealedCargoCarrierHandles: [number, number, number][] = [];
  for (const entry of table.entriesForKind("concealedCargoCarrier")) {
    if (entry.stackOrdinal === undefined || entry.carrierOrdinal === undefined) {
      throw new RangeError(
        `Concealed cargo carrier entry "${entry.rawKey}" is missing ordinal metadata.`,
      );
    }
    concealedCargoCarrierHandles.push([
      entry.stackOrdinal,
      entry.carrierOrdinal,
      entry.aliasOrdinal,
    ]);
  }
  concealedCargoCarrierHandles.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);

  return {
    viewerRole: table.viewerRole,
    nextAliasOrdinalByKind,
    entityAliases,
    substituteAliases,
    driftAliases,
    typedScopeAliases,
    concealedStackHandles,
    concealedCargoCarrierHandles,
  };
}

/**
 * Restores an `EphemeralHandleTable` from a `SerializedHandleTableState`, validating
 * all ordinal bounds, kind-specific location limits, and monotonic counter invariants.
 */
export function restoreHandleTableState(
  snapshot: SerializedHandleTableState,
  templateIdByOrdinal?: TemplateIdLookup,
): EphemeralHandleTable {
  const table = new EphemeralHandleTable(snapshot.viewerRole);

  for (const kind of ALIAS_KINDS) {
    table._setNextOrdinal(kind, snapshot.nextAliasOrdinalByKind[kind]);
  }

  for (const [prefixCode, rawSeq, aliasOrdinal] of snapshot.entityAliases) {
    const spec = findPrefixSpecByCode(prefixCode, ENTITY_PREFIX_SPECS);
    if (spec === null) {
      throw new RangeError(`Unknown entityPrefixCode: ${String(prefixCode)}.`);
    }
    validateRawSeqAndAliasOrd(rawSeq, aliasOrdinal, spec.kind, snapshot.nextAliasOrdinalByKind[spec.kind]);
    const rawKey = `${spec.prefix}${rawSeq}`;
    const alias = formatAliasForKind(spec.kind, aliasOrdinal);
    table._restoreDirectEntry({ kind: spec.kind, rawKey, alias, aliasOrdinal });
  }

  for (const [tplOrd, rawSeq, aliasOrdinal] of snapshot.substituteAliases) {
    const templateId = lookupTemplateId(tplOrd, templateIdByOrdinal);
    validateRawSeqAndAliasOrd(
      rawSeq,
      aliasOrdinal,
      "substitute",
      snapshot.nextAliasOrdinalByKind.substitute,
    );
    const rawKey = `sub_${templateId}_${rawSeq}`;
    const alias = formatAliasForKind("substitute", aliasOrdinal, templateId);
    table._restoreDirectEntry({ kind: "substitute", rawKey, alias, aliasOrdinal, templateId });
  }

  for (const [rawSeq, aliasOrdinal] of snapshot.driftAliases) {
    validateRawSeqAndAliasOrd(rawSeq, aliasOrdinal, "drift", snapshot.nextAliasOrdinalByKind.drift);
    const rawKey = `drift_${rawSeq}`;
    const alias = formatAliasForKind("drift", aliasOrdinal);
    table._restoreDirectEntry({ kind: "drift", rawKey, alias, aliasOrdinal });
  }

  for (const [scopeKindCode, rawSeq, aliasOrdinal] of snapshot.typedScopeAliases) {
    const spec = findPrefixSpecByCode(scopeKindCode, TYPED_SCOPE_PREFIX_SPECS);
    if (spec === null) {
      throw new RangeError(`Unknown scopeKindCode: ${String(scopeKindCode)}.`);
    }
    const maxSeq = spec.maxSeq ?? MAX_RAW_SEQ;
    if (!Number.isInteger(rawSeq) || rawSeq < 0 || rawSeq > maxSeq) {
      throw new RangeError(
        `Scope rawSeq ${String(rawSeq)} out of bounds (0..${maxSeq}) for code ${scopeKindCode}.`,
      );
    }
    validateRawSeqAndAliasOrd(
      rawSeq,
      aliasOrdinal,
      spec.kind,
      snapshot.nextAliasOrdinalByKind[spec.kind],
    );
    const rawKey = `${spec.prefix}${rawSeq}`;
    const alias = formatAliasForKind(spec.kind, aliasOrdinal);
    table._restoreDirectEntry({ kind: spec.kind, rawKey, alias, aliasOrdinal });
  }

  let transitCount = 0;
  for (const [kindCode, locOrd, handleOrd, firstObservedSeq] of snapshot.concealedStackHandles) {
    const locationKind = CONCEALED_STACK_LOCATION_KINDS[kindCode];
    if (locationKind === undefined) {
      throw new RangeError(`Invalid concealedStack locationKindCode: ${String(kindCode)}.`);
    }
    validateConcealedStackLocation(locationKind, locOrd);
    if (locationKind === "transit") {
      transitCount += 1;
      if (transitCount > 1) {
        throw new RangeError("At most one transit concealedStackHandles record is allowed per seat.");
      }
    }
    validateRawSeqAndAliasOrd(
      firstObservedSeq,
      handleOrd,
      "concealedStack",
      snapshot.nextAliasOrdinalByKind.concealedStack,
    );
    const rawKey = formatConcealedStackRawKey({ locationKind, locationOrdinal: locOrd });
    const alias = formatAliasForKind("concealedStack", handleOrd);
    table._restoreDirectEntry({
      kind: "concealedStack",
      rawKey,
      alias,
      aliasOrdinal: handleOrd,
      locationKind,
      locationOrdinal: locOrd,
      firstObservedSeq,
    });
  }

  for (const [stackOrd, carrierOrd, aliasOrdinal] of snapshot.concealedCargoCarrierHandles) {
    const rawKey = formatCargoCarrierRawKey(stackOrd, carrierOrd);
    validateRawSeqAndAliasOrd(
      0,
      aliasOrdinal,
      "concealedCargoCarrier",
      snapshot.nextAliasOrdinalByKind.concealedCargoCarrier,
    );
    const alias = formatAliasForKind("concealedCargoCarrier", aliasOrdinal);
    table._restoreDirectEntry({
      kind: "concealedCargoCarrier",
      rawKey,
      alias,
      aliasOrdinal,
      stackOrdinal: stackOrd,
      carrierOrdinal: carrierOrd,
    });
  }

  return table;
}

function validateRawSeqAndAliasOrd(
  rawSeq: number,
  aliasOrdinal: number,
  kind: AliasKind,
  nextOrdinal: number,
): void {
  if (!Number.isInteger(rawSeq) || rawSeq < 0 || rawSeq > MAX_RAW_SEQ) {
    throw new RangeError(`rawSeq out of range (0..${MAX_RAW_SEQ}) for ${kind}: ${String(rawSeq)}.`);
  }
  if (
    !Number.isInteger(aliasOrdinal) ||
    aliasOrdinal < 1 ||
    aliasOrdinal > MAX_ALIAS_ORDINAL ||
    aliasOrdinal >= nextOrdinal
  ) {
    throw new RangeError(
      `aliasOrdinal ${String(aliasOrdinal)} invalid for ${kind} (nextOrdinal=${String(nextOrdinal)}).`,
    );
  }
}

// ---------------------------------------------------------------------------
// Compact LEB128 Binary Encoding, Decoding & Exact Byte-Budget Measurement
// ---------------------------------------------------------------------------

/**
 * Encodes `SerializedHandleTableState` into its compact binary LEB128 representation.
 */
export function encodeHandleTableSnapshotBytes(snapshot: SerializedHandleTableState): Uint8Array {
  const out: number[] = [];

  // 1 B header: version (low 7 bits) | viewerRole bit (bit 7: 0=insurgent, 1=hegemony)
  const roleBit = snapshot.viewerRole === "hegemony" ? 0x80 : 0x00;
  out.push(SNAPSHOT_BINARY_VERSION | roleBit);

  // 10 nextAliasOrdinalByKind varints (<= 4 B each)
  for (const kind of ALIAS_KINDS) {
    encodeLeb128U32(snapshot.nextAliasOrdinalByKind[kind], out);
  }

  // entityAliases: [u8 prefixCode, varint rawSeq, varint aliasOrd]
  encodeLeb128U32(snapshot.entityAliases.length, out);
  for (const [prefixCode, rawSeq, aliasOrd] of snapshot.entityAliases) {
    out.push(prefixCode & 0xff);
    encodeLeb128U32(rawSeq, out);
    encodeLeb128U32(aliasOrd, out);
  }

  // substituteAliases: [varint tplOrd, varint rawSeq, varint aliasOrd]
  encodeLeb128U32(snapshot.substituteAliases.length, out);
  for (const [tplOrd, rawSeq, aliasOrd] of snapshot.substituteAliases) {
    encodeLeb128U32(tplOrd, out);
    encodeLeb128U32(rawSeq, out);
    encodeLeb128U32(aliasOrd, out);
  }

  // driftAliases: [varint rawSeq, varint aliasOrd]
  encodeLeb128U32(snapshot.driftAliases.length, out);
  for (const [rawSeq, aliasOrd] of snapshot.driftAliases) {
    encodeLeb128U32(rawSeq, out);
    encodeLeb128U32(aliasOrd, out);
  }

  // typedScopeAliases: [u8 scopeKindCode, varint rawSeq, varint aliasOrd]
  encodeLeb128U32(snapshot.typedScopeAliases.length, out);
  for (const [scopeKindCode, rawSeq, aliasOrd] of snapshot.typedScopeAliases) {
    out.push(scopeKindCode & 0xff);
    encodeLeb128U32(rawSeq, out);
    encodeLeb128U32(aliasOrd, out);
  }

  // concealedStackHandles: [u8 kindCode, u8 locOrd, varint handleOrd, varint firstObservedSeq]
  encodeLeb128U32(snapshot.concealedStackHandles.length, out);
  for (const [kindCode, locOrd, handleOrd, firstObservedSeq] of snapshot.concealedStackHandles) {
    out.push(kindCode & 0xff);
    out.push(locOrd & 0xff);
    encodeLeb128U32(handleOrd, out);
    encodeLeb128U32(firstObservedSeq, out);
  }

  // concealedCargoCarrierHandles: [u8 stackOrd, u8 carrierOrd, varint aliasOrd]
  encodeLeb128U32(snapshot.concealedCargoCarrierHandles.length, out);
  for (const [stackOrd, carrierOrd, aliasOrd] of snapshot.concealedCargoCarrierHandles) {
    out.push(stackOrd & 0xff);
    out.push(carrierOrd & 0xff);
    encodeLeb128U32(aliasOrd, out);
  }

  return new Uint8Array(out);
}

/**
 * Decodes a compact binary LEB128 handle-table snapshot, strictly rejecting overlong
 * LEB128 encodings, u32 overflows, invalid location ordinals, and trailing bytes.
 */
export function decodeHandleTableSnapshotBytes(bytes: Uint8Array): SerializedHandleTableState {
  if (bytes.length < 1) {
    throw new RangeError("Empty handle table snapshot buffer.");
  }
  const header = bytes[0]!;
  const version = header & 0x7f;
  if (version !== SNAPSHOT_BINARY_VERSION) {
    throw new RangeError(`Unsupported handle table snapshot version: ${version}.`);
  }
  const viewerRole: Role = (header & 0x80) !== 0 ? "hegemony" : "insurgent";
  let offset = 1;

  const readU8 = (): number => {
    if (offset >= bytes.length) {
      throw new RangeError(`Truncated u8 at offset ${offset}.`);
    }
    const v = bytes[offset]!;
    offset += 1;
    return v;
  };
  const readVarint = (): number => {
    const res = decodeLeb128U32At(bytes, offset);
    offset = res.nextOffset;
    return res.value;
  };

  const nextOrdinals = {} as Record<AliasKind, number>;
  for (const kind of ALIAS_KINDS) {
    const v = readVarint();
    if (v < 1 || v > MAX_ALIAS_ORDINAL + 1) {
      throw new RangeError(`Invalid nextAliasOrdinal for "${kind}": ${v}.`);
    }
    nextOrdinals[kind] = v;
  }

  const entityLen = readVarint();
  const entityAliases: [number, number, number][] = [];
  for (let i = 0; i < entityLen; i += 1) {
    const prefixCode = readU8();
    const rawSeq = readVarint();
    const aliasOrd = readVarint();
    entityAliases.push([prefixCode, rawSeq, aliasOrd]);
  }

  const subLen = readVarint();
  const substituteAliases: [number, number, number][] = [];
  for (let i = 0; i < subLen; i += 1) {
    const tplOrd = readVarint();
    const rawSeq = readVarint();
    const aliasOrd = readVarint();
    substituteAliases.push([tplOrd, rawSeq, aliasOrd]);
  }

  const driftLen = readVarint();
  const driftAliases: [number, number][] = [];
  for (let i = 0; i < driftLen; i += 1) {
    const rawSeq = readVarint();
    const aliasOrd = readVarint();
    driftAliases.push([rawSeq, aliasOrd]);
  }

  const scopeLen = readVarint();
  const typedScopeAliases: [number, number, number][] = [];
  for (let i = 0; i < scopeLen; i += 1) {
    const scopeKindCode = readU8();
    const rawSeq = readVarint();
    const aliasOrd = readVarint();
    typedScopeAliases.push([scopeKindCode, rawSeq, aliasOrd]);
  }

  const stackLen = readVarint();
  const concealedStackHandles: [number, number, number, number][] = [];
  let transitCount = 0;
  for (let i = 0; i < stackLen; i += 1) {
    const kindCode = readU8();
    const locOrd = readU8();
    const handleOrd = readVarint();
    const firstObservedSeq = readVarint();
    const locationKind = CONCEALED_STACK_LOCATION_KINDS[kindCode];
    if (locationKind === undefined) {
      throw new RangeError(`Invalid concealedStack locationKindCode: ${kindCode}.`);
    }
    validateConcealedStackLocation(locationKind, locOrd);
    if (locationKind === "transit") {
      transitCount += 1;
      if (transitCount > 1) {
        throw new RangeError("Duplicate transit concealedStackHandles record.");
      }
    }
    if (handleOrd < 1 || handleOrd > MAX_ALIAS_ORDINAL) {
      throw new RangeError(`concealedStack handleOrdinal out of range: ${handleOrd}.`);
    }
    if (firstObservedSeq > MAX_RAW_SEQ) {
      throw new RangeError(`concealedStack firstObservedSeq out of range: ${firstObservedSeq}.`);
    }
    concealedStackHandles.push([kindCode, locOrd, handleOrd, firstObservedSeq]);
  }

  const cargoLen = readVarint();
  const concealedCargoCarrierHandles: [number, number, number][] = [];
  for (let i = 0; i < cargoLen; i += 1) {
    const stackOrd = readU8();
    const carrierOrd = readU8();
    const aliasOrd = readVarint();
    formatCargoCarrierRawKey(stackOrd, carrierOrd);
    if (aliasOrd < 1 || aliasOrd > MAX_ALIAS_ORDINAL) {
      throw new RangeError(`concealedCargoCarrier aliasOrdinal out of range: ${aliasOrd}.`);
    }
    concealedCargoCarrierHandles.push([stackOrd, carrierOrd, aliasOrd]);
  }

  if (offset !== bytes.length) {
    throw new RangeError(
      `Trailing bytes in handle table snapshot: consumed ${offset} of ${bytes.length} bytes.`,
    );
  }

  return {
    viewerRole,
    nextAliasOrdinalByKind: nextOrdinals,
    entityAliases,
    substituteAliases,
    driftAliases,
    typedScopeAliases,
    concealedStackHandles,
    concealedCargoCarrierHandles,
  };
}

/**
 * Computes the exact serialized byte length of a `SerializedHandleTableState` under
 * canonical LEB128 encoding (matches `encodeHandleTableSnapshotBytes(snapshot).byteLength`).
 */
export function measureSerializedHandleTableBytes(snapshot: SerializedHandleTableState): number {
  let total = 1; // version + viewerRole header byte

  for (const kind of ALIAS_KINDS) {
    total += leb128U32ByteLength(snapshot.nextAliasOrdinalByKind[kind]);
  }

  total += leb128U32ByteLength(snapshot.entityAliases.length);
  for (const [, rawSeq, aliasOrd] of snapshot.entityAliases) {
    total += 1 + leb128U32ByteLength(rawSeq) + leb128U32ByteLength(aliasOrd);
  }

  total += leb128U32ByteLength(snapshot.substituteAliases.length);
  for (const [tplOrd, rawSeq, aliasOrd] of snapshot.substituteAliases) {
    total +=
      leb128U32ByteLength(tplOrd) +
      leb128U32ByteLength(rawSeq) +
      leb128U32ByteLength(aliasOrd);
  }

  total += leb128U32ByteLength(snapshot.driftAliases.length);
  for (const [rawSeq, aliasOrd] of snapshot.driftAliases) {
    total += leb128U32ByteLength(rawSeq) + leb128U32ByteLength(aliasOrd);
  }

  total += leb128U32ByteLength(snapshot.typedScopeAliases.length);
  for (const [, rawSeq, aliasOrd] of snapshot.typedScopeAliases) {
    total += 1 + leb128U32ByteLength(rawSeq) + leb128U32ByteLength(aliasOrd);
  }

  total += leb128U32ByteLength(snapshot.concealedStackHandles.length);
  for (const [, , handleOrd, firstObservedSeq] of snapshot.concealedStackHandles) {
    total += 2 + leb128U32ByteLength(handleOrd) + leb128U32ByteLength(firstObservedSeq);
  }

  total += leb128U32ByteLength(snapshot.concealedCargoCarrierHandles.length);
  for (const [, , aliasOrd] of snapshot.concealedCargoCarrierHandles) {
    total += 2 + leb128U32ByteLength(aliasOrd);
  }

  return total;
}
