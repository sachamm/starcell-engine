/**
 * Pure behavioral evaluators for Extended Overhaul space & orbital variants:
 * - `VAR-EO-06` `alternateLandingBlockadeEligibility`
 * - `VAR-EO-07` `shipOffenseInDefensiveEncounters`
 * - `VAR-EO-08` `unifiedOrbitalBattlesAndPdbParticipation`
 */

import type { EntityId, PdbLevel, PdbStatus, Role } from "../../core/ids.js";
import type { ResolvedVariants } from "./resolver.js";

function opposingRole(role: Role): Role {
  return role === "insurgent" ? "hegemony" : "insurgent";
}

// ---------------------------------------------------------------------------
// VAR-EO-06 — alternateLandingBlockadeEligibility
// ---------------------------------------------------------------------------

export type OrbitalStackKind = "unintercepted" | "intercepted";

export type OrbitalBlockadeUnitStatus =
  | "in_orbit"
  | "loaded_cargo"
  | "on_map"
  | "in_drift"
  | "off_map_reserve"
  | "in_transit"
  | "withheld"
  | "eliminated"
  | "pool";

export interface OrbitalBlockadeUnitEntry {
  readonly unitId: EntityId;
  readonly role: Role;
  readonly status: OrbitalBlockadeUnitStatus;
  readonly orbitalStackKind: OrbitalStackKind;
  readonly unitClass?: string;
}

export interface LandingBlockadeInput {
  readonly movingRole: Role;
  readonly orbitalUnits: readonly OrbitalBlockadeUnitEntry[];
  readonly landingUnitCount: number;
}

export interface LandingBlockadeResult {
  readonly mode: "standard" | "include_intercepted_blockers";
  readonly blockingRole: Role;
  readonly publicEnemyBlockCandidateCount: number;
  readonly eligibleBlockadingUnitIds: readonly EntityId[];
  readonly maxUnitsBlocked: number;
  readonly widensMovers: false;
  readonly moverSelectsBlockedUnits: true;
}

/**
 * `VAR-EO-06` (`alternateLandingBlockadeEligibility`):
 * Widens **blockers ONLY** (never movers!) with `blockingRole = opposingRole(movingRole)`:
 * - `publicEnemyBlockCandidateCount` counts all `status === "in_orbit"` units of
 *   `blockingRole` (under standard: `"unintercepted"` only; under `VAR-EO-06`:
 *   including `"intercepted"` ones), **strictly excluding `loaded_cargo`**.
 * - Host-private `eligibleBlockadingUnitIds` (`availableBlockers`) **ALWAYS
 *   excludes `specialist_ambush` and `loaded_cargo`** in both standard and `VAR-EO-06`.
 */
export function evaluateLandingBlockadeEligibility(
  input: LandingBlockadeInput,
  resolved: ResolvedVariants,
): LandingBlockadeResult {
  const includeIntercepted = resolved.active["VAR-EO-06"];
  const blockingRole = opposingRole(input.movingRole);

  let publicEnemyBlockCandidateCount = 0;
  const eligibleBlockadingUnitIds: EntityId[] = [];

  for (const unit of input.orbitalUnits) {
    if (unit.role !== blockingRole) {
      continue;
    }
    // Strictly exclude loaded_cargo and any non-orbital unit
    if (unit.status !== "in_orbit") {
      continue;
    }
    if (!includeIntercepted && unit.orbitalStackKind !== "unintercepted") {
      continue;
    }

    publicEnemyBlockCandidateCount += 1;

    // Host-private availableBlockers ALWAYS excludes specialist_ambush
    if (unit.unitClass !== "specialist_ambush") {
      eligibleBlockadingUnitIds.push(unit.unitId);
    }
  }

  const maxUnitsBlocked = Math.min(
    Math.max(0, input.landingUnitCount),
    eligibleBlockadingUnitIds.length,
  );

  return Object.freeze({
    mode: includeIntercepted ? "include_intercepted_blockers" : "standard",
    blockingRole,
    publicEnemyBlockCandidateCount,
    eligibleBlockadingUnitIds: Object.freeze(eligibleBlockadingUnitIds),
    maxUnitsBlocked,
    widensMovers: false,
    moverSelectsBlockedUnits: true,
  });
}

// ---------------------------------------------------------------------------
// VAR-EO-07 — shipOffenseInDefensiveEncounters
// ---------------------------------------------------------------------------

export interface DefensiveShipOffenseInput {
  readonly encounterKind: "defensive_orbital" | "defensive_detection" | "offensive_orbital";
  readonly transportOffenseRating: number;
  readonly transportShieldsRating: number;
  readonly transportDamaged: boolean;
  readonly pilotNavigation: number;
}

export interface DefensiveShipOffenseResult {
  readonly offenseContributes: boolean;
  readonly effectiveOffenseContribution: number;
  readonly effectiveShields: number;
  readonly effectiveDefenseTotal: number;
}

/**
 * `VAR-EO-07` (`shipOffenseInDefensiveEncounters`):
 * When piloted (`pilotNavigation >= 1`) and undamaged (`!transportDamaged`),
 * `effectiveShields = transport.shields + transport.offense` in Fleet Detachment
 * defense and orbital personal-ship defensive encounters (`0` offense when damaged).
 */
export function computeDefensiveEncounterShipOffense(
  input: DefensiveShipOffenseInput,
  resolved: ResolvedVariants,
): DefensiveShipOffenseResult {
  const baseOffense = Math.max(0, input.transportOffenseRating);
  const baseShields = Math.max(0, input.transportShieldsRating);
  const operable = !input.transportDamaged && input.pilotNavigation >= 1;

  if (input.encounterKind === "offensive_orbital") {
    const contrib = operable ? baseOffense : 0;
    const total = baseShields + contrib;
    return Object.freeze({
      offenseContributes: contrib > 0,
      effectiveOffenseContribution: contrib,
      effectiveShields: total,
      effectiveDefenseTotal: total,
    });
  }

  if (!resolved.active["VAR-EO-07"] || !operable || baseOffense === 0) {
    return Object.freeze({
      offenseContributes: false,
      effectiveOffenseContribution: 0,
      effectiveShields: baseShields,
      effectiveDefenseTotal: baseShields,
    });
  }

  const total = baseShields + baseOffense;
  return Object.freeze({
    offenseContributes: true,
    effectiveOffenseContribution: baseOffense,
    effectiveShields: total,
    effectiveDefenseTotal: total,
  });
}

// ---------------------------------------------------------------------------
// VAR-EO-08 — unifiedOrbitalBattlesAndPdbParticipation
// ---------------------------------------------------------------------------

export interface UnifiedOrbitalBattleInput {
  readonly phasingRole: Role;
  readonly interceptionStackFormed: boolean;
  readonly allPhasingOrbitalUnitsIntercepted: boolean;
  readonly phasingHasOffensiveOrbitalUnit: boolean;
  readonly nonPhasingHasOffensiveOrbitalUnit: boolean;
  readonly phasingOrbitalSpaceCombat: number;
  readonly nonPhasingOrbitalSpaceCombat: number;
  readonly defenderPdbLevel: PdbLevel;
  readonly defenderPdbStatus: PdbStatus;
  readonly defenderControlsPdb: boolean;
  /**
   * Branch B only: which side (if any) elected to declare the optional open-fleet
   * unified battle (Phasing may declare first, then Non-Phasing).
   */
  readonly openFleetBattleDeclaredBy?: Role | null;
  /**
   * Branch B only: whether Phasing elects an optional Step 4 PDB attack when no
   * open-fleet battle was declared.
   */
  readonly phasingDeclaresPdbAttack?: boolean;
}

export type UnifiedOrbitalBattleBranch =
  | "standard"
  | "A_interception"
  | "B_open_fleet"
  | "B_pdb_only"
  | "B_no_combat";

export type UnifiedOrbitalBattleTargetKind =
  | "interception"
  | "open_fleet"
  | "pdb"
  | "none";

export interface UnifiedOrbitalBattleResult {
  readonly mode: "separate_interception_stacks" | "unified_orbital_battle";
  readonly useUnifiedOrbitalBattle: boolean;
  readonly branch: UnifiedOrbitalBattleBranch;
  readonly targetKind: UnifiedOrbitalBattleTargetKind;
  readonly mandatory: boolean;
  readonly passAllowed: boolean;
  readonly attackerRole: Role | null;
  readonly defenderRole: Role | null;
  readonly allOrbitalUnitsParticipate: boolean;
  readonly pdbAidsDefender: boolean;
  readonly pdbColumnShift: 0 | -1 | -3;
  readonly allowsStep4PdbAttackAfterward: boolean;
  readonly maxCombatsInOrbitThisSegment: number;
}

function defendingControlledUpPdbShift(
  defenderControlsPdb: boolean,
  pdbLevel: PdbLevel,
  pdbStatus: PdbStatus,
): 0 | -1 | -3 {
  if (!defenderControlsPdb || pdbStatus !== "up" || pdbLevel === 0) {
    return 0;
  }
  return pdbLevel === 2 ? -3 : -1;
}

/**
 * `VAR-EO-08` (`unifiedOrbitalBattlesAndPdbParticipation`):
 * Non-conflicting two-branch unified orbital battle override (max 1 combat total
 * per Orbit Box per segment; interception stacks still form normally):
 * - **Branch A (`interceptionStackFormed === true`):** mandatory unified fleet
 *   battle (`targetKind: "interception"`, `passAllowed: false`), all orbital
 *   units of both sides participate; nominal attacker = Non-Phasing iff ALL
 *   Phasing orbital units were intercepted, else Phasing, with zero-strength
 *   attacker fallback (no battle if neither side has offensively eligible units);
 *   defending controlled `up` L1/L2 PDB aids `-1`/`-3` left; no Step 4 PDB attack
 *   afterward.
 * - **Branch B (`interceptionStackFormed === false`):**
 *   (i) optional unified open-fleet battle (`targetKind: "open_fleet"`, declaring
 *   side attacks, all orbital units participate, defending controlled `up` L1/L2
 *   PDB aids `-1`/`-3` left, bars Step 4); or
 *   (ii) if neither side declared fleet combat, optional Phasing Step 4 PDB
 *   attack (`targetKind: "pdb"`, mandatory all-units participation).
 */
export function resolveUnifiedOrbitalBattle(
  input: UnifiedOrbitalBattleInput,
  resolved: ResolvedVariants,
): UnifiedOrbitalBattleResult {
  const nonPhasingRole = opposingRole(input.phasingRole);

  if (!resolved.active["VAR-EO-08"]) {
    // Standard: separate Step 1 interception + mutually exclusive Step 3 open-fleet / Step 4 PDB
    return Object.freeze({
      mode: "separate_interception_stacks",
      useUnifiedOrbitalBattle: false,
      branch: "standard",
      targetKind: input.interceptionStackFormed
        ? "interception"
        : input.openFleetBattleDeclaredBy != null
          ? "open_fleet"
          : input.phasingDeclaresPdbAttack === true
            ? "pdb"
            : "none",
      mandatory: input.interceptionStackFormed,
      passAllowed: !input.interceptionStackFormed,
      attackerRole: input.interceptionStackFormed
        ? input.allPhasingOrbitalUnitsIntercepted
          ? nonPhasingRole
          : input.phasingRole
        : input.openFleetBattleDeclaredBy ?? (input.phasingDeclaresPdbAttack ? input.phasingRole : null),
      defenderRole: input.interceptionStackFormed
        ? input.allPhasingOrbitalUnitsIntercepted
          ? input.phasingRole
          : nonPhasingRole
        : input.openFleetBattleDeclaredBy != null
          ? opposingRole(input.openFleetBattleDeclaredBy)
          : input.phasingDeclaresPdbAttack
            ? nonPhasingRole
            : null,
      allOrbitalUnitsParticipate: false,
      pdbAidsDefender: false,
      pdbColumnShift: 0,
      allowsStep4PdbAttackAfterward: input.interceptionStackFormed,
      maxCombatsInOrbitThisSegment: input.interceptionStackFormed ? 2 : 1,
    });
  }

  // VAR-EO-08 Branch A: Interception stack formed
  if (input.interceptionStackFormed) {
    const nominalAttacker: Role = input.allPhasingOrbitalUnitsIntercepted
      ? nonPhasingRole
      : input.phasingRole;
    const nominalHasOffense =
      nominalAttacker === input.phasingRole
        ? input.phasingHasOffensiveOrbitalUnit
        : input.nonPhasingHasOffensiveOrbitalUnit;
    const otherRole = opposingRole(nominalAttacker);
    const otherHasOffense =
      otherRole === input.phasingRole
        ? input.phasingHasOffensiveOrbitalUnit
        : input.nonPhasingHasOffensiveOrbitalUnit;

    // Zero-strength attacker fallback
    if (!nominalHasOffense && !otherHasOffense) {
      return Object.freeze({
        mode: "unified_orbital_battle",
        useUnifiedOrbitalBattle: true,
        branch: "A_interception",
        targetKind: "none",
        mandatory: false,
        passAllowed: true,
        attackerRole: null,
        defenderRole: null,
        allOrbitalUnitsParticipate: false,
        pdbAidsDefender: false,
        pdbColumnShift: 0,
        allowsStep4PdbAttackAfterward: false,
        maxCombatsInOrbitThisSegment: 1,
      });
    }

    const attackerRole = nominalHasOffense ? nominalAttacker : otherRole;
    const defenderRole = opposingRole(attackerRole);
    const pdbColumnShift = defendingControlledUpPdbShift(
      input.defenderControlsPdb,
      input.defenderPdbLevel,
      input.defenderPdbStatus,
    );

    return Object.freeze({
      mode: "unified_orbital_battle",
      useUnifiedOrbitalBattle: true,
      branch: "A_interception",
      targetKind: "interception",
      mandatory: true,
      passAllowed: false,
      attackerRole,
      defenderRole,
      allOrbitalUnitsParticipate: true,
      pdbAidsDefender: pdbColumnShift !== 0,
      pdbColumnShift,
      allowsStep4PdbAttackAfterward: false,
      maxCombatsInOrbitThisSegment: 1,
    });
  }

  // VAR-EO-08 Branch B(i): Optional unified open-fleet battle
  const declarer = input.openFleetBattleDeclaredBy ?? null;
  if (declarer !== null) {
    const declarerHasOffense =
      declarer === input.phasingRole
        ? input.phasingHasOffensiveOrbitalUnit
        : input.nonPhasingHasOffensiveOrbitalUnit;
    const defenderRole = opposingRole(declarer);
    const defenderSpaceCombat =
      defenderRole === input.phasingRole
        ? input.phasingOrbitalSpaceCombat
        : input.nonPhasingOrbitalSpaceCombat;

    if (declarerHasOffense && defenderSpaceCombat > 0) {
      const pdbColumnShift = defendingControlledUpPdbShift(
        input.defenderControlsPdb,
        input.defenderPdbLevel,
        input.defenderPdbStatus,
      );
      return Object.freeze({
        mode: "unified_orbital_battle",
        useUnifiedOrbitalBattle: true,
        branch: "B_open_fleet",
        targetKind: "open_fleet",
        mandatory: false,
        passAllowed: true,
        attackerRole: declarer,
        defenderRole,
        allOrbitalUnitsParticipate: true,
        pdbAidsDefender: pdbColumnShift !== 0,
        pdbColumnShift,
        allowsStep4PdbAttackAfterward: false,
        maxCombatsInOrbitThisSegment: 1,
      });
    }
  }

  // VAR-EO-08 Branch B(ii): Optional Phasing Step 4 PDB attack
  if (
    input.phasingDeclaresPdbAttack === true &&
    input.phasingHasOffensiveOrbitalUnit &&
    input.defenderPdbLevel > 0 &&
    input.defenderPdbStatus === "up"
  ) {
    return Object.freeze({
      mode: "unified_orbital_battle",
      useUnifiedOrbitalBattle: true,
      branch: "B_pdb_only",
      targetKind: "pdb",
      mandatory: false,
      passAllowed: true,
      attackerRole: input.phasingRole,
      defenderRole: nonPhasingRole,
      allOrbitalUnitsParticipate: true,
      pdbAidsDefender: false,
      pdbColumnShift: 0,
      allowsStep4PdbAttackAfterward: false,
      maxCombatsInOrbitThisSegment: 1,
    });
  }

  return Object.freeze({
    mode: "unified_orbital_battle",
    useUnifiedOrbitalBattle: true,
    branch: "B_no_combat",
    targetKind: "none",
    mandatory: false,
    passAllowed: true,
    attackerRole: null,
    defenderRole: null,
    allOrbitalUnitsParticipate: false,
    pdbAidsDefender: false,
    pdbColumnShift: 0,
    allowsStep4PdbAttackAfterward: false,
    maxCombatsInOrbitThisSegment: 1,
  });
}
