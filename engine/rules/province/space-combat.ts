import { provinceLossMultiplier } from "../queries/province-queries.js";
import { PDB_RAKING_COLUMN, lookupPdbSpaceProfile } from "../queries/tables/pdb-space.js";
export { lookupPdbSpaceProfile, resolvePdbSpaceDamage } from "../queries/tables/pdb-space.js";
import { oppositeRole } from "../../core/loyalty.js";
import type { Role, PdbLevel, PdbStatus } from "../../core/ids.js";
import type { RuleTableMap } from "../../core/config.js";
import type { EntityId, OperativeId, PlanetId, UnitId } from "../../core/ids.js";
import {
  computeUnshiftedMilitaryColumnIndexBigInt, clampMilitaryColumnBigInt,
  lookupMilitaryCrtCell,
  MILITARY_CRT_COLUMNS,
  type MilitaryCrtColumnKey,
} from "../tables/military-crt.js";
import type { SpaceOperativeLink, SpaceUnitState } from "./types.js";

export interface InterceptionCommitmentResult {
  readonly ok: true;
  readonly updatedUnits: readonly SpaceUnitState[];
  readonly interceptionGroupId: EntityId;
  readonly committedUnitIds: readonly UnitId[];
}

export interface SpaceActionError {
  readonly ok: false;
  readonly code: string;
  readonly message: string;
}

/**
 * Orbital entry/exit interception (`space.interceptEntryExit`) or stationary orbital
 * interception (`space.interceptStationary` when `allowStationaryOrbitalInterception === true`):
 * - Whole-stack commitment (all eligible interceptors in the committing stack commit together).
 * - Consumes interceptor for the turn (`interceptionConsumedThisTurn = true`).
 * - Separate interceptions aggregate under distinct interception groups.
 * - NO voluntary reinforcement of an already-active interception stack.
 */
export function commitOrbitalInterception(params: {
  readonly kind: "entry_exit" | "stationary";
  readonly allowStationaryOrbitalInterception: boolean;
  readonly planetId: PlanetId;
  readonly stackUnitIds: readonly UnitId[];
  readonly allUnits: Readonly<Record<UnitId, SpaceUnitState>>;
  readonly existingActiveInterceptionGroupId?: EntityId | null;
  readonly newInterceptionGroupId: EntityId;
}): InterceptionCommitmentResult | SpaceActionError {
  if (params.kind === "stationary" && !params.allowStationaryOrbitalInterception) {
    return {
      ok: false,
      code: "STATIONARY_INTERCEPTION_DISABLED",
      message: "Stationary orbital interception is disabled in this ruleset.",
    };
  }
  if (
    params.existingActiveInterceptionGroupId !== undefined &&
    params.existingActiveInterceptionGroupId !== null
  ) {
    return {
      ok: false,
      code: "NO_VOLUNTARY_REINFORCEMENT",
      message: "Voluntary reinforcement of an active interception stack is prohibited.",
    };
  }
  if (params.stackUnitIds.length === 0) {
    return {
      ok: false,
      code: "EMPTY_INTERCEPTION_STACK",
      message: "Interception requires at least one eligible orbital unit.",
    };
  }

  const seen = new Set<UnitId>();
  const committed: SpaceUnitState[] = [];
  for (const uid of params.stackUnitIds) {
    if (seen.has(uid)) {
      return {
        ok: false,
        code: "DUPLICATE_UNIT_ID",
        message: `Duplicate unit ${uid} in interception commitment.`,
      };
    }
    seen.add(uid);
    const unit = Object.hasOwn(params.allUnits, uid) ? params.allUnits[uid] : undefined;
    if (unit === undefined) {
      return { ok: false, code: "UNKNOWN_UNIT", message: `Unknown unit ${uid}.` };
    }
    if (unit.planetId !== params.planetId || unit.driftState !== "none" || (unit.status && unit.status !== "in_orbit")) {
      return {
        ok: false,
        code: "UNIT_NOT_IN_ORBIT",
        message: `Unit ${uid} is not in orbit of ${params.planetId}.`,
      };
    }
    if (unit.status === "loaded_cargo" || (!unit.canInterceptInOrbit && unit.unitClass !== "specialist_ambush")) {
      return {
        ok: false,
        code: "UNIT_CANNOT_INTERCEPT",
        message: `Unit ${uid} is not capable of orbital interception.`,
      };
    }
    if (unit.interceptionConsumedThisTurn || unit.isIntercepting) {
      return {
        ok: false,
        code: "INTERCEPTOR_ALREADY_CONSUMED",
        message: `Unit ${uid} has already committed to interception this turn.`,
      };
    }
    committed.push(
      Object.freeze({
        ...unit,
        isIntercepting: true,
        interceptionConsumedThisTurn: true,
        interceptionGroupId: params.newInterceptionGroupId,
      }),
    );
  }

  if (Object.values(params.allUnits).some(u => u.planetId === params.planetId && u.role === committed[0]!.role &&
      u.driftState === "none" && !u.isIntercepting && !u.interceptionConsumedThisTurn &&
      (!u.status || u.status === "in_orbit") && (u.canInterceptInOrbit || u.unitClass === "specialist_ambush") && !seen.has(u.unitId))) {
    return { ok: false, code: "INCOMPLETE_STACK", message: "Commit the entire eligible interception stack." };
  }
  if (!committed.some(u => u.unitClass !== "specialist_ambush" && u.spaceCombat >= 1) ||
      committed.some(u => u.role !== committed[0]!.role)) {
    return { ok: false, code: "INVALID_INTERCEPTION", message: "A friendly ordinary interceptor is required." };
  }
  return Object.freeze({
    ok: true,
    updatedUnits: Object.freeze(committed),
    interceptionGroupId: params.newInterceptionGroupId,
    committedUnitIds: Object.freeze([...params.stackUnitIds]),
  });
}

export type SpaceCombatPosture = "standard" | "press" | "evasive" | "withdraw";

function ordinary(u: SpaceUnitState) {
  return u.status !== "loaded_cargo" && u.unitClass !== "specialist_ambush" && u.spaceCombat >= 1;
}

/** Select one Orbit Box's participants before naming leaders or rolling. */
export function selectOrbitalBattle(input: {
  readonly units: readonly SpaceUnitState[];
  readonly phasingRole: Role;
  readonly unified: boolean;
  readonly interceptionPending: boolean;
  readonly fleetBattleFought: boolean;
  readonly declaration?: Role | "pdb";
  readonly pdb?: { readonly level: PdbLevel; readonly status: PdbStatus; readonly controller: Role | "neither" };
}) {
  const { phasingRole, unified, interceptionPending, declaration, pdb } = input;
  if (input.fleetBattleFought || (!interceptionPending && !declaration)) return null;
  const ships = input.units.filter(u => (u.status === undefined || u.status === "in_orbit") && u.driftState === "none");
  const participants = ships.filter(u => unified || u.isIntercepting === interceptionPending);
  const targetKind = interceptionPending ? "interception" : declaration === "pdb" ? "pdb" : "open_fleet";
  if (targetKind === "pdb" && (!pdb || pdb.controller === phasingRole)) return null;
  let attacker = interceptionPending
    ? unified && ships.some(u => u.role === phasingRole && !u.isIntercepting) ? phasingRole : oppositeRole(phasingRole)
    : declaration === "pdb" ? phasingRole : declaration!;
  const offensive = (role: Role) => participants.some(u => u.role === role && ordinary(u));
  if (!offensive(attacker)) {
    if (!(unified && interceptionPending && offensive(oppositeRole(attacker)))) return null;
    attacker = oppositeRole(attacker);
  }
  const attackerUnits = participants.filter(u => u.role === attacker);
  const defenderUnits = participants.filter(u => u.role !== attacker);
  if (targetKind !== "pdb" && !defenderUnits.length) return null;
  const aidShift = pdb && (unified || !interceptionPending) && targetKind !== "pdb"
    ? lookupPdbSpaceProfile(pdb.level, pdb.status, pdb.controller === oppositeRole(attacker)).aidShift : 0;
  return { targetKind, attacker, attackerUnits, defenderUnits, aidShift,
    barsPdbAttack: unified || !interceptionPending, mandatory: interceptionPending };
}

export interface SpaceCombatInput {
  readonly determinedAssault?: boolean;
  readonly largeBattleCasualtyScaling?: boolean;
  readonly attackerUnits: readonly SpaceUnitState[];
  readonly defenderUnits: readonly SpaceUnitState[];
  readonly attackerSpaceLeadership: number;
  readonly defenderSpaceLeadership: number;
  readonly attackerPosture?: SpaceCombatPosture;
  readonly defenderPosture?: SpaceCombatPosture;
  readonly extraColumnShift?: number;
}

export interface SpaceCombatProfile {
  readonly lossMultiplier: number;
  readonly attackerStrength: number;
  readonly defenderStrength: number;
  readonly baseColumnIndex: number;
  readonly baseColumnKey: MilitaryCrtColumnKey;
  readonly finalColumnIndex: number;
  readonly finalColumnKey: MilitaryCrtColumnKey;
  readonly totalShift: number;
  readonly shifts: readonly { readonly label: string; readonly delta: number }[];
}

export function buildSpaceCombatProfile(input: SpaceCombatInput): SpaceCombatProfile {
  const attackers = input.attackerUnits.filter(ordinary);
  const defenders = input.defenderUnits.filter(ordinary);
  if (input.determinedAssault && attackers.some(u => u.spaceCombat < 3)) throw new RangeError("Weak assault unit.");
  const sum = (units: readonly SpaceUnitState[]) => units.reduce((n, u) => n + BigInt(u.spaceCombat), 0n);
  const attack = sum(attackers);
  const defense = sum(defenders.length ? defenders : input.defenderUnits.filter(u =>
    u.unitClass === "specialist_ambush" && u.status !== "loaded_cargo"));
  const attackerStrength = Number(attack), defenderStrength = Number(defense);
  const baseColumnIndex = computeUnshiftedMilitaryColumnIndexBigInt(attack, defense);
  const shifts: { readonly label: string; readonly delta: number }[] = [];
  let totalShift = input.determinedAssault ? -2 : 0;
  if (input.determinedAssault) shifts.push({ label: "Determined assault", delta: -2 });

  const leaderShift = BigInt(input.attackerSpaceLeadership) - BigInt(input.defenderSpaceLeadership);
  if (leaderShift !== 0n) {
    shifts.push({ label: "Space leadership differential", delta: Number(leaderShift) });
  }

  if (input.attackerPosture === "press") {
    totalShift += 1;
    shifts.push({ label: "Attacker press posture", delta: 1 });
  } else if (input.attackerPosture === "evasive") {
    totalShift -= 1;
    shifts.push({ label: "Attacker evasive posture", delta: -1 });
  }

  if (input.defenderPosture === "evasive") {
    totalShift -= 1;
    shifts.push({ label: "Defender evasive posture", delta: -1 });
  }

  if (input.extraColumnShift !== undefined && input.extraColumnShift !== 0) {
    totalShift += input.extraColumnShift;
    shifts.push({ label: "Extra column shift", delta: input.extraColumnShift });
  }

  const finalColumnIndex = clampMilitaryColumnBigInt(BigInt(baseColumnIndex) + leaderShift + BigInt(totalShift));
  return Object.freeze({
    lossMultiplier: provinceLossMultiplier(attack + defense, input.largeBattleCasualtyScaling, input.determinedAssault),
    attackerStrength,
    defenderStrength,
    baseColumnIndex,
    baseColumnKey: MILITARY_CRT_COLUMNS[baseColumnIndex]!,
    finalColumnIndex,
    finalColumnKey: MILITARY_CRT_COLUMNS[finalColumnIndex]!,
    totalShift: Number(leaderShift + BigInt(totalShift)),
    shifts: Object.freeze(shifts),
  });
}

export interface SpaceCombatResolution {
  readonly profile: SpaceCombatProfile;
  readonly attackerDie: number;
  readonly defenderDie: number;
  readonly attackerLossBudget: number;
  readonly defenderLossBudget: number;
}

export function resolveSpaceCombatRound(
  profile: SpaceCombatProfile,
  attackerDie: number,
  defenderDie: number,
  tableOverrides?: Partial<RuleTableMap>,
): SpaceCombatResolution {
  const atkCell = lookupMilitaryCrtCell(profile.finalColumnIndex, attackerDie, tableOverrides, "province_strict");
  const defCell = lookupMilitaryCrtCell(profile.finalColumnIndex, defenderDie, tableOverrides, "province_strict");
  return Object.freeze({
    profile,
    attackerDie,
    defenderDie,
    attackerLossBudget: defCell.attackerLoss * profile.lossMultiplier,
    defenderLossBudget: atkCell.defenderLoss * profile.lossMultiplier,
  });
}

/**
 * Validates `space.declareBattle` ordering & mutual exclusion with PDB attack:
 * - Mandatory intercepted battles MUST resolve before optional subsequent battles.
 * - Optional space battle is mutually exclusive with PDB attack for the participating units.
 */
export function validateDeclareSpaceBattle(params: {
  readonly pendingMandatoryInterceptedBattles: number;
  readonly attackerUnits: readonly SpaceUnitState[];
  readonly defenderUnits: readonly SpaceUnitState[];
}): { readonly ok: true } | SpaceActionError {
  if (params.pendingMandatoryInterceptedBattles > 0) {
    return {
      ok: false,
      code: "MANDATORY_INTERCEPTED_BATTLES_PENDING",
      message: "All mandatory intercepted battles must resolve before declaring an optional space battle.",
    };
  }
  if (params.attackerUnits.length === 0 || params.defenderUnits.length === 0) {
    return {
      ok: false,
      code: "MISSING_COMBATANTS",
      message: "Space battle requires attacking and defending space units.",
    };
  }
  if (params.attackerUnits.some((u) => u.attackedPdbThisTurn)) {
    return {
      ok: false,
      code: "MUTUALLY_EXCLUSIVE_WITH_PDB_ATTACK",
      message: "Units that attacked a PDB this turn cannot also declare an optional space battle.",
    };
  }
  return { ok: true };
}

/**
 * Computes the maximum total whole-unit `spaceCombat` achievable without exceeding `lossBudget`
 * using 0-1 knapsack dynamic programming.
 */
function computeMaxFeasibleSpaceLoss(
  availableUnits: readonly SpaceUnitState[],
  lossBudget: number,
): number {
  const budget = Math.floor(lossBudget);
  if (budget <= 0) {
    return 0;
  }
  const weights: number[] = [];
  let totalStrength = 0;
  for (const unit of availableUnits) {
    const w = Math.floor(unit.spaceCombat);
    if (w > 0 && w <= budget) {
      weights.push(w);
      totalStrength += w;
    }
  }
  if (totalStrength <= budget) {
    return totalStrength;
  }
  const achievable = new Uint8Array(budget + 1);
  achievable[0] = 1;
  let maxAchievable = 0;
  for (const w of weights) {
    for (let s = budget; s >= w; s -= 1) {
      if (achievable[s - w] === 1 && achievable[s] === 0) {
        achievable[s] = 1;
        if (s > maxAchievable) {
          maxAchievable = s;
          if (maxAchievable === budget) {
            return budget;
          }
        }
      }
    }
  }
  return maxAchievable;
}

/**
 * Allocates whole-unit space losses without exceeding the loss budget, and collects any
 * loaded ground units destroyed when their carrier is eliminated.
 */
export function allocateSpaceLosses(params: {
  readonly availableUnits: readonly SpaceUnitState[];
  readonly selectedUnitIds: readonly UnitId[];
  readonly lossBudget: number;
}):
  | {
      readonly ok: true;
      readonly eliminatedUnitIds: readonly UnitId[];
      readonly destroyedCargoUnitIds: readonly UnitId[];
      readonly survivingUnits: readonly SpaceUnitState[];
      readonly spentStrength: number;
    }
  | SpaceActionError {
  const mixed = params.availableUnits.some(ordinary);
  const available = params.availableUnits.filter(u => u.status !== "loaded_cargo" && (!mixed || ordinary(u)));
  const byId = new Map<UnitId, SpaceUnitState>(available.map((u) => [u.unitId, u]));
  const selectedSet = new Set<UnitId>();
  let spentStrength = 0;
  const destroyedCargo: UnitId[] = [];

  for (const uid of params.selectedUnitIds) {
    if (selectedSet.has(uid)) {
      return { ok: false, code: "DUPLICATE_UNIT", message: `Unit ${uid} selected twice.` };
    }
    const unit = byId.get(uid);
    if (unit === undefined) {
      return { ok: false, code: "UNKNOWN_UNIT", message: `Unit ${uid} is not in this battle.` };
    }
    selectedSet.add(uid);
    spentStrength += unit.spaceCombat;
    destroyedCargo.push(...unit.loadedGroundUnitIds);
  }

  if (spentStrength > params.lossBudget) {
    return {
      ok: false,
      code: "EXCEEDS_LOSS_BUDGET",
      message: `Selected space losses (${spentStrength}) exceed loss budget (${params.lossBudget}).`,
    };
  }

  // Global optimal whole-unit fulfillment check: must equal maximum feasible removal across all available units
  const maxFeasible = computeMaxFeasibleSpaceLoss([...byId.values()], params.lossBudget);
  if (spentStrength !== maxFeasible) {
    return {
      ok: false,
      code: "INCOMPLETE_LOSS_ALLOCATION",
      message: `Selected space losses (${spentStrength}) must equal maximum feasible whole-unit removal (${maxFeasible}) for budget ${params.lossBudget}.`,
    };
  }

  if (mixed && available.every(u => selectedSet.has(u.unitId))) {
    for (const u of params.availableUnits) if (u.unitClass === "specialist_ambush") selectedSet.add(u.unitId);
  }
  const survivingUnits = params.availableUnits.filter((u) => !selectedSet.has(u.unitId));
  return Object.freeze({
    ok: true,
    eliminatedUnitIds: Object.freeze([...selectedSet]),
    destroyedCargoUnitIds: Object.freeze(destroyedCargo),
    survivingUnits: Object.freeze(survivingUnits),
    spentStrength,
  });
}

/**
 * One-sided Raking Fire (`space.rakeFire`):
 * Distinct from Tier 1 two-way `base.fire`; fires one-sidedly per crossing;
 * survivors continue movement.
 */
export interface RakingFireProfile {
  readonly firerStrength: number;
  readonly targetStrength: number;
  readonly columnIndex: number;
  readonly columnKey: MilitaryCrtColumnKey;
}

export function buildRakingFireProfile(
  level: 1 | 2,
  targetStrength: number,
  extraShift = 0,
): RakingFireProfile {
  const firerStrength = level === 1 ? 2 : 4;
  if (targetStrength <= 0) {
    throw new RangeError("Raking fire requires positive strength on firer and target.");
  }
  const baseCol = PDB_RAKING_COLUMN[level];
  const columnIndex = Math.max(0, Math.min(MILITARY_CRT_COLUMNS.length - 1, baseCol + extraShift));
  return Object.freeze({
    firerStrength,
    targetStrength,
    columnIndex,
    columnKey: MILITARY_CRT_COLUMNS[columnIndex]!,
  });
}

export function resolveRakingFireRoll(
  profile: RakingFireProfile,
  die: number,
  tableOverrides?: Partial<RuleTableMap>,
): {
  readonly profile: RakingFireProfile;
  readonly die: number;
  readonly targetLossBudget: number;
  readonly firerLossBudget: 0;
  readonly survivorsContinueMovement: true;
} {
  const cell = lookupMilitaryCrtCell(profile.columnIndex, die, tableOverrides, "province_strict");
  return Object.freeze({
    profile,
    die,
    targetLossBudget: cell.defenderLoss,
    firerLossBudget: 0,
    survivorsContinueMovement: true,
  });
}

/**
 * Fleet-Detachment Detection Attack (`space.fleetDetachAttack`):
 * Uses shield differential, withdrawal rules, and single-round damage resolution.
 */
export interface FleetDetachAttackInput {
  readonly detachmentStrength: number;
  readonly transportShields: number;
  readonly transportOffense?: number;
  readonly shipOffenseInDefensiveEncounters?: boolean;
  readonly transportDamaged?: boolean;
  readonly pilotNavigation?: number;
  readonly withdrawRequested: boolean;
  readonly die: number;
}

export interface FleetDetachAttackResult {
  readonly shieldDifferential: number;
  readonly outcome: "evaded" | "damaged" | "destroyed";
  readonly withdrew: boolean;
  readonly roundsResolved: 1;
}

export function resolveFleetDetachAttack(
  input: FleetDetachAttackInput,
): FleetDetachAttackResult {
  if (!Number.isInteger(input.die) || input.die < 1 || input.die > 6) {
    throw new RangeError(`Fleet-detachment attack die must be in [1, 6], got ${input.die}.`);
  }
  const offense = input.shipOffenseInDefensiveEncounters && !input.transportDamaged && (input.pilotNavigation ?? 0) >= 1
    ? input.transportOffense ?? 0 : 0;
  const shieldDifferential = input.detachmentStrength - input.transportShields - offense;
  const effectiveRoll = input.die + shieldDifferential - (input.withdrawRequested ? 1 : 0);

  let outcome: "evaded" | "damaged" | "destroyed";
  if (effectiveRoll >= 6) {
    outcome = "destroyed";
  } else if (effectiveRoll >= 4) {
    outcome = "damaged";
  } else {
    outcome = "evaded";
  }

  return Object.freeze({
    shieldDifferential,
    outcome,
    withdrew: input.withdrawRequested && outcome !== "destroyed",
    roundsResolved: 1,
  });
}

/**
 * Carrier loading & unloading (`space.loadTransport`, `space.unloadTransport`).
 */
export function loadGroundUnitsOntoCarrier(
  carrier: SpaceUnitState,
  groundUnitIds: readonly UnitId[],
): { readonly ok: true; readonly carrier: SpaceUnitState } | SpaceActionError {
  if (carrier.transportCapacity <= 0) {
    return {
      ok: false,
      code: "NOT_A_CARRIER",
      message: `Unit ${carrier.unitId} has zero transport capacity.`,
    };
  }
  const seenRequested = new Set<UnitId>();
  for (const gid of groundUnitIds) {
    if (seenRequested.has(gid)) {
      return {
        ok: false,
        code: "DUPLICATE_UNIT_ID",
        message: `Duplicate ground unit ${gid} in carrier load request.`,
      };
    }
    seenRequested.add(gid);
  }
  const existing = new Set<UnitId>(carrier.loadedGroundUnitIds);
  const toAdd = groundUnitIds.filter((id) => !existing.has(id));
  if (carrier.loadedGroundUnitIds.length + toAdd.length > carrier.transportCapacity) {
    return {
      ok: false,
      code: "CARRIER_CAPACITY_EXCEEDED",
      message: `Carrier ${carrier.unitId} capacity is ${carrier.transportCapacity}; cannot load ${carrier.loadedGroundUnitIds.length + toAdd.length} units.`,
    };
  }
  return Object.freeze({
    ok: true,
    carrier: Object.freeze({
      ...carrier,
      loadedGroundUnitIds: Object.freeze([...carrier.loadedGroundUnitIds, ...toAdd]),
    }),
  });
}

export function unloadGroundUnitsFromCarrier(
  carrier: SpaceUnitState,
  groundUnitIds: readonly UnitId[],
): { readonly ok: true; readonly carrier: SpaceUnitState; readonly unloadedIds: readonly UnitId[] } | SpaceActionError {
  const seenRequested = new Set<UnitId>();
  const loadedSet = new Set<UnitId>(carrier.loadedGroundUnitIds);
  for (const gid of groundUnitIds) {
    if (seenRequested.has(gid)) {
      return {
        ok: false,
        code: "DUPLICATE_UNIT_ID",
        message: `Duplicate ground unit ${gid} in carrier unload request.`,
      };
    }
    seenRequested.add(gid);
    if (!loadedSet.has(gid)) {
      return {
        ok: false,
        code: "UNIT_NOT_LOADED",
        message: `Ground unit ${gid} is not loaded on carrier ${carrier.unitId}.`,
      };
    }
  }
  const removeSet = new Set<UnitId>(groundUnitIds);
  const remaining = carrier.loadedGroundUnitIds.filter((id) => !removeSet.has(id));
  return Object.freeze({
    ok: true,
    carrier: Object.freeze({
      ...carrier,
      loadedGroundUnitIds: Object.freeze(remaining),
    }),
    unloadedIds: Object.freeze([...groundUnitIds]),
  });
}

/**
 * Character Space Transfer (`space.transferCharacters`, ERR-04):
 * Characters in space may transfer to or accompany ONLY military units with which
 * they began the turn stacked (`startOfTurnMilitaryUnitIds`).
 */
export function transferCharacterInSpace(
  operative: SpaceOperativeLink,
  targetMilitaryUnitId: UnitId,
): { readonly ok: true; readonly operative: SpaceOperativeLink } | SpaceActionError {
  if (!operative.startOfTurnMilitaryUnitIds.includes(targetMilitaryUnitId)) {
    return {
      ok: false,
      code: "ERR04_NOT_STACKED_AT_TURN_START",
      message: `Operative ${operative.operativeId} may only transfer to a military unit with which they began the turn stacked (ERR-04).`,
    };
  }
  return Object.freeze({
    ok: true,
    operative: Object.freeze({
      ...operative,
      currentMilitaryUnitId: targetMilitaryUnitId,
    }),
  });
}

/**
 * Orbit Reorganization (`space.reorganizeOrbit`):
 * Clears interception status, regroups orbital stacks, and resolves temporary PDB suppression.
 */
export function reorganizeOrbitUnits(
  units: readonly SpaceUnitState[],
): readonly SpaceUnitState[] {
  return Object.freeze(
    units.map((u) =>
      Object.freeze({
        ...u,
        isIntercepting: false,
        interceptionConsumedThisTurn: false,
        interceptionGroupId: null,
        movedThisPhase: false,
        attackedPdbThisTurn: false,
      }),
    ),
  );
}
