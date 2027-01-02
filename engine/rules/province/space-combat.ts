import { provinceLossMultiplier } from "../queries/province-queries.js";
import { PDB_RAKING_COLUMN, lookupPdbSpaceProfile, resolvePdbSpaceDamage } from "../queries/tables/pdb-space.js";
import { resolveCharacterDef } from "../../core/character-resolve.js";
import { formatStationaryInterceptScopeRawId } from "../../core/ephemeral-handles.js";
import { computeActualController } from "../../core/projection/board.js";
import { rollDieRouted } from "../../core/rng-adapter.js";
import { evaluateOperativeTraits, type TraitParticipant } from "../../core/trait-resolve.js";
import { resolveEffectiveUnitTemplate } from "../../core/unit-resolve.js";
import type { GameState, StarSystemBoardState, ProvinceStateSlice } from "../../core/state.js";
import type { ProvinceOrbitalInterceptFrame, ProvinceSpaceCombatFrame, StepResult } from "../../core/frames.js";
import type { DecisionKind } from "../../core/decisions.js";
import type { FrameHandler, RuleContext } from "../contracts.js";
import { addRevealGrant, allocateId } from "../effects/helpers.js";
import { makePrompt, requireBoard } from "../politics/state-helpers.js";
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
  readonly uncontrolledPdbAttackAllowed?: boolean;
  readonly pdb?: { readonly level: PdbLevel; readonly status: PdbStatus; readonly controller: Role | "neither" };
}) {
  const { phasingRole, unified, interceptionPending, declaration, pdb } = input;
  if (input.fleetBattleFought || (!interceptionPending && !declaration)) return null;
  const ships = input.units.filter(u => (u.status === undefined || u.status === "in_orbit") && u.driftState === "none");
  const participants = ships.filter(u => unified || u.isIntercepting === interceptionPending);
  const targetKind: "interception" | "pdb" | "open_fleet" =
    interceptionPending ? "interception" : declaration === "pdb" ? "pdb" : "open_fleet";
  if (targetKind === "pdb" && (!pdb || pdb.controller === phasingRole ||
      (pdb.controller === "neither" && input.uncontrolledPdbAttackAllowed === false))) return null;
  let attacker = interceptionPending
    ? unified && ships.some(u => u.role === phasingRole && !u.isIntercepting) ? phasingRole : oppositeRole(phasingRole)
    : declaration === "pdb" ? phasingRole : declaration!;
  const offensive = (role: Role) => participants.some(u => u.role === role && ordinary(u));
  if (!offensive(attacker)) {
    if (!(unified && interceptionPending && offensive(oppositeRole(attacker)))) return null;
    attacker = oppositeRole(attacker);
  }
  const attackerUnits = participants.filter(u => u.role === attacker);
  if (!interceptionPending && attackerUnits.some(u => u.attackedPdbThisTurn)) return null;
  const defenderUnits = participants.filter(u => u.role !== attacker);
  if (targetKind !== "pdb" && !defenderUnits.some(u => ordinary(u) ||
      (u.unitClass === "specialist_ambush" && u.spaceCombat > 0))) return null;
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
  readonly attackerSpaceLeadership: number | bigint;
  readonly defenderSpaceLeadership: number | bigint;
  readonly pdbDefense?: number;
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
  if (input.pdbDefense !== undefined && input.determinedAssault) throw new RangeError("Cannot assault a PDB.");
  const defenseUnits = defenders.length || input.pdbDefense ? defenders : input.defenderUnits.filter(u =>
    u.unitClass === "specialist_ambush" && u.status !== "loaded_cargo");
  const defense = BigInt(input.pdbDefense ?? 0) + sum(defenseUnits);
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

// Live frames store only serializable choices. Rebuild profiles from the board on resume.
type Groups = Record<Role, readonly UnitId[]>;
interface OrbitBox {
  uninterceptedIdsByRole?: Groups;
  interceptionStack?: { attackerRole: Role; committedByRole: Groups; battleResolved?: boolean } | null;
  pdbTemporarilySuppressed?: boolean;
}
interface OrbitSlice extends ProvinceStateSlice {
  interceptionConsumedUnitIdsThisTurn?: readonly UnitId[];
  attackedPdbUnitIdsThisTurn?: readonly UnitId[];
}
export interface InterceptCursor extends ProvinceOrbitalInterceptFrame {
  planetId?: PlanetId;
  enteringStackId?: EntityId;
  enteringUnitIds?: readonly UnitId[];
  transitId?: string;
  unitIds?: readonly UnitId[];
  operativeIds?: readonly string[];
  transportIds?: readonly string[];
  frozenEscortedPrisonerIds?: readonly string[];
  remainingPlanetIds?: readonly PlanetId[];
}
type Stage = "interception" | "phasing" | "opposing" | "pdb" | "posture" | "attackerLeader" |
  "defenderLeader" | "assault" | "roll" | "losses" | "reorganize";
interface BattleCursor extends ProvinceSpaceCombatFrame {
  planetId?: PlanetId;
  remainingPlanetIds?: readonly PlanetId[];
  stage?: Stage;
  battleId?: EntityId;
  targetKind?: "interception" | "open_fleet" | "pdb";
  attacker?: Role;
  usePdbAid?: boolean;
  aidingUnitIds?: readonly UnitId[];
  attackerLeader?: EntityId | null;
  defenderLeader?: EntityId | null;
  determinedAssault?: boolean;
  resolution?: SpaceCombatResolution;
}
type Cursor = BattleCursor | InterceptCursor;
type Output = { state: GameState; step: StepResult };
function invalid(state: GameState): Output {
  return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
}
function complete(state: GameState, { kind, frameId }: Cursor, payload = {}): Output {
  return { state, step: { kind: "complete", result: { kind, frameId, status: "completed", payload } } };
}
function ask(state: GameState, frame: Cursor, role: Role, kind: DecisionKind, context: Record<string, unknown>): Output {
  const result = makePrompt(state, role, kind, context);
  return { state: result.state, step: { kind: "await", frame, decision: { mode: "single", prompt: result.prompt } } };
}
function planets(context: RuleContext) {
  return context.campaign.galaxy.systems.flatMap(s => s.planets.map(p => p.id));
}
function variant(context: RuleContext, key: "unifiedOrbitalBattlesAndPdbParticipation" |
  "largeBattleCasualtyScaling" | "persistInspectedMobileVisibility") {
  const { config, variants } = context.ruleset;
  return variants?.flags[key] ?? config.variantFlags[key] ??
    (key === "persistInspectedMobileVisibility" && config.variantFlags.keepMobileRevealed);
}
function boxAt(slice: OrbitSlice, id: PlanetId): OrbitBox {
  return (slice.orbits?.[id] as OrbitBox | undefined) ?? {};
}
function shipsAt(board: StarSystemBoardState, context: RuleContext, planetId: PlanetId, entering?: readonly UnitId[]): SpaceUnitState[] {
  const slice: OrbitSlice = board.province!;
  const stack = boxAt(slice, planetId).interceptionStack;
  const systemId = context.campaign.galaxy.systems.find(s => s.planets.some(p => p.id === planetId))!.id;
  const units = Object.values(board.units);
  return units.filter(u => (u.status === "in_orbit" && u.planetId === planetId) ||
    (u.status === "in_transit" && entering?.includes(u.id)))
    .sort((a, b) => (a.creationOrdinal ?? 0) - (b.creationOrdinal ?? 0)).map(u => {
      const t = resolveEffectiveUnitTemplate(context.campaign.units.find(t => t.id === u.templateId)!, "province");
      return {
        unitId: u.id, templateId: t.id, role: u.role, planetId, systemId, status: u.status,
        unitClass: t.unitClass ?? "space", spaceCombat: t.spaceCombat, environCombat: t.environCombat,
        canInterceptInOrbit: t.mobile && t.canInterceptInOrbit === true, canRakeFire: !!t.canRakeFire,
        transportCapacity: t.transportCapacity ?? 0, navigationRating: t.navigationRating ?? 0,
        loadedGroundUnitIds: units.filter(c => c.status === "loaded_cargo" && c.carrierUnitId === u.id).map(c => c.id),
        isIntercepting: stack?.committedByRole[u.role].includes(u.id) ?? (u.orbitalStackKind === "interception"),
        interceptionConsumedThisTurn: !!slice.interceptionConsumedUnitIdsThisTurn?.includes(u.id),
        interceptionGroupId: null, driftState: "none", movedThisPhase: u.movedThisSegment,
        attackedPdbThisTurn: !!slice.attackedPdbUnitIdsThisTurn?.includes(u.id), damaged: false,
      };
    });
}
function ids(ships: readonly SpaceUnitState[]) { return ships.map(s => s.unitId); }
function subset(values: unknown, eligible: readonly string[]): values is string[] {
  return Array.isArray(values) && new Set(values).size === values.length && values.every(id => eligible.includes(id));
}

// Rebuild both indexes together and keep cargo and attached actors with their host.
function writeOrbit(board: StarSystemBoardState, planetId: PlanetId, committed: Set<UnitId>, resolved: boolean,
  suppressed: boolean, flight?: InterceptCursor, fallbackHost?: UnitId): StarSystemBoardState {
  const slice = board.province!;
  const units = { ...board.units };
  const operatives = { ...board.operatives }, transports = { ...board.transports };
  if (flight) {
    const location = { planetId, environId: null, driftSystemId: null, orbitalStackKind: "interception" as const };
    const arriving = new Set((flight.enteringUnitIds ?? flight.unitIds ?? []).filter(id => committed.has(id)));
    for (const id of arriving) {
      const u = units[id];
      if (u?.status === "in_transit") units[id] = { ...u, ...location, status: "in_orbit" };
    }
    const host = (id?: string | null) => id && arriving.has(id) ? id : fallbackHost ?? null;
    for (const op of Object.values(operatives)) {
      const prisoner = flight.frozenEscortedPrisonerIds?.includes(op.id);
      if (op.lane === "in_transit" && (prisoner || flight.operativeIds?.includes(op.id) ||
          (op.currentMilitaryUnitId && arriving.has(op.currentMilitaryUnitId)))) {
        operatives[op.id] = { ...op, ...location, currentMilitaryUnitId: host(op.currentMilitaryUnitId),
          lane: prisoner ? "prisoner" : "military_stack" };
      }
    }
    for (const tr of Object.values(transports)) {
      if (tr.zone === "in_transit" && (flight.transportIds?.includes(tr.id) ||
          (tr.currentMilitaryUnitId && arriving.has(tr.currentMilitaryUnitId))))
        transports[tr.id] = { ...tr, ...location, zone: "in_orbit", currentMilitaryUnitId: host(tr.currentMilitaryUnitId) };
    }
  }
  const open: Record<Role, string[]> = { insurgent: [], hegemony: [] };
  const locked: Record<Role, string[]> = { insurgent: [], hegemony: [] };
  const kind = (id: string) => committed.has(id) ? "interception" as const : "unintercepted" as const;
  for (const u of Object.values(units).sort((a, b) => (a.creationOrdinal ?? 0) - (b.creationOrdinal ?? 0))) {
    if (u.planetId === planetId && u.status === "in_orbit") {
      (committed.has(u.id) ? locked : open)[u.role].push(u.id);
      units[u.id] = { ...u, orbitalStackKind: kind(u.id) };
    } else if (u.status === "loaded_cargo" && u.carrierUnitId && units[u.carrierUnitId]?.planetId === planetId) {
      units[u.id] = { ...u, orbitalStackKind: kind(u.carrierUnitId),
        ...(flight && committed.has(u.carrierUnitId) && { planetId }) };
    }
  }
  function sync<T extends { currentMilitaryUnitId?: string | null }>(records: Readonly<Record<string, T>>) {
    return Object.fromEntries(Object.entries(records).map(([id, actor]) => {
      const host = actor.currentMilitaryUnitId;
      return [id, host && units[host]?.planetId === planetId ? { ...actor, orbitalStackKind: kind(host) } : actor];
    })) as Record<string, T>;
  }
  const box: OrbitBox = {
    uninterceptedIdsByRole: open, pdbTemporarilySuppressed: suppressed,
    interceptionStack: committed.size ? { attackerRole: oppositeRole(slice.clock.activeRole),
      committedByRole: locked, battleResolved: resolved } : null,
  };
  return { ...board, units, operatives: sync(operatives), transports: sync(transports),
    province: { ...slice, ...(slice.sovereigns && { sovereigns: sync(slice.sovereigns) }),
      orbits: { ...slice.orbits, [planetId]: box } } };
}

export const handleProvinceOrbitalInterceptFrame: FrameHandler<"province_orbital_intercept"> =
(state, raw, { context }, input) => {
  const flight: InterceptCursor = raw;
  const frame: InterceptCursor = flight.transitId && flight.unitIds
    ? { ...flight, enteringStackId: flight.transitId, enteringUnitIds: flight.unitIds } : flight;
  const board = requireBoard(state);
  const slice: OrbitSlice = board.province!;
  const active = slice.clock.activeRole, role = oppositeRole(active);
  const stationary = !frame.enteringStackId;
  if (stationary && !context.ruleset.config.allowStationaryOrbitalInterception) return complete(state, frame);
  const catalog = planets(context);
  const queue = frame.remainingPlanetIds ?? (frame.planetId ? [frame.planetId] : catalog);
  const decision = stationary ? "space.interceptStationary" : "space.interceptEntryExit";
  for (const [index, planetId] of queue.entries()) {
    if (!board.planets[planetId]) continue;
    const ships = shipsAt(board, context, planetId, stationary ? undefined : frame.enteringUnitIds);
    const candidates = ships.filter(u => !u.isIntercepting && !u.interceptionConsumedThisTurn &&
      u.role === role && (u.canInterceptInOrbit || u.unitClass === "specialist_ambush"));
    const targets = ships.filter(u => u.role === active && !u.isIntercepting &&
      (stationary || !frame.enteringUnitIds || frame.enteringUnitIds.includes(u.unitId)));
    if (!targets.length || !candidates.some(ordinary)) continue;
    // Host projection maps this key to vh_t_<k> and authenticates it before dispatch.
    const scope = frame.enteringStackId ?? formatStationaryInterceptScopeRawId(
      catalog.indexOf(planetId), active === "insurgent" ? 0 : 1, 0);
    const eligibleUnitIds = ids(candidates);
    if (input.kind === "enter") return ask(state, { ...frame, remainingPlanetIds: queue.slice(index) }, role,
      decision, { planetId, eligibleUnitIds, eligibleTargetStackIds: [scope],
        ...(stationary ? { targetStackId: scope } : { enteringStackId: scope }) });
    if (input.kind !== "action" || input.role !== role || input.action.kind !== decision) return invalid(state);
    const p = input.action.payload;
    let next = state;
    if (!p["pass"]) {
      if (p["planetId"] !== planetId || (stationary ? p["targetStackId"] : p["enteringStackId"]) !== scope ||
          !subset(p["interceptorUnitIds"], eligibleUnitIds) || p["interceptorUnitIds"].length !== candidates.length) return invalid(state);
      const committed = new Set([...ids(ships.filter(u => u.isIntercepting)), ...eligibleUnitIds, ...ids(targets)]);
      const province: OrbitSlice = { ...slice, interceptionConsumedUnitIdsThisTurn:
        [...slice.interceptionConsumedUnitIdsThisTurn ?? [], ...eligibleUnitIds] };
      next = { ...state, board: writeOrbit({ ...board, province }, planetId, committed, false,
        !!boxAt(slice, planetId).pdbTemporarilySuppressed, stationary ? undefined : frame,
        // id-sort-ok: shipsAt sorts by creationOrdinal and targets preserves that order.
        targets.find(u => u.unitClass !== "specialist_ambush")?.unitId) };
    }
    if (!stationary) return complete(next, frame, { intercepted: !p["pass"] });
    const cursor: InterceptCursor = { ...frame, remainingPlanetIds: queue.slice(index + 1) };
    return { state: next, step: { kind: "continue", frame: cursor } };
  }
  return complete(state, frame, { intercepted: false });
};

function leaders(board: StarSystemBoardState, context: RuleContext, hosts: readonly UnitId[], planetId: PlanetId,
  side: "attacker" | "defender") {
  const choices = new Map<string, bigint>();
  for (const op of Object.values(board.operatives)) {
    if (!op.currentMilitaryUnitId || !hosts.includes(op.currentMilitaryUnitId) || op.disabledThisPhase ||
        op.lane !== "military_stack") continue;
    const def = resolveCharacterDef(context.campaign, op);
    const base = def?.spaceLeadership ?? def?.leadership ?? 0;
    if (base <= 0) continue;
    let score = BigInt(base) + (def?.royalHomePlanetIds?.includes(planetId) ? 1n : 0n);
    for (const m of op.activeModifiers) {
      if (m.stat === "leadership" && (!m.combatSide || m.combatSide === "any" || m.combatSide === side))
        score += BigInt(m.delta);
    }
    choices.set(op.id, score);
  }
  for (const def of context.campaign.sovereigns ?? []) {
    const actor = board.province?.sovereigns?.[def.id] as { status?: string; currentMilitaryUnitId?: string } | undefined;
    if (actor?.status === "summoned" && hosts.includes(actor.currentMilitaryUnitId ?? "") && def.spaceLeadership)
      choices.set(def.id, BigInt(def.spaceLeadership));
  }
  return choices;
}

function spaceLeaderTraitShift(
  board: StarSystemBoardState,
  context: RuleContext,
  leaderId: EntityId | null | undefined,
  role: Role,
  combatSide: "attacker" | "defender",
  planetId: PlanetId,
): number {
  if (!leaderId) return 0;
  const op = board.operatives[leaderId];
  if (!op || op.disabledThisPhase) return 0;
  const def = resolveCharacterDef(context.campaign, op);
  if (!def?.traits?.length) return 0;
  const planet = board.planets[planetId];
  const participant: TraitParticipant = {
    id: op.id,
    traits: def.traits,
    activeModifiers: op.activeModifiers,
    baseStat: def.spaceLeadership ?? def.leadership,
  };
  let delta = 0;
  for (const trigger of ["passive", "on_military_combat"] as const) {
    delta += evaluateOperativeTraits({
      tier: "province",
      trigger,
      stat: "military_combat_shift",
      role,
      combatSide,
      location: { kind: "orbit", planetId },
      ...(planet !== undefined
        ? {
            controlState: planet.controlState,
            actualController: computeActualController(planet, board.units, context.ruleset.config),
            loyalty: planet.loyalty,
            pdbStatus: planet.pdbStatus,
            pdbLevel: planet.pdbLevel,
          }
        : {}),
      participants: [participant],
    }).delta;
  }
  return delta;
}

function markLeader(board: StarSystemBoardState, id: string): StarSystemBoardState {
  const op = board.operatives[id];
  if (op) return { ...board, operatives: { ...board.operatives, [id]: { ...op, actedThisTurn: true } } };
  const slice = board.province!;
  const actor = { ...slice.sovereigns![id], performedActiveActionThisTurn: true };
  return { ...board, province: { ...slice, sovereigns: { ...slice.sovereigns, [id]: actor } } };
}

function applyCasualties(board: StarSystemBoardState, planetId: PlanetId, participants: readonly SpaceUnitState[], dead: Set<string>) {
  const units = { ...board.units };
  const slice = board.province!;
  const cargoByCarrier = { ...slice.cargoByCarrier };
  const pool = { ...slice.economy?.poolRemainingByTemplate };
  for (const id of dead) {
    const u = units[id]!;
    units[id] = { ...u, status: "eliminated", planetId: null, carrierUnitId: null, orbitalStackKind: null };
    const count = pool[u.templateId];
    if (count !== undefined) pool[u.templateId] = count + 1;
    delete cargoByCarrier[id];
  }
  // Participants are in creation order. A reserve ship cannot rescue a defeated stack.
  function replacement(host: string) {
    return participants.find(s => s.role === units[host]!.role && !dead.has(s.unitId) && ordinary(s))?.unitId ?? null;
  }
  // Resolve custody before ordinary host loss can eliminate a prisoner with the guard.
  const operatives = { ...board.operatives };
  const survivors = Object.values(units).filter(u => u.status === "in_orbit" && u.planetId === planetId)
    .sort((a, b) => (a.creationOrdinal ?? Infinity) - (b.creationOrdinal ?? Infinity));
  for (const op of Object.values(operatives)) {
    if (op.lane !== "prisoner" || !op.guardedById || !dead.has(op.guardedById)) continue;
    const guard = survivors.find(u => u.role !== op.role);
    const host = guard ?? survivors[0];
    operatives[op.id] = host
      ? { ...op, lane: guard ? "prisoner" : "military_stack", guardedById: guard?.id ?? null,
          planetId, environId: null, currentMilitaryUnitId: guard ? null : host.id, orbitalStackKind: host.orbitalStackKind ?? null }
      : { ...op, lane: "mission_stack", guardedById: null, currentMilitaryUnitId: null,
          planetId: null, orbitalStackKind: null, environId: board.planets[planetId]!.environIds[0]! };
  }
  return resolveLostHosts({ ...board, units, operatives, province: { ...slice, cargoByCarrier,
    ...(slice.economy?.poolRemainingByTemplate && { economy: { ...slice.economy, poolRemainingByTemplate: pool } }) } },
    dead, replacement);
}

export function resolveLostHosts(board: StarSystemBoardState, dead: ReadonlySet<string>,
  replacement: (host: string) => string | null): StarSystemBoardState {
  const transports = { ...board.transports }, operatives = { ...board.operatives };
  const slice = board.province!;
  const sovereigns = { ...slice.sovereigns };
  for (const t of Object.values(transports)) {
    if (!t.currentMilitaryUnitId || !dead.has(t.currentMilitaryUnitId)) continue;
    const host = replacement(t.currentMilitaryUnitId);
    transports[t.id] = { ...t, currentMilitaryUnitId: host, ...(!host && {
      zone: "removed" as const, environId: null, planetId: null, orbitalStackKind: null, ownerOperativeId: null }) };
  }
  for (const op of Object.values(operatives)) {
    const old = op.currentMilitaryUnitId;
    if (!old || !dead.has(old)) continue;
    const host = replacement(old);
    operatives[op.id] = { ...op, currentMilitaryUnitId: host, ...(!host && {
      lane: "eliminated" as const, environId: null, planetId: null, orbitalStackKind: null, transportId: null }) };
  }
  for (const [id, actor] of Object.entries(sovereigns)) {
    if (!actor.currentMilitaryUnitId || !dead.has(actor.currentMilitaryUnitId)) continue;
    const host = replacement(actor.currentMilitaryUnitId);
    sovereigns[id] = { ...actor, currentMilitaryUnitId: host, ...(!host && { status: "removed", orbitalStackKind: null }) };
  }
  return { ...board, operatives, transports, province: { ...slice, sovereigns } };
}

function endBattle(state: GameState, context: RuleContext, frame: BattleCursor, ships: readonly SpaceUnitState[],
  participants: readonly SpaceUnitState[], dead: Set<string>, unified: boolean): GameState {
  const planetId = frame.planetId!;
  let board: StarSystemBoardState = applyCasualties(requireBoard(state), planetId, participants, dead);
  const planet = board.planets[planetId]!;
  let suppressed = !!boxAt(board.province!, planetId).pdbTemporarilySuppressed;
  if (frame.targetKind === "pdb") {
    const damage = resolvePdbSpaceDamage(planet.pdbLevel, planet.pdbStatus, frame.resolution!.defenderLossBudget,
      context.ruleset.config.corrections.pdbSuppressionMode);
    suppressed = damage.suppressed;
    board = { ...board, planets: { ...board.planets, [planetId]: { ...planet,
      pdbStatus: suppressed ? "down" : damage.nextStatus, pdbLevel: damage.nextLevel } } };
  }
  const locked = ships.filter(s => s.isIntercepting && !dead.has(s.unitId));
  const release = unified || new Set(locked.map(s => s.role)).size < 2;
  board = writeOrbit(board, planetId, new Set(release ? [] : ids(locked)), true, suppressed);
  const persist = variant(context, "persistInspectedMobileVisibility");
  const grants = (state.revealGrants ?? []).flatMap(g => {
    if (g.expiry.kind !== "end_of_combat" || g.expiry.combatId !== frame.battleId) return [g];
    const u = board.units[g.targetEntityId];
    if (persist && u && !dead.has(u.id) && !state.revealGrants?.some(other =>
      other.viewerRole === g.viewerRole && other.targetEntityId === u.id && other.expiry.kind === "permanent")) {
      const template = context.campaign.units.find(t => t.id === u.templateId);
      if (template && resolveEffectiveUnitTemplate(template, "province").mobile)
        return [{ ...g, expiry: { kind: "permanent" as const } }];
    }
    return [];
  });
  return { ...state, board, revealGrants: grants };
}

function remaining(frame: BattleCursor, more: readonly PlanetId[], state: GameState): Output {
  const cursor: BattleCursor = { kind: frame.kind, frameId: frame.frameId, remainingPlanetIds: more };
  return { state, step: { kind: "continue", frame: cursor } };
}

export const handleProvinceSpaceCombatFrame: FrameHandler<"province_space_combat"> =
(state, raw, { context }, input) => {
  const frame: BattleCursor = raw;
  const board = requireBoard(state), slice: OrbitSlice = board.province!;
  const config = context.ruleset.config, active = slice.clock.activeRole;
  const unified = variant(context, "unifiedOrbitalBattlesAndPdbParticipation");
  const reorg = slice.clock.phase === "orbit_reorganization" || frame.stage === "reorganize";
  const queue = frame.remainingPlanetIds ?? (frame.planetId ? [frame.planetId] : planets(context));
  const planetId = queue[0];
  if (!planetId) return complete(reorg ? state : { ...state, board: { ...board,
    province: { ...slice, openFleetBattleFoughtPlanetIds: [] } } }, frame);
  const next = (s: GameState) => remaining(frame, queue.slice(1), s);
  const planet = board.planets[planetId];
  if (!planet) return next(state);
  const box = boxAt(slice, planetId);
  const resume = { ...frame, planetId, remainingPlanetIds: queue };
  const action = input.kind === "action" ? input.action : null;
  const accepts = (role: Role, kind: DecisionKind) => input.kind === "action" && input.role === role &&
    input.action.kind === kind;
  const p = action?.payload ?? {};
  if (reorg) {
    if (!box.interceptionStack && !box.pdbTemporarilySuppressed) return next(state);
    if (!action) return ask(state, { ...resume, stage: "reorganize" }, active, "space.reorganizeOrbit", { planetId });
    if (!accepts(active, "space.reorganizeOrbit") || (!p["pass"] && p["planetId"] !== planetId)) return invalid(state);
    const surface = Object.values(board.units).some(u => u.status === "on_map" && u.role === active &&
      u.environId && planet.environIds.includes(u.environId));
    const pdbStatus = box.pdbTemporarilySuppressed ? (surface ? "down" : "up") : planet.pdbStatus;
    return next({ ...state, board: writeOrbit({ ...board, planets: { ...board.planets,
      [planetId]: { ...planet, pdbStatus } } }, planetId, new Set(), false, false) });
  }

  const ships = shipsAt(board, context, planetId);
  const controller = computeActualController(planet, board.units, config);
  const pdb = { controller, status: planet.pdbStatus, level: planet.pdbLevel };
  const fought = slice.openFleetBattleFoughtPlanetIds ?? [];
  const advance = (stage: Stage, s = state, changes: Partial<BattleCursor> = {}): Output => {
    const cursor: BattleCursor = { ...resume, stage, ...changes };
    return { state: s, step: { kind: "continue", frame: cursor } };
  };
  const stage = frame.stage ?? "interception";
  if (stage === "interception" || stage === "phasing" || stage === "opposing" || stage === "pdb") {
    if (fought.includes(planetId)) return next(state);
    const mandatory = stage === "interception";
    const skip = () => stage === "pdb" ? next(state) : advance(
      stage === "interception" ? "phasing" : stage === "phasing" ? "opposing" : "pdb");
    if (mandatory && (!box.interceptionStack || box.interceptionStack.battleResolved)) return skip();
    const battle = selectOrbitalBattle({ units: ships, phasingRole: active, unified, interceptionPending: mandatory,
      uncontrolledPdbAttackAllowed: config.corrections.uncontrolledPdbAttackAllowed ?? true,
      fleetBattleFought: false, declaration: stage === "pdb" ? "pdb" : stage === "opposing" ? oppositeRole(active) : active, pdb });
    if (!battle) {
      if (mandatory && unified) return next({ ...state, board: writeOrbit(board, planetId, new Set(), true,
        !!box.pdbTemporarilySuppressed) });
      return skip();
    }
    const { attacker, targetKind } = battle;
    if (!action) return ask(state, { ...resume, stage }, attacker, "space.declareBattle",
      { planetId, targetKind, mandatory, eligibleUnitIds: ids(battle.attackerUnits) });
    if (!accepts(attacker, "space.declareBattle")) return invalid(state);
    if (p["pass"]) return mandatory ? invalid(state) : skip();
    if (p["planetId"] !== planetId || p["targetKind"] !== targetKind) return invalid(state);
    const province: OrbitSlice = { ...slice,
      ...(targetKind === "open_fleet" && { openFleetBattleFoughtPlanetIds: [...fought, planetId] }),
      ...(targetKind === "pdb" && { attackedPdbUnitIdsThisTurn:
        [...slice.attackedPdbUnitIdsThisTurn ?? [], ...ids(battle.attackerUnits)] }) };
    const allocated = allocateId({ ...state, board: { ...board, province } }, "entity", "battle");
    const posture = targetKind === "pdb" ? battle.defenderUnits.some(ordinary) : battle.aidShift !== 0;
    return advance(posture ? "posture" : "attackerLeader", allocated.state,
      { battleId: allocated.id, attacker, targetKind });
  }

  const { battleId, attacker, targetKind } = frame;
  if (!battleId || !attacker || !targetKind) return invalid(state);
  const defender = oppositeRole(attacker), base = targetKind === "pdb";
  const fighting = ships.filter(s => unified || s.isIntercepting === (targetKind === "interception"));
  const attackers = fighting.filter(s => s.role === attacker);
  const enemy = fighting.filter(s => s.role === defender);
  const defenders = base ? enemy.filter(s => frame.aidingUnitIds?.includes(s.unitId)) : enemy;
  const participants = [...attackers, ...defenders];
  if (action && !p["pass"] && p["battleId"] !== battleId) return invalid(state);
  if (stage === "posture") {
    const mode = base ? "fleet_aid_for_pdb" : "pdb_aid_for_fleet";
    const eligibleUnitIds = ids(enemy.filter(ordinary));
    if (!action) return ask(state, resume, defender, "space.combatPosture", { planetId, battleId, mode, eligibleUnitIds });
    if (!accepts(defender, "space.combatPosture")) return invalid(state);
    if (p["pass"]) return advance("attackerLeader");
    if (p["mode"] !== mode) return invalid(state);
    const aiding = p["aidingUnitIds"] ?? [];
    if (base && !subset(aiding, eligibleUnitIds)) return invalid(state);
    return advance("attackerLeader", state, base ? { aidingUnitIds: aiding as string[] } : { usePdbAid: p["usePdbAid"] === true });
  }
  const attackLeaders = leaders(board, context, ids(attackers), planetId, "attacker");
  const defenseLeaders = leaders(board, context, ids(defenders), planetId, "defender");
  if (stage === "attackerLeader" || stage === "defenderLeader") {
    const first = stage === "attackerLeader", role = first ? attacker : defender;
    const options = first ? attackLeaders : defenseLeaders;
    const after = first ? "defenderLeader" : !base && attackers.filter(ordinary).every(u => u.spaceCombat >= 3)
      ? "assault" : "roll";
    if (!options.size) return advance(after);
    if (!action) return ask(state, resume, role, "space.nameLeader", { planetId, battleId, eligibleOperativeIds: [...options.keys()] });
    const id = p["pass"] ? null : p["leaderId"];
    if (!accepts(role, "space.nameLeader") || (id !== null && (typeof id !== "string" || !options.has(id))))
      return invalid(state);
    return advance(after, id && role === active ? { ...state, board: markLeader(board, id) } : state,
      first ? { attackerLeader: id } : { defenderLeader: id });
  }
  if (stage === "assault") {
    if (!action) return ask(state, resume, attacker, "landing.determinedAssault",
      { planetId, battleId, domain: "space", eligibleUnitIds: ids(attackers.filter(ordinary)) });
    if (base || !accepts(attacker, "landing.determinedAssault")) return invalid(state);
    return advance("roll", state, { determinedAssault: !p["pass"] && p["declare"] === true });
  }
  if (stage === "roll") {
    const defense = lookupPdbSpaceProfile(planet.pdbLevel, planet.pdbStatus, controller === defender);
    const pdbShift = base ? defense.defenseShift : frame.usePdbAid ? defense.aidShift : 0;
    const traitShift =
      spaceLeaderTraitShift(board, context, frame.attackerLeader, attacker, "attacker", planetId) -
      spaceLeaderTraitShift(board, context, frame.defenderLeader, defender, "defender", planetId);
    const profile = buildSpaceCombatProfile({
      attackerUnits: attackers, defenderUnits: defenders,
      attackerSpaceLeadership: attackLeaders.get(frame.attackerLeader ?? "") ?? 0n,
      defenderSpaceLeadership: defenseLeaders.get(frame.defenderLeader ?? "") ?? 0n,
      extraColumnShift: pdbShift + traitShift,
      ...(base && { pdbDefense: defense.defense }),
      determinedAssault: !!frame.determinedAssault,
      largeBattleCasualtyScaling: variant(context, "largeBattleCasualtyScaling"),
    });
    const route = { legacyStream: "dice", v3Domain: "combat" } as const;
    const a = rollDieRouted(state.rng, 6, route), d = rollDieRouted(a.next, 6, route);
    const resolution = resolveSpaceCombatRound(profile, a.value, d.value, config.tableOverrides);
    let updated: GameState = { ...state, rng: d.next };
    for (const s of participants) updated = addRevealGrant(updated, s.unitId, oppositeRole(s.role),
      { kind: "end_of_combat", combatId: battleId }).state;
    const prompts = [];
    for (const role of [attacker, defender]) {
      const group = role === attacker ? attackers : base ? [] : defenders;
      const eligible = group.some(ordinary) ? group.filter(ordinary) : group;
      const lossCeiling = role === attacker ? resolution.attackerLossBudget : base ? 0 : resolution.defenderLossBudget;
      const prompt = makePrompt(updated, role, "space.allocateLosses", { planetId, battleId,
        lossSource: { kind: "space_battle", battleId }, lossCeiling, eligibleUnitIds: ids(eligible),
        maxFeasibleRemoval: computeMaxFeasibleSpaceLoss(eligible, lossCeiling) });
      updated = prompt.state;
      prompts.push(prompt.prompt);
    }
    const cursor: BattleCursor = { ...resume, stage: "losses", resolution };
    return { state: updated, step: { kind: "await", frame: cursor,
      decision: { mode: "simultaneous", barrierId: battleId, prompts } } };
  }
  if (stage !== "losses" || input.kind !== "simultaneous" || !frame.resolution) return invalid(state);
  const dead = new Set<string>();
  for (const role of [attacker, defender]) {
    const submission = input.actions[role], payload = submission.payload;
    const source = payload["source"] as { kind: string; battleId: string } | undefined;
    const selected = payload["selectedUnitIds"];
    if (submission.kind !== "space.allocateLosses" || !Array.isArray(selected) ||
        (source ? source.kind !== "space_battle" || source.battleId !== battleId : payload["battleId"] !== battleId))
      return invalid(state);
    const allocation = allocateSpaceLosses({ availableUnits: role === attacker ? attackers : base ? [] : defenders,
      selectedUnitIds: selected, lossBudget: role === attacker ? frame.resolution.attackerLossBudget :
        base ? 0 : frame.resolution.defenderLossBudget });
    if (!allocation.ok) return invalid(state);
    for (const id of [...allocation.eliminatedUnitIds, ...allocation.destroyedCargoUnitIds]) dead.add(id);
  }
  const updated = endBattle(state, context, frame, ships, participants, dead, unified);
  if (targetKind !== "interception" || unified) return next(updated);
  const cursor: BattleCursor = { kind: frame.kind, frameId: frame.frameId, remainingPlanetIds: queue, stage: "phasing" };
  return { state: updated, step: { kind: "continue", frame: cursor } };
};
