/**
 * Bounded Province HQ joint posterior belief tracker (`ProvinceBeliefTracker`).
 *
 * Strictly headless, deterministic, and browser/worker-safe:
 * - Zero `node:*`, zero DOM/React, zero authoritative `GameState`/host imports.
 * - Consumes strictly `ObservedStateV2`, `ObservationEvent`, and `PublicCatalog`.
 * - Serializes compactly into `<= 2,048 B` posterior (`<= 256` entries x `8 B`),
 *   `<= 64 B` `currentTurnTreasuryByHypothesis`, and `<= 2,176 B` total continuation
 *   (well within the `<= 4,096 B` `agentContinuation` budget).
 */

import type { PublicCatalog } from "../core/catalog.js";
import type { EnvironId, PlanetId, Role, TransportId } from "../core/ids.js";
import type {
  ObservationEvent,
  ObservedHqImmutableFactV2,
  ObservedStateV2,
} from "../core/observation.js";
import type { AgentRng, BeliefParticle } from "../rules/forward-model/types.js";
import { getHqCooldownConfig, getHqRelocationCost } from "../rules/queries/hq-config.js";
import {
  isCourierTransitIrreversiblyInterrupted,
  type CourierEvent,
} from "../rules/queries/hq-facts.js";
import { evasionToColumnIndex } from "../rules/queries/tables/detection.js";

export const PROVINCE_HQ_BELIEF_MAX_ENTRIES = 256;
export const PROVINCE_HQ_BELIEF_ENTRY_BYTES = 8;
export const PROVINCE_HQ_BELIEF_MAX_POSTERIOR_BYTES =
  PROVINCE_HQ_BELIEF_MAX_ENTRIES * PROVINCE_HQ_BELIEF_ENTRY_BYTES; // 2,048 B
export const PROVINCE_HQ_BELIEF_MAX_TREASURY_BYTES = 64;
export const PROVINCE_HQ_BELIEF_MAX_CONTINUATION_BYTES = 2176;
export const PROVINCE_HQ_BELIEF_CONTINUATION_BUDGET_BYTES = 4096;
export const PROVINCE_HQ_BELIEF_WEIGHT_SUM = 65535;
export const PROVINCE_HQ_COOLDOWN_BUCKET_CAP = 61;
export const PROVINCE_HQ_NULL_ORDINAL = 0xff;
export const PROVINCE_HQ_MAX_TRANSPORT_ORDINAL = 63;
const PROVINCE_HQ_CONTINUATION_VERSION = 1;
const MAX_AGENT_SEED_BYTES = 45;
const CONTINUATION_FIXED_HEADER_BYTES = 19;

/**
 * Exact 11-field hypothesis tuple packed into 6 bytes (+ 2-byte `weight: u16` = 8 bytes).
 */
export interface ProvinceHqHypothesisTuple {
  readonly environOrdinal: number;
  readonly revealed: boolean;
  readonly cooldownHorizonBucket: number;
  readonly inTransitDestOrdinalOrNull: number;
  readonly currentTurnRelocationCount: number;
  readonly courierTransportOrdinalOrNull: number;
  readonly departureProfileKey: number;
  readonly courierDepartureDetected: boolean;
  readonly courierAlreadyDetected: boolean;
  readonly courierAttemptBreakOffOnArrival: boolean;
  readonly courierInterruptedPendingCheckpoint: boolean;
}

export interface ProvinceHqPosteriorEntry extends ProvinceHqHypothesisTuple {
  /** Normalized integer weight in `0..65535` (or raw non-negative weight before normalization). */
  readonly weight: number;
}

export interface ProvinceHqTreasuryEntry {
  /** `currentTurnRelocationCount` bucket (`0..3`). */
  readonly relocationCount: number;
  /** Estimated current-turn Insurgent FP treasury (`-32768..32767`). */
  readonly treasuryFp: number;
  /** Estimated unobserved relocation FP debits (`0..65535`). */
  readonly unobservedDebits: number;
}

export interface ProvinceBeliefContinuationSnapshot {
  readonly version: 1;
  readonly observerRole: Role;
  readonly turn: number;
  readonly obsSeq: number;
  readonly prngCounter: number;
  readonly strategyCursor: number;
  readonly relocationBoundaryCrossed: boolean;
  readonly agentSeed: string;
  readonly posterior: readonly ProvinceHqPosteriorEntry[];
  readonly currentTurnTreasuryByHypothesis: readonly ProvinceHqTreasuryEntry[];
  readonly posteriorByteLength: number;
  readonly treasuryByteLength: number;
  readonly continuationByteLength: number;
}

export interface ProvinceBeliefSample {
  /** Type-compatible `BeliefParticle` for `determinize(obs, rules, particle, rng)`. */
  readonly particle: BeliefParticle;
  /** Full 11-field hypothesis tuple sampled from the joint posterior. */
  readonly hypothesis: ProvinceHqPosteriorEntry;
  /** Correlated current-turn treasury estimate for this hypothesis's relocation bucket. */
  readonly treasuryFp: number;
  /** Correlated unobserved relocation FP debits. */
  readonly unobservedRelocationDebits: number;
  /** Resolved courier transport ID if in transit, else `null`. */
  readonly courierTransportId: TransportId | null;
  /** Unpacked departure profile if in transit, else `null`. */
  readonly courierDepartureProfile: {
    readonly evasionColumnIndex: number;
    readonly navRating: number;
    readonly damagedOnDeparture: boolean;
  } | null;
}

export interface ProvinceCatalogEnvironEntry {
  readonly environOrdinal: number;
  readonly environId: EnvironId;
  readonly planetOrdinal: number;
  readonly planetId: PlanetId;
  readonly isHqEligible: boolean;
}

export interface ProvinceCatalogIndex {
  readonly environs: readonly ProvinceCatalogEnvironEntry[];
  readonly environOrdinalById: ReadonlyMap<EnvironId, number>;
  readonly planetIds: readonly PlanetId[];
  readonly planetOrdinalById: ReadonlyMap<PlanetId, number>;
  readonly transportIds: readonly TransportId[];
  readonly transportOrdinalById: ReadonlyMap<TransportId, number>;
}

/**
 * Builds canonical manifest-order ordinal lookup tables strictly from `PublicCatalog`.
 * Never lexically sorts runtime IDs.
 */
export function buildProvinceCatalogIndex(catalog: PublicCatalog): ProvinceCatalogIndex {
  const environs: ProvinceCatalogEnvironEntry[] = [];
  const environOrdinalById = new Map<EnvironId, number>();
  const planetIds: PlanetId[] = [];
  const planetOrdinalById = new Map<PlanetId, number>();

  for (const sys of catalog.systems) {
    for (const planet of sys.planets) {
      const planetOrdinal = planetIds.length;
      planetIds.push(planet.id);
      planetOrdinalById.set(planet.id, planetOrdinal);
      for (const env of planet.environs) {
        const environOrdinal = environs.length;
        environs.push({
          environOrdinal,
          environId: env.id,
          planetOrdinal,
          planetId: planet.id,
          isHqEligible: env.isHqEligible !== false,
        });
        environOrdinalById.set(env.id, environOrdinal);
      }
    }
  }

  const transportIds: TransportId[] = [];
  const transportOrdinalById = new Map<TransportId, number>();
  for (const transport of catalog.transports) {
    const ord = transportIds.length;
    transportIds.push(transport.id);
    transportOrdinalById.set(transport.id, ord);
  }

  return {
    environs,
    environOrdinalById,
    planetIds,
    planetOrdinalById,
    transportIds,
    transportOrdinalById,
  };
}

// ---------------------------------------------------------------------------
// Exact Bit-Packing & Unpacking (8 B per hypothesis)
// ---------------------------------------------------------------------------

export function packCooldownHorizonBucket(cooldownRemainingPlayerTurns: number): number {
  if (!Number.isFinite(cooldownRemainingPlayerTurns) || cooldownRemainingPlayerTurns <= 0) {
    return 0;
  }
  return Math.min(Math.trunc(cooldownRemainingPlayerTurns), PROVINCE_HQ_COOLDOWN_BUCKET_CAP);
}

export function packDepartureProfileKey(input: {
  readonly inTransit: boolean;
  readonly courierEvasion?: number;
  readonly courierNav?: number;
  readonly courierDamagedOnDeparture?: boolean;
}): number {
  if (!input.inTransit) {
    return 0;
  }
  const colIdx = evasionToColumnIndex(input.courierEvasion ?? 0) & 0x07;
  const navClamped = Math.min(7, Math.max(0, Math.trunc(input.courierNav ?? 0))) & 0x07;
  const damagedBit = input.courierDamagedOnDeparture === true ? 1 : 0;
  return colIdx | (navClamped << 3) | (damagedBit << 6);
}

export function unpackDepartureProfileKey(key: number): {
  readonly evasionColumnIndex: number;
  readonly navRating: number;
  readonly damagedOnDeparture: boolean;
} {
  const byte = key & 0x7f;
  return {
    evasionColumnIndex: byte & 0x07,
    navRating: (byte >> 3) & 0x07,
    damagedOnDeparture: ((byte >> 6) & 0x01) === 1,
  };
}

export function packProvinceHqFlags(tuple: ProvinceHqHypothesisTuple): number {
  const reloc = Math.min(3, Math.max(0, Math.trunc(tuple.currentTurnRelocationCount))) & 0x03;
  return (
    (tuple.revealed ? 1 : 0) |
    (reloc << 1) |
    (tuple.courierDepartureDetected ? 1 << 3 : 0) |
    (tuple.courierAlreadyDetected ? 1 << 4 : 0) |
    (tuple.courierAttemptBreakOffOnArrival ? 1 << 5 : 0) |
    (tuple.courierInterruptedPendingCheckpoint ? 1 << 6 : 0)
  );
}

export function unpackProvinceHqFlags(flags: number): {
  readonly revealed: boolean;
  readonly currentTurnRelocationCount: number;
  readonly courierDepartureDetected: boolean;
  readonly courierAlreadyDetected: boolean;
  readonly courierAttemptBreakOffOnArrival: boolean;
  readonly courierInterruptedPendingCheckpoint: boolean;
} {
  const b = flags & 0x7f;
  return {
    revealed: (b & 0x01) !== 0,
    currentTurnRelocationCount: (b >> 1) & 0x03,
    courierDepartureDetected: (b & (1 << 3)) !== 0,
    courierAlreadyDetected: (b & (1 << 4)) !== 0,
    courierAttemptBreakOffOnArrival: (b & (1 << 5)) !== 0,
    courierInterruptedPendingCheckpoint: (b & (1 << 6)) !== 0,
  };
}

function normalizeTuple(raw: ProvinceHqHypothesisTuple): ProvinceHqHypothesisTuple {
  const inTransit = raw.inTransitDestOrdinalOrNull !== PROVINCE_HQ_NULL_ORDINAL;
  const environOrdinal =
    raw.environOrdinal === PROVINCE_HQ_NULL_ORDINAL
      ? PROVINCE_HQ_NULL_ORDINAL
      : Math.min(254, Math.max(0, Math.trunc(raw.environOrdinal)));
  const inTransitDestOrdinalOrNull = inTransit
    ? Math.min(254, Math.max(0, Math.trunc(raw.inTransitDestOrdinalOrNull)))
    : PROVINCE_HQ_NULL_ORDINAL;
  const courierTransportOrdinalOrNull =
    inTransit && raw.courierTransportOrdinalOrNull !== PROVINCE_HQ_NULL_ORDINAL
      ? Math.min(
          PROVINCE_HQ_MAX_TRANSPORT_ORDINAL,
          Math.max(0, Math.trunc(raw.courierTransportOrdinalOrNull)),
        )
      : PROVINCE_HQ_NULL_ORDINAL;
  const departureProfileKey = inTransit ? raw.departureProfileKey & 0x7f : 0;

  return {
    environOrdinal,
    revealed: Boolean(raw.revealed),
    cooldownHorizonBucket: packCooldownHorizonBucket(raw.cooldownHorizonBucket),
    inTransitDestOrdinalOrNull,
    currentTurnRelocationCount: Math.min(
      3,
      Math.max(0, Math.trunc(raw.currentTurnRelocationCount)),
    ),
    courierTransportOrdinalOrNull,
    departureProfileKey,
    courierDepartureDetected: inTransit ? Boolean(raw.courierDepartureDetected) : false,
    courierAlreadyDetected: inTransit ? Boolean(raw.courierAlreadyDetected) : false,
    courierAttemptBreakOffOnArrival: inTransit
      ? Boolean(raw.courierAttemptBreakOffOnArrival)
      : false,
    courierInterruptedPendingCheckpoint: inTransit
      ? Boolean(raw.courierInterruptedPendingCheckpoint)
      : false,
  };
}

/**
 * Canonical 11-field tuple ascending comparator.
 */
export function compareProvinceHqTuple(
  a: ProvinceHqHypothesisTuple,
  b: ProvinceHqHypothesisTuple,
): number {
  if (a.environOrdinal !== b.environOrdinal) return a.environOrdinal - b.environOrdinal;
  const revA = a.revealed ? 1 : 0;
  const revB = b.revealed ? 1 : 0;
  if (revA !== revB) return revA - revB;
  if (a.cooldownHorizonBucket !== b.cooldownHorizonBucket) {
    return a.cooldownHorizonBucket - b.cooldownHorizonBucket;
  }
  if (a.inTransitDestOrdinalOrNull !== b.inTransitDestOrdinalOrNull) {
    return a.inTransitDestOrdinalOrNull - b.inTransitDestOrdinalOrNull;
  }
  if (a.currentTurnRelocationCount !== b.currentTurnRelocationCount) {
    return a.currentTurnRelocationCount - b.currentTurnRelocationCount;
  }
  if (a.courierTransportOrdinalOrNull !== b.courierTransportOrdinalOrNull) {
    return a.courierTransportOrdinalOrNull - b.courierTransportOrdinalOrNull;
  }
  if (a.departureProfileKey !== b.departureProfileKey) {
    return a.departureProfileKey - b.departureProfileKey;
  }
  const depA = a.courierDepartureDetected ? 1 : 0;
  const depB = b.courierDepartureDetected ? 1 : 0;
  if (depA !== depB) return depA - depB;
  const alrA = a.courierAlreadyDetected ? 1 : 0;
  const alrB = b.courierAlreadyDetected ? 1 : 0;
  if (alrA !== alrB) return alrA - alrB;
  const boA = a.courierAttemptBreakOffOnArrival ? 1 : 0;
  const boB = b.courierAttemptBreakOffOnArrival ? 1 : 0;
  if (boA !== boB) return boA - boB;
  const intA = a.courierInterruptedPendingCheckpoint ? 1 : 0;
  const intB = b.courierInterruptedPendingCheckpoint ? 1 : 0;
  return intA - intB;
}

export function provinceHqTupleKey(tuple: ProvinceHqHypothesisTuple): string {
  const n = normalizeTuple(tuple);
  return (
    `${n.environOrdinal}|${packProvinceHqFlags(n)}|${n.cooldownHorizonBucket}|` +
    `${n.inTransitDestOrdinalOrNull}|${n.courierTransportOrdinalOrNull}|${n.departureProfileKey}`
  );
}

/**
 * Merges duplicate 11-field tuples, truncates to top `maxEntries` (default 256) by
 * descending weight with canonical 11-field tuple ascending tie-break, and renormalizes
 * integer weights to sum strictly to `65535` via largest-remainder rounding (breaking
 * equal fractional remainders strictly by canonical 11-field tuple ascending order).
 */
export function truncateAndRenormalizePosterior(
  entries: readonly ProvinceHqPosteriorEntry[],
  maxEntries = PROVINCE_HQ_BELIEF_MAX_ENTRIES,
): readonly ProvinceHqPosteriorEntry[] {
  const cap = Math.min(PROVINCE_HQ_BELIEF_MAX_ENTRIES, Math.max(1, Math.trunc(maxEntries)));
  const merged = new Map<string, { tuple: ProvinceHqHypothesisTuple; weight: number }>();

  for (const raw of entries) {
    if (!Number.isFinite(raw.weight) || raw.weight <= 0) {
      continue;
    }
    const tuple = normalizeTuple(raw);
    const key = provinceHqTupleKey(tuple);
    const prev = merged.get(key);
    if (prev === undefined) {
      merged.set(key, { tuple, weight: raw.weight });
    } else {
      prev.weight += raw.weight;
    }
  }

  const list = [...merged.values()];
  if (list.length === 0) {
    return [];
  }

  // Top-256 truncation: descending weight, then canonical 11-field tuple ascending tie-break.
  list.sort((a, b) => {
    if (b.weight !== a.weight) {
      return b.weight - a.weight;
    }
    return compareProvinceHqTuple(a.tuple, b.tuple);
  });

  const retained = list.slice(0, cap);

  // Largest-remainder renormalization to sum === 65535.
  // Use exact BigInt math when all retained weights are safe positive integers to avoid float drift.
  const allSafeInts = retained.every((r) => Number.isSafeInteger(r.weight) && r.weight > 0);
  const floors = new Array<number>(retained.length);
  const remaindersNum = new Array<number>(retained.length);
  const remaindersBig = allSafeInts ? new Array<bigint>(retained.length) : null;

  let floorSum = 0;
  if (allSafeInts && remaindersBig !== null) {
    let totalBig = 0n;
    for (const r of retained) {
      totalBig += BigInt(r.weight);
    }
    const targetBig = BigInt(PROVINCE_HQ_BELIEF_WEIGHT_SUM);
    for (let i = 0; i < retained.length; i += 1) {
      const scaled = BigInt(retained[i]!.weight) * targetBig;
      const fl = Number(scaled / totalBig);
      floors[i] = fl;
      remaindersBig[i] = scaled % totalBig;
      remaindersNum[i] = 0;
      floorSum += fl;
    }
  } else {
    let total = 0;
    for (const r of retained) {
      total += r.weight;
    }
    for (let i = 0; i < retained.length; i += 1) {
      const exact = (retained[i]!.weight / total) * PROVINCE_HQ_BELIEF_WEIGHT_SUM;
      const fl = Math.floor(exact);
      floors[i] = fl;
      remaindersNum[i] = exact - fl;
      floorSum += fl;
    }
  }

  const shortfall = PROVINCE_HQ_BELIEF_WEIGHT_SUM - floorSum;
  const order = retained.map((_, idx) => idx);
  order.sort((ia, ib) => {
    if (remaindersBig !== null) {
      const ra = remaindersBig[ia]!;
      const rb = remaindersBig[ib]!;
      if (rb !== ra) {
        return rb > ra ? 1 : -1;
      }
      return compareProvinceHqTuple(retained[ia]!.tuple, retained[ib]!.tuple);
    }
    const diff = remaindersNum[ib]! - remaindersNum[ia]!;
    if (Math.abs(diff) > 1e-12) {
      return diff > 0 ? 1 : -1;
    }
    return compareProvinceHqTuple(retained[ia]!.tuple, retained[ib]!.tuple);
  });

  for (let k = 0; k < shortfall; k += 1) {
    const idx = order[k]!;
    floors[idx] = (floors[idx] ?? 0) + 1;
  }

  const normalized: ProvinceHqPosteriorEntry[] = retained.map((item, idx) => ({
    ...item.tuple,
    weight: floors[idx]!,
  }));

  // Canonical final ordering: descending normalized weight, then canonical 11-field tuple ascending.
  normalized.sort((a, b) => {
    if (b.weight !== a.weight) {
      return b.weight - a.weight;
    }
    return compareProvinceHqTuple(a, b);
  });

  return normalized;
}

export function encodeProvinceHqPosteriorTable(
  entries: readonly ProvinceHqPosteriorEntry[],
): Uint8Array {
  if (entries.length > PROVINCE_HQ_BELIEF_MAX_ENTRIES) {
    throw new RangeError(
      `Province HQ posterior exceeds max ${PROVINCE_HQ_BELIEF_MAX_ENTRIES} entries (got ${entries.length}).`,
    );
  }
  const out = new Uint8Array(entries.length * PROVINCE_HQ_BELIEF_ENTRY_BYTES);
  const view = new DataView(out.buffer);
  for (let i = 0; i < entries.length; i += 1) {
    const e = normalizeTuple(entries[i]!);
    const weight = Math.min(PROVINCE_HQ_BELIEF_WEIGHT_SUM, Math.max(0, Math.trunc(entries[i]!.weight)));
    const off = i * PROVINCE_HQ_BELIEF_ENTRY_BYTES;
    out[off] = e.environOrdinal & 0xff;
    out[off + 1] = packProvinceHqFlags(e) & 0x7f;
    out[off + 2] = e.cooldownHorizonBucket & 0xff;
    out[off + 3] = e.inTransitDestOrdinalOrNull & 0xff;
    out[off + 4] = e.courierTransportOrdinalOrNull & 0xff;
    out[off + 5] = e.departureProfileKey & 0x7f;
    view.setUint16(off + 6, weight, false);
  }
  return out;
}

export function decodeProvinceHqPosteriorTable(bytes: Uint8Array): readonly ProvinceHqPosteriorEntry[] {
  if (bytes.byteLength % PROVINCE_HQ_BELIEF_ENTRY_BYTES !== 0) {
    throw new RangeError(
      `Invalid Province HQ posterior byte length ${bytes.byteLength} (must be multiple of 8).`,
    );
  }
  const count = bytes.byteLength / PROVINCE_HQ_BELIEF_ENTRY_BYTES;
  if (count > PROVINCE_HQ_BELIEF_MAX_ENTRIES) {
    throw new RangeError(
      `Province HQ posterior exceeds max ${PROVINCE_HQ_BELIEF_MAX_ENTRIES} entries (got ${count}).`,
    );
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out: ProvinceHqPosteriorEntry[] = [];
  for (let i = 0; i < count; i += 1) {
    const off = i * PROVINCE_HQ_BELIEF_ENTRY_BYTES;
    const environOrdinal = bytes[off]!;
    const flags = unpackProvinceHqFlags(bytes[off + 1]!);
    const cooldownHorizonBucket = packCooldownHorizonBucket(bytes[off + 2]!);
    const inTransitDestOrdinalOrNull = bytes[off + 3]!;
    const courierTransportOrdinalOrNull = bytes[off + 4]!;
    const departureProfileKey =
      inTransitDestOrdinalOrNull === PROVINCE_HQ_NULL_ORDINAL ? 0 : bytes[off + 5]! & 0x7f;
    const weight = view.getUint16(off + 6, false);
    out.push({
      environOrdinal,
      revealed: flags.revealed,
      cooldownHorizonBucket,
      inTransitDestOrdinalOrNull,
      currentTurnRelocationCount: flags.currentTurnRelocationCount,
      courierTransportOrdinalOrNull,
      departureProfileKey,
      courierDepartureDetected:
        inTransitDestOrdinalOrNull === PROVINCE_HQ_NULL_ORDINAL
          ? false
          : flags.courierDepartureDetected,
      courierAlreadyDetected:
        inTransitDestOrdinalOrNull === PROVINCE_HQ_NULL_ORDINAL
          ? false
          : flags.courierAlreadyDetected,
      courierAttemptBreakOffOnArrival:
        inTransitDestOrdinalOrNull === PROVINCE_HQ_NULL_ORDINAL
          ? false
          : flags.courierAttemptBreakOffOnArrival,
      courierInterruptedPendingCheckpoint:
        inTransitDestOrdinalOrNull === PROVINCE_HQ_NULL_ORDINAL
          ? false
          : flags.courierInterruptedPendingCheckpoint,
      weight,
    });
  }
  return out;
}

export function encodeCurrentTurnTreasuryTable(
  entries: readonly ProvinceHqTreasuryEntry[],
): Uint8Array {
  const dedup = new Map<number, ProvinceHqTreasuryEntry>();
  for (const entry of entries) {
    const rc = Math.min(3, Math.max(0, Math.trunc(entry.relocationCount)));
    dedup.set(rc, {
      relocationCount: rc,
      treasuryFp: Math.min(32767, Math.max(-32768, Math.trunc(entry.treasuryFp))),
      unobservedDebits: Math.min(65535, Math.max(0, Math.trunc(entry.unobservedDebits))),
    });
  }
  const sorted = [...dedup.values()].sort((a, b) => a.relocationCount - b.relocationCount);
  const byteLen = 1 + sorted.length * 5;
  if (byteLen > PROVINCE_HQ_BELIEF_MAX_TREASURY_BYTES) {
    throw new RangeError(
      `currentTurnTreasuryByHypothesis exceeds ${PROVINCE_HQ_BELIEF_MAX_TREASURY_BYTES} B.`,
    );
  }
  const out = new Uint8Array(byteLen);
  const view = new DataView(out.buffer);
  out[0] = sorted.length;
  for (let i = 0; i < sorted.length; i += 1) {
    const e = sorted[i]!;
    const off = 1 + i * 5;
    out[off] = e.relocationCount & 0x03;
    view.setInt16(off + 1, e.treasuryFp, false);
    view.setUint16(off + 3, e.unobservedDebits, false);
  }
  return out;
}

export function decodeCurrentTurnTreasuryTable(
  bytes: Uint8Array,
): readonly ProvinceHqTreasuryEntry[] {
  if (bytes.byteLength === 0 || bytes.byteLength > PROVINCE_HQ_BELIEF_MAX_TREASURY_BYTES) {
    throw new RangeError(
      `Invalid treasury table length ${bytes.byteLength} (must be 1..${PROVINCE_HQ_BELIEF_MAX_TREASURY_BYTES}).`,
    );
  }
  const count = bytes[0]!;
  if (bytes.byteLength !== 1 + count * 5) {
    throw new RangeError(
      `Treasury table length mismatch: count=${count}, bytes=${bytes.byteLength}.`,
    );
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out: ProvinceHqTreasuryEntry[] = [];
  for (let i = 0; i < count; i += 1) {
    const off = 1 + i * 5;
    out.push({
      relocationCount: bytes[off]! & 0x03,
      treasuryFp: view.getInt16(off + 1, false),
      unobservedDebits: view.getUint16(off + 3, false),
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Zero-Support Recovery (strictly from public observations, round-robin by location ordinal)
// ---------------------------------------------------------------------------

export interface ZeroSupportRecoveryInput {
  readonly observed: ObservedStateV2;
  readonly catalog: PublicCatalog;
  readonly survivingRelocationCounts?: readonly number[];
  readonly extraCooldownBuckets?: readonly number[];
  readonly maxEntries?: number;
}

function extractPublicHqFacts(observed: ObservedStateV2): {
  readonly hqExists: boolean;
  readonly destroyed: boolean;
  readonly excludedPlanetIds: ReadonlySet<PlanetId>;
  readonly immutableFacts: readonly ObservedHqImmutableFactV2[];
  readonly ownerKnownEnvironId: EnvironId | null;
  readonly ownerRevealed: boolean;
  readonly ownerCooldown: number;
  readonly ownerInTransitDestEnvironId: EnvironId | null;
  readonly ownerInTransitTransportId: TransportId | null;
  readonly ownerDepartureDetected: boolean;
  readonly ownerAlreadyDetected: boolean;
  readonly ownerAttemptBreakOffOnArrival: boolean;
  readonly ownerInterruptedPendingCheckpoint: boolean;
} {
  const hq = observed.hq;
  if (hq.mode === "disabled") {
    return {
      hqExists: false,
      destroyed: false,
      excludedPlanetIds: new Set(),
      immutableFacts: [],
      ownerKnownEnvironId: null,
      ownerRevealed: false,
      ownerCooldown: 0,
      ownerInTransitDestEnvironId: null,
      ownerInTransitTransportId: null,
      ownerDepartureDetected: false,
      ownerAlreadyDetected: false,
      ownerAttemptBreakOffOnArrival: false,
      ownerInterruptedPendingCheckpoint: false,
    };
  }
  if (hq.role === "insurgent") {
    return {
      hqExists: hq.locationEnvironId !== null && !hq.destroyed,
      destroyed: hq.destroyed,
      excludedPlanetIds: new Set(hq.excludedPlanetIds ?? []),
      immutableFacts: hq.immutableFacts ?? [],
      ownerKnownEnvironId: hq.locationEnvironId,
      ownerRevealed: hq.hqRevealed,
      ownerCooldown: hq.cooldownRemainingPlayerTurns,
      ownerInTransitDestEnvironId: hq.inTransit?.destinationEnvironId ?? null,
      ownerInTransitTransportId: hq.inTransit?.courierTransportId ?? null,
      ownerDepartureDetected: hq.inTransit?.departureDetected ?? false,
      ownerAlreadyDetected: hq.inTransit?.alreadyDetected ?? false,
      ownerAttemptBreakOffOnArrival: hq.inTransit?.attemptBreakOffOnArrival ?? false,
      ownerInterruptedPendingCheckpoint: hq.inTransit?.interruptedPendingCheckpoint ?? false,
    };
  }
  return {
    hqExists: hq.hqExists,
    destroyed: hq.destroyed,
    excludedPlanetIds: new Set(hq.excludedPlanetIds),
    immutableFacts: hq.mode === "relocatable_extension" ? hq.immutableFacts : [],
    ownerKnownEnvironId: hq.mode === "fixed_baseline" ? hq.disclosedLocationEnvironId : null,
    ownerRevealed: hq.mode === "fixed_baseline" && hq.disclosedLocationEnvironId !== null,
    ownerCooldown: 0,
    ownerInTransitDestEnvironId: null,
    ownerInTransitTransportId: null,
    ownerDepartureDetected: false,
    ownerAlreadyDetected: false,
    ownerAttemptBreakOffOnArrival: false,
    ownerInterruptedPendingCheckpoint: false,
  };
}

/**
 * Deterministic zero-support recovery BEFORE renormalization:
 * Reconstructs compatible 11-field tuples strictly from authorized public `observed.hq`,
 * `catalog`, and surviving treasury relocation-count keys, filling up to `maxEntries` (256)
 * round-robin across compatible locations ordered by canonical location ordinal before
 * canonical 11-field tuple ascending tie-break.
 */
export function recoverZeroSupportHypotheses(
  input: ZeroSupportRecoveryInput,
): readonly ProvinceHqPosteriorEntry[] {
  const cap = Math.min(
    PROVINCE_HQ_BELIEF_MAX_ENTRIES,
    Math.max(1, Math.trunc(input.maxEntries ?? PROVINCE_HQ_BELIEF_MAX_ENTRIES)),
  );
  const index = buildProvinceCatalogIndex(input.catalog);
  const pub = extractPublicHqFacts(input.observed);

  if (pub.destroyed || !pub.hqExists) {
    return truncateAndRenormalizePosterior(
      [
        {
          environOrdinal: PROVINCE_HQ_NULL_ORDINAL,
          revealed: false,
          cooldownHorizonBucket: 0,
          inTransitDestOrdinalOrNull: PROVINCE_HQ_NULL_ORDINAL,
          currentTurnRelocationCount: 0,
          courierTransportOrdinalOrNull: PROVINCE_HQ_NULL_ORDINAL,
          departureProfileKey: 0,
          courierDepartureDetected: false,
          courierAlreadyDetected: false,
          courierAttemptBreakOffOnArrival: false,
          courierInterruptedPendingCheckpoint: false,
          weight: 1,
        },
      ],
      cap,
    );
  }

  // Owner branch (Insurgent) or fixed_baseline disclosed location: exact authorized singleton.
  if (pub.ownerKnownEnvironId !== null) {
    const envOrd = index.environOrdinalById.get(pub.ownerKnownEnvironId);
    if (envOrd !== undefined) {
      const destOrd =
        pub.ownerInTransitDestEnvironId !== null
          ? (index.environOrdinalById.get(pub.ownerInTransitDestEnvironId) ??
            PROVINCE_HQ_NULL_ORDINAL)
          : PROVINCE_HQ_NULL_ORDINAL;
      const transportOrd =
        destOrd !== PROVINCE_HQ_NULL_ORDINAL && pub.ownerInTransitTransportId !== null
          ? (index.transportOrdinalById.get(pub.ownerInTransitTransportId) ??
            PROVINCE_HQ_NULL_ORDINAL)
          : PROVINCE_HQ_NULL_ORDINAL;
      return truncateAndRenormalizePosterior(
        [
          {
            environOrdinal: envOrd,
            revealed: pub.ownerRevealed,
            cooldownHorizonBucket: packCooldownHorizonBucket(pub.ownerCooldown),
            inTransitDestOrdinalOrNull: destOrd,
            currentTurnRelocationCount: input.survivingRelocationCounts?.[0] ?? 0,
            courierTransportOrdinalOrNull: transportOrd,
            departureProfileKey: 0,
            courierDepartureDetected: pub.ownerDepartureDetected,
            courierAlreadyDetected: pub.ownerAlreadyDetected,
            courierAttemptBreakOffOnArrival: pub.ownerAttemptBreakOffOnArrival,
            courierInterruptedPendingCheckpoint: pub.ownerInterruptedPendingCheckpoint,
            weight: 1,
          },
        ],
        cap,
      );
    }
  }

  // Public Hegemony recovery under relocatable_extension:
  // Gather compatible environs ordered by canonical environOrdinal.
  const excludedEnvirons = new Set<EnvironId>();
  const confirmedEnvirons = new Set<EnvironId>();
  for (const fact of pub.immutableFacts) {
    if (fact.kind === "planet_excluded" && fact.planetId !== undefined) {
      for (const env of index.environs) {
        if (env.planetId === fact.planetId) {
          excludedEnvirons.add(env.environId);
        }
      }
    } else if (fact.kind === "hq_confirmed" && fact.environId !== undefined) {
      confirmedEnvirons.add(fact.environId);
    }
  }

  const compatibleLocations = index.environs.filter(
    (env) =>
      env.isHqEligible &&
      !pub.excludedPlanetIds.has(env.planetId) &&
      !excludedEnvirons.has(env.environId),
  );

  // If every environ was excluded by contradictory public data, fall back to all HQ-eligible environs.
  const locationPool =
    compatibleLocations.length > 0
      ? compatibleLocations
      : index.environs.filter((env) => env.isHqEligible);

  if (locationPool.length === 0) {
    return [];
  }

  const cooldownCfg = getHqCooldownConfig("province", input.catalog.ruleset);
  const cooldownBuckets = [
    ...new Set(
      [
        0,
        packCooldownHorizonBucket(cooldownCfg.interruptedCooldown),
        packCooldownHorizonBucket(cooldownCfg.normalCooldown),
        ...(input.extraCooldownBuckets ?? []).map(packCooldownHorizonBucket),
      ].sort((a, b) => a - b),
    ),
  ];

  const relocCounts =
    input.survivingRelocationCounts !== undefined && input.survivingRelocationCounts.length > 0
      ? [
          ...new Set(
            input.survivingRelocationCounts.map((c) => Math.min(3, Math.max(0, Math.trunc(c)))),
          ),
        ].sort((a, b) => a - b)
      : [0];

  // Build per-location candidate queues in canonical 11-field tuple ascending order.
  const queuesByLocation: ProvinceHqHypothesisTuple[][] = [];
  for (const loc of locationPool) {
    const revealedOptions = confirmedEnvirons.has(loc.environId) ? [true, false] : [false];
    const tuples: ProvinceHqHypothesisTuple[] = [];
    for (const revealed of revealedOptions) {
      for (const cooldownHorizonBucket of cooldownBuckets) {
        for (const currentTurnRelocationCount of relocCounts) {
          tuples.push({
            environOrdinal: loc.environOrdinal,
            revealed,
            cooldownHorizonBucket,
            inTransitDestOrdinalOrNull: PROVINCE_HQ_NULL_ORDINAL,
            currentTurnRelocationCount,
            courierTransportOrdinalOrNull: PROVINCE_HQ_NULL_ORDINAL,
            departureProfileKey: 0,
            courierDepartureDetected: false,
            courierAlreadyDetected: false,
            courierAttemptBreakOffOnArrival: false,
            courierInterruptedPendingCheckpoint: false,
          });
        }
      }
    }
    tuples.sort(compareProvinceHqTuple);
    queuesByLocation.push(tuples);
  }

  // Round-robin across compatible locations ordered by canonical location ordinal until `cap` slots are filled.
  const selected: ProvinceHqPosteriorEntry[] = [];
  const cursors = new Array<number>(queuesByLocation.length).fill(0);
  let progressed = true;
  while (selected.length < cap && progressed) {
    progressed = false;
    for (let locIdx = 0; locIdx < queuesByLocation.length && selected.length < cap; locIdx += 1) {
      const queue = queuesByLocation[locIdx]!;
      const cur = cursors[locIdx]!;
      if (cur < queue.length) {
        selected.push({ ...queue[cur]!, weight: 1 });
        cursors[locIdx] = cur + 1;
        progressed = true;
      }
    }
  }

  return truncateAndRenormalizePosterior(selected, cap);
}

// ---------------------------------------------------------------------------
// UTF-8 helpers (pure ES2023, zero Node/DOM globals)
// ---------------------------------------------------------------------------

function encodeUtf8Bounded(str: string, maxBytes: number): Uint8Array {
  const bytes: number[] = [];
  for (let i = 0; i < str.length; i += 1) {
    let code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const low = str.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00);
        i += 1;
      }
    }
    const chunk: number[] =
      code < 0x80
        ? [code]
        : code < 0x800
          ? [0xc0 | (code >> 6), 0x80 | (code & 0x3f)]
          : code < 0x10000
            ? [0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f)]
            : [
                0xf0 | (code >> 18),
                0x80 | ((code >> 12) & 0x3f),
                0x80 | ((code >> 6) & 0x3f),
                0x80 | (code & 0x3f),
              ];
    if (bytes.length + chunk.length > maxBytes) {
      break;
    }
    for (const b of chunk) {
      bytes.push(b);
    }
  }
  return new Uint8Array(bytes);
}

function decodeUtf8(bytes: Uint8Array): string {
  let out = "";
  let i = 0;
  while (i < bytes.length) {
    const b0 = bytes[i++]!;
    if (b0 < 0x80) {
      out += String.fromCharCode(b0);
    } else if ((b0 & 0xe0) === 0xc0 && i < bytes.length) {
      const b1 = bytes[i++]!;
      out += String.fromCharCode(((b0 & 0x1f) << 6) | (b1 & 0x3f));
    } else if ((b0 & 0xf0) === 0xe0 && i + 1 < bytes.length) {
      const b1 = bytes[i++]!;
      const b2 = bytes[i++]!;
      out += String.fromCharCode(((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f));
    } else if ((b0 & 0xf8) === 0xf0 && i + 2 < bytes.length) {
      const b1 = bytes[i++]!;
      const b2 = bytes[i++]!;
      const b3 = bytes[i++]!;
      const cp =
        (((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f)) - 0x10000;
      out += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// ProvinceBeliefTracker
// ---------------------------------------------------------------------------

export interface ProvinceBeliefTrackerOptions {
  readonly agentSeed?: string;
  readonly initialTreasuryFp?: number;
}

export class ProvinceBeliefTracker {
  readonly #observerRole: Role;
  #turn = 1;
  #obsSeq = 0;
  #prngCounter = 0;
  #strategyCursor = 0;
  #relocationBoundaryCrossed = false;
  #agentSeed: string;
  #posterior: readonly ProvinceHqPosteriorEntry[] = [];
  #treasuryByRelocationCount = new Map<number, ProvinceHqTreasuryEntry>();

  constructor(observerRole: Role, options?: ProvinceBeliefTrackerOptions) {
    this.#observerRole = observerRole;
    this.#agentSeed = options?.agentSeed ?? `province_hq_${observerRole}`;
    this.#treasuryByRelocationCount.set(0, {
      relocationCount: 0,
      treasuryFp: options?.initialTreasuryFp ?? 0,
      unobservedDebits: 0,
    });
  }

  get observerRole(): Role {
    return this.#observerRole;
  }

  get turn(): number {
    return this.#turn;
  }

  get obsSeq(): number {
    return this.#obsSeq;
  }

  get prngCounter(): number {
    return this.#prngCounter;
  }

  get strategyCursor(): number {
    return this.#strategyCursor;
  }

  get relocationBoundaryCrossed(): boolean {
    return this.#relocationBoundaryCrossed;
  }

  setStrategyCursor(cursor: number): void {
    this.#strategyCursor = Math.min(65535, Math.max(0, Math.trunc(cursor)));
  }

  setTreasuryForRelocationCount(
    relocationCount: number,
    treasuryFp: number,
    unobservedDebits?: number,
  ): void {
    const rc = Math.min(3, Math.max(0, Math.trunc(relocationCount)));
    const defaultDebits = rc * getHqRelocationCost("province");
    this.#treasuryByRelocationCount.set(rc, {
      relocationCount: rc,
      treasuryFp: Math.min(32767, Math.max(-32768, Math.trunc(treasuryFp))),
      unobservedDebits: Math.min(
        65535,
        Math.max(0, Math.trunc(unobservedDebits ?? defaultDebits)),
      ),
    });
  }

  /**
   * Resets per-turn relocation counts to `0` and clears prior-turn treasury hypotheses
   * at a turn boundary.
   */
  onTurnBoundary(newTurn: number, baseTreasuryFp = 0): void {
    this.#turn = Math.max(1, Math.trunc(newTurn));
    this.#relocationBoundaryCrossed = false;
    this.#treasuryByRelocationCount.clear();
    this.#treasuryByRelocationCount.set(0, {
      relocationCount: 0,
      treasuryFp: Math.min(32767, Math.max(-32768, Math.trunc(baseTreasuryFp))),
      unobservedDebits: 0,
    });
    if (this.#posterior.length > 0) {
      this.#posterior = truncateAndRenormalizePosterior(
        this.#posterior.map((entry) => ({
          ...entry,
          currentTurnRelocationCount: 0,
        })),
      );
    }
  }

  /**
   * Replaces posterior with raw entries, running deterministic zero-support recovery
   * BEFORE top-256 truncation and `65535` largest-remainder renormalization when no
   * positive-weight hypotheses survive.
   */
  setRawPosterior(
    entries: readonly ProvinceHqPosteriorEntry[],
    recoveryContext?: { readonly observed: ObservedStateV2; readonly catalog: PublicCatalog },
  ): void {
    const positive = entries.filter((e) => Number.isFinite(e.weight) && e.weight > 0);
    if (positive.length === 0) {
      if (recoveryContext !== undefined) {
        this.#posterior = recoverZeroSupportHypotheses({
          observed: recoveryContext.observed,
          catalog: recoveryContext.catalog,
          survivingRelocationCounts: [...this.#treasuryByRelocationCount.keys()],
        });
      } else {
        this.#posterior = [];
      }
      return;
    }
    this.#posterior = truncateAndRenormalizePosterior(positive);
  }

  /**
   * Updates the bounded joint posterior strictly from authorized public `ObservedStateV2`,
   * `PublicCatalog`, and optional `ObservationEvent`s. Never inspects hidden state.
   */
  update(
    observed: ObservedStateV2,
    catalog: PublicCatalog,
    events: readonly ObservationEvent[] = [],
  ): void {
    if (observed.turn > this.#turn) {
      this.onTurnBoundary(observed.turn);
    }
    this.#obsSeq = Math.max(this.#obsSeq, observed.obsSeq);

    const index = buildProvinceCatalogIndex(catalog);
    const pub = extractPublicHqFacts(observed);

    // Owner view (Insurgent) or fixed_baseline disclosed view: exact authoritative public/owner state.
    if (pub.destroyed || !pub.hqExists || pub.ownerKnownEnvironId !== null) {
      this.#posterior = recoverZeroSupportHypotheses({
        observed,
        catalog,
        survivingRelocationCounts: [...this.#treasuryByRelocationCount.keys()],
      });
      return;
    }

    // Bootstrap prior if empty.
    if (this.#posterior.length === 0) {
      this.#posterior = recoverZeroSupportHypotheses({
        observed,
        catalog,
        survivingRelocationCounts: [...this.#treasuryByRelocationCount.keys()],
      });
    }

    // Apply public courier-related events (strictly via isCourierTransitIrreversiblyInterrupted).
    for (const evt of events) {
      const body = evt.body;
      const courierEvt: CourierEvent = {
        ...(typeof body["transportId"] === "string" ? { transportId: body["transportId"] } : {}),
        ...(typeof body["ownerOperativeId"] === "string" || body["ownerOperativeId"] === null
          ? { ownerOperativeId: body["ownerOperativeId"] as string | null }
          : {}),
        ...(typeof body["zone"] === "string" ? { zone: body["zone"] } : {}),
        ...(typeof body["status"] === "string" ? { status: body["status"] } : {}),
        ...(typeof body["operativeId"] === "string" ? { operativeId: body["operativeId"] } : {}),
        ...(typeof body["damaged"] === "boolean" ? { damaged: body["damaged"] } : {}),
        ...(typeof body["lane"] === "string" ? { lane: body["lane"] } : {}),
      };
      this.applyCourierEvent(courierEvt, catalog);
    }

    // Filter out hypotheses contradicted by public excluded planets.
    const excludedEnvOrdinals = new Set<number>();
    for (const env of index.environs) {
      if (pub.excludedPlanetIds.has(env.planetId) || !env.isHqEligible) {
        excludedEnvOrdinals.add(env.environOrdinal);
      }
    }

    // Apply latest public confirmation / negative sweep weighting.
    const confirmedOrdinals = new Set<number>();
    for (const fact of pub.immutableFacts) {
      if (fact.kind === "hq_confirmed" && fact.environId !== undefined) {
        const ord = index.environOrdinalById.get(fact.environId);
        if (ord !== undefined) {
          confirmedOrdinals.add(ord);
        }
      }
    }

    const surviving: ProvinceHqPosteriorEntry[] = [];
    for (const entry of this.#posterior) {
      if (
        entry.environOrdinal === PROVINCE_HQ_NULL_ORDINAL ||
        excludedEnvOrdinals.has(entry.environOrdinal)
      ) {
        continue;
      }
      const boost = confirmedOrdinals.has(entry.environOrdinal) ? 4 : 1;
      surviving.push({
        ...entry,
        revealed: entry.revealed || confirmedOrdinals.has(entry.environOrdinal),
        weight: entry.weight * boost,
      });
    }

    // Deterministic zero-support recovery BEFORE renormalization.
    if (surviving.length === 0) {
      this.#posterior = recoverZeroSupportHypotheses({
        observed,
        catalog,
        survivingRelocationCounts: [...this.#treasuryByRelocationCount.keys()],
      });
      return;
    }

    this.#posterior = truncateAndRenormalizePosterior(surviving);
  }

  /**
   * Latches `courierInterruptedPendingCheckpoint` strictly via the shared pure predicate
   * `isCourierTransitIrreversiblyInterrupted(event, transit)` from `engine/rules/queries/hq-facts.ts`.
   * Non-fatal transport damage or transient destination occupation NEVER latches interruption.
   */
  applyCourierEvent(
    event: CourierEvent,
    catalog: PublicCatalog,
    pilotIdByTransportOrdinal?: Readonly<Record<number, string>>,
  ): number {
    if (this.#posterior.length === 0) {
      return 0;
    }
    const index = buildProvinceCatalogIndex(catalog);
    let latchedCount = 0;
    const updated: ProvinceHqPosteriorEntry[] = [];

    for (const entry of this.#posterior) {
      if (
        entry.inTransitDestOrdinalOrNull === PROVINCE_HQ_NULL_ORDINAL ||
        entry.courierTransportOrdinalOrNull === PROVINCE_HQ_NULL_ORDINAL ||
        entry.courierInterruptedPendingCheckpoint
      ) {
        updated.push(entry);
        continue;
      }
      const transportId = index.transportIds[entry.courierTransportOrdinalOrNull];
      if (transportId === undefined) {
        updated.push(entry);
        continue;
      }
      const pilotId = pilotIdByTransportOrdinal?.[entry.courierTransportOrdinalOrNull] ?? "";
      const interrupted = isCourierTransitIrreversiblyInterrupted(event, {
        transportId,
        pilotId,
      });
      if (interrupted) {
        latchedCount += 1;
        updated.push({
          ...entry,
          courierInterruptedPendingCheckpoint: true,
        });
      } else {
        updated.push(entry);
      }
    }

    if (latchedCount > 0) {
      this.#posterior = truncateAndRenormalizePosterior(updated);
    }
    return latchedCount;
  }

  /**
   * Resolves pending courier transits at the Control Checkpoint:
   * - If `courierInterruptedPendingCheckpoint` is true or destination is blocked, transit fails
   *   and cooldown resets to `interruptedCooldown`.
   * - Otherwise transit completes to `inTransitDestOrdinalOrNull` and cooldown resets to `normalCooldown`.
   */
  onControlCheckpoint(
    catalog: PublicCatalog,
    blockedDestOrdinals: ReadonlySet<number> = new Set(),
  ): void {
    if (this.#posterior.length === 0) {
      return;
    }
    const cooldownCfg = getHqCooldownConfig("province", catalog.ruleset);
    const normalBucket = packCooldownHorizonBucket(cooldownCfg.normalCooldown);
    const interruptedBucket = packCooldownHorizonBucket(cooldownCfg.interruptedCooldown);

    const next: ProvinceHqPosteriorEntry[] = [];
    for (const entry of this.#posterior) {
      if (entry.inTransitDestOrdinalOrNull === PROVINCE_HQ_NULL_ORDINAL) {
        next.push({
          ...entry,
          cooldownHorizonBucket: packCooldownHorizonBucket(
            Math.max(0, entry.cooldownHorizonBucket - 1),
          ),
        });
        continue;
      }
      const blocked =
        entry.courierInterruptedPendingCheckpoint ||
        blockedDestOrdinals.has(entry.inTransitDestOrdinalOrNull);
      if (blocked) {
        next.push({
          ...entry,
          cooldownHorizonBucket: interruptedBucket,
          inTransitDestOrdinalOrNull: PROVINCE_HQ_NULL_ORDINAL,
          courierTransportOrdinalOrNull: PROVINCE_HQ_NULL_ORDINAL,
          departureProfileKey: 0,
          courierDepartureDetected: false,
          courierAlreadyDetected: false,
          courierAttemptBreakOffOnArrival: false,
          courierInterruptedPendingCheckpoint: false,
        });
      } else {
        next.push({
          ...entry,
          environOrdinal: entry.inTransitDestOrdinalOrNull,
          revealed: false,
          cooldownHorizonBucket: normalBucket,
          inTransitDestOrdinalOrNull: PROVINCE_HQ_NULL_ORDINAL,
          courierTransportOrdinalOrNull: PROVINCE_HQ_NULL_ORDINAL,
          departureProfileKey: 0,
          courierDepartureDetected: false,
          courierAlreadyDetected: false,
          courierAttemptBreakOffOnArrival: false,
          courierInterruptedPendingCheckpoint: false,
        });
      }
    }

    this.#relocationBoundaryCrossed = true;
    this.#posterior = truncateAndRenormalizePosterior(next);
  }

  getPosterior(): readonly ProvinceHqPosteriorEntry[] {
    return this.#posterior;
  }

  getCurrentTurnTreasuryByHypothesis(): readonly ProvinceHqTreasuryEntry[] {
    return [...this.#treasuryByRelocationCount.values()].sort(
      (a, b) => a.relocationCount - b.relocationCount,
    );
  }

  getPosteriorByteLength(): number {
    return this.#posterior.length * PROVINCE_HQ_BELIEF_ENTRY_BYTES;
  }

  getTreasuryByteLength(): number {
    return encodeCurrentTurnTreasuryTable(this.getCurrentTurnTreasuryByHypothesis()).byteLength;
  }

  getContinuationByteLength(): number {
    return this.serializeContinuation().byteLength;
  }

  /**
   * Deterministically samples a `BeliefParticle` (compatible with existing `BeliefParticle`)
   * plus companion 11-field tuple & correlated treasury metadata.
   */
  sampleBeliefParticle(rng: AgentRng, catalog: PublicCatalog): ProvinceBeliefSample {
    if (this.#posterior.length === 0) {
      throw new RangeError("Cannot sample BeliefParticle from empty ProvinceBeliefTracker posterior.");
    }
    const index = buildProvinceCatalogIndex(catalog);
    let totalWeight = 0;
    for (const e of this.#posterior) {
      totalWeight += e.weight;
    }
    const ticket = rng.nextInt(Math.max(1, totalWeight));
    this.#prngCounter += 1;

    let acc = 0;
    let chosen = this.#posterior[this.#posterior.length - 1]!;
    for (const e of this.#posterior) {
      acc += e.weight;
      if (ticket < acc) {
        chosen = e;
        break;
      }
    }

    const locEntry =
      chosen.environOrdinal === PROVINCE_HQ_NULL_ORDINAL
        ? undefined
        : index.environs[chosen.environOrdinal];
    const destEntry =
      chosen.inTransitDestOrdinalOrNull === PROVINCE_HQ_NULL_ORDINAL
        ? undefined
        : index.environs[chosen.inTransitDestOrdinalOrNull];
    const transportId =
      chosen.courierTransportOrdinalOrNull === PROVINCE_HQ_NULL_ORDINAL
        ? null
        : (index.transportIds[chosen.courierTransportOrdinalOrNull] ?? null);

    const treasuryEntry = this.#treasuryByRelocationCount.get(chosen.currentTurnRelocationCount);
    const unobservedRelocationDebits =
      treasuryEntry?.unobservedDebits ??
      chosen.currentTurnRelocationCount * getHqRelocationCost("province");
    const treasuryFp = treasuryEntry?.treasuryFp ?? 0;

    const particle: BeliefParticle = {
      hqLocationEnvironId: locEntry?.environId ?? null,
      hqLocationPlanetId: locEntry?.planetId ?? null,
      hqRevealed: chosen.revealed,
      hqInTransitDestinationEnvironId: destEntry?.environId ?? null,
      hqInTransitDestinationPlanetId: destEntry?.planetId ?? null,
      hqCooldownRemainingPlayerTurns: chosen.cooldownHorizonBucket,
      unobservedRelocationDebits,
    };

    return {
      particle,
      hypothesis: chosen,
      treasuryFp,
      unobservedRelocationDebits,
      courierTransportId: transportId,
      courierDepartureProfile:
        chosen.inTransitDestOrdinalOrNull === PROVINCE_HQ_NULL_ORDINAL
          ? null
          : unpackDepartureProfileKey(chosen.departureProfileKey),
    };
  }

  sampleBeliefParticles(
    count: number,
    rng: AgentRng,
    catalog: PublicCatalog,
  ): readonly ProvinceBeliefSample[] {
    const n = Math.max(0, Math.trunc(count));
    const samples: ProvinceBeliefSample[] = [];
    for (let i = 0; i < n; i += 1) {
      samples.push(this.sampleBeliefParticle(rng, catalog));
    }
    return samples;
  }

  /**
   * Serializes the full tracker continuation into a compact binary buffer:
   * - Header + seed: `<= 64 B`
   * - Posterior table: `<= 2,048 B` (`<= 256 x 8 B`)
   * - Treasury table: `<= 64 B`
   * - Total: `<= 2,176 B` (`<= 4,096 B` `agentContinuation` budget).
   */
  serializeContinuation(): Uint8Array {
    const seedBytes = encodeUtf8Bounded(this.#agentSeed, MAX_AGENT_SEED_BYTES);
    const posteriorBytes = encodeProvinceHqPosteriorTable(this.#posterior);
    const treasuryBytes = encodeCurrentTurnTreasuryTable(this.getCurrentTurnTreasuryByHypothesis());

    const totalBytes =
      CONTINUATION_FIXED_HEADER_BYTES +
      seedBytes.byteLength +
      treasuryBytes.byteLength +
      posteriorBytes.byteLength;

    if (posteriorBytes.byteLength > PROVINCE_HQ_BELIEF_MAX_POSTERIOR_BYTES) {
      throw new RangeError(
        `Posterior table ${posteriorBytes.byteLength} B exceeds ${PROVINCE_HQ_BELIEF_MAX_POSTERIOR_BYTES} B.`,
      );
    }
    if (treasuryBytes.byteLength > PROVINCE_HQ_BELIEF_MAX_TREASURY_BYTES) {
      throw new RangeError(
        `Treasury table ${treasuryBytes.byteLength} B exceeds ${PROVINCE_HQ_BELIEF_MAX_TREASURY_BYTES} B.`,
      );
    }
    if (totalBytes > PROVINCE_HQ_BELIEF_MAX_CONTINUATION_BYTES) {
      throw new RangeError(
        `Continuation ${totalBytes} B exceeds ${PROVINCE_HQ_BELIEF_MAX_CONTINUATION_BYTES} B.`,
      );
    }

    const out = new Uint8Array(totalBytes);
    const view = new DataView(out.buffer);
    out[0] = PROVINCE_HQ_CONTINUATION_VERSION;
    out[1] = this.#observerRole === "hegemony" ? 1 : 0;
    view.setUint16(2, Math.min(65535, this.#turn), false);
    view.setUint32(4, this.#obsSeq >>> 0, false);
    view.setUint32(8, this.#prngCounter >>> 0, false);
    view.setUint16(12, Math.min(65535, this.#strategyCursor), false);
    out[14] = this.#relocationBoundaryCrossed ? 1 : 0;
    view.setUint16(15, this.#posterior.length, false);
    out[17] = treasuryBytes.byteLength;
    out[18] = seedBytes.byteLength;

    let offset = CONTINUATION_FIXED_HEADER_BYTES;
    out.set(seedBytes, offset);
    offset += seedBytes.byteLength;
    out.set(treasuryBytes, offset);
    offset += treasuryBytes.byteLength;
    out.set(posteriorBytes, offset);
    return out;
  }

  deserializeContinuation(bytes: Uint8Array): void {
    if (bytes.byteLength < CONTINUATION_FIXED_HEADER_BYTES) {
      throw new RangeError(`Truncated ProvinceBeliefTracker continuation (${bytes.byteLength} B).`);
    }
    if (bytes.byteLength > PROVINCE_HQ_BELIEF_CONTINUATION_BUDGET_BYTES) {
      throw new RangeError(
        `ProvinceBeliefTracker continuation (${bytes.byteLength} B) exceeds ${PROVINCE_HQ_BELIEF_CONTINUATION_BUDGET_BYTES} B budget.`,
      );
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const version = bytes[0]!;
    if (version !== PROVINCE_HQ_CONTINUATION_VERSION) {
      throw new RangeError(`Unsupported ProvinceBeliefTracker continuation version ${version}.`);
    }
    const role: Role = bytes[1] === 1 ? "hegemony" : "insurgent";
    if (role !== this.#observerRole) {
      throw new RangeError(
        `Cannot restore "${role}" ProvinceBeliefTracker continuation into "${this.#observerRole}" tracker.`,
      );
    }
    const turn = view.getUint16(2, false);
    const obsSeq = view.getUint32(4, false);
    const prngCounter = view.getUint32(8, false);
    const strategyCursor = view.getUint16(12, false);
    const relocationBoundaryCrossed = bytes[14] === 1;
    const posteriorCount = view.getUint16(15, false);
    const treasuryLen = bytes[17]!;
    const seedLen = bytes[18]!;

    const expectedLen =
      CONTINUATION_FIXED_HEADER_BYTES +
      seedLen +
      treasuryLen +
      posteriorCount * PROVINCE_HQ_BELIEF_ENTRY_BYTES;
    if (bytes.byteLength !== expectedLen) {
      throw new RangeError(
        `ProvinceBeliefTracker continuation length mismatch: expected ${expectedLen} B, got ${bytes.byteLength} B.`,
      );
    }

    let offset = CONTINUATION_FIXED_HEADER_BYTES;
    const seedBytes = bytes.subarray(offset, offset + seedLen);
    offset += seedLen;
    const treasuryBytes = bytes.subarray(offset, offset + treasuryLen);
    offset += treasuryLen;
    const posteriorBytes = bytes.subarray(
      offset,
      offset + posteriorCount * PROVINCE_HQ_BELIEF_ENTRY_BYTES,
    );

    const decodedTreasury = decodeCurrentTurnTreasuryTable(treasuryBytes);
    const decodedPosterior = decodeProvinceHqPosteriorTable(posteriorBytes);

    this.#turn = turn;
    this.#obsSeq = obsSeq;
    this.#prngCounter = prngCounter;
    this.#strategyCursor = strategyCursor;
    this.#relocationBoundaryCrossed = relocationBoundaryCrossed;
    this.#agentSeed = decodeUtf8(seedBytes);
    this.#treasuryByRelocationCount.clear();
    for (const entry of decodedTreasury) {
      this.#treasuryByRelocationCount.set(entry.relocationCount, entry);
    }
    this.#posterior = decodedPosterior;
  }

  snapshot(): ProvinceBeliefContinuationSnapshot {
    const continuationBytes = this.serializeContinuation();
    const treasuryEntries = this.getCurrentTurnTreasuryByHypothesis();
    return {
      version: 1,
      observerRole: this.#observerRole,
      turn: this.#turn,
      obsSeq: this.#obsSeq,
      prngCounter: this.#prngCounter,
      strategyCursor: this.#strategyCursor,
      relocationBoundaryCrossed: this.#relocationBoundaryCrossed,
      agentSeed: this.#agentSeed,
      posterior: this.#posterior.map((e) => ({ ...e })),
      currentTurnTreasuryByHypothesis: treasuryEntries.map((e) => ({ ...e })),
      posteriorByteLength: this.getPosteriorByteLength(),
      treasuryByteLength: this.getTreasuryByteLength(),
      continuationByteLength: continuationBytes.byteLength,
    };
  }

  restore(snapshot: ProvinceBeliefContinuationSnapshot): void {
    if (snapshot.observerRole !== this.#observerRole) {
      throw new RangeError(
        `Cannot restore "${snapshot.observerRole}" ProvinceBeliefTracker snapshot into "${this.#observerRole}" tracker.`,
      );
    }
    this.#turn = snapshot.turn;
    this.#obsSeq = snapshot.obsSeq;
    this.#prngCounter = snapshot.prngCounter;
    this.#strategyCursor = snapshot.strategyCursor;
    this.#relocationBoundaryCrossed = snapshot.relocationBoundaryCrossed;
    this.#agentSeed = snapshot.agentSeed;
    this.#treasuryByRelocationCount.clear();
    for (const entry of snapshot.currentTurnTreasuryByHypothesis) {
      this.#treasuryByRelocationCount.set(entry.relocationCount, { ...entry });
    }
    this.#posterior = snapshot.posterior.map((e) => ({ ...e }));
  }
}
