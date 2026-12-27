import type { EntityId, LoyaltyLevel, PlanetControlState, PlanetId } from "../../core/ids.js";

/**
 * Three normative domino trigger families (RULES_SPEC_T2 §3.1):
 * 1. `diplomacy_or_coup_shift_gte_2`: Single qualifying Diplomacy/Coup mission shifting loyalty >= 2 spaces.
 * 2. `rebellion_start_or_stop`: Rebellion start (toward Insurgent) or stop (toward Hegemony).
 * 3. `insurgent_control_acquired`: Insurgent planet-control acquisition (toward Insurgent).
 */
export type DominoTriggerFamily =
  | "diplomacy_or_coup_shift_gte_2"
  | "rebellion_start_or_stop"
  | "insurgent_control_acquired";

export type DominoDirection = "toward_insurgent" | "toward_hegemony";

export interface DominoTriggerEvent {
  readonly family: DominoTriggerFamily;
  readonly sourcePlanetId: PlanetId;
  readonly direction: DominoDirection;
  /** For Family 1 (`diplomacy_or_coup_shift_gte_2`), the loyalty shift magnitude (must be >= 2). */
  readonly shiftMagnitude?: number;
  /** Marks a queued delayed secondary cascade trigger (bypasses the initial Family 1 magnitude guard). */
  readonly isSecondaryCascade?: boolean;
}

export interface DominoPlanetNode {
  readonly planetId: PlanetId;
  readonly loyalty: LoyaltyLevel;
  readonly controlState: PlanetControlState;
  readonly isProvincialCapital: boolean;
  readonly starFaringPopulations: readonly EntityId[];
}

export interface DominoContext {
  readonly planets: readonly DominoPlanetNode[];
  /**
   * Maps each star-faring population ID to its homeworld planet IDs.
   * Homeworld exception: a population's homeworld is NOT shifted by domino originating
   * from a colony world (propagates outward from homeworlds or between non-homeworld peers,
   * and provincial capitals are protected against standard domino shifts).
   */
  readonly populationHomeworlds: Readonly<Record<EntityId, readonly PlanetId[]>>;
}

export interface DominoShiftEntry {
  readonly targetPlanetId: PlanetId;
  readonly sharedPopulations: readonly EntityId[];
  readonly beforeLoyalty: LoyaltyLevel;
  readonly afterLoyalty: LoyaltyLevel;
  readonly delta: number;
  readonly wave: number;
  readonly sourcePlanetId: PlanetId;
}

export interface DominoSkippedEntry {
  readonly planetId: PlanetId;
  readonly reason:
    | "source_planet"
    | "loyalty_locked"
    | "provincial_capital_protected"
    | "population_homeworld_exception"
    | "no_shared_population"
    | "already_targeted_deduplicated"
    | "already_at_extreme";
}

export interface DominoCascadeResult {
  readonly triggered: boolean;
  readonly triggerRejectedReason: string | null;
  readonly shifts: readonly DominoShiftEntry[];
  readonly skipped: readonly DominoSkippedEntry[];
  readonly delayedSecondaryTriggers: readonly DominoTriggerEvent[];
}

function clampLoyalty(val: number): LoyaltyLevel {
  if (val <= -2) return -2;
  if (val >= 2) return 2;
  return Math.trunc(val) as LoyaltyLevel;
}

function isLoyaltyLocked(controlState: PlanetControlState): boolean {
  return controlState === "rebellion" || controlState === "insurgent_controlled";
}

/**
 * Evaluates 3-family star-faring domino propagation (RULES_SPEC_T2 §3.1):
 * - Family 1 requires a single qualifying Diplomacy/Coup resolution with `shiftMagnitude >= 2`.
 * - Family 2 (rebellion start/stop) and Family 3 (Insurgent control acquisition) always qualify.
 * - Multi-population worlds share propagation across all matching `starFaringPopulations`,
 *   strictly deduplicated so each target planet receives at most 1 shift per wave.
 * - Enforces `populationHomeworlds` exceptions and provincial capital protection.
 * - Identifies delayed secondary cascades when a shifted planet reaches an extreme (`-2` unrest
 *   or `+2` patriotic) without causing infinite loops in the same wave.
 */
export function evaluateDominoCascade(
  trigger: DominoTriggerEvent,
  context: DominoContext,
): DominoCascadeResult {
  if (
    trigger.family === "diplomacy_or_coup_shift_gte_2" &&
    trigger.isSecondaryCascade !== true &&
    (trigger.shiftMagnitude === undefined || trigger.shiftMagnitude < 2)
  ) {
    return Object.freeze({
      triggered: false,
      triggerRejectedReason: "Diplomacy/Coup domino requires a single qualifying shift of >= 2 spaces.",
      shifts: Object.freeze([]),
      skipped: Object.freeze([]),
      delayedSecondaryTriggers: Object.freeze([]),
    });
  }

  const sourcePlanet = context.planets.find((p) => p.planetId === trigger.sourcePlanetId);
  if (sourcePlanet === undefined || sourcePlanet.starFaringPopulations.length === 0) {
    return Object.freeze({
      triggered: false,
      triggerRejectedReason: "Source planet has no star-faring populations.",
      shifts: Object.freeze([]),
      skipped: Object.freeze([]),
      delayedSecondaryTriggers: Object.freeze([]),
    });
  }

  const sourcePops = new Set<EntityId>(sourcePlanet.starFaringPopulations);
  const sign = trigger.direction === "toward_insurgent" ? -1 : 1;
  const shifts: DominoShiftEntry[] = [];
  const skipped: DominoSkippedEntry[] = [];
  const delayedSecondaryTriggers: DominoTriggerEvent[] = [];
  const targetedSet = new Set<PlanetId>([sourcePlanet.planetId]);

  for (const candidate of context.planets) {
    if (candidate.planetId === sourcePlanet.planetId) {
      skipped.push(Object.freeze({ planetId: candidate.planetId, reason: "source_planet" }));
      continue;
    }

    const sharedAll = candidate.starFaringPopulations.filter((pop) => sourcePops.has(pop));
    if (sharedAll.length === 0) {
      skipped.push(Object.freeze({ planetId: candidate.planetId, reason: "no_shared_population" }));
      continue;
    }

    if (targetedSet.has(candidate.planetId)) {
      skipped.push(
        Object.freeze({ planetId: candidate.planetId, reason: "already_targeted_deduplicated" }),
      );
      continue;
    }

    // Provincial capital protection
    if (candidate.isProvincialCapital) {
      skipped.push(
        Object.freeze({ planetId: candidate.planetId, reason: "provincial_capital_protected" }),
      );
      continue;
    }

    // Loyalty locked on rebellion / insurgent_controlled planets
    if (isLoyaltyLocked(candidate.controlState)) {
      skipped.push(Object.freeze({ planetId: candidate.planetId, reason: "loyalty_locked" }));
      continue;
    }

    // Homeworld exception: if candidate is a homeworld for a shared population,
    // a colony (non-homeworld) source does not domino-shift that population's homeworld.
    const qualifyingPops = sharedAll.filter((pop) => {
      const homeworlds = Object.hasOwn(context.populationHomeworlds, pop)
        ? (context.populationHomeworlds[pop] ?? [])
        : [];
      const candidateIsHomeworld = homeworlds.includes(candidate.planetId);
      const sourceIsHomeworld = homeworlds.includes(sourcePlanet.planetId);
      if (candidateIsHomeworld && !sourceIsHomeworld) {
        return false;
      }
      return true;
    });

    if (qualifyingPops.length === 0) {
      skipped.push(
        Object.freeze({ planetId: candidate.planetId, reason: "population_homeworld_exception" }),
      );
      continue;
    }

    const afterLoyalty = clampLoyalty(candidate.loyalty + sign);
    if (afterLoyalty === candidate.loyalty) {
      skipped.push(Object.freeze({ planetId: candidate.planetId, reason: "already_at_extreme" }));
      continue;
    }

    // Deduplicated: at most 1 shift per target planet regardless of how many populations match
    targetedSet.add(candidate.planetId);
    shifts.push(
      Object.freeze({
        targetPlanetId: candidate.planetId,
        sharedPopulations: Object.freeze(qualifyingPops),
        beforeLoyalty: candidate.loyalty,
        afterLoyalty,
        delta: sign,
        wave: trigger.isSecondaryCascade === true ? 2 : 1,
        sourcePlanetId: sourcePlanet.planetId,
      }),
    );

    // Delayed secondary cascade: if a planet with multiple populations reaches unrest (-2)
    // via a homeworld-sourced wave, queue a delayed secondary trigger for subsequent resolution.
    if (
      trigger.isSecondaryCascade !== true &&
      afterLoyalty === -2 &&
      candidate.starFaringPopulations.length > 1
    ) {
      delayedSecondaryTriggers.push(
        Object.freeze({
          family: trigger.family,
          sourcePlanetId: candidate.planetId,
          direction: trigger.direction,
          isSecondaryCascade: true,
        }),
      );
    }
  }

  return Object.freeze({
    triggered: true,
    triggerRejectedReason: null,
    shifts: Object.freeze(shifts),
    skipped: Object.freeze(skipped),
    delayedSecondaryTriggers: Object.freeze(delayedSecondaryTriggers),
  });
}
