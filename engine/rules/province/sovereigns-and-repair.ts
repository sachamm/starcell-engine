import { clampLoyalty } from "../../core/loyalty.js";
import { computeTransportEvasion } from "../queries/tables/detection.js";
import type { EntityId, LoyaltyLevel, OperativeId, PlanetId, PossessionId, Role, TransportId } from "../../core/ids.js";
import type { SovereignRuntimeState } from "./types.js";

// --- 1. Sovereigns (`province.summonSovereign`) ---

export interface SummonSovereignInput {
  readonly sovereign: SovereignRuntimeState;
  readonly role: Role;
  readonly regionalControlledOrRebelliousCount: number;
  readonly currentHomePlanetLoyalty: LoyaltyLevel;
  readonly succeeded?: boolean;
  readonly letters?: number;
  readonly aborted?: boolean;
  readonly environId?: string;
  readonly homeResourceRating?: number;
  readonly homeControlState?: string;
  readonly allowRebellion?: boolean;
  readonly homePopulations?: readonly string[];
  readonly controlledOrRebelliousByPopulation?: Readonly<Record<string, number>>;
}

export interface SummonSovereignResult {
  readonly ok: true;
  readonly sovereign: SovereignRuntimeState;
  readonly beforeLoyalty: LoyaltyLevel;
  readonly afterLoyalty: LoyaltyLevel;
  /** Sovereign summoning NEVER triggers rebellion or domino cascade (RULES_SPEC_T2 §6 / ERR-09). */
  readonly triggersRebellion: false;
  readonly triggersDomino: false;
  readonly immobile: boolean;
  readonly grantBudget: number;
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
  const home = input.sovereign.homePopulationId ??
    (input.homePopulations?.length === 1 ? input.homePopulations[0] : undefined);
  if ((input.sovereign.homeEnvironId && input.environId !== input.sovereign.homeEnvironId) ||
      ((input.homePopulations?.length ?? 0) >= 2 && !home) ||
      (input.homeControlState === "rebellion" && !input.allowRebellion)) {
    return { ok: false, code: "INELIGIBLE_HOME", message: "Invalid sovereign home or control state." };
  }
  const err = validateSummonSovereign(
    input.sovereign,
    input.role,
    Math.max(input.regionalControlledOrRebelliousCount, home ? input.controlledOrRebelliousByPopulation?.[home] ?? 0 : 0),
  );
  if (!err.ok) return err;

  const threshold = input.sovereign.alignmentEligibility.length === 1 ? 1 : 2;
  const succeeded = !input.aborted && (input.letters !== undefined ? input.letters >= threshold : !!input.succeeded);
  const sign = (input.role === "insurgent") === succeeded ? -1 : 1;
  const afterLoyalty = input.homeControlState === "insurgent_controlled" || input.homeControlState === "rebellion"
    ? input.currentHomePlanetLoyalty : clampLoyalty(input.currentHomePlanetLoyalty + sign);

  return Object.freeze({
    ok: true,
    grantBudget: succeeded ? input.homeResourceRating ?? 0 : 0,
    sovereign: !succeeded ? input.sovereign : Object.freeze({
      ...input.sovereign,
      activated: true,
      activeRole: input.role,
    }),
    beforeLoyalty: input.currentHomePlanetLoyalty,
    afterLoyalty,
    triggersRebellion: false,
    triggersDomino: false,
    immobile: (input.sovereign.spaceLeadership ?? 0) <= 0,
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

export function sovereignDiplomacyDrawDelta(sovereign: SovereignRuntimeState, role: Role, environId: string): number {
  if (sovereign.activated || sovereign.assassinated || sovereign.capturedOrRemoved ||
      sovereign.homeEnvironId !== environId || sovereign.alignmentEligibility.length !== 1) return 0;
  return sovereign.alignmentEligibility.includes(role) ? 2 : -2;
}

export interface HomeworldRoyaltyBonusInput {
  readonly missionCode?: import("../../core/ids.js").MissionCode;
  readonly royalHomePlanetIds?: readonly PlanetId[];
  readonly baseLeadership?: number;
  readonly planetId: PlanetId;
  readonly planetSovereignId?: EntityId | null;
  readonly homePlanetIds: readonly PlanetId[];
  readonly royalAffiliationIds?: readonly EntityId[];
}

export interface HomeworldRoyaltyBonusResult {
  readonly isHomeworld: boolean;
  readonly hasRoyalAffiliation: boolean;
  readonly missionDrawDelta: number;
  readonly leadershipBonus: number;
}


export function computeHomeworldRoyaltyBonus(
  input: HomeworldRoyaltyBonusInput,
): HomeworldRoyaltyBonusResult {
  const isHomeworld = input.homePlanetIds.includes(input.planetId);
  const hasRoyalAffiliation = input.royalHomePlanetIds?.includes(input.planetId) ??
    (input.planetSovereignId != null && input.royalAffiliationIds?.includes(input.planetSovereignId) === true);
  const code = input.missionCode ?? "E";
  const missionDrawDelta = code === "E" ? Number(isHomeworld) + Number(hasRoyalAffiliation)
    : ["A", "B", "F", "G", "P", "S", "H"].includes(code) ? Number(isHomeworld || hasRoyalAffiliation)
    : ["C", "D", "I", "R", "T"].includes(code) ? Number(hasRoyalAffiliation) : 0;
  const leadershipBonus = Number(hasRoyalAffiliation && (input.baseLeadership ?? 0) > 0);

  return Object.freeze({
    isHomeworld,
    hasRoyalAffiliation,
    missionDrawDelta,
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
  readonly autoRepairAllStacked?: boolean;
  readonly repairerKind?: "operative" | "military";
  readonly role?: Role;
  readonly die?: number;
}

export interface RepairCheckResult {
  readonly ok: true;
  readonly checkStat: "navigation" | "intelligence";
  readonly targetNumber: number;
  readonly die: number | null;
  readonly repaired: boolean;
}

/**
 * `province.repairPossession` (RULES_SPEC_T2 §3.4):
 * - Executed strictly at start of Mission Phase.
 * - Uses `navigation` for transports/ships and `intelligence` for possessions/objects.
 * - Enforces per-item cap (1 attempt/phase) and per-repairer cap (default 1 attempt/phase;
 *   automatic repairs ignore the repairer cap).
 * - Rejects non-repairable or undamaged items.
 */
export function resolvePossessionRepair(
  input: RepairCheckInput,
): RepairCheckResult | ProvinceSpecialError {
  if ((input.itemKind === "possession" && input.role === "hegemony") ||
      (input.repairerKind === "military" && (!input.repairerIsElite || input.itemKind !== "transport"))) {
    return { ok: false, code: "INELIGIBLE_REPAIRER", message: "Repairer cannot repair this item." };
  }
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
  if (input.autoRepairAllStacked) return {
    ok: true, repaired: true, targetNumber: 6, die: null,
    checkStat: input.itemKind === "transport" ? "navigation" : "intelligence",
  };
  const maxPerRepairer = Math.min(1, input.maxAttemptsPerRepairerPerPhase ?? 1);
  if (input.repairerAttemptsThisPhase >= maxPerRepairer) {
    return {
      ok: false,
      code: "PER_REPAIRER_CAP_REACHED",
      message: `Repairer ${input.repairerId} has reached their repair attempt cap for this phase.`,
    };
  }
  if (input.die === undefined || !Number.isInteger(input.die) || input.die < 1 || input.die > 6) {
    return {
      ok: false,
      code: "INVALID_DIE",
      message: `Repair die must be an integer in [1, 6], got ${input.die}.`,
    };
  }

  const checkStat = input.itemKind === "transport" ? "navigation" : "intelligence";
  const baseStat =
    checkStat === "navigation" ? input.repairerNavigation : input.repairerIntelligence;
  const targetNumber = Math.max(0, Math.min(6, baseStat + (input.traitBonus ?? 0)));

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
  readonly friendlyPrisonerInOrbit: boolean;
  readonly maneuver: number;
  readonly ignorePilotNavCap?: boolean;
  readonly transportOffense: number;
  readonly mishapDie?: number;
  readonly enforceSingleOrbitalRescuePerOrbit?: boolean;
  readonly missionSucceeded: boolean;
}

export interface OrbitalRescueResult {
  readonly ok: true;
  readonly drawMode: "bonus_only";
  readonly bonusDraws: number;
  readonly succeeded: boolean;
  readonly mishap: "none" | "damaged" | "destroyed_captured" | "destroyed_killed";
}

export function resolveOrbitalPrisonerRescue(
  input: OrbitalRescueInput,
): OrbitalRescueResult | ProvinceSpecialError {
  if (input.enforceSingleOrbitalRescuePerOrbit !== false && input.orbitalRescueAlreadyUsedOnPlanetThisPhase) {
    return {
      ok: false,
      code: "ORBITAL_RESCUE_CAP_EXCEEDED",
      message: `Orbital Prisoner Rescue is limited to at most 1 attempt per planet (${input.planetId}) per Mission Phase.`,
    };
  }
  if (!input.friendlyPrisonerInOrbit) {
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
    input.pilotNavigation < 2
  ) {
    return {
      ok: false,
      code: "INELIGIBLE_RESCUE_TRANSPORT",
      message: "Orbital Prisoner Rescue requires an undamaged friendly personal transport piloted by its owner with navigation >= 2.",
    };
  }
  if (input.passengerIds.length + 2 > input.passengerCapacity) {
    return {
      ok: false,
      code: "TRANSPORT_CAPACITY_EXCEEDED",
      message: `Passenger count (${input.passengerIds.length}) exceeds transport capacity (${input.passengerCapacity}).`,
    };
  }

  const die = input.missionSucceeded ? 1 : input.mishapDie;
  if (die === undefined || !Number.isInteger(die) || die < 1 || die > 6) {
    return { ok: false, code: "INVALID_DIE", message: "A failed rescue requires a mishap die." };
  }
  return {
    ok: true, drawMode: "bonus_only",
    bonusDraws: computeTransportEvasion(input.maneuver, input.pilotNavigation, input.ignorePilotNavCap ?? false) + input.transportOffense,
    succeeded: input.missionSucceeded,
    mishap: die <= 3 ? "none" : die === 4 ? "damaged" : die === 5 ? "destroyed_captured" : "destroyed_killed",
  };
}

export function canMoveSovereign(sovereign: SovereignRuntimeState,
  from: { readonly planetId: PlanetId; readonly environId: string | null },
  to: { readonly planetId: PlanetId; readonly environId: string | null }): boolean {
  return sovereign.activated && !sovereign.capturedOrRemoved && !sovereign.assassinated &&
    (sovereign.spaceLeadership ?? 0) > 0 && from.planetId === sovereign.homePlanetId &&
    to.planetId === sovereign.homePlanetId &&
    ((from.environId === null && to.environId === sovereign.homeEnvironId) ||
     (to.environId === null && from.environId === sovereign.homeEnvironId));
}
