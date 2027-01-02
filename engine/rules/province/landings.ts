import { unitCanDescendFromOrbitToSurface } from "../../core/unit-resolve.js";
import type { UnitTemplateDef } from "../../core/campaign.js";
import type { RuleTableMap } from "../../core/config.js";
import type { EnvironId, PlanetId, Role, UnitId } from "../../core/ids.js";
import {
  buildMilitaryCombatProfile,
  lookupMilitaryCrtCell,
  type MilitaryCombatProfile,
  type MilitaryCombatProfileInput,
} from "../tables/military-crt.js";

export function classifyOrbitalLanding(units: readonly {
  readonly id: UnitId;
  readonly role: Role;
  readonly status: string;
  readonly orbitalStackKind: string;
  readonly template: Pick<UnitTemplateDef, "mobile" | "environCombat" | "unitClass">;
}[], movingRole: Role, alternateBlockade = false) {
  const movers = units.filter(u => u.role === movingRole && unitCanDescendFromOrbitToSurface(u, u.template));
  const candidates = units.filter(u => u.role !== movingRole && u.status === "in_orbit" &&
    (alternateBlockade || u.orbitalStackKind === "unintercepted"));
  return {
    eligibleMovingOrbitalUnits: movers.map(u => u.id), publicEnemyBlockCandidateCount: candidates.length,
    requiresPriorityOrder: movers.length > 1 && candidates.length > 0,
    availableBlockers: candidates.filter(u => u.template.unitClass !== "specialist_ambush").length,
  };
}

export interface LandingBlockadeInput {
  readonly planetId: PlanetId;
  readonly targetEnvironId: EnvironId;
  readonly landingUnitIds: readonly UnitId[];
  readonly opposingOrbitalBlockerCount: number;
  readonly landingPriorityOrder: readonly UnitId[];
}

export interface LandingBlockadeResult {
  readonly ok: true;
  readonly blockedCountRequired: number;
  readonly blockedUnitIds: readonly UnitId[];
  readonly landedUnitIds: readonly UnitId[];
}

export interface LandingError {
  readonly ok: false;
  readonly code: string;
  readonly message: string;
}

export function resolveOrbitalLandingBlockade(
  input: LandingBlockadeInput,
): LandingBlockadeResult | LandingError {
  if (input.landingUnitIds.length === 0) {
    return {
      ok: false,
      code: "NO_LANDING_UNITS",
      message: "Orbital landing requires at least one ground unit.",
    };
  }
  const landingSet = new Set<UnitId>(input.landingUnitIds);
  if (landingSet.size !== input.landingUnitIds.length) {
    return {
      ok: false,
      code: "DUPLICATE_LANDING_UNIT",
      message: "Landing force cannot contain duplicate unit IDs.",
    };
  }
  const blockedCountRequired = Math.min(
    input.landingUnitIds.length,
    Math.max(0, input.opposingOrbitalBlockerCount),
  );

  const order = input.landingPriorityOrder;
  if (order.length !== landingSet.size || new Set(order).size !== order.length || order.some(id => !landingSet.has(id))) {
    return { ok: false, code: "INVALID_LANDING_ORDER", message: "Rank every landing unit exactly once." };
  }
  const landedUnitIds = order.slice(0, order.length - blockedCountRequired);
  return Object.freeze({
    ok: true,
    blockedCountRequired,
    blockedUnitIds: Object.freeze(order.slice(landedUnitIds.length)),
    landedUnitIds: Object.freeze(landedUnitIds),
  });
}

export interface DeterminedAssaultUnit {
  readonly unitId: UnitId;
  readonly environCombat: number;
  readonly unitClass?: string;
  readonly status?: string;
}

export interface DeterminedAssaultValidationInput {
  readonly declarerRole: Role;
  readonly attackerRole: Role;
  readonly attackingUnits: readonly DeterminedAssaultUnit[];
  readonly targetIsPdb: boolean;
}

export const DETERMINED_ASSAULT_MIN_UNIT_STRENGTH = 3;
export const DETERMINED_ASSAULT_COLUMN_SHIFT = -2;
export const DETERMINED_ASSAULT_LOSS_MULTIPLIER = 2;

/**
 * Validates `landing.determinedAssault` (RULES_SPEC_T2 §2.3):
 * - Attacker-only declaration
 * - Every participating attacking unit MUST have strength >= 3
 * - Excludes PDB targets
 */
export function validateDeterminedAssault(
  input: DeterminedAssaultValidationInput,
): { readonly ok: true } | LandingError {
  if (input.declarerRole !== input.attackerRole) {
    return {
      ok: false,
      code: "ATTACKER_ONLY_DECLARATION",
      message: "Determined Assault may only be declared by the attacker.",
    };
  }
  if (input.targetIsPdb) {
    return {
      ok: false,
      code: "PDB_TARGET_EXCLUDED",
      message: "Determined Assault cannot be declared against a Planetary Defense Base target.",
    };
  }
  const ordinary = input.attackingUnits.filter(u => u.unitClass !== "specialist_ambush" && u.status !== "loaded_cargo");
  if (ordinary.length === 0) {
    return {
      ok: false,
      code: "NO_ATTACKING_UNITS",
      message: "Determined Assault requires at least one participating attacking unit.",
    };
  }
  const weakUnit = ordinary.find(
    (u) => u.environCombat < DETERMINED_ASSAULT_MIN_UNIT_STRENGTH,
  );
  if (weakUnit !== undefined) {
    return {
      ok: false,
      code: "UNIT_STRENGTH_BELOW_THREE",
      message: `Determined Assault requires every participating attacking unit to have strength >= 3 (unit ${weakUnit.unitId} has ${weakUnit.environCombat}).`,
    };
  }
  return { ok: true };
}

export interface DeterminedAssaultResolution {
  readonly profile: MilitaryCombatProfile;
  readonly attackerDie: number;
  readonly defenderDie: number;
  readonly rawAttackerLoss: number;
  readonly rawDefenderLoss: number;
  readonly doubledAttackerLoss: number;
  readonly doubledDefenderLoss: number;
}

/**
 * Builds Military CRT profile with Determined Assault's `-2` defender-favorable column shift.
 */
export function buildDeterminedAssaultProfile(
  baseInput: Omit<MilitaryCombatProfileInput, "extraShift"> & { readonly extraShift?: number },
): MilitaryCombatProfile {
  return buildMilitaryCombatProfile({
    ...baseInput,
    extraShift: (baseInput.extraShift ?? 0) + DETERMINED_ASSAULT_COLUMN_SHIFT,
  });
}

/**
 * Resolves Determined Assault combat rolls:
 * - Applies `-2` column defender-favorable odds shift (via profile)
 * - **Doubles losses for BOTH sides**
 */
export function resolveDeterminedAssaultRoll(
  profile: MilitaryCombatProfile,
  attackerDie: number,
  defenderDie: number,
  tableOverrides?: Partial<RuleTableMap>,
): DeterminedAssaultResolution {
  const atkCell = lookupMilitaryCrtCell(profile.finalColumnIndex, attackerDie, tableOverrides, "province_strict");
  const defCell = lookupMilitaryCrtCell(profile.finalColumnIndex, defenderDie, tableOverrides, "province_strict");
  const rawAttackerLoss = defCell.attackerLoss;
  const rawDefenderLoss = atkCell.defenderLoss;
  return Object.freeze({
    profile,
    attackerDie,
    defenderDie,
    rawAttackerLoss,
    rawDefenderLoss,
    doubledAttackerLoss: rawAttackerLoss * DETERMINED_ASSAULT_LOSS_MULTIPLIER,
    doubledDefenderLoss: rawDefenderLoss * DETERMINED_ASSAULT_LOSS_MULTIPLIER,
  });
}
