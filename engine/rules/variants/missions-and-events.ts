/**
 * Pure behavioral evaluators for Extended Overhaul mission, event & secret variants:
 * - `VAR-EO-04` `diceBasedMissionResolution`
 * - `VAR-EO-05` `expandedMissionEventsAndAbortShield`
 * - `VAR-EO-11` `revisedSecretsAndEvents`
 */

import type { MissionCode } from "../../core/ids.js";
import type { ResolvedVariants } from "./resolver.js";

// ---------------------------------------------------------------------------
// Shared Types & 4-State (VAR-EO-04, VAR-EO-05) Matrix
// ---------------------------------------------------------------------------

export type ActionSection = "urban" | "wild" | "special";

export type ExpandedMissionEventKind =
  | "gain_ally"
  | "find_possession"
  | "no_abort_mission";

export interface MissionVariantMatrixState {
  readonly resolutionMode: "card_deck" | "dice_table_36";
  readonly usesExpandedDiceRows: boolean;
  readonly expandedEventsEnabled: boolean;
  readonly abortShieldEnabled: boolean;
}

/**
 * Evaluates the exact 4-state `(VAR-EO-04, VAR-EO-05)` behavior matrix:
 * - `(false, false)`: standard card deck, expanded events disabled.
 * - `(true, false)`: 36-row ordered-2d6 table using `expandedDiceRows` mission
 *   letters; the 3 expanded events are ignored.
 * - `(false, true)`: card deck mode enabling `abortShieldActive` and expanded
 *   event handlers for any campaign card declaring them.
 * - `(true, true)`: 36-row ordered-2d6 table executing expanded events during
 *   both ordinary and bonus rolls (still ignored on orbital rescue `J`).
 */
export function evaluateMissionVariantMatrix(
  resolved: ResolvedVariants,
): MissionVariantMatrixState {
  const dice = resolved.active["VAR-EO-04"];
  const expanded = resolved.active["VAR-EO-05"];
  return Object.freeze({
    resolutionMode: dice ? "dice_table_36" : "card_deck",
    usesExpandedDiceRows: dice,
    expandedEventsEnabled: expanded,
    abortShieldEnabled: expanded,
  });
}

// ---------------------------------------------------------------------------
// VAR-EO-04 — diceBasedMissionResolution (Data-Driven 36-Row Ordered-2d6 Table)
// ---------------------------------------------------------------------------

export const ORDERED_2D6_BASE_KEYS: readonly number[] = Object.freeze([
  11, 12, 13, 14, 15, 16,
  21, 22, 23, 24, 25, 26,
  31, 32, 33, 34, 35, 36,
  41, 42, 43, 44, 45, 46,
  51, 52, 53, 54, 55, 56,
]);

export const ORDERED_2D6_EXPANDED_KEYS: readonly number[] = Object.freeze([
  61, 62, 63, 64, 65, 66,
]);

export const ORDERED_2D6_ALL_KEYS: readonly number[] = Object.freeze([
  ...ORDERED_2D6_BASE_KEYS,
  ...ORDERED_2D6_EXPANDED_KEYS,
]);

export interface Ordered2d6SectionEntry {
  readonly missionLetters: readonly MissionCode[];
  readonly eventId?: string | null;
  readonly expandedEventKind?: ExpandedMissionEventKind | null;
}

export interface Ordered2d6Row {
  readonly rowKey: number;
  readonly sections: Readonly<Record<ActionSection, Ordered2d6SectionEntry>>;
}

export type Ordered2d6Table = Readonly<Record<number, Ordered2d6Row>>;

/**
 * Builds and validates a 100% data-driven 36-row ordered-2d6 mission table from
 * the active campaign's 30 base `actionCards` rows (`11..56`) and 6 campaign
 * `expandedDiceRows` (`61..66`).
 */
export function buildOrdered2d6Table(
  baseCardRows: readonly Omit<Ordered2d6Row, "rowKey">[],
  expandedDiceRows: readonly Ordered2d6Row[],
): Ordered2d6Table {
  if (baseCardRows.length !== 30) {
    throw new RangeError(
      `VAR-EO-04 requires exactly 30 base action-card rows (11..56), got ${baseCardRows.length}.`,
    );
  }
  if (expandedDiceRows.length !== 6) {
    throw new RangeError(
      `VAR-EO-04 requires exactly 6 campaign expandedDiceRows (61..66), got ${expandedDiceRows.length}.`,
    );
  }

  const table: Record<number, Ordered2d6Row> = {};
  for (let i = 0; i < 30; i += 1) {
    const key = ORDERED_2D6_BASE_KEYS[i]!;
    table[key] = Object.freeze({
      rowKey: key,
      sections: baseCardRows[i]!.sections,
    });
  }

  const seenExpanded = new Set<number>();
  for (const row of expandedDiceRows) {
    if (!ORDERED_2D6_EXPANDED_KEYS.includes(row.rowKey)) {
      throw new RangeError(
        `expandedDiceRows rowKey must be in 61..66, got ${row.rowKey}.`,
      );
    }
    if (seenExpanded.has(row.rowKey)) {
      throw new RangeError(`Duplicate expandedDiceRows rowKey ${row.rowKey}.`);
    }
    seenExpanded.add(row.rowKey);
    table[row.rowKey] = Object.freeze({
      rowKey: row.rowKey,
      sections: row.sections,
    });
  }

  return Object.freeze(table);
}

export interface Ordered2d6RollInput {
  readonly missionCode: MissionCode;
  readonly actionSection: ActionSection;
  readonly colouredDie: number;
  readonly whiteDie: number;
  readonly table: Ordered2d6Table;
  /**
   * When `true` (Orbital Prisoner Rescue `J`), reads ALL 3 sections (`urban`,
   * `wild`, `special`) for `missionCode` and ignores all events.
   */
  readonly readAllSections?: boolean;
}

export interface Ordered2d6RollResult {
  readonly mode: "card_deck" | "dice_table_36";
  readonly suppressesBonusDraws: boolean;
  readonly rowKey: number;
  readonly matchedLetters: number;
  readonly matchedSections: readonly ActionSection[];
  readonly triggeredEventIds: readonly string[];
  readonly triggeredExpandedEvents: readonly ExpandedMissionEventKind[];
}

const ALL_SECTIONS: readonly ActionSection[] = Object.freeze([
  "urban",
  "wild",
  "special",
]);

/**
 * `VAR-EO-04` (`diceBasedMissionResolution`):
 * Resolves a single ordered-2d6 roll (`colouredDie * 10 + whiteDie`) against the
 * campaign's 36-row table (`11..56` base cards + `61..66` `expandedDiceRows`).
 * - Bonus dice are rolled independently with replacement in place of bonus draws.
 * - On Orbital Rescue `J` (`readAllSections: true`), reads all 3 sections for
 *   matching letters and ignores all events.
 * - Expanded events (`gain_ally`, `find_possession`, `no_abort_mission`) execute
 *   only when `VAR-EO-05` is also active (and never on `J`).
 */
export function resolveOrdered2d6MissionRoll(
  input: Ordered2d6RollInput,
  resolved: ResolvedVariants,
): Ordered2d6RollResult {
  if (!Number.isInteger(input.colouredDie) || input.colouredDie < 1 || input.colouredDie > 6) {
    throw new RangeError(
      `colouredDie must be an integer in [1, 6], got ${input.colouredDie}.`,
    );
  }
  if (!Number.isInteger(input.whiteDie) || input.whiteDie < 1 || input.whiteDie > 6) {
    throw new RangeError(
      `whiteDie must be an integer in [1, 6], got ${input.whiteDie}.`,
    );
  }

  const rowKey = input.colouredDie * 10 + input.whiteDie;

  if (!resolved.active["VAR-EO-04"]) {
    return Object.freeze({
      mode: "card_deck",
      suppressesBonusDraws: false,
      rowKey,
      matchedLetters: 0,
      matchedSections: Object.freeze([]),
      triggeredEventIds: Object.freeze([]),
      triggeredExpandedEvents: Object.freeze([]),
    });
  }

  const row = input.table[rowKey];
  if (row === undefined) {
    throw new RangeError(`Ordered-2d6 table is missing row ${rowKey}.`);
  }

  const isAllSections = input.readAllSections === true;
  const sectionsToRead = isAllSections ? ALL_SECTIONS : [input.actionSection];
  const expandedEnabled = resolved.active["VAR-EO-05"] && !isAllSections;

  let matchedLetters = 0;
  const matchedSections: ActionSection[] = [];
  const triggeredEventIds: string[] = [];
  const triggeredExpandedEvents: ExpandedMissionEventKind[] = [];

  for (const sec of sectionsToRead) {
    const entry = row.sections[sec];
    const countInSection = entry.missionLetters.filter((c) => c === input.missionCode).length;
    if (countInSection > 0) {
      matchedLetters += countInSection;
      matchedSections.push(sec);
    }
    if (!isAllSections) {
      if (entry.eventId !== undefined && entry.eventId !== null) {
        triggeredEventIds.push(entry.eventId);
      }
      if (
        expandedEnabled &&
        entry.expandedEventKind !== undefined &&
        entry.expandedEventKind !== null
      ) {
        triggeredExpandedEvents.push(entry.expandedEventKind);
      }
    }
  }

  return Object.freeze({
    mode: "dice_table_36",
    suppressesBonusDraws: true,
    rowKey,
    matchedLetters,
    matchedSections: Object.freeze(matchedSections),
    triggeredEventIds: Object.freeze(triggeredEventIds),
    triggeredExpandedEvents: Object.freeze(triggeredExpandedEvents),
  });
}

export interface ExactBinomialTailOdds {
  readonly numerator: bigint;
  readonly denominator: bigint;
  readonly exactNumerator: string;
  readonly exactDenominator: string;
  readonly probability: number;
}

function bigintGcd(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x === 0n ? 1n : x;
}

function bigintChoose(n: number, k: number): bigint {
  if (k < 0 || k > n) return 0n;
  const m = Math.min(k, n - k);
  let res = 1n;
  for (let i = 1; i <= m; i += 1) {
    res = (res * BigInt(n - m + i)) / BigInt(i);
  }
  return res;
}

/**
 * Computes exact `BigInt` binomial-tail probability for `VAR-EO-04` ordered-2d6
 * rolls: `P(X >= minHits) = Σ_{i=minHits..rollCount} C(n, i) * (K/36)^i * (1 - K/36)^(n - i)`
 * with exact `BigInt` GCD reduction (safe above `Number.MAX_SAFE_INTEGER`).
 */
export function computeOrdered2d6BinomialTailOdds(
  rollCount: number,
  qualifyingRowCount: number,
  minHits: number,
): ExactBinomialTailOdds {
  if (!Number.isInteger(rollCount) || rollCount < 0) {
    throw new RangeError(`rollCount must be a non-negative integer, got ${rollCount}.`);
  }
  if (!Number.isInteger(qualifyingRowCount) || qualifyingRowCount < 0 || qualifyingRowCount > 36) {
    throw new RangeError(
      `qualifyingRowCount must be an integer in [0, 36], got ${qualifyingRowCount}.`,
    );
  }
  if (!Number.isInteger(minHits) || minHits < 0) {
    throw new RangeError(`minHits must be a non-negative integer, got ${minHits}.`);
  }

  if (minHits === 0) {
    return Object.freeze({
      numerator: 1n,
      denominator: 1n,
      exactNumerator: "1",
      exactDenominator: "1",
      probability: 1,
    });
  }
  if (minHits > rollCount || qualifyingRowCount === 0) {
    return Object.freeze({
      numerator: 0n,
      denominator: 1n,
      exactNumerator: "0",
      exactDenominator: "1",
      probability: 0,
    });
  }
  if (qualifyingRowCount === 36) {
    return Object.freeze({
      numerator: 1n,
      denominator: 1n,
      exactNumerator: "1",
      exactDenominator: "1",
      probability: 1,
    });
  }

  const K = BigInt(qualifyingRowCount);
  const miss = BigInt(36 - qualifyingRowCount);
  const denom = 36n ** BigInt(rollCount);
  let num = 0n;

  for (let i = minHits; i <= rollCount; i += 1) {
    num += bigintChoose(rollCount, i) * K ** BigInt(i) * miss ** BigInt(rollCount - i);
  }

  const g = bigintGcd(num, denom);
  const redNum = num / g;
  const redDen = denom / g;
  const probability = Number(redNum) / Number(redDen);

  return Object.freeze({
    numerator: redNum,
    denominator: redDen,
    exactNumerator: redNum.toString(),
    exactDenominator: redDen.toString(),
    probability,
  });
}

// ---------------------------------------------------------------------------
// VAR-EO-05 — expandedMissionEventsAndAbortShield
// ---------------------------------------------------------------------------

export type MissionEventTriggerKind =
  | "standard_event"
  | "abort_mission"
  | "gain_ally"
  | "find_possession"
  | "no_abort_mission";

export type MissionAbortCause =
  | "random_event"
  | "last_member_lost"
  | "operative_eliminated"
  | "leader_transfer_emptied"
  | "modifier_expiry_emptied";

export interface MissionEventAndAbortShieldInput {
  readonly eventTrigger: MissionEventTriggerKind;
  /**
   * Per-group persisted `MissionGroupState.abortShieldActive` boolean.
   * Once set by `no_abort_mission`, remains `true` for the entire mission
   * duration and absorbs ALL subsequent random-event `abort_mission` triggers.
   */
  readonly abortShieldActive: boolean;
  /**
   * Source of an `abort_mission` trigger (defaults to `"random_event"`).
   * Structural causes (`last_member_lost`, `operative_eliminated`,
   * `leader_transfer_emptied`, `modifier_expiry_emptied`) are NEVER shielded.
   */
  readonly abortCause?: MissionAbortCause;
  /**
   * When `true` (Orbital Prisoner Rescue `J`), all events are ignored.
   */
  readonly isOrbitalRescueJ?: boolean;
}

export interface MissionEventAndAbortShieldResult {
  readonly missionAborted: boolean;
  readonly abortShieldActive: boolean;
  readonly abortShieldAbsorbedTrigger: boolean;
  readonly expandedEventsEnabled: boolean;
  readonly eventVisibility: "public" | "owner_only" | null;
  readonly resolvedOutcome:
    | "standard_resolution"
    | "mission_aborted"
    | "mission_aborted_structural"
    | "abort_absorbed_by_shield"
    | "abort_shield_activated"
    | "gain_ally_resolved"
    | "find_possession_resolved"
    | "expanded_event_ignored"
    | "ignored_on_orbital_rescue";
}

/**
 * `VAR-EO-05` (`expandedMissionEventsAndAbortShield`):
 * Evaluates the 3 neutral expanded events (`gain_ally`, `find_possession`,
 * `no_abort_mission`) and the per-group mission-duration random-event abort
 * shield (`abortShieldActive`).
 * - Resolving `no_abort_mission` sets `abortShieldActive = true` on the targeted
 *   group (idempotent no-op if already active).
 * - While `abortShieldActive === true`, **ALL** subsequent random-event
 *   `abort_mission` triggers on that group are absorbed (`missionAborted: false`,
 *   `abortShieldActive` remains `true`, owner-only `abort_shield_absorbed`).
 * - Structural abort causes (last-member loss, operative elimination,
 *   leader-transfer emptying, modifier-expiry emptying) are NEVER shielded.
 * - On Orbital Rescue `J`, all events are ignored.
 */
export function evaluateMissionEventAndAbortShield(
  input: MissionEventAndAbortShieldInput,
  resolved: ResolvedVariants,
): MissionEventAndAbortShieldResult {
  const active = resolved.active["VAR-EO-05"];

  if (input.isOrbitalRescueJ === true) {
    return Object.freeze({
      missionAborted: false,
      abortShieldActive: input.abortShieldActive,
      abortShieldAbsorbedTrigger: false,
      expandedEventsEnabled: active,
      eventVisibility: null,
      resolvedOutcome: "ignored_on_orbital_rescue",
    });
  }

  if (input.eventTrigger === "abort_mission") {
    const cause: MissionAbortCause = input.abortCause ?? "random_event";
    if (cause !== "random_event") {
      return Object.freeze({
        missionAborted: true,
        abortShieldActive: input.abortShieldActive,
        abortShieldAbsorbedTrigger: false,
        expandedEventsEnabled: active,
        eventVisibility: "public",
        resolvedOutcome: "mission_aborted_structural",
      });
    }
    if (active && input.abortShieldActive) {
      return Object.freeze({
        missionAborted: false,
        abortShieldActive: true,
        abortShieldAbsorbedTrigger: true,
        expandedEventsEnabled: true,
        eventVisibility: "owner_only",
        resolvedOutcome: "abort_absorbed_by_shield",
      });
    }
    return Object.freeze({
      missionAborted: true,
      abortShieldActive: input.abortShieldActive,
      abortShieldAbsorbedTrigger: false,
      expandedEventsEnabled: active,
      eventVisibility: "public",
      resolvedOutcome: "mission_aborted",
    });
  }

  if (input.eventTrigger === "no_abort_mission") {
    if (!active) {
      return Object.freeze({
        missionAborted: false,
        abortShieldActive: input.abortShieldActive,
        abortShieldAbsorbedTrigger: false,
        expandedEventsEnabled: false,
        eventVisibility: null,
        resolvedOutcome: "expanded_event_ignored",
      });
    }
    return Object.freeze({
      missionAborted: false,
      abortShieldActive: true,
      abortShieldAbsorbedTrigger: false,
      expandedEventsEnabled: true,
      eventVisibility: "owner_only",
      resolvedOutcome: "abort_shield_activated",
    });
  }

  if (input.eventTrigger === "gain_ally") {
    if (!active) {
      return Object.freeze({
        missionAborted: false,
        abortShieldActive: input.abortShieldActive,
        abortShieldAbsorbedTrigger: false,
        expandedEventsEnabled: false,
        eventVisibility: null,
        resolvedOutcome: "expanded_event_ignored",
      });
    }
    return Object.freeze({
      missionAborted: false,
      abortShieldActive: input.abortShieldActive,
      abortShieldAbsorbedTrigger: false,
      expandedEventsEnabled: true,
      eventVisibility: "public",
      resolvedOutcome: "gain_ally_resolved",
    });
  }

  if (input.eventTrigger === "find_possession") {
    if (!active) {
      return Object.freeze({
        missionAborted: false,
        abortShieldActive: input.abortShieldActive,
        abortShieldAbsorbedTrigger: false,
        expandedEventsEnabled: false,
        eventVisibility: null,
        resolvedOutcome: "expanded_event_ignored",
      });
    }
    return Object.freeze({
      missionAborted: false,
      abortShieldActive: input.abortShieldActive,
      abortShieldAbsorbedTrigger: false,
      expandedEventsEnabled: true,
      eventVisibility: "owner_only",
      resolvedOutcome: "find_possession_resolved",
    });
  }

  return Object.freeze({
    missionAborted: false,
    abortShieldActive: input.abortShieldActive,
    abortShieldAbsorbedTrigger: false,
    expandedEventsEnabled: active,
    eventVisibility: "public",
    resolvedOutcome: "standard_resolution",
  });
}

// ---------------------------------------------------------------------------
// VAR-EO-11 — revisedSecretsAndEvents
// ---------------------------------------------------------------------------

export type PlanetarySecretType =
  | "trap"
  | "cache"
  | "native_ally"
  | "archive_intel"
  | "hazard"
  | "special_site";

export type GalacticEventCategory =
  | "economic_shift"
  | "political_upheaval"
  | "military_surge"
  | "navigation_anomaly";

export interface RevisedSecretResolutionInput {
  readonly kind: "planetary_secret";
  readonly secretType: PlanetarySecretType;
  readonly baseResourceDelta: number;
  readonly baseLoyaltyDelta: number;
}

export interface RevisedGalacticEventResolutionInput {
  readonly kind: "galactic_event";
  readonly eventCategory: GalacticEventCategory;
  readonly baseDuration: "immediate" | "until_game_turn_end" | "permanent";
  readonly baseIntensity: number;
}

export type RevisedSecretOrEventInput =
  | RevisedSecretResolutionInput
  | RevisedGalacticEventResolutionInput;

export interface RevisedSecretOrEventResult {
  readonly tableProfile: "standard" | "revised_overhaul";
  readonly resourceDelta: number;
  readonly loyaltyDelta: number;
  readonly intensity: number;
  readonly duration: "immediate" | "until_game_turn_end" | "permanent";
  readonly grantsArchiveTrapRemovalOption: boolean;
}

/**
 * `VAR-EO-11` (`revisedSecretsAndEvents`):
 * Activates revised Planetary Secret and Galactic Event effect resolution tables
 * (moderating extreme swing outcomes while preserving mandatory archive trap removal).
 */
export function resolveRevisedSecretOrGalacticEvent(
  input: RevisedSecretOrEventInput,
  resolved: ResolvedVariants,
): RevisedSecretOrEventResult {
  const revised = resolved.active["VAR-EO-11"];

  if (input.kind === "planetary_secret") {
    if (!revised) {
      return Object.freeze({
        tableProfile: "standard",
        resourceDelta: input.baseResourceDelta,
        loyaltyDelta: input.baseLoyaltyDelta,
        intensity: 1,
        duration: "immediate",
        grantsArchiveTrapRemovalOption: input.secretType === "trap",
      });
    }

    const resourceDelta =
      input.secretType === "cache"
        ? Math.max(1, Math.ceil(input.baseResourceDelta * 0.75))
        : input.secretType === "trap"
          ? Math.min(0, Math.trunc(input.baseResourceDelta / 2))
          : input.baseResourceDelta;

    const loyaltyDelta =
      input.secretType === "native_ally"
        ? input.baseLoyaltyDelta - 1
        : input.baseLoyaltyDelta;

    return Object.freeze({
      tableProfile: "revised_overhaul",
      resourceDelta,
      loyaltyDelta,
      intensity: 1,
      duration: "immediate",
      grantsArchiveTrapRemovalOption: input.secretType === "trap",
    });
  }

  // Galactic Event
  if (!revised) {
    return Object.freeze({
      tableProfile: "standard",
      resourceDelta: 0,
      loyaltyDelta: 0,
      intensity: input.baseIntensity,
      duration: input.baseDuration,
      grantsArchiveTrapRemovalOption: false,
    });
  }

  const revisedDuration =
    input.baseDuration === "permanent" && input.eventCategory === "navigation_anomaly"
      ? "until_game_turn_end"
      : input.baseDuration;

  const revisedIntensity =
    input.eventCategory === "economic_shift" || input.eventCategory === "political_upheaval"
      ? Math.max(1, Math.min(input.baseIntensity, 2))
      : input.baseIntensity;

  return Object.freeze({
    tableProfile: "revised_overhaul",
    resourceDelta: 0,
    loyaltyDelta: 0,
    intensity: revisedIntensity,
    duration: revisedDuration,
    grantsArchiveTrapRemovalOption: false,
  });
}
