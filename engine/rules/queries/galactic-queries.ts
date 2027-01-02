/**
 * Tier 3 Galactic pure preview/explanation queries (`docs/RULES_SPEC_T3.md` §6.1).
 *
 * Strictly browser-safe, pure, and free of authoritative GameState, host RNG,
 * or internal engine/rules/** dependencies so UI and AI can import directly.
 */

import type {
  InstantVictoryPredicate,
  PlanetClassWeightsDef,
  ScoringMetric,
  StrategicAssignmentDef,
  SubjectSelector,
  VictoryConditionAstDef,
} from "../../core/campaign.js";
import { compareOrdinal } from "../../core/canonical.js";
import type { RulesetConfig } from "../../core/config.js";
import type {
  EntityId,
  EnvironId,
  LoyaltyLevel,
  PdbLevel,
  PlanetControlState,
  PlanetId,
  Role,
  UnitId,
  UnitTemplateId,
} from "../../core/ids.js";
import type { Preview } from "../../core/presentation.js";

export const GALACTIC_QUERY_NAMES = [
  "previewTaxation",
  "explainUpkeepObligations",
  "explainStrategicAssignment",
  "previewAtrocityBacklash",
  "explainGalacticVictory",
] as const;

export type GalacticQueryName = (typeof GALACTIC_QUERY_NAMES)[number];

export const DEFAULT_GALACTIC_PLANET_CLASS_WEIGHTS: PlanetClassWeightsDef = Object.freeze({
  centralSeat: 5,
  firstProvinceCapital: 5,
  otherCapital: 4,
  starFaringHomeworld: 3,
  standardPlanet: 1,
});

export const HEGEMONY_DEFAULT_RESOURCE_CAP = 99;
export const INSURGENT_DEFAULT_RESOURCE_CAP = 199;
export const DEFAULT_LEVEL2_PDB_UPKEEP_COST = 2;
export const DEFAULT_GALACTIC_TERRITORIAL_VP_THRESHOLD = 26;
export const DEFAULT_GALACTIC_TURN_DEADLINE = 20;

export function resolveLevel2PdbUpkeepCost(configuredUpkeepCost: number): number {
  return configuredUpkeepCost > 0 ? configuredUpkeepCost : DEFAULT_LEVEL2_PDB_UPKEEP_COST;
}

export type TaxRateChoice = "full" | "reduced" | "waived";

export type GalacticPlanetClass =
  | "centralSeat"
  | "firstProvinceCapital"
  | "otherCapital"
  | "starFaringHomeworld"
  | "standardPlanet"
  | "destroyed";

export interface GalacticTaxPlanetInput {
  readonly planetId: PlanetId;
  readonly taxValue: number;
  readonly loyalty: LoyaltyLevel;
  readonly controlState: PlanetControlState;
  readonly isDestroyed?: boolean;
}

export interface PreviewTaxationInput {
  readonly turn: number;
  readonly provinceId: EntityId;
  readonly provincialCapitalLost: boolean;
  readonly centralGovernmentSeatLost: boolean;
  readonly currentHegemonyResources: number;
  readonly hegemonyResourceCap?: number;
  readonly planets: readonly GalacticTaxPlanetInput[];
  readonly ratesByPlanetId: Readonly<Record<PlanetId, TaxRateChoice>>;
}

export interface PlanetTaxBreakdown {
  readonly planetId: PlanetId;
  readonly rate: TaxRateChoice;
  readonly taxable: boolean;
  readonly baseTaxValue: number;
  readonly collectedTax: number;
  readonly loyaltyBefore: LoyaltyLevel;
  readonly loyaltyAfter: LoyaltyLevel;
  readonly loyaltyDelta: -1 | 0 | 1;
  readonly reason: string | null;
}

export interface TaxationPreview {
  readonly turn: number;
  readonly provinceId: EntityId;
  readonly taxationAllowed: boolean;
  readonly lockoutReason: string | null;
  readonly pdbPostureLocked: boolean;
  readonly totalCollectedRaw: number;
  readonly totalCollectedCapped: number;
  readonly resultingHegemonyResources: number;
  readonly resourceCap: number;
  readonly planets: readonly PlanetTaxBreakdown[];
}

export interface UpkeepUnitInput {
  readonly unitId: UnitId;
  readonly templateId: UnitTemplateId;
  readonly role: Role;
  readonly upkeepCost: number;
  readonly unpaidUpkeepBehavior?: "replace_or_remove" | "remove";
  readonly replacementUnitId?: UnitTemplateId;
}

export interface UpkeepPdbInput {
  readonly planetId: PlanetId;
  readonly pdbLevel: PdbLevel;
  readonly upkeepCost: number;
}

export interface ExplainUpkeepInput {
  readonly role: Role;
  readonly availableResources: number;
  readonly units: readonly UpkeepUnitInput[];
  readonly pdbs: readonly UpkeepPdbInput[];
  readonly forcePoolCounts: Readonly<Record<UnitTemplateId, number>>;
  readonly selectedPaidUnitIds?: readonly UnitId[];
  readonly selectedPaidPdbPlanetIds?: readonly PlanetId[];
}

export interface UnpaidUnitConsequence {
  readonly unitId: UnitId;
  readonly templateId: UnitTemplateId;
  readonly upkeepCost: number;
  readonly outcome: "downgrade_to_veteran" | "remove_permanently";
  readonly replacementTemplateId: UnitTemplateId | null;
}

export interface UnpaidPdbConsequence {
  readonly planetId: PlanetId;
  readonly fromLevel: PdbLevel;
  readonly toLevel: PdbLevel;
  readonly upkeepCost: number;
}

export interface UpkeepObligationsExplanation {
  readonly role: Role;
  readonly exemptFromMilitaryUpkeep: boolean;
  readonly totalUnitUpkeep: number;
  readonly totalPdbUpkeep: number;
  readonly totalObligation: number;
  readonly availableResources: number;
  readonly shortfall: number;
  readonly canPayAll: boolean;
  readonly selectionValid: boolean;
  readonly selectionInvalidReason: string | null;
  readonly unpaidUnits: readonly UnpaidUnitConsequence[];
  readonly unpaidPdbs: readonly UnpaidPdbConsequence[];
  readonly remainingResourcesAfterSelected: number;
  readonly notes: readonly string[];
}

export interface ExplainStrategicAssignmentInput {
  readonly turn: number;
  readonly activeCard: StrategicAssignmentDef | null;
  readonly hqDisclosedOnTurn: number | null;
  /**
   * Projected authoritative restriction state. Restrictions lift only when the next Game Turn's
   * Strategic Assignment Stage resolves, so the turn number alone cannot answer on that turn.
   */
  readonly restrictionsLifted?: boolean;
  readonly deckExhausted: boolean;
  readonly remainingCardsInQueue: number;
  readonly candidateProvinceId?: EntityId;
  readonly candidateSystemHasCapitalOrSeatOrHomeworld?: boolean;
  readonly emergencyMoveAvailable?: boolean;
  readonly restrictEmergencyCrossProvinceMove?: boolean;
}

export interface StrategicAssignmentExplanation {
  readonly activeCardId: EntityId | null;
  readonly activeCardName: string | null;
  readonly namedProvinceIds: readonly EntityId[];
  readonly restrictionsActive: boolean;
  readonly restrictionsLiftTurn: number | null;
  readonly deckNeedsReconstruction: boolean;
  readonly remainingCardsInQueue: number;
  readonly freeMovementAllowedInCandidateProvince: boolean | null;
  readonly restrictedMovementAllowedInCandidateSystem: boolean | null;
  readonly emergencyMovePermitted: boolean;
  readonly notes: readonly string[];
}

export type AtrocityKind = "devastate_environ" | "destroy_planet";

export interface PreviewAtrocityBacklashInput {
  readonly atrocityKind: AtrocityKind;
  readonly planetId: PlanetId;
  readonly environId: EnvironId | null;
  readonly planetIsDestroyed: boolean;
  readonly planetCurrentLoyalty: LoyaltyLevel;
  readonly planetWasInsurgentControlled: boolean;
  readonly planetCurrentVpValue: number;
  readonly actingUnitCapabilities: readonly AtrocityKind[];
  readonly opportunityAlreadyUsed: boolean;
  readonly targetHasRevealedHq: boolean;
  readonly affectedProvincePlanetIds: readonly PlanetId[];
  readonly militaryUnitsInTarget: number;
  readonly enemyMilitaryUnitsInTarget?: number;
  readonly friendlyMilitaryUnitsInTarget?: number;
  readonly actingUnitIncludedInTargetCount?: boolean;
  readonly operativesInTarget: number;
}

export interface AtrocityBacklashPreview {
  readonly eligible: boolean;
  readonly ineligibilityReason: string | null;
  readonly atrocityKind: AtrocityKind;
  readonly interruptsActiveMission: boolean;
  readonly estimatedMilitaryLossRange: readonly [number, number];
  readonly estimatedOperativeWoundRange: readonly [number, number];
  readonly targetLoyaltyShift: number;
  readonly provinceLoyaltyBacklashShift: number;
  readonly affectedProvincePlanetIds: readonly PlanetId[];
  readonly appliesPersistentSuppression: boolean;
  readonly irreversiblePlanetDestruction: boolean;
  readonly resultingPlanetVp: number;
  readonly notes: readonly string[];
}

export type GalacticEndgameLadderTier =
  | "decisive_insurgent"
  | "substantive_insurgent"
  | "marginal_insurgent"
  | "draw"
  | "marginal_hegemony"
  | "substantive_hegemony"
  | "decisive_hegemony";

/**
 * Browser-safe mirror of the authoritative `VAR-EO-14` VP ladder. A parity regression test pins
 * it to `classifyGraduatedVpLadder`.
 */
export function classifyGalacticEndgameLadder(insurgentVp: number): {
  readonly tier: GalacticEndgameLadderTier;
  readonly winner: Role | "none";
} {
  if (insurgentVp >= 30) return { tier: "decisive_insurgent", winner: "insurgent" };
  if (insurgentVp >= 26) return { tier: "substantive_insurgent", winner: "insurgent" };
  if (insurgentVp >= 21) return { tier: "marginal_insurgent", winner: "insurgent" };
  if (insurgentVp >= 16) return { tier: "draw", winner: "none" };
  if (insurgentVp >= 11) return { tier: "marginal_hegemony", winner: "hegemony" };
  if (insurgentVp >= 6) return { tier: "substantive_hegemony", winner: "hegemony" };
  return { tier: "decisive_hegemony", winner: "hegemony" };
}

export interface GalacticVictoryPlanetInput {
  readonly planetId: PlanetId;
  readonly isDestroyed: boolean;
  readonly controlState: PlanetControlState;
  readonly actualController: Role | "neither";
  readonly loyalty: LoyaltyLevel;
  /** When omitted, loyalty-delta scoring that could change the winner yields an `unknown` preview. */
  readonly initialLoyalty?: LoyaltyLevel;
  readonly isCentralGovernmentSeat: boolean;
  readonly isFirstProvinceCapital: boolean;
  readonly isProvincialCapital: boolean;
  readonly isStarFaringHomeworld: boolean;
}

export interface GalacticVictoryOperativeInput {
  readonly id: EntityId;
  readonly role: Role;
  readonly lane: string;
}

export interface ExplainGalacticVictoryInput {
  readonly viewerRole: Role;
  readonly turn: number;
  readonly turnLimit: number;
  readonly turnSlot: 1 | 2 | 3 | 4;
  readonly evaluationWindow: "immediate" | "end_of_hegemony_player_turn" | "end_of_game_turn";
  readonly hqMode: "disabled" | "fixed_baseline" | "relocatable_extension";
  /**
   * For Hegemony viewer under relocatable_extension, pass `null` to prevent leaking live HQ status.
   */
  readonly knownHqRevealed: boolean | null;
  readonly planets: readonly GalacticVictoryPlanetInput[];
  readonly operatives: readonly GalacticVictoryOperativeInput[];
  /** When omitted, intel VP scoring that could change the winner yields an `unknown` preview. */
  readonly intelMissionVpByRole?: Readonly<Record<Role, number>>;
  readonly victoryConditionAst?: VictoryConditionAstDef;
  readonly ruleset?: RulesetConfig;
}

export interface PlanetVpEntry {
  readonly planetId: PlanetId;
  readonly matchedClass: GalacticPlanetClass;
  readonly vpValue: number;
  readonly countedForRole: Role | null;
}

export interface GalacticVictoryExplanation {
  readonly scoringRole: Role;
  readonly insurgentTerritorialVp: number;
  readonly territorialThreshold: number;
  readonly turn: number;
  readonly turnDeadline: number;
  readonly insurgentControlledPlanetCount: number;
  readonly allInsurgentOperativesNeutralized: boolean;
  readonly exposedHqZeroPlanetsEligible: boolean | null;
  readonly exposedHqPredicateEnabled: boolean;
  /** `null` while no terminal outcome applies; `"none"` when the match ends in a graduated draw. */
  readonly projectedWinnerNow: Role | "none" | null;
  /** `VAR-EO-14` ladder tier, or `null` when the graduated ladder has not resolved the match. */
  readonly projectedLadderTier: GalacticEndgameLadderTier | null;
  readonly projectedReasonNow: string | null;
  readonly terminalPrecedence: readonly EntityId[];
  readonly planetBreakdown: readonly PlanetVpEntry[];
  readonly notes: readonly string[];
}

export interface GalacticRulesQuerySet {
  previewTaxation(input: PreviewTaxationInput): Preview<TaxationPreview>;
  explainUpkeepObligations(input: ExplainUpkeepInput): Preview<UpkeepObligationsExplanation>;
  explainStrategicAssignment(
    input: ExplainStrategicAssignmentInput,
  ): Preview<StrategicAssignmentExplanation>;
  previewAtrocityBacklash(input: PreviewAtrocityBacklashInput): Preview<AtrocityBacklashPreview>;
  explainGalacticVictory(input: ExplainGalacticVictoryInput): Preview<GalacticVictoryExplanation>;
}

/**
 * Shared pure formula: clamps loyalty strictly to [-2, +2].
 */
export function clampLoyalty(value: number): LoyaltyLevel {
  if (value <= -2) return -2;
  if (value >= 2) return 2;
  return value as LoyaltyLevel;
}

/**
 * Shared pure formula: computes tax yield and loyalty shift for a single planet.
 */
export function computePlanetTaxation(
  planet: GalacticTaxPlanetInput,
  rate: TaxRateChoice,
  centralGovernmentSeatLost: boolean,
): PlanetTaxBreakdown {
  if (planet.isDestroyed) {
    return Object.freeze({
      planetId: planet.planetId,
      rate,
      taxable: false,
      baseTaxValue: planet.taxValue,
      collectedTax: 0,
      loyaltyBefore: planet.loyalty,
      loyaltyAfter: planet.loyalty,
      loyaltyDelta: 0,
      reason: "Destroyed planet cannot be taxed.",
    });
  }

  if (planet.controlState === "insurgent_controlled" || planet.controlState === "rebellion") {
    return Object.freeze({
      planetId: planet.planetId,
      rate,
      taxable: false,
      baseTaxValue: planet.taxValue,
      collectedTax: 0,
      loyaltyBefore: planet.loyalty,
      loyaltyAfter: planet.loyalty,
      loyaltyDelta: 0,
      reason: "Planet is not under Hegemony taxation control.",
    });
  }

  const base = Math.max(0, Math.floor(planet.taxValue));
  let rawCollected = 0;
  let loyaltyDelta: -1 | 0 | 1 = 0;

  if (rate === "full") {
    rawCollected = base;
    loyaltyDelta = planet.loyalty > -2 ? -1 : 0;
  } else if (rate === "reduced") {
    rawCollected = Math.ceil(base / 2);
    loyaltyDelta = 0;
  } else {
    rawCollected = 0;
    loyaltyDelta = planet.loyalty < 2 ? 1 : 0;
  }

  const collectedTax = centralGovernmentSeatLost ? 0 : rawCollected;
  const loyaltyAfter = clampLoyalty(planet.loyalty + loyaltyDelta);

  return Object.freeze({
    planetId: planet.planetId,
    rate,
    taxable: true,
    baseTaxValue: base,
    collectedTax,
    loyaltyBefore: planet.loyalty,
    loyaltyAfter,
    loyaltyDelta: (loyaltyAfter - planet.loyalty) as -1 | 0 | 1,
    reason: centralGovernmentSeatLost
      ? "Central Government Seat lost: 0 tax collected across all provinces."
      : null,
  });
}

/**
 * Shared pure formula: highest single matching planet class (non-stacking).
 * Priority: centralSeat > firstProvinceCapital > otherCapital > starFaringHomeworld > standardPlanet.
 */
export function classifyGalacticPlanet(
  planet: GalacticVictoryPlanetInput,
  weights: PlanetClassWeightsDef = DEFAULT_GALACTIC_PLANET_CLASS_WEIGHTS,
): { readonly matchedClass: GalacticPlanetClass; readonly vpValue: number } {
  if (planet.isDestroyed) {
    return { matchedClass: "destroyed", vpValue: 0 };
  }
  if (planet.isCentralGovernmentSeat) {
    return { matchedClass: "centralSeat", vpValue: weights.centralSeat };
  }
  if (planet.isFirstProvinceCapital) {
    return { matchedClass: "firstProvinceCapital", vpValue: weights.firstProvinceCapital };
  }
  if (planet.isProvincialCapital) {
    return { matchedClass: "otherCapital", vpValue: weights.otherCapital };
  }
  if (planet.isStarFaringHomeworld) {
    return { matchedClass: "starFaringHomeworld", vpValue: weights.starFaringHomeworld };
  }
  return { matchedClass: "standardPlanet", vpValue: weights.standardPlanet };
}

/**
 * Pure Query 1: `previewTaxation`
 */
export function previewTaxation(input: PreviewTaxationInput): Preview<TaxationPreview> {
  const resourceCap = input.hegemonyResourceCap ?? HEGEMONY_DEFAULT_RESOURCE_CAP;

  if (input.turn <= 1) {
    return {
      kind: "exact",
      value: Object.freeze({
        turn: input.turn,
        provinceId: input.provinceId,
        taxationAllowed: false,
        lockoutReason: "Taxation is excluded on Game Turn 1.",
        pdbPostureLocked: input.provincialCapitalLost,
        totalCollectedRaw: 0,
        totalCollectedCapped: 0,
        resultingHegemonyResources: Math.min(resourceCap, Math.max(0, input.currentHegemonyResources)),
        resourceCap,
        planets: [],
      }),
    };
  }

  if (input.provincialCapitalLost) {
    return {
      kind: "exact",
      value: Object.freeze({
        turn: input.turn,
        provinceId: input.provinceId,
        taxationAllowed: false,
        lockoutReason: "Provincial Capital lost: province is untaxable and PDB posture changes are locked.",
        pdbPostureLocked: true,
        totalCollectedRaw: 0,
        totalCollectedCapped: 0,
        resultingHegemonyResources: Math.min(resourceCap, Math.max(0, input.currentHegemonyResources)),
        resourceCap,
        planets: [],
      }),
    };
  }

  const breakdowns = input.planets.map((planet) => {
    const rate = input.ratesByPlanetId[planet.planetId] ?? "reduced";
    return computePlanetTaxation(planet, rate, input.centralGovernmentSeatLost);
  });

  const totalCollectedRaw = breakdowns.reduce((acc, row) => acc + row.collectedTax, 0);
  const baseResources = Math.max(0, input.currentHegemonyResources);
  const resultingHegemonyResources = Math.min(resourceCap, baseResources + totalCollectedRaw);
  const totalCollectedCapped = Math.max(0, resultingHegemonyResources - baseResources);

  return {
    kind: "exact",
    value: Object.freeze({
      turn: input.turn,
      provinceId: input.provinceId,
      taxationAllowed: true,
      lockoutReason: input.centralGovernmentSeatLost
        ? "Central Government Seat lost: 0 tax collected across all provinces until recaptured."
        : null,
      pdbPostureLocked: false,
      totalCollectedRaw,
      totalCollectedCapped,
      resultingHegemonyResources,
      resourceCap,
      planets: Object.freeze(breakdowns),
    }),
  };
}

export type UpkeepSelectionResult =
  | { readonly valid: true; readonly totalCost: number }
  | { readonly valid: false; readonly reason: string };

/**
 * Shared upkeep payment rule used by both the authoritative `galactic.payUpkeep` validator and
 * the preview query: no duplicates, only payable entries, and an affordable total.
 * Cost lookups return `undefined` for entries that cannot be paid for.
 */
export function validateUpkeepSelection(params: {
  readonly paidUnitIds: readonly UnitId[];
  readonly paidPdbPlanetIds: readonly PlanetId[];
  readonly availableResources: number;
  readonly unitUpkeepCost: (unitId: UnitId) => number | undefined;
  readonly pdbUpkeepCost: (planetId: PlanetId) => number | undefined;
}): UpkeepSelectionResult {
  let totalCost = 0;
  const seenUnits = new Set<UnitId>();
  for (const unitId of params.paidUnitIds) {
    if (seenUnits.has(unitId)) {
      return { valid: false, reason: `Duplicate unitId "${unitId}" in paidUnitIds.` };
    }
    seenUnits.add(unitId);
    const cost = params.unitUpkeepCost(unitId);
    if (cost === undefined) {
      return { valid: false, reason: `Unit "${unitId}" is not an active Hegemony unit on map.` };
    }
    totalCost += cost;
  }
  const seenPdbs = new Set<PlanetId>();
  for (const planetId of params.paidPdbPlanetIds) {
    if (seenPdbs.has(planetId)) {
      return { valid: false, reason: `Duplicate planetId "${planetId}" in paidPdbPlanetIds.` };
    }
    seenPdbs.add(planetId);
    const cost = params.pdbUpkeepCost(planetId);
    if (cost === undefined) {
      return {
        valid: false,
        reason: `Planet "${planetId}" does not have an active Hegemony-controlled Level 2 PDB requiring upkeep.`,
      };
    }
    totalCost += cost;
  }
  if (totalCost > params.availableResources) {
    return {
      valid: false,
      reason: `Selected upkeep cost (${totalCost}) exceeds available Hegemony resources (${params.availableResources}).`,
    };
  }
  return { valid: true, totalCost };
}

/**
 * Pure Query 2: `explainUpkeepObligations`
 */
export function explainUpkeepObligations(
  input: ExplainUpkeepInput,
): Preview<UpkeepObligationsExplanation> {
  if (input.role === "insurgent") {
    return {
      kind: "exact",
      value: Object.freeze({
        role: "insurgent",
        exemptFromMilitaryUpkeep: true,
        totalUnitUpkeep: 0,
        totalPdbUpkeep: 0,
        totalObligation: 0,
        availableResources: Math.max(0, input.availableResources),
        shortfall: 0,
        canPayAll: true,
        selectionValid: true,
        selectionInvalidReason: null,
        unpaidUnits: [],
        unpaidPdbs: [],
        remainingResourcesAfterSelected: Math.max(0, input.availableResources),
        notes: Object.freeze(["Insurgent forces are exempt from military upkeep."]),
      }),
    };
  }

  const roleUnits = input.units
    .filter((u) => u.role === input.role && u.upkeepCost > 0)
    .sort((a, b) => compareOrdinal(a.unitId, b.unitId));
  const activePdbs = input.pdbs
    .filter((p) => p.pdbLevel === 2 && p.upkeepCost > 0)
    .sort((a, b) => compareOrdinal(a.planetId, b.planetId));

  const totalUnitUpkeep = roleUnits.reduce((sum, u) => sum + u.upkeepCost, 0);
  const totalPdbUpkeep = activePdbs.reduce((sum, p) => sum + p.upkeepCost, 0);
  const totalObligation = totalUnitUpkeep + totalPdbUpkeep;
  const available = Math.max(0, input.availableResources);
  const shortfall = Math.max(0, totalObligation - available);
  const canPayAll = shortfall === 0;

  const paidUnitIds =
    input.selectedPaidUnitIds ?? (canPayAll ? roleUnits.map((u) => u.unitId) : []);
  const paidPdbPlanetIds =
    input.selectedPaidPdbPlanetIds ?? (canPayAll ? activePdbs.map((p) => p.planetId) : []);
  const paidUnitSet = new Set<UnitId>(paidUnitIds);
  const paidPdbSet = new Set<PlanetId>(paidPdbPlanetIds);

  // Zero-upkeep units are payable no-ops for the host, so they count as members here too.
  const unitCostById = new Map(
    input.units.filter((u) => u.role === input.role).map((u) => [u.unitId, u.upkeepCost]),
  );
  const pdbCostByPlanetId = new Map(activePdbs.map((p) => [p.planetId, p.upkeepCost]));
  const selection = validateUpkeepSelection({
    paidUnitIds,
    paidPdbPlanetIds,
    availableResources: available,
    unitUpkeepCost: (id) => unitCostById.get(id),
    pdbUpkeepCost: (id) => pdbCostByPlanetId.get(id),
  });
  const selectionValid = selection.valid;
  const selectionInvalidReason = selection.valid ? null : selection.reason;

  const poolMutable = new Map<UnitTemplateId, number>(Object.entries(input.forcePoolCounts));
  const unpaidUnits: UnpaidUnitConsequence[] = [];

  for (const unit of roleUnits) {
    if (selectionValid && paidUnitSet.has(unit.unitId)) {
      continue;
    }

    const behavior = unit.unpaidUpkeepBehavior ?? "remove";
    const replacementId = unit.replacementUnitId;
    const poolCount = replacementId !== undefined ? (poolMutable.get(replacementId) ?? 0) : 0;

    if (behavior === "replace_or_remove" && replacementId !== undefined && poolCount > 0) {
      poolMutable.set(replacementId, poolCount - 1);
      poolMutable.set(unit.templateId, (poolMutable.get(unit.templateId) ?? 0) + 1);
      unpaidUnits.push(
        Object.freeze({
          unitId: unit.unitId,
          templateId: unit.templateId,
          upkeepCost: unit.upkeepCost,
          outcome: "downgrade_to_veteran",
          replacementTemplateId: replacementId,
        }),
      );
    } else {
      unpaidUnits.push(
        Object.freeze({
          unitId: unit.unitId,
          templateId: unit.templateId,
          upkeepCost: unit.upkeepCost,
          outcome: "remove_permanently",
          replacementTemplateId: null,
        }),
      );
    }
  }

  const unpaidPdbs: UnpaidPdbConsequence[] = [];
  for (const pdb of activePdbs) {
    if (selectionValid && paidPdbSet.has(pdb.planetId)) {
      continue;
    }
    unpaidPdbs.push(
      Object.freeze({
        planetId: pdb.planetId,
        fromLevel: 2,
        toLevel: 1,
        upkeepCost: pdb.upkeepCost,
      }),
    );
  }

  const notes: string[] = [
    "Compulsory upkeep must be resolved strictly before discretionary unit purchases.",
  ];
  if (!selectionValid && selectionInvalidReason !== null) {
    notes.push(selectionInvalidReason);
  }
  if (unpaidUnits.length > 0) {
    notes.push(
      "Unpaid elites downgrade to an available veteran from the force pool first and are removed only when the pool is empty.",
    );
  }
  if (unpaidPdbs.length > 0) {
    notes.push("Unpaid Level 2 PDBs automatically drop to Level 1.");
  }

  return {
    kind: "exact",
    value: Object.freeze({
      role: input.role,
      exemptFromMilitaryUpkeep: false,
      totalUnitUpkeep,
      totalPdbUpkeep,
      totalObligation,
      availableResources: available,
      shortfall,
      canPayAll,
      selectionValid,
      selectionInvalidReason,
      unpaidUnits: Object.freeze(unpaidUnits),
      unpaidPdbs: Object.freeze(unpaidPdbs),
      remainingResourcesAfterSelected: selection.valid
        ? Math.max(0, available - selection.totalCost)
        : available,
      notes: Object.freeze(notes),
    }),
  };
}

/**
 * Pure Query 3: `explainStrategicAssignment`
 */
export function explainStrategicAssignment(
  input: ExplainStrategicAssignmentInput,
): Preview<StrategicAssignmentExplanation> {
  if (
    input.restrictionsLifted === undefined &&
    input.hqDisclosedOnTurn !== null &&
    input.turn === input.hqDisclosedOnTurn + 1
  ) {
    // The answer depends on whether this turn's Strategic Assignment Stage has resolved yet.
    return { kind: "unknown", reason: "incomplete_draft" };
  }
  const restrictionsLifted =
    input.restrictionsLifted ??
    (input.hqDisclosedOnTurn !== null && input.turn > input.hqDisclosedOnTurn + 1);
  const restrictionsActive = !restrictionsLifted;
  const restrictionsLiftTurn =
    input.hqDisclosedOnTurn !== null ? input.hqDisclosedOnTurn + 1 : null;

  const namedProvinceIds = input.activeCard?.provinceIds ?? [];
  const candidateProvinceId = input.candidateProvinceId;

  let freeMovementAllowedInCandidateProvince: boolean | null = null;
  let restrictedMovementAllowedInCandidateSystem: boolean | null = null;

  if (candidateProvinceId !== undefined) {
    freeMovementAllowedInCandidateProvince =
      !restrictionsActive || namedProvinceIds.includes(candidateProvinceId);
    restrictedMovementAllowedInCandidateSystem =
      freeMovementAllowedInCandidateProvince ||
      Boolean(input.candidateSystemHasCapitalOrSeatOrHomeworld);
  }

  const emergencyDestinationEligible =
    !Boolean(input.restrictEmergencyCrossProvinceMove) ||
    (candidateProvinceId !== undefined
      ? restrictedMovementAllowedInCandidateSystem === true
      : input.candidateSystemHasCapitalOrSeatOrHomeworld !== undefined
        ? Boolean(input.candidateSystemHasCapitalOrSeatOrHomeworld)
        : true);

  const emergencyMovePermitted =
    restrictionsActive &&
    Boolean(input.emergencyMoveAvailable ?? true) &&
    emergencyDestinationEligible;

  const notes: string[] = [];
  if (restrictionsLifted) {
    notes.push("Strategic Assignment restrictions are lifted (HQ was disclosed in a prior Game Turn).");
  } else if (input.hqDisclosedOnTurn === input.turn) {
    notes.push(
      `HQ disclosed on Turn ${input.turn}: Strategic Assignment restrictions remain active through Turn ${input.turn} and lift at Turn ${input.turn + 1} Strategic Assignment Stage.`,
    );
  } else if (restrictionsLiftTurn !== null && input.turn >= restrictionsLiftTurn) {
    notes.push(
      `Strategic Assignment restrictions remain active until Turn ${input.turn}'s Strategic Assignment Stage resolves.`,
    );
  } else if (input.activeCard !== null) {
    notes.push(
      `Active Strategic Assignment permits free cross-movement between provinces: ${namedProvinceIds.join(", ")}.`,
    );
  } else if (input.deckExhausted) {
    notes.push("14-card Strategic Assignment deck is exhausted and requires reconstruction.");
  }

  return {
    kind: "exact",
    value: Object.freeze({
      activeCardId: input.activeCard?.id ?? null,
      activeCardName: input.activeCard?.name ?? null,
      namedProvinceIds: Object.freeze([...namedProvinceIds]),
      restrictionsActive,
      restrictionsLiftTurn,
      deckNeedsReconstruction: input.deckExhausted && restrictionsActive,
      remainingCardsInQueue: Math.max(0, input.remainingCardsInQueue),
      freeMovementAllowedInCandidateProvince,
      restrictedMovementAllowedInCandidateSystem,
      emergencyMovePermitted,
      notes: Object.freeze(notes),
    }),
  };
}

/**
 * Pure Query 4: `previewAtrocityBacklash`
 */
export function previewAtrocityBacklash(
  input: PreviewAtrocityBacklashInput,
): Preview<AtrocityBacklashPreview> {
  let ineligibilityReason: string | null = null;

  if (input.opportunityAlreadyUsed) {
    ineligibilityReason = "At most 1 atrocity may be declared per event-triggered opportunity.";
  } else if (input.planetIsDestroyed) {
    ineligibilityReason = "Target planet is already destroyed.";
  } else if (!input.actingUnitCapabilities.includes(input.atrocityKind)) {
    ineligibilityReason = `Acting unit lacks required atrocity capability "${input.atrocityKind}".`;
  } else if (input.atrocityKind === "devastate_environ" && input.environId === null) {
    ineligibilityReason = "devastate_environ requires a valid target environId.";
  }

  const eligible = ineligibilityReason === null;
  const isDestroy = input.atrocityKind === "destroy_planet";

  let estimatedMilitaryLossRange: readonly [number, number];
  if (isDestroy) {
    // Authoritative `destroy_planet` eliminates all on-map units on the target planet
    // EXCEPT the acting unit (which is always located at the target planet).
    if (
      input.enemyMilitaryUnitsInTarget !== undefined ||
      input.friendlyMilitaryUnitsInTarget !== undefined
    ) {
      const enemyCount = Math.max(
        0,
        input.enemyMilitaryUnitsInTarget ??
          Math.max(0, input.militaryUnitsInTarget - (input.friendlyMilitaryUnitsInTarget ?? 0)),
      );
      const friendlyCount = Math.max(
        0,
        input.friendlyMilitaryUnitsInTarget ?? Math.max(0, input.militaryUnitsInTarget - enemyCount),
      );
      const nonActingFriendly =
        input.actingUnitIncludedInTargetCount === false
          ? friendlyCount
          : Math.max(0, friendlyCount - 1);
      const nonActingTotal = enemyCount + nonActingFriendly;
      estimatedMilitaryLossRange = [nonActingTotal, nonActingTotal];
    } else {
      const nonActingTotal =
        input.actingUnitIncludedInTargetCount === false
          ? Math.max(0, input.militaryUnitsInTarget)
          : Math.max(0, input.militaryUnitsInTarget - 1);
      estimatedMilitaryLossRange = [nonActingTotal, nonActingTotal];
    }
  } else {
    // Authoritative `devastate_environ` eliminates up to 2 ENEMY military units in the environ
    // (never friendly units).
    if (input.enemyMilitaryUnitsInTarget !== undefined) {
      const enemyLosses = Math.min(2, Math.max(0, input.enemyMilitaryUnitsInTarget));
      estimatedMilitaryLossRange = [enemyLosses, enemyLosses];
    } else if (input.friendlyMilitaryUnitsInTarget !== undefined) {
      const derivedEnemy = Math.max(
        0,
        input.militaryUnitsInTarget - Math.max(0, input.friendlyMilitaryUnitsInTarget),
      );
      const enemyLosses = Math.min(2, derivedEnemy);
      estimatedMilitaryLossRange = [enemyLosses, enemyLosses];
    } else {
      const maxPossibleEnemy =
        input.actingUnitIncludedInTargetCount === true
          ? Math.max(0, input.militaryUnitsInTarget - 1)
          : Math.max(0, input.militaryUnitsInTarget);
      estimatedMilitaryLossRange = [0, Math.min(2, maxPossibleEnemy)];
    }
  }

  const estimatedOperativeWoundRange: readonly [number, number] = isDestroy
    ? [input.operativesInTarget > 0 ? 99 : 0, input.operativesInTarget > 0 ? 99 : 0]
    : [input.operativesInTarget > 0 ? 1 : 0, input.operativesInTarget > 0 ? 2 : 0];

  const targetLoyaltyShift = isDestroy ? 0 : -2;
  const provinceLoyaltyBacklashShift = isDestroy ? -2 : -1;
  const resultingPlanetVp = isDestroy ? 0 : input.planetCurrentVpValue;

  const notes: string[] = [];
  if (isDestroy) {
    notes.push("Irreversible planet destruction sets politicalState to destroyed and territorial VP to 0.");
    notes.push("Triggers severe province-wide loyalty backlash (-2 toward unrest).");
  } else {
    notes.push("Devastating an environ interrupts active missions, inflicts losses/wounds, and applies persistent suppression.");
    notes.push("Triggers loyalty backlash (-2 on target planet, -1 across province).");
  }
  if (input.targetHasRevealedHq) {
    notes.push("Target contains revealed Insurgent HQ: destruction triggers permanent Tier 3 HQ wipe.");
  }

  return {
    kind: "exact",
    value: Object.freeze({
      eligible,
      ineligibilityReason,
      atrocityKind: input.atrocityKind,
      interruptsActiveMission: true,
      estimatedMilitaryLossRange,
      estimatedOperativeWoundRange,
      targetLoyaltyShift,
      provinceLoyaltyBacklashShift,
      affectedProvincePlanetIds: Object.freeze([...input.affectedProvincePlanetIds]),
      appliesPersistentSuppression: !isDestroy,
      irreversiblePlanetDestruction: isDestroy,
      resultingPlanetVp,
      notes: Object.freeze(notes),
    }),
  };
}

function isQueryEvaluationWindowMatching(
  ruleWindow: ExplainGalacticVictoryInput["evaluationWindow"],
  currentWindow: ExplainGalacticVictoryInput["evaluationWindow"],
): boolean {
  if (ruleWindow === "immediate") {
    return true;
  }
  if (ruleWindow === "end_of_hegemony_player_turn") {
    return (
      currentWindow === "end_of_hegemony_player_turn" ||
      currentWindow === "end_of_game_turn"
    );
  }
  return currentWindow === "end_of_game_turn";
}

function evaluateQueryInstantPredicate(
  input: ExplainGalacticVictoryInput,
  predicate: InstantVictoryPredicate,
  hideLiveHq: boolean,
): boolean | null {
  const activePlanets = input.planets.filter((p) => !p.isDestroyed);
  const controlledBy = (role: Role): readonly GalacticVictoryPlanetInput[] =>
    activePlanets.filter((p) => p.actualController === role);

  switch (predicate.kind) {
    case "all_of": {
      let hasUnknown = false;
      for (const child of predicate.predicates) {
        const res = evaluateQueryInstantPredicate(input, child, hideLiveHq);
        if (res === false) return false;
        if (res === null) hasUnknown = true;
      }
      return hasUnknown ? null : true;
    }
    case "any_of": {
      let hasUnknown = false;
      for (const child of predicate.predicates) {
        const res = evaluateQueryInstantPredicate(input, child, hideLiveHq);
        if (res === true) return true;
        if (res === null) hasUnknown = true;
      }
      return hasUnknown ? null : false;
    }
    case "any_planet_controlled":
      return controlledBy(predicate.role).length > 0;
    case "all_planets_controlled":
      return (
        activePlanets.length > 0 &&
        activePlanets.every((p) => p.actualController === predicate.role)
      );
    case "specific_planet_plus_others_controlled": {
      const controlledIds = controlledBy(predicate.role).map((p) => p.planetId);
      if (!controlledIds.includes(predicate.planetId)) {
        return false;
      }
      return controlledIds.length - 1 >= predicate.otherCount;
    }
    case "min_operatives_neutralized": {
      const targetOps = input.operatives.filter(
        (op) => op.role === predicate.targetRole && op.lane !== "reserve",
      );
      const neutralized = targetOps.filter(
        (op) => op.lane === "eliminated" || op.lane === "prisoner",
      ).length;
      if (predicate.count === "all") {
        return targetOps.length > 0 && neutralized === targetOps.length;
      }
      return neutralized >= predicate.count;
    }
    case "multi_named_planets_plus_others_controlled":
    case "active_military_unit_count":
      return false;
    case "hq_revealed":
      if (input.hqMode === "disabled") return false;
      if (hideLiveHq || input.knownHqRevealed === null) return null;
      return input.knownHqRevealed === true;
    case "controlled_planet_count": {
      const count = controlledBy(predicate.role).length;
      if (predicate.op === "eq") return count === predicate.count;
      if (predicate.op === "gte") return count >= predicate.count;
      return count <= predicate.count;
    }
  }
}

function selectQueryPlanetsForSubject(
  planets: readonly GalacticVictoryPlanetInput[],
  subject: SubjectSelector,
): readonly GalacticVictoryPlanetInput[] {
  if (subject.kind === "named_planet_ids") {
    const idSet = new Set(subject.planetIds);
    return planets.filter((p) => idSet.has(p.planetId));
  }
  return planets;
}

type DeadlineInput = Pick<ExplainGalacticVictoryInput, "planets" | "operatives" | "intelMissionVpByRole"> & {
  readonly eliminatedOperativesByRole?: Readonly<Record<Role, number>>;
};

function deadlineScoreRanges(
  input: DeadlineInput,
  eog: NonNullable<VictoryConditionAstDef["endOfGameScoring"]>,
  hqRevealedValue: boolean,
  weights: PlanetClassWeightsDef,
) {
  const scoresByRole: Record<Role, ScoreRange> = {
    insurgent: { min: 0, max: 0 },
    hegemony: { min: 0, max: 0 },
  };
  for (const entry of eog.schedules) {
    const added = evaluateQueryScoringScheduleEntry(input, entry, hqRevealedValue, weights);
    const prior = scoresByRole[entry.scoringRole];
    scoresByRole[entry.scoringRole] = {
      min: prior.min + added.min,
      max: prior.max + added.max,
    };
  }
  return scoresByRole;
}

/** Determinized rollouts supply all scoring inputs, so each range is a single score. */
export function scoreGalacticDeadline(
  input: DeadlineInput,
  eog: NonNullable<VictoryConditionAstDef["endOfGameScoring"]>,
  hqRevealedValue: boolean,
  weights: PlanetClassWeightsDef,
) {
  const scores = deadlineScoreRanges(input, eog, hqRevealedValue, weights);
  if (scores.insurgent.min !== scores.insurgent.max || scores.hegemony.min !== scores.hegemony.max) {
    throw new Error("Incomplete Galactic deadline scoring inputs");
  }
  const [winner] = possibleEndOfGameWinners(eog, scores);
  return { winner: winner!, scoresByRole: { insurgent: scores.insurgent.min, hegemony: scores.hegemony.min } };
}

/** Inclusive score bounds; `min === max` whenever every scoring input was supplied. */
interface ScoreRange {
  readonly min: number;
  readonly max: number;
}

function scaleRange(min: number, max: number, weight: number): ScoreRange {
  if (weight === 0) return { min: 0, max: 0 };
  return weight > 0
    ? { min: min * weight, max: max * weight }
    : { min: max * weight, max: min * weight };
}

function evaluateQueryScoringScheduleEntry(
  input: DeadlineInput,
  entry: {
    readonly scoringRole: Role;
    readonly metric: ScoringMetric;
    readonly subject: SubjectSelector;
    readonly weight: number;
    readonly planetClassWeights?: PlanetClassWeightsDef;
    readonly cap?: number;
  },
  hqRevealedValue: boolean,
  fallbackWeights: PlanetClassWeightsDef = DEFAULT_GALACTIC_PLANET_CLASS_WEIGHTS,
): ScoreRange {
  const capped = (range: ScoreRange): ScoreRange =>
    entry.cap !== undefined
      ? { min: Math.min(entry.cap, range.min), max: Math.min(entry.cap, range.max) }
      : range;
  let raw = 0;
  const weights = entry.planetClassWeights ?? fallbackWeights;

  switch (entry.metric) {
    case "controlled_planets_weighted": {
      const planets = selectQueryPlanetsForSubject(input.planets, entry.subject);
      for (const p of planets) {
        if (!p.isDestroyed && p.actualController === entry.scoringRole) {
          raw += classifyGalacticPlanet(p, weights).vpValue * entry.weight;
        }
      }
      break;
    }
    case "political_loyalty_delta": {
      const planets = selectQueryPlanetsForSubject(input.planets, entry.subject);
      let min = 0;
      let max = 0;
      for (const p of planets) {
        if (p.isDestroyed) continue;
        // A missing initial loyalty can be anything on the loyalty track.
        const initLow = p.initialLoyalty ?? -2;
        const initHigh = p.initialLoyalty ?? 2;
        const range =
          entry.scoringRole === "hegemony"
            ? scaleRange(p.loyalty - initHigh, p.loyalty - initLow, entry.weight)
            : scaleRange(initLow - p.loyalty, initHigh - p.loyalty, entry.weight);
        min += range.min;
        max += range.max;
      }
      return capped({ min, max });
    }
    case "operatives_eliminated": {
      const targetRole =
        entry.subject.kind === "all_role_operatives" || entry.subject.kind === "role"
          ? entry.subject.role
          : entry.scoringRole === "insurgent"
            ? "hegemony"
            : "insurgent";
      const count = input.eliminatedOperativesByRole?.[targetRole] ?? input.operatives.filter(
        (op) => op.role === targetRole && op.lane === "eliminated",
      ).length;
      raw = count * entry.weight;
      break;
    }
    case "operatives_captured": {
      const targetRole =
        entry.subject.kind === "all_role_operatives" || entry.subject.kind === "role"
          ? entry.subject.role
          : entry.scoringRole === "insurgent"
            ? "hegemony"
            : "insurgent";
      const count = input.operatives.filter(
        (op) => op.role === targetRole && op.lane === "prisoner",
      ).length;
      raw = count * entry.weight;
      break;
    }
    case "intel_mission_vp_capped": {
      const targetRole = entry.subject.kind === "role" ? entry.subject.role : entry.scoringRole;
      const known = input.intelMissionVpByRole?.[targetRole];
      return capped(
        scaleRange(known ?? 0, known ?? Number.POSITIVE_INFINITY, entry.weight),
      );
    }
    case "named_planet_subset_controlled": {
      const planets = selectQueryPlanetsForSubject(input.planets, entry.subject);
      const count = planets.filter(
        (p) => !p.isDestroyed && p.actualController === entry.scoringRole,
      ).length;
      raw = count * entry.weight;
      break;
    }
    case "hq_revealed_status": {
      raw = hqRevealedValue ? entry.weight : 0;
      break;
    }
    case "planets_in_control_state":
    case "planets_at_loyalty":
      // These schedules are Province-only.
      break;
    case "rebellions_active": {
      const planets = selectQueryPlanetsForSubject(input.planets, entry.subject);
      const count = planets.filter(
        (p) => !p.isDestroyed && p.controlState === "rebellion",
      ).length;
      raw = count * entry.weight;
      break;
    }
    default:
      return assertNever(entry.metric);
  }

  return capped({ min: raw, max: raw });
}

/** Every winner still possible given the score bounds. */
function possibleEndOfGameWinners(
  eog: NonNullable<VictoryConditionAstDef["endOfGameScoring"]>,
  scores: Readonly<Record<Role, ScoreRange>>,
): ReadonlySet<Role> {
  const winners = new Set<Role>();
  if (eog.deadlineScoreThreshold !== undefined) {
    // A missed threshold is a loss for the threshold role; `tieBreaker` only settles tied scores.
    const { role, minScore } = eog.deadlineScoreThreshold;
    if (scores[role].max >= minScore) winners.add(role);
    if (scores[role].min < minScore) winners.add(role === "insurgent" ? "hegemony" : "insurgent");
    return winners;
  }
  const { insurgent, hegemony } = scores;
  if (insurgent.max > hegemony.min) winners.add("insurgent");
  if (hegemony.max > insurgent.min) winners.add("hegemony");
  if (insurgent.max >= hegemony.min && hegemony.max >= insurgent.min) winners.add(eog.tieBreaker);
  return winners;
}

function buildDefaultQueryVictoryAst(turnLimit: number): VictoryConditionAstDef {
  return {
    instantPredicates: [
      {
        id: "instant_all_operatives_neutralized",
        winner: "hegemony",
        evaluationWindow: "immediate",
        condition: {
          kind: "min_operatives_neutralized",
          targetRole: "insurgent",
          count: "all",
        },
      },
      {
        id: "instant_exposed_hq_zero_planets",
        winner: "hegemony",
        evaluationWindow: "immediate",
        condition: {
          kind: "all_of",
          predicates: [
            { kind: "hq_revealed" },
            { kind: "controlled_planet_count", role: "insurgent", op: "eq", count: 0 },
          ],
        },
      },
    ],
    runningTerritorialSchedule: {
      id: "insurgent_territorial_threshold",
      role: "insurgent",
      evaluationWindow: "end_of_hegemony_player_turn",
      threshold: DEFAULT_GALACTIC_TERRITORIAL_VP_THRESHOLD,
      weights: DEFAULT_GALACTIC_PLANET_CLASS_WEIGHTS,
    },
    endOfGameScoring: {
      id: "turn_deadline_hegemony",
      turnDeadline: turnLimit,
      evaluationWindow: "end_of_game_turn",
      deadlineScoreThreshold: {
        role: "insurgent",
        minScore: DEFAULT_GALACTIC_TERRITORIAL_VP_THRESHOLD,
      },
      tieBreaker: "hegemony",
      schedules: [
        {
          scoringRole: "insurgent",
          metric: "controlled_planets_weighted",
          subject: { kind: "all_planets" },
          weight: 1,
          planetClassWeights: DEFAULT_GALACTIC_PLANET_CLASS_WEIGHTS,
        },
      ],
    },
    terminalPrecedence: [
      "instant_all_operatives_neutralized",
      "instant_exposed_hq_zero_planets",
      "insurgent_territorial_threshold",
      "turn_deadline_hegemony",
    ],
  };
}

/**
 * Pure Query 5: `explainGalacticVictory`
 */
export function explainGalacticVictory(
  input: ExplainGalacticVictoryInput,
): Preview<GalacticVictoryExplanation> {
  const ast = input.victoryConditionAst ?? buildDefaultQueryVictoryAst(input.turnLimit);
  const weights = ast.runningTerritorialSchedule?.weights ?? DEFAULT_GALACTIC_PLANET_CLASS_WEIGHTS;
  // `VAR-EO-14`: no victory before the deadline, then the graduated Insurgent VP ladder.
  const graduatedEndgame =
    input.ruleset?.variantFlags.graduatedEndgameWithoutInstantVictory === true;
  const scoringRole: Role = graduatedEndgame
    ? "insurgent"
    : (ast.runningTerritorialSchedule?.role ??
      ast.endOfGameScoring?.deadlineScoreThreshold?.role ??
      ast.endOfGameScoring?.schedules[0]?.scoringRole ??
      "insurgent");
  const territorialThreshold =
    ast.runningTerritorialSchedule?.threshold ?? DEFAULT_GALACTIC_TERRITORIAL_VP_THRESHOLD;
  const turnDeadline = ast.endOfGameScoring?.turnDeadline ?? input.turnLimit;

  const exposedHqDisabledByVariant =
    Boolean(input.ruleset?.variantFlags.disableExposedHqInstantDefeat) || graduatedEndgame;
  const exposedHqPredicateEnabled = !exposedHqDisabledByVariant;

  const planetBreakdown: PlanetVpEntry[] = [];
  let insurgentTerritorialVp = 0;
  let insurgentControlledPlanetCount = 0;

  for (const planet of input.planets) {
    const classified = classifyGalacticPlanet(planet, weights);
    const controlledByScoringRole = !planet.isDestroyed && planet.actualController === scoringRole;
    if (!planet.isDestroyed && planet.actualController === "insurgent") {
      insurgentControlledPlanetCount += 1;
    }
    if (controlledByScoringRole) {
      insurgentTerritorialVp += classified.vpValue;
    }
    planetBreakdown.push(
      Object.freeze({
        planetId: planet.planetId,
        matchedClass: classified.matchedClass,
        vpValue: classified.vpValue,
        countedForRole: controlledByScoringRole ? scoringRole : null,
      }),
    );
  }

  const insurgentOps = input.operatives.filter(
    (op) => op.role === "insurgent" && op.lane !== "reserve",
  );
  const allInsurgentOperativesNeutralized =
    insurgentOps.length > 0 &&
    insurgentOps.every((op) => op.lane === "eliminated" || op.lane === "prisoner");

  const hideLiveHq =
    input.hqMode === "relocatable_extension" && input.viewerRole === "hegemony";
  const exposedHqZeroPlanetsEligible: boolean | null =
    !exposedHqPredicateEnabled
      ? false
      : hideLiveHq || input.knownHqRevealed === null
        ? null
        : input.knownHqRevealed === true && insurgentControlledPlanetCount === 0;

  const terminalPrecedence: readonly EntityId[] = ast.terminalPrecedence;
  const instantById = new Map(ast.instantPredicates.map((p) => [p.id, p]));

  let projectedWinnerNow: Role | "none" | null = null;
  let projectedReasonNow: string | null = null;
  let projectedLadderTier: GalacticEndgameLadderTier | null = null;
  let outcomeUncertainDueToHiddenHq = false;
  let outcomeUncertainDueToMissingInput = false;

  if (
    graduatedEndgame &&
    input.evaluationWindow === "end_of_game_turn" &&
    input.turn >= turnDeadline
  ) {
    const ladder = classifyGalacticEndgameLadder(insurgentTerritorialVp);
    projectedWinnerNow = ladder.winner;
    projectedReasonNow = "graduated_endgame_ladder";
    projectedLadderTier = ladder.tier;
  }

  for (const ruleId of graduatedEndgame ? [] : terminalPrecedence) {
    // 1. Dynamic instant predicates from AST
    const instant = instantById.get(ruleId);
    if (instant !== undefined) {
      if (exposedHqDisabledByVariant && instant.id === "instant_exposed_hq_zero_planets") {
        continue;
      }
      if (isQueryEvaluationWindowMatching(instant.evaluationWindow, input.evaluationWindow)) {
        const instantResult = evaluateQueryInstantPredicate(input, instant.condition, hideLiveHq);
        if (instantResult === true) {
          projectedWinnerNow = instant.winner;
          projectedReasonNow = instant.id;
          break;
        }
        if (instantResult === null) {
          outcomeUncertainDueToHiddenHq = true;
          break;
        }
      }
      continue;
    }

    // 2. Dynamic running territorial schedule from AST
    if (
      ast.runningTerritorialSchedule !== undefined &&
      ast.runningTerritorialSchedule.id === ruleId
    ) {
      const sched = ast.runningTerritorialSchedule;
      if (
        isQueryEvaluationWindowMatching(sched.evaluationWindow, input.evaluationWindow) &&
        insurgentTerritorialVp >= sched.threshold
      ) {
        projectedWinnerNow = sched.role;
        projectedReasonNow = sched.id;
        break;
      }
      continue;
    }

    // 3. Dynamic end-of-game scoring from AST
    if (ast.endOfGameScoring !== undefined && ast.endOfGameScoring.id === ruleId) {
      const eog = ast.endOfGameScoring;
      if (
        isQueryEvaluationWindowMatching(eog.evaluationWindow, input.evaluationWindow) &&
        input.turn >= eog.turnDeadline
      ) {
        const resolveEogWinners = (hqRevealedValue: boolean): ReadonlySet<Role> => {
          const scoresByRole = deadlineScoreRanges(input, eog, hqRevealedValue, weights);
          return possibleEndOfGameWinners(eog, scoresByRole);
        };

        const hqStatusUnknown = hideLiveHq || input.knownHqRevealed === null;
        const scenarios = hqStatusUnknown
          ? [resolveEogWinners(false), resolveEogWinners(true)]
          : [resolveEogWinners(input.knownHqRevealed === true)];
        const possible = new Set(scenarios.flatMap((winners) => [...winners]));
        if (possible.size === 1) {
          projectedWinnerNow = [...possible][0]!;
          projectedReasonNow = eog.id;
        } else if (scenarios.every((winners) => winners.size === 1)) {
          outcomeUncertainDueToHiddenHq = true;
        } else {
          outcomeUncertainDueToMissingInput = true;
        }
        break;
      }
    }
  }

  if (outcomeUncertainDueToHiddenHq) {
    return {
      kind: "unknown",
      reason: "unrevealed_target_state",
    };
  }
  if (outcomeUncertainDueToMissingInput) {
    return { kind: "unknown", reason: "incomplete_draft" };
  }

  const notes: string[] = [
    "Territorial VP uses highest single matching planet class only (non-stacking).",
    graduatedEndgame
      ? `Graduated endgame: no victory is awarded before the Turn ${turnDeadline} deadline, when Insurgent territorial VP is classified on the graduated ladder.`
      : `Territorial victory threshold (${territorialThreshold} VP) is evaluated at PT2 and PT4 Hegemony checkpoints.`,
  ];
  if (exposedHqPredicateEnabled) {
    notes.push(
      "Exposed-HQ victory requires exact conjunction: hqRevealed === true AND insurgentControlledPlanetCount === 0.",
    );
  } else {
    notes.push("Exposed-HQ instant defeat predicate is disabled by active variant flags.");
  }

  return {
    kind: "exact",
    value: Object.freeze({
      scoringRole,
      insurgentTerritorialVp,
      territorialThreshold,
      turn: input.turn,
      turnDeadline,
      insurgentControlledPlanetCount,
      allInsurgentOperativesNeutralized,
      exposedHqZeroPlanetsEligible,
      exposedHqPredicateEnabled,
      projectedWinnerNow,
      projectedReasonNow,
      projectedLadderTier,
      terminalPrecedence: Object.freeze([...terminalPrecedence]),
      planetBreakdown: Object.freeze(planetBreakdown),
      notes: Object.freeze(notes),
    }),
  };
}

export function createGalacticRulesQuerySet(): GalacticRulesQuerySet {
  return Object.freeze({
    previewTaxation,
    explainUpkeepObligations,
    explainStrategicAssignment,
    previewAtrocityBacklash,
    explainGalacticVictory,
  });
}

function assertNever(metric: never): never {
  throw new RangeError("Unknown scoring metric " + metric);
}
