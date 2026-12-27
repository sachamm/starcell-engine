import type { EntityId, LoyaltyLevel, OperativeId, PlanetId, PossessionId, Role, TransportId } from "../../core/ids.js";
import type { SovereignRuntimeState } from "./types.js";

// --- 1. Sovereigns (`province.summonSovereign`) ---

export interface SummonSovereignInput {
  readonly sovereign: SovereignRuntimeState;
  readonly role: Role;
  readonly regionalControlledOrRebelliousCount: number;
  readonly currentHomePlanetLoyalty: LoyaltyLevel;
  readonly succeeded: boolean;
}

export interface SummonSovereignResult {
  readonly ok: true;
  readonly sovereign: SovereignRuntimeState;
  readonly beforeLoyalty: LoyaltyLevel;
  readonly afterLoyalty: LoyaltyLevel;
  /** Sovereign summoning NEVER triggers rebellion or domino cascade (RULES_SPEC_T2 §6 / ERR-09). */
  readonly triggersRebellion: false;
  readonly triggersDomino: false;
  readonly immobile: true;
}

export interface ProvinceSpecialError {
  readonly ok: false;
  readonly code: string;
  readonly message: string;
}

export function validateSummonSovereign(
  sovereign: SovereignRuntimeState,
  role: Role,
  regionalControlledOrRebelliousCount: number,
): { readonly ok: true } | ProvinceSpecialError {
  if (sovereign.capturedOrRemoved || sovereign.assassinated) {
    return {
      ok: false,
      code: "SOVEREIGN_UNAVAILABLE",
      message: `Sovereign ${sovereign.sovereignId} has been removed or assassinated.`,
    };
  }
  if (sovereign.activated) {
    return {
      ok: false,
      code: "SOVEREIGN_ALREADY_ACTIVE",
      message: `Sovereign ${sovereign.sovereignId} is already active.`,
    };
  }
  if (!sovereign.alignmentEligibility.includes(role)) {
    return {
      ok: false,
      code: "SOVEREIGN_ALIGNMENT_INELIGIBLE",
      message: `Role ${role} is not eligible to summon sovereign ${sovereign.sovereignId}.`,
    };
  }
  if (regionalControlledOrRebelliousCount < sovereign.activationThreshold) {
    return {
      ok: false,
      code: "SOVEREIGN_THRESHOLD_NOT_MET",
      message: `Regional threshold ${sovereign.activationThreshold} not met (current: ${regionalControlledOrRebelliousCount}).`,
    };
  }
  return { ok: true };
}

export function resolveSummonSovereign(
  input: SummonSovereignInput,
): SummonSovereignResult | ProvinceSpecialError {
  const err = validateSummonSovereign(
    input.sovereign,
    input.role,
    input.regionalControlledOrRebelliousCount,
  );
  if (!err.ok) return err;

  if (!input.succeeded) {
    return Object.freeze({
      ok: true,
      sovereign: input.sovereign,
      beforeLoyalty: input.currentHomePlanetLoyalty,
      afterLoyalty: input.currentHomePlanetLoyalty,
      triggersRebellion: false,
      triggersDomino: false,
      immobile: true,
    });
  }

  const sign = input.role === "insurgent" ? -1 : 1;
  const rawLoyalty = input.currentHomePlanetLoyalty + sign;
  const afterLoyalty = Math.max(-2, Math.min(2, rawLoyalty)) as LoyaltyLevel;

  return Object.freeze({
    ok: true,
    sovereign: Object.freeze({
      ...input.sovereign,
      activated: true,
      activeRole: input.role,
    }),
    beforeLoyalty: input.currentHomePlanetLoyalty,
    afterLoyalty,
    triggersRebellion: false,
    triggersDomino: false,
    immobile: true,
  });
}

export function isSovereignEligibleForPreActivationAssassination(
  sovereign: SovereignRuntimeState,
): boolean {
  return !sovereign.activated && !sovereign.capturedOrRemoved && !sovereign.assassinated;
}

export function removeSovereignOnCapture(sovereign: SovereignRuntimeState): SovereignRuntimeState {
  return Object.freeze({
    ...sovereign,
    activated: false,
    activeRole: null,
    capturedOrRemoved: true,
  });
}

// --- 2. Homeworlds & Royalty Bonuses ---

export interface HomeworldRoyaltyBonusInput {
  readonly planetId: PlanetId;
  readonly planetSovereignId: EntityId | null;
  readonly homePlanetIds: readonly PlanetId[];
  readonly royalAffiliationIds: readonly EntityId[];
}

export interface HomeworldRoyaltyBonusResult {
  readonly isHomeworld: boolean;
  readonly hasRoyalAffiliation: boolean;
  readonly diplomacyBonus: number;
  readonly leadershipBonus: number;
}

/**
 * Computes Homeworld & Royalty bonuses (RULES_SPEC_T2 §3.3):
 * - Supports multiple `homePlanetIds` per character and `royalAffiliationIds`.
 * - Homeworld grants `+1` diplomacy and `+1` leadership on that planet.
 * - Matching royal affiliation grants `+1` diplomacy and `+1` leadership; overlap caps
 *   combined bonus at `+2` diplomacy / `+1` leadership (non-stacking leadership overlap).
 */
export function computeHomeworldRoyaltyBonus(
  input: HomeworldRoyaltyBonusInput,
): HomeworldRoyaltyBonusResult {
  const isHomeworld = input.homePlanetIds.includes(input.planetId);
  const hasRoyalAffiliation =
    input.planetSovereignId !== null &&
    input.royalAffiliationIds.includes(input.planetSovereignId);

  const diplomacyBonus = (isHomeworld ? 1 : 0) + (hasRoyalAffiliation ? 1 : 0);
  const leadershipBonus = isHomeworld || hasRoyalAffiliation ? 1 : 0;

  return Object.freeze({
    isHomeworld,
    hasRoyalAffiliation,
    diplomacyBonus,
    leadershipBonus,
  });
}

// --- 3. Possession & Transport Repair (`province.repairPossession`) ---

export interface RepairCheckInput {
  readonly isStartOfMissionPhase: boolean;
  readonly itemId: PossessionId | TransportId;
  readonly itemKind: "possession" | "transport";
  readonly damaged: boolean;
  readonly nonRepairable: boolean;
  readonly itemAlreadyAttemptedThisPhase: boolean;
  readonly repairerId: OperativeId;
  readonly repairerAttemptsThisPhase: number;
  readonly maxAttemptsPerRepairerPerPhase?: number;
  readonly repairerNavigation: number;
  readonly repairerIntelligence: number;
  readonly repairerIsElite: boolean;
  readonly traitBonus?: number;
  readonly die: number;
}

export interface RepairCheckResult {
  readonly ok: true;
  readonly checkStat: "navigation" | "intelligence";
  readonly targetNumber: number;
  readonly die: number;
  readonly repaired: boolean;
}

/**
 * `province.repairPossession` (RULES_SPEC_T2 §3.4):
 * - Executed strictly at start of Mission Phase.
 * - Uses `navigation` for transports/ships and `intelligence` for possessions/objects.
 * - Enforces per-item cap (1 attempt/phase) and per-repairer cap (default 1 attempt/phase;
 *   elite repairers gain +1 bonus to check).
 * - Rejects non-repairable or undamaged items.
 */
export function resolvePossessionRepair(
  input: RepairCheckInput,
): RepairCheckResult | ProvinceSpecialError {
  if (!input.isStartOfMissionPhase) {
    return {
      ok: false,
      code: "WRONG_TIMING_WINDOW",
      message: "Possession/transport repair is only legal at the start of the Mission Phase.",
    };
  }
  if (!input.damaged) {
    return {
      ok: false,
      code: "ITEM_NOT_DAMAGED",
      message: `Item ${input.itemId} is not damaged.`,
    };
  }
  if (input.nonRepairable) {
    return {
      ok: false,
      code: "NON_REPAIRABLE_ITEM",
      message: `Item ${input.itemId} is non-repairable.`,
    };
  }
  if (input.itemAlreadyAttemptedThisPhase) {
    return {
      ok: false,
      code: "PER_ITEM_REPAIR_CAP_REACHED",
      message: `Item ${input.itemId} has already had a repair attempt this Mission Phase.`,
    };
  }
  const maxPerRepairer = input.maxAttemptsPerRepairerPerPhase ?? 1;
  if (input.repairerAttemptsThisPhase >= maxPerRepairer) {
    return {
      ok: false,
      code: "PER_REPAIRER_CAP_REACHED",
      message: `Repairer ${input.repairerId} has reached their repair attempt cap for this phase.`,
    };
  }
  if (!Number.isInteger(input.die) || input.die < 1 || input.die > 6) {
    return {
      ok: false,
      code: "INVALID_DIE",
      message: `Repair die must be an integer in [1, 6], got ${input.die}.`,
    };
  }

  const checkStat = input.itemKind === "transport" ? "navigation" : "intelligence";
  const baseStat =
    checkStat === "navigation" ? input.repairerNavigation : input.repairerIntelligence;
  const eliteBonus = input.repairerIsElite ? 1 : 0;
  const targetNumber = Math.max(0, Math.min(6, baseStat + eliteBonus + (input.traitBonus ?? 0)));

  return Object.freeze({
    ok: true,
    checkStat,
    targetNumber,
    die: input.die,
    repaired: input.die <= targetNumber,
  });
}

// --- 4. Orbital Prisoner Rescue (`province.orbitalRescue`) ---

export interface OrbitalRescueInput {
  readonly role: Role;
  readonly planetId: PlanetId;
  readonly orbitalRescueAlreadyUsedOnPlanetThisPhase: boolean;
  readonly hasFriendlyPersonalTransport: boolean;
  readonly pilotOwnsTransport: boolean;
  readonly pilotNavigation: number;
  readonly transportDamaged: boolean;
  readonly passengerCapacity: number;
  readonly passengerIds: readonly OperativeId[];
  readonly prisonerPresentInOrbitOrPlanet: boolean;
  readonly missionSucceeded: boolean;
}

export interface OrbitalRescueResult {
  readonly ok: true;
  readonly drawMode: "bonus_only";
  readonly bonusDraws: number;
  readonly succeeded: boolean;
  readonly failureChainTriggered: boolean;
  readonly failureSteps: readonly ("detection" | "combat" | "retreat")[];
}

/**
 * `province.orbitalRescue` (RULES_SPEC_T2 §6):
 * - Insurgent-only, `bonus_only` draw mode, pilot navigation bonus.
 * - Max **1 orbital rescue per planet/orbit per Mission Phase**.
 * - Requires 1 undamaged friendly personal transport + owner pilot (`navigation >= 1`) + passengers within capacity.
 * - Failure triggers `detection -> combat -> retreat` chain.
 */
export function resolveOrbitalPrisonerRescue(
  input: OrbitalRescueInput,
): OrbitalRescueResult | ProvinceSpecialError {
  if (input.role !== "insurgent") {
    return {
      ok: false,
      code: "INSURGENT_ONLY_MISSION",
      message: "Orbital Prisoner Rescue is only available to the Insurgent role.",
    };
  }
  if (input.orbitalRescueAlreadyUsedOnPlanetThisPhase) {
    return {
      ok: false,
      code: "ORBITAL_RESCUE_CAP_EXCEEDED",
      message: `Orbital Prisoner Rescue is limited to at most 1 attempt per planet (${input.planetId}) per Mission Phase.`,
    };
  }
  if (!input.prisonerPresentInOrbitOrPlanet) {
    return {
      ok: false,
      code: "NO_PRISONER_PRESENT",
      message: `No friendly prisoner present at ${input.planetId} for orbital rescue.`,
    };
  }
  if (
    !input.hasFriendlyPersonalTransport ||
    !input.pilotOwnsTransport ||
    input.transportDamaged ||
    input.pilotNavigation < 1
  ) {
    return {
      ok: false,
      code: "INELIGIBLE_RESCUE_TRANSPORT",
      message: "Orbital Prisoner Rescue requires an undamaged friendly personal transport piloted by its owner with navigation >= 1.",
    };
  }
  if (input.passengerIds.length > input.passengerCapacity) {
    return {
      ok: false,
      code: "TRANSPORT_CAPACITY_EXCEEDED",
      message: `Passenger count (${input.passengerIds.length}) exceeds transport capacity (${input.passengerCapacity}).`,
    };
  }

  return Object.freeze({
    ok: true,
    drawMode: "bonus_only",
    bonusDraws: Math.max(1, input.pilotNavigation),
    succeeded: input.missionSucceeded,
    failureChainTriggered: !input.missionSucceeded,
    failureSteps: input.missionSucceeded
      ? Object.freeze([])
      : Object.freeze(["detection", "combat", "retreat"] as const),
  });
}
